import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTokenUsageStore } from '../src/token-usage.mjs';

const keyId = 'a'.repeat(64), responseKey = 'b'.repeat(64);
const tariff = { currency: 'USD', inputPerMillion: 0, outputPerMillion: 0.0005 };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'amerge-response-store-'));
  let clock = new Date(2026, 10, 20, 12).getTime();
  const stores = [];
  const open = () => { const store = createTokenUsageStore({ directory, now: () => clock }); stores.push(store); return store; };
  t.after(async () => { for (const store of stores) await store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, open, tomorrow() { clock += 86400000; } };
}

test('Response settlement uses cumulative rounding and stable original metadata across writers/restarts', async t => {
  const f = await fixture(t), first = f.open();
  await first.bindResponse({ responseKey, keyId, group: 'original', pricing: tariff });
  await first.record({ requestId: 'one', keyId, responseKey, usage: { outputTokens: 1 } });
  assert.equal((await first.snapshot()).billing.total.USD, 1e-9);
  await first.close();
  const second = f.open(), third = f.open();
  await second.bindResponse({ responseKey, keyId: 'c'.repeat(64), group: 'changed', pricing: { ...tariff, outputPerMillion: 100 } });
  await Promise.all([second, third].map((store, i) => store.record({ requestId: 'two-' + i, keyId, responseKey, usage: { outputTokens: 2 } })));
  assert.equal((await second.snapshot()).billing.total.USD, 1e-9);
  f.tomorrow();
  await second.record({ requestId: 'three', keyId, responseKey, usage: { outputTokens: 3 } });
  await third.record({ requestId: 'stale', keyId, responseKey, usage: { outputTokens: 1 } });
  const snapshot = await second.snapshot();
  assert.equal(snapshot.total.outputTokens, 3); assert.equal(snapshot.total.totalTokens, 3); assert.equal(snapshot.total.requests, 1);
  assert.equal(snapshot.billing.total.USD, 2e-9); assert.equal(snapshot.today.totalTokens, 0);
  assert.equal((await second.snapshot({ keyId: 'c'.repeat(64) })).total.totalTokens, 0);
  const groups = await second.groupsSnapshot({ groups: ['original', 'changed'] });
  assert.equal(groups.groups.original.total.totalTokens, 3); assert.equal(groups.groups.changed.total.totalTokens, 0);
});

test('partial components merge without duplicate derived totals or invented observations', async t => {
  const f = await fixture(t), store = f.open();
  await store.bindResponse({ responseKey, keyId, pricing: tariff });
  for (const [i, usage] of [{ inputTokens: 10 }, { outputTokens: 2 }, { outputTokens: 2 }, { totalTokens: 12 }, { outputTokens: 3 }].entries()) {
    await store.record({ requestId: String(i), keyId, responseKey, usage });
  }
  const snapshot = await store.snapshot();
  assert.equal(snapshot.total.totalTokens, 13); assert.equal(snapshot.total.inputTokens, 10); assert.equal(snapshot.total.outputTokens, 3); assert.equal(snapshot.total.requests, 1);
  assert.deepEqual(snapshot.total.observed, { inputTokens: 1, outputTokens: 1, totalTokens: 1, cachedTokens: 0 });
  assert.equal(snapshot.billing.total.USD, 2e-9);
});

test('a lifecycle read without a creation tariff never reprices or duplicates legacy usage', async t => {
  const f = await fixture(t), store = f.open();
  assert.deepEqual(await store.record({ requestId: 'legacy-get', keyId, responseKey, usage: { inputTokens: 20 }, pricing: tariff }), { recorded: false });
  assert.equal((await store.snapshot()).total.requests, 0);
});

test('pending admission survives reopening and cannot be bypassed by an extra replay argument', async t => {
  const f = await fixture(t), first = f.open(), replayKey = 'd'.repeat(64);
  await first.bindResponse({ responseKey, keyId, pricing: tariff, background: true });
  await assert.rejects(first.check(keyId, { totalTokens: 10 }), { type: 'response_settlement_pending' });
  await assert.rejects(first.check(keyId, { totalTokens: 10 }, {}, undefined, replayKey), { type: 'response_settlement_pending' });
  await first.close();
  const second = f.open();
  await assert.rejects(second.check(keyId, { totalTokens: 10 }, {}, undefined, replayKey), { type: 'response_settlement_pending' });
  await assert.rejects(second.check(keyId, { totalTokens: 10 }, {}, undefined, 'e'.repeat(64)), { type: 'response_settlement_pending' });
  f.tomorrow();
  await assert.rejects(second.check(keyId, { totalTokens: 10 }, {}, undefined, replayKey), { type: 'response_settlement_pending' });
  await second.completeResponse({ responseKey, status: 'cancelled' });
  await second.check(keyId, { totalTokens: 10 });
});

test('version-2 migration preserves history and backup restore preserves lifecycle deduplication', async t => {
  const f = await fixture(t), old = f.open();
  await old.record({ requestId: 'old-request', keyId, usage: { outputTokens: 2 }, pricing: tariff });
  await old.close();
  const db = new DatabaseSync(join(f.directory, 'usage.sqlite'));
  db.exec('DROP TABLE response_usage; PRAGMA user_version=2'); db.close();
  const current = f.open();
  assert.equal((await current.snapshot()).total.outputTokens, 2);
  await current.bindResponse({ responseKey, keyId, group: 'g', pricing: tariff });
  await current.record({ requestId: 'new-response', keyId, responseKey, usage: { outputTokens: 3 } });
  const backup = await current.createBackup();
  const restoredDirectory = join(f.directory, 'restored'); await mkdir(restoredDirectory, { mode: 0o700 });
  await copyFile(join(f.directory, 'backups', backup.name), join(restoredDirectory, 'usage.sqlite'));
  const restored = createTokenUsageStore({ directory: restoredDirectory });
  try {
    assert.deepEqual(await restored.record({ requestId: 'duplicate-after-restore', keyId, responseKey, usage: { outputTokens: 3 } }), { recorded: false });
    const snapshot = await restored.snapshot(); assert.equal(snapshot.total.outputTokens, 5); assert.equal(snapshot.total.requests, 2); assert.equal(snapshot.billing.total.USD, 3e-9);
    assert.deepEqual(await restored.record({ requestId: 'old-request', keyId, usage: { outputTokens: 2 }, pricing: tariff }), { recorded: false });
  } finally { await restored.close(); }
});
