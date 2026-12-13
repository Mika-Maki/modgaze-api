import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { link, symlink, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLogStore, LOG_POLICY, DAY } from '../src/log-store.mjs';
import { secretRedactor } from '../src/secrets.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'modgaze-log-'));
  const directory = join(root, 'logs');
  const stores = [];
  let time = Date.now();
  t.after(async () => {
    await Promise.allSettled(stores.map(store => store.close()));
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, directory, file: join(directory, 'logs.sqlite'), now: () => time,
    advance(delta) { time += delta; },
    async open(options = {}) {
      const store = await openLogStore({ directory, now: () => time, ...options });
      stores.push(store);
      return store;
    },
  };
}

test('7 and 90 day boundaries apply to every kind, across restart and without reads', async t => {
  const f = await fixture(t);
  const store = await f.open();
  const records = ['request', 'admin', 'security', 'reconciliation'].map(kind => ({
    kind, requestId: 'original', time: f.now(), model: 'alpha', attempts: [{ requestId: 'Prov-01' }],
  }));
  for (const row of records) await store.record(row);
  f.advance(7 * DAY - 1);
  assert.deepEqual(await store.maintain(), { expired: 0, compressed: 0 });
  assert.deepEqual(LOG_POLICY, { rawDays: 7, retentionDays: 90, zstdLevel: 8 });
  await store.record({ kind: 'request', time: f.now(), requestId: 'newer' });
  f.advance(1);
  assert.deepEqual(await store.maintain(), { expired: 0, compressed: 4 });
  await store.close();
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  const db = new DatabaseSync(f.file, { readOnly: true });
  const rows = db.prepare('SELECT encoding,payload FROM logs ORDER BY seq').all();
  db.close();
  for (const [i, row] of rows.slice(0, 4).entries()) {
    assert.equal(row.encoding, 8);
    assert.deepEqual(JSON.parse(zstdDecompressSync(row.payload)), records[i]);
  }
  assert.equal(rows[4].encoding, 0);
  assert.equal(JSON.parse(Buffer.from(rows[4].payload)).requestId, 'newer');
  const reopened = await f.open();
  const options = { kind: 'all', q: 'Prov-01', exact: true, limit: 2 };
  const page = await reopened.query(options);
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every(item => item.archived));
  const next = await reopened.query({ ...options, cursor: page.next });
  assert.equal(next.next, null);
  assert.deepEqual([...page.items, ...next.items].map(row => row.seq), [4, 3, 2, 1]);
  f.advance(83 * DAY - 1);
  assert.equal((await reopened.query({ kind: 'all' })).items.length, 5);
  f.advance(1);
  assert.deepEqual(await reopened.maintain(), { expired: 4, compressed: 1 });
  assert.deepEqual((await reopened.query({ kind: 'all' })).items.map(row => row.requestId), ['newer']);
  await reopened.close();
  f.advance(7 * DAY);
  const empty = await f.open();
  assert.equal((await empty.query({ kind: 'all' })).items.length, 0);
  await empty.close();
  const check = new DatabaseSync(f.file, { readOnly: true });
  assert.equal(check.prepare('SELECT count(*) AS n FROM logs').get().n, 0);
  check.close();
});

test('migration imports known metadata once, ignores expired entries, preserves originals and skips truncated lines', async t => {
  const f = await fixture(t);
  const legacy = { runDir: f.root, redact: secretRedactor(['synthetic-key']) };
  const row = { event: 'audit', time: f.now() - 8 * DAY, requestId: 'historical', model: 'synthetic-key',
    systemPrompt: 'private-prompt', outputTokens: 0, status: 200 };
  await mkdir(join(f.root, 'request-audit'));
  await mkdir(join(f.root, 'admin-security'));
  const file = join(f.root, 'request-audit/request-audit.0.jsonl');
  const source = [row, row, { ...row, requestId: 'expired', time: f.now() - 90 * DAY }].map(r => JSON.stringify(r)).join('\n') + '\n{"broken"';
  await writeFile(file, source);
  await writeFile(join(f.root, 'admin-security/admin-security.1.jsonl'), JSON.stringify({
    event: 'admin_security', time: f.now(), request_id: 'access', status: 401, action: 'auth.login', cookie: 'private-cookie',
  }));
  const store = await f.open({ legacy });
  await store.close();
  assert.equal(await readFile(file, 'utf8'), source);
  const restarted = await f.open({ legacy });
  const { items, skipped } = await restarted.query({ kind: 'all' });
  assert.deepEqual(items.map(row => row.requestId), ['access', 'historical']);
  assert.equal(skipped, 1);
  assert.equal(items[1].usage.outputTokens, 0);
  assert.equal(items[1].archived, true);
  assert.doesNotMatch(JSON.stringify(items), /private-|synthetic-key/);
});

for (const makeLink of [symlink, link]) {
  test('log store rejects ' + makeLink.name + ' and preserves the target', async t => {
    const f = await fixture(t);
    await mkdir(f.directory);
    const target = join(f.root, 'keep');
    await writeFile(target, 'private', { mode: 0o644 });
    const mode = (await stat(target)).mode;
    await makeLink(target, f.file);
    await assert.rejects(f.open());
    assert.equal(await readFile(target, 'utf8'), 'private');
    assert.equal((await stat(target)).mode, mode);
  });
}

test('write failure is visible on the log page and on flush and does not expose a record in errors', async t => {
  const f = await fixture(t);
  const errors = [];
  const store = await f.open({ onError: (...args) => errors.push(args) });
  const row = { time: f.now(), kind: 'request', requestId: 'one', model: 'private-context' };
  await store.record(row);
  await store.record(row);
  const page = await store.query();
  assert.equal(page.failures, 1);
  assert.equal(page.items.length, 1);
  assert.deepEqual(errors, [[]]);
  await assert.rejects(store.flush(), /Log storage failed: append/);
  await assert.rejects(store.close(), /Log storage failed: append/);
});
