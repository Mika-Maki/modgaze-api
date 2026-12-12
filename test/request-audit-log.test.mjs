import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { createRequestAuditLog } from '../src/request-audit-log.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'modgaze-request-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, dir: join(root, 'request-audit') };
}

test('request audit rotates bounded private slots and reports queue and oversized drops', async t => {
  const { dir } = await fixture(t);
  const log = await createRequestAuditLog(dir, { files: 2, maxBytes: 240, maxPending: 2 });
  t.after(() => log.close());
  for (let i = 0; i < 10; i++) log.record({ i });
  await log.flush();
  assert.match(await readFile(join(dir, 'request-audit.0.jsonl'), 'utf8'), /"event":"request_audit_dropped"[^\n]*"count":8/);
  for (let i = 0; i < 10; i++) {
    log.record({ i, text: '界'.repeat(30) });
    await log.flush();
  }
  log.record({ text: 'z'.repeat(500) });
  await log.close();
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const files = await readdir(dir);
  assert.deepEqual(files.sort(), ['request-audit.0.jsonl', 'request-audit.1.jsonl']);
  const records = [];
  for (const file of files) {
    const path = join(dir, file);
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o600);
    assert.ok(info.size <= 240);
    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    records.push(...lines.map(line => JSON.parse(line)));
  }
  assert.ok(records.some(row => row.i === 9));
  assert.ok(records.some(row => row.event === 'request_audit_dropped' && row.count === 1));
  assert.ok(records.every(row => row.i !== 0));
});

test('restart expires a slot based on its first write while preserving unrelated files', async t => {
  const { dir } = await fixture(t);
  await mkdir(dir);
  const now = Date.now();
  const expired = join(dir, 'request-audit.0.jsonl'), current = join(dir, 'request-audit.1.jsonl');
  const unrelated = join(dir, 'historical.jsonl');
  const recentLine = JSON.stringify({ loggedAt: now, event: 'audit' }) + '\n';
  await writeFile(expired, JSON.stringify({ loggedAt: now - 8 * 86400000, event: 'audit' }) + '\n' + recentLine);
  await writeFile(current, recentLine);
  await writeFile(unrelated, 'keep');
  const log = await createRequestAuditLog(dir);
  await log.close();
  assert.equal(await readFile(expired, 'utf8'), '');
  assert.equal(await readFile(current, 'utf8'), recentLine);
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

test('an idle service clears expired slots without receiving more records', async t => {
  const { dir } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const log = await createRequestAuditLog(dir, { maxAgeMs: 200 });
  t.after(() => log.close());
  log.record({ event: 'audit' });
  await log.flush();
  const slot = join(dir, 'request-audit.0.jsonl');
  assert.match(await readFile(slot, 'utf8'), /"event":"audit"/);
  t.mock.timers.tick(201);
  const deadline = performance.now() + 4000;
  while ((await stat(slot)).size && performance.now() < deadline) await setImmediate();
  assert.equal((await stat(slot)).size, 0);
});

for (const makeLink of [symlink, link]) {
  test('request audit refuses ' + makeLink.name + ' and preserves previous slots', async t => {
    const { dir, root } = await fixture(t);
    await mkdir(dir);
    const existing = join(dir, 'request-audit.0.jsonl');
    const target = join(root, 'keep');
    await writeFile(existing, 'original');
    await writeFile(target, 'private', { mode: 0o644 });
    const originalMode = (await stat(target)).mode;
    await makeLink(target, join(dir, 'request-audit.1.jsonl'));
    await assert.rejects(createRequestAuditLog(dir));
    assert.equal(await readFile(existing, 'utf8'), 'original');
    assert.equal(await readFile(target, 'utf8'), 'private');
    assert.equal((await stat(target)).mode, originalMode);
  });
}

test('request audit write failures warn without body content and propagate on close', async t => {
  const { root, dir } = await fixture(t);
  const file = await open(join(root, 'probe'), 'w');
  const prototype = Object.getPrototypeOf(file);
  await file.close();
  const log = await createRequestAuditLog(dir);
  const error = Object.assign(new Error('synthetic-prompt-in-error'), { code: 'ENOSPC' });
  const warning = t.mock.method(console, 'error', () => {});
  t.mock.method(prototype, 'writeFile', async () => { throw error; });
  log.record({ systemPrompt: 'synthetic-prompt-in-body' });
  await assert.rejects(log.flush(), { code: 'ENOSPC' });
  await assert.rejects(log.close(), { code: 'ENOSPC' });
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [[JSON.stringify({ event: 'request_audit_log_error' })]]);
});
