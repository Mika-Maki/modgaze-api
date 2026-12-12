import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAdmin } from '../src/admin.mjs';
import { AdminAuth } from '../src/admin-auth.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'amerge-admin-exposure-'));
  const configPath = join(directory, 'config.json');
  const authPath = join(directory, 'password.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(configPath, JSON.stringify({ groups: [{ id: 'test', apiKeys: ['test-key'], routes: { chat: { baseURL: 'http://127.0.0.1:1' } }, models: [{ id: 'model' }] }] }), { mode: 0o600 });
  const auth = new AdminAuth(authPath);
  const password = randomUUID();
  await auth.setPassword(password);
  const server = await createAdmin({ configPath, authPath, runDir: directory, adminPort: 0, publicOrigin: 'https://admin.example' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const login = (headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(base + '/api/auth/login', {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...headers },
    }, res => {
      res.resume();
      res.on('error', reject);
      res.on('end', () => resolve(res));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ password }));
  });
  return { server, base, auth, login };
}

test('transport checks reject direct remote HTTP and unconfirmed proxy schemes before verifying a password', async t => {
  const { server, login } = await fixture(t);
  const verify = t.mock.method(AdminAuth.prototype, 'verify', async () => false);
  let remotePeer = true;
  server.prependListener('request', req => {
    if (remotePeer) Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.1', configurable: true });
  });
  for (const headers of [{}, { 'x-forwarded-proto': 'https' }, { host: 'admin.example', 'x-forwarded-proto': 'https' }]) {
    const response = await login(headers);
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers['set-cookie'], undefined);
  }
  remotePeer = false;
  for (const headers of [{}, { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': 'https,http' }]) {
    const response = await login({ host: 'admin.example', ...headers });
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers['set-cookie'], undefined);
  }
  assert.equal(verify.mock.callCount(), 0);
});

test('a password reset invalidates a pending successful login using the previous password', async t => {
  const { auth, base, login } = await fixture(t);
  const verify = AdminAuth.prototype.verify;
  t.mock.method(AdminAuth.prototype, 'verify', async function (password) {
    const valid = await verify.call(this, password);
    assert.equal(valid, true);
    await auth.setPassword(randomUUID());
    // A second request observes the new fingerprint while login is pending.
    const status = await fetch(base + '/api/auth/status');
    assert.equal(status.status, 200);
    return valid;
  });
  const response = await login();
  assert.equal(response.statusCode, 401);
  assert.equal(response.headers['set-cookie'], undefined);
});
