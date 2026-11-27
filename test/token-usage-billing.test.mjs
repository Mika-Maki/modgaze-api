import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTokenUsageStore } from '../src/token-usage.mjs';

const keyId = 'a'.repeat(64), otherKey = 'b'.repeat(64);
const usd = {currency:'USD', inputPerMillion:1, outputPerMillion:2};
const cny = {currency:'CNY', inputPerMillion:2, cachedInputPerMillion:0.5, outputPerMillion:3, multiplier:2};
const zero = {USD:0, CNY:0};
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'modgaze-billing-'));
  let time = new Date(2026, 5, 1, 12).getTime();
  const store = createTokenUsageStore({directory, now:() => time});
  t.after(async () => { await store.close(); await rm(directory, {recursive:true, force:true}); });
  return {directory, store, tomorrow:() => { time = new Date(2026, 5, 2, 12).getTime(); }};
}

test('global, key and group charges stay separate by currency and local day', async t => {
  const {store, tomorrow} = await fixture(t);
  const request = {keyId, group:'A', requestId:'usd', usage:{inputTokens:500000, outputTokens:250000}, pricing:usd};
  const results = await Promise.all([store.record(request), store.record({...request, pricing:cny})]);
  assert.deepEqual(results, [{recorded:true},{recorded:false}]);
  tomorrow();
  await store.record({keyId:otherKey, group:'B', requestId:'cny', usage:{inputTokens:1000000, cachedTokens:200000, outputTokens:100000}, pricing:cny});
  await store.record({...request, requestId:'no-price', pricing:undefined});
  await store.record({...request, requestId:'no-breakdown', usage:{totalTokens:23}});
  const global = await store.snapshot();
  assert.equal(global.total.requests, 4);
  assert.deepEqual(global.billing, {total:{USD:1, CNY:4}, today:{USD:0, CNY:4}});
  assert.deepEqual((await store.snapshot({keyId})).billing, {total:{USD:1,CNY:0},today:zero});
  const {groups} = await store.groupsSnapshot({groups:['A','B','empty']});
  assert.deepEqual(groups.A.billing, {total:{USD:1,CNY:0},today:zero});
  assert.deepEqual(groups.B.billing, {total:{USD:0,CNY:4},today:{USD:0,CNY:4}});
  assert.deepEqual(groups.empty.billing, {total:zero,today:zero});
});

test('billing cap is inclusive, lifetime, and applies only to the requested currency', async t => {
  const {store, tomorrow} = await fixture(t);
  const caps = {USD:0.000001, CNY:0.000001};
  await store.check(keyId, {}, caps, 'USD');
  await store.record({keyId, requestId:'one', pricing:usd, usage:{inputTokens:1}});
  tomorrow();
  await assert.rejects(store.check(keyId, {}, caps, 'USD'), {status:429,code:'billing_quota_exceeded',currency:'USD'});
  await store.check(keyId, {}, caps, 'CNY');
  await store.check(otherKey, {}, caps, 'USD');
  await store.check(keyId, {}, {USD:0}, 'USD');
  await store.check(keyId, {}, caps);
  await store.check(keyId);
  await assert.rejects(store.check(keyId, {totalTokens:1}), {status:429,code:'token_quota_exceeded'});
});

test('migration preserves legacy totals and digests; backup restores both money and deduplication', async t => {
  const f = await fixture(t), restored = await fixture(t);
  const db = new DatabaseSync(join(f.directory, 'usage.sqlite'));
  try {
    db.exec("PRAGMA application_id=1297568853; PRAGMA user_version=1; CREATE TABLE usage_totals(identity TEXT,period TEXT,input_tokens INTEGER,output_tokens INTEGER,cached_tokens INTEGER,total_tokens INTEGER,requests INTEGER,observed_input_tokens INTEGER,observed_output_tokens INTEGER,observed_cached_tokens INTEGER,observed_total_tokens INTEGER,PRIMARY KEY(identity,period)) WITHOUT ROWID; CREATE TABLE measured_requests(digest BLOB PRIMARY KEY) WITHOUT ROWID");
    for (const id of ['',keyId]) db.prepare("INSERT INTO usage_totals VALUES (?,'',7,0,0,7,1,1,0,0,0)").run(id);
    db.prepare('INSERT INTO measured_requests VALUES (?)').run(createHash('sha256').update('v1').digest());
  } finally { db.close(); }
  assert.deepEqual((await f.store.snapshot()).billing, {total:zero,today:zero});
  const record = {keyId, requestId:'v1', usage:{inputTokens:7}, pricing:usd};
  assert.deepEqual(await f.store.record(record), {recorded:false});
  const paid = {...record, requestId:'v2'};
  await f.store.record(paid);
  const backup = await f.store.createBackup();
  await copyFile(join(f.directory,'backups',backup.name), join(restored.directory,'usage.sqlite'));
  for (const store of [f.store, restored.store]) {
    assert.deepEqual(await store.record(paid), {recorded:false});
    for (const opt of [{}, {keyId}]) {
      const snap = await store.snapshot(opt);
      assert.equal(snap.total.totalTokens, 14);
      assert.deepEqual(snap.billing, {total:{USD:0.000007,CNY:0},today:{USD:0.000007,CNY:0}});
    }
  }
});

test('failed billing update rolls back tokens, money and the request digest together', async t => {
  const {directory,store} = await fixture(t);
  await store.snapshot();
  const db = new DatabaseSync(join(directory,'usage.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_group BEFORE INSERT ON billing_totals WHEN NEW.identity='group:A' BEGIN SELECT RAISE(ABORT,'injected write failure'); END");
    await assert.rejects(store.record({keyId, group:'A', requestId:'atomic', usage:{inputTokens:10}, pricing:usd}), {status:503});
    for (const table of ['usage_totals','billing_totals','measured_requests']) assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n, 0);
  } finally { db.close(); }
});
