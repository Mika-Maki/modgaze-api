import http from 'node:http';
import https from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTLSListener } from '../src/tls.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/router.mjs';

test('anonymous and authenticated requests share ingress budgets across reloads', async t => {
  const config = { ingressLimits: { perIpRpm: 1 }, groups: [{ id: 'a', virtualApiKeys: ['synthetic-key'], upstreamApiKey: 'upstream-key', routes: { chat: { baseURL: 'http://127.0.0.1:1/v1' } }, models: [{ id: 'm' }] }] };
  const router = createRouter(config);
  await new Promise(resolve => router.listen(0, '127.0.0.1', resolve));
  t.after(() => { router.closeAllConnections(); return new Promise(resolve => router.close(resolve)); });
  const url = 'http://127.0.0.1:' + router.address().port;
  const request = (ip, auth = false) => fetch(url + '/v1/models', { headers: {
    'cf-connecting-ip': ip, 'x-forwarded-for': ip, ...(auth && { authorization: 'Bearer synthetic-key' }),
  } });
  assert.equal((await request('192.0.2.1')).status, 401);
  assert.throws(() => router.reload({ ...config, ingressLimits: { rpm: -1 } }));
  const denied = await request('192.0.2.2', true);
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get('retry-after')) > 0);
  assert.equal((await fetch(url + '/healthz')).status, 200);
  router.reload({ ...config, ingressTrustedProxy: { header: 'cf-connecting-ip', addresses: ['127.0.0.1'] } });
  assert.equal((await request('192.0.2.1', true)).status, 200);
  assert.equal((await request('192.0.2.1')).status, 429);
  assert.equal((await request('192.0.2.2', true)).status, 200);
  assert.equal((await request('malformed')).status, 429);
});

test('a stalled HTTP request occupies the shared HTTPS slot until disconnect', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ingress-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const ca = await readFile(cert);
  const router = createRouter({ ingressLimits: { maxConcurrent: 1 }, groups: [{
    id: 'a', virtualApiKeys: ['synthetic-key'], upstreamApiKey: 'upstream-key',
    routes: { chat: { baseURL: 'http://127.0.0.1:1/v1' } }, models: [{ id: 'm' }],
  }] });
  const secure = createTLSListener(router, { options: { cert: ca, key: await readFile(key) } });
  for (const server of [router, secure]) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  }
  const anonymous = () => new Promise((resolve, reject) => {
    https.get({ hostname: '127.0.0.1', port: secure.address().port, path: '/v1/models', ca }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  let closed;
  const received = new Promise(resolve => router.once('request', (req, res) => {
    closed = new Promise(done => res.once('close', done));
    req.once('data', resolve);
  }));
  const pending = http.request({ hostname: '127.0.0.1', port: router.address().port, path: '/v1/chat/completions',
    method: 'POST', headers: { authorization: 'Bearer synthetic-key', 'content-type': 'application/json' } });
  pending.on('error', () => {});
  t.after(() => pending.destroy());
  pending.write('{');
  await received;
  assert.equal(await anonymous(), 429);
  pending.destroy();
  await closed;
  assert.equal(await anonymous(), 401);
});
