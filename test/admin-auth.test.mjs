import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, chmod, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminAuth } from '../src/admin-auth.mjs';

test('admin password is stored as a salted scrypt hash only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mr-auth-'));
  const path = join(dir, 'admin-auth.private.json');
  const auth = new AdminAuth(path);
  const password = 'correct horse battery staple 42';
  await auth.setPassword(password);
  const text = await readFile(path, 'utf8');
  assert.equal(text.includes(password), false, 'plaintext password must never be written');
  const record = JSON.parse(text);
  assert.equal(record.algorithm, 'scrypt');
  assert.equal(record.version, 1);
  assert.ok(record.salt && record.hash);
  assert.equal(Buffer.from(record.salt, 'base64').length >= 16, true);
  assert.equal(Buffer.from(record.hash, 'base64').length >= 32, true);
  assert.equal((await stat(path)).mode & 0o077, 0, 'auth file must be 0600');
  assert.equal(await auth.verify(password), true);
  assert.equal(await auth.verify('wrong password'), false);
  const first = record;
  await auth.setPassword(password);
  const second = JSON.parse(await readFile(path, 'utf8'));
  assert.notEqual(first.salt, second.salt, 'each hash must use a fresh random salt');
  assert.notEqual(first.hash, second.hash, 'same password with a new salt must produce a different hash');
  await auth.remove();
  assert.deepEqual(await auth.status(), { configured: false });
});

test('admin password policy and file mode are enforced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mr-auth-policy-'));
  const path = join(dir, 'admin-auth.private.json');
  const auth = new AdminAuth(path);
  await assert.rejects(() => auth.setPassword('short'), /at least/i);
  await auth.setPassword('valid-password-123');
  await chmod(path, 0o644);
  await assert.rejects(() => auth.status(), /0600/);
});

test('password mutations bound cross-process lock waits and recover after the lock holder exits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mr-auth-locked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'password.json');
  const auth = new AdminAuth(path);
  const prior = await auth.setPassword('synthetic-lock-password');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { AdminAuth } from './src/admin-auth.mjs';
    await new AdminAuth(process.argv[1]).withWriteLock(async () => {
      process.send('locked');
      setInterval(() => {}, 60000);
      await new Promise(() => {});
    });
  `, path], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    assert.deepEqual((await once(child, 'message'))[0], 'locked');
    await assert.rejects(() => auth.remove(), { code: 'EBUSY' });
    assert.equal((await auth.status()).fingerprint, prior.fingerprint);
  } finally { child.kill('SIGKILL'); await exited; }
  await auth.setPassword('synthetic-after-exit', { expectedFingerprint: prior.fingerprint });
  assert.equal(await auth.verify('synthetic-after-exit'), true);
});
