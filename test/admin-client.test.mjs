import test from 'node:test';
import assert from 'node:assert/strict';
import { adminClient, trustedProxyAddresses } from '../src/admin-client.mjs';

test('forwarded identity requires validated public transport and an explicit socket peer', () => {
  const req = { socket: { remoteAddress: '::ffff:127.0.0.1', encrypted: true }, headers: { 'cf-connecting-ip': '2001:db8::1' } };
  const trusted = trustedProxyAddresses({ header: 'cf-connecting-ip', addresses: ['127.0.0.1'] });
  assert.equal(adminClient(req, true, trusted).ip, '2001:db8::1');
  assert.equal(adminClient(req, false, trusted).source, 'socket');
  assert.equal(adminClient(req, true, trustedProxyAddresses()).source, 'socket');
  req.socket.remoteAddress = '192.0.2.1';
  assert.equal(adminClient(req, true, trusted).ip, '192.0.2.1');
});

import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin } from '../src/admin.mjs';
import { AdminAuth } from '../src/admin-auth.mjs';

const proxy = { header: 'cf-connecting-ip', addresses: ['127.0.0.1'] };
const password = 'client-test-password';

async function loginFixture(t, trustedProxy) {
  const dir = await mkdtemp(join(tmpdir(), 'admin-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json'), authPath = join(dir, 'auth.json');
  await writeFile(configPath, JSON.stringify({
    rateLimits: { admin: { loginRpm: 2 } },
    groups: [{ id: 'test', apiKeys: ['test'], routes: { responses: { baseURL: 'http://127.0.0.1:1' } }, models: [{ id: 'test' }] }]
  }), { mode: 0o600 });
  await new AdminAuth(authPath).setPassword(password);
  const admin = await createAdmin({ adminPort: 0, configPath, authPath, runDir: dir, publicOrigin: 'https://admin.example', trustedProxy });
  await new Promise(resolve => admin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => admin.close(resolve)));
  const port = admin.address().port;
  return (headers, value = password, direct = false) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/api/auth/login', method: 'POST', agent: false,
      headers: { ...(direct ? {} : { host: 'admin.example', 'x-forwarded-proto': 'https' }), 'content-type': 'application/json', ...headers }
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ password: value }));
  });
}

test('proxy login budgets canonicalize IPv6 and isolate distinct visitors and direct recovery', async t => {
  const login = await loginFixture(t, proxy);
  const a = { 'cf-connecting-ip': '2001:db8::a' };
  assert.equal(await login(a, 'wrong'), 401);
  assert.equal(await login(a, 'wrong'), 401);
  assert.equal(await login({ 'cf-connecting-ip': '2001:db8::b' }), 200);
  assert.equal(await login({ 'cf-connecting-ip': '2001:0db8:0:0:0:0:0:a', 'x-forwarded-for': '192.0.2.2' }), 429);
  assert.equal(await login({}, password, true), 200);
});

for (const [name, config, first, second] of [
  ['missing and duplicate CF headers', proxy, {}, { 'cf-connecting-ip': ['192.0.2.1', '192.0.2.2'] }],
  ['unconfigured proxy', undefined, { 'cf-connecting-ip': '192.0.2.1' }, { 'cf-connecting-ip': '192.0.2.2' }],
  ['untrusted peer', { ...proxy, addresses: ['192.0.2.1'] }, { 'cf-connecting-ip': '192.0.2.1' }, { 'cf-connecting-ip': '192.0.2.2' }]
]) {
  test(name + ' shares socket budget across public and direct requests', async t => {
    const login = await loginFixture(t, config);
    assert.equal(await login(first, 'wrong'), 401);
    assert.equal(await login(second, 'wrong'), 401);
    assert.equal(await login({}, password, true), 429);
  });
}

test('proxy config rejects unknown fields and invalid shapes', () => {
  for (const config of [null, [], 'proxy', { ...proxy, extra: true }, { ...proxy, addresses: [] }, { ...proxy, header: 'x-forwarded-for' }]) {
    assert.throws(() => trustedProxyAddresses(config), /Invalid adminTrustedProxy/);
  }
});
