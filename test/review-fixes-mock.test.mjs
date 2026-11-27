import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../src/router.mjs';
import { createAdmin } from '../src/admin.mjs';
import { createTokenUsageStore } from '../src/token-usage.mjs';
import { openResponseLedger } from '../src/response-ledger.mjs';
import { atomicWriteConfig } from '../src/config.mjs';

// Whole-stack regression mocks for the parallel review fixes. All credentials
// are synthetic and every socket is bound to an ephemeral loopback port.
const CLIENT = 'mr-review-mock-client';
const keyHash = createHash('sha256').update(CLIENT).digest('hex');
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function stop(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
async function fixture(t, handler, configure = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'modgaze-review-mock-'));
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const call = { path: req.url, method: req.method, headers: req.headers, body: body ? JSON.parse(body) : null };
    calls.push(call);
    await handler(call, res, calls.length);
  });
  const baseURL = await listen(upstream);
  const raw = { host: '127.0.0.1', port: 0, groups: [{ id: 'review', virtualApiKeys: [CLIENT], upstreamApiKey: 'sk-review-mock-upstream',
    routes: { responses: { baseURL } }, models: [{ id: 'model', pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 1 } }],
  }] };
  configure(raw, baseURL);
  let store, scope, router, origin;
  const start = async () => {
    store = createTokenUsageStore({ directory: join(dir, 'usage') });
    scope = await openResponseLedger({ directory: join(dir, 'scope') });
    router = createRouter(raw, { tokenUsageStore: store, responseScope: scope });
    origin = await listen(router);
  };
  await start();
  const admins = [];
  t.after(async () => {
    for (const admin of admins) await stop(admin);
    await stop(router); await store.close(); await scope.close(); await stop(upstream);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, raw, calls, baseURL, admins, get router() { return router; },
    async restart() { await stop(router); await store.close(); await scope.close(); await start(); },
    async snapshot() { await store.drain(); return store.snapshot(); },
    async request(path, body, { method = body ? 'POST' : 'GET', headers = {} } = {}) {
      const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + CLIENT, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
      const text = await response.text(); await store.drain();
      return { status: response.status, text, json: text.startsWith('{') ? JSON.parse(text) : null };
    },
  };
}

test('review mock: background settlement uses its original price, deduplicates GET and survives restart', async t => {
  const f = await fixture(t, (call, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'resp_background', object: 'response', status: call.method === 'POST' ? 'queued' : 'completed', output: [], usage: call.method === 'POST' ? null : { input_tokens: 1000, output_tokens: 1000 } }));
  }, raw => { raw.groups[0].virtualKeyMeta = { [keyHash.slice(0, 16)]: { billingLimits: { USD: 0.001 } } }; });
  assert.equal((await f.request('/v1/responses', { model: 'model', background: true, input: 'mock' })).status, 200);
  assert.equal((await f.snapshot()).billing.total.USD, 0);
  f.raw.groups[0].models[0].pricing = { currency: 'USD', inputPerMillion: 50, outputPerMillion: 50 };
  await f.restart();
  const pending = await f.request('/v1/responses', { model: 'model', background: true, input: 'no polling yet' });
  assert.equal(pending.status, 429);
  assert.match(pending.text, /response_settlement_pending/);
  const reads = await Promise.all(Array.from({ length: 3 }, () => f.request('/v1/responses/resp_background')));
  assert.deepEqual(reads.map(read => read.status), [200, 200, 200]);
  let snapshot = await f.snapshot();
  assert.equal(snapshot.total.totalTokens, 2000);
  assert.equal(snapshot.billing.total.USD, 0.002);
  await f.restart();
  assert.equal((await f.request('/v1/responses/resp_background')).status, 200);
  snapshot = await f.snapshot();
  assert.equal(snapshot.total.totalTokens, 2000);
  assert.equal(snapshot.billing.total.USD, 0.002);
  assert.equal((await f.request('/v1/responses', { model: 'model', background: true, input: 'second' })).status, 429);
});

test('review mock: foreground response retrieval never charges the same usage again', async t => {
  const f = await fixture(t, (call, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'resp_foreground', object: 'response', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } }));
  });
  assert.equal((await f.request('/v1/responses', { model: 'model', input: 'mock' })).status, 200);
  for (let n = 0; n < 3; n++) assert.equal((await f.request('/v1/responses/resp_foreground')).status, 200);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.total.totalTokens, 12);
  assert.equal(snapshot.total.requests, 1);
  assert.equal(snapshot.billing.total.USD, 0.000012);
});

test('review mock: large JSON, gzip and oversized SSE events retain their usage accounting', async t => {
  let mode = 'json';
  const f = await fixture(t, (call, res, count) => {
    const value = { id: 'resp_large_' + count, object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(2 * 1024 * 1024) }] }], usage: { input_tokens: 10, output_tokens: 2 } };
    res.setHeader('content-type', mode === 'sse' ? 'text/event-stream' : 'application/json');
    if (mode === 'gzip') { res.setHeader('content-encoding', 'gzip'); res.end(gzipSync(JSON.stringify(value))); }
    else if (mode === 'sse') res.end('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: value }) + '\n\n');
    else res.end(JSON.stringify(value));
  });
  for (const type of ['json', 'gzip', 'sse']) {
    mode = type;
    const result = await f.request('/v1/responses', { model: 'model', input: 'mock', stream: type === 'sse' });
    assert.equal(result.status, 200);
    assert.ok(result.text.length > 2 * 1024 * 1024);
  }
  const snapshot = await f.snapshot();
  assert.equal(snapshot.total.totalTokens, 36);
  assert.equal(snapshot.total.requests, 3);
  assert.equal(snapshot.billing.total.USD, 0.000036);
});

test('review mock: concurrent idempotent retries stay in one account through pool reloads', async t => {
  const executions = new Map();
  const f = await fixture(t, (call, res) => {
    const identity = JSON.stringify([call.headers.authorization, call.headers['idempotency-key']]);
    if (!executions.has(identity)) executions.set(identity, executions.size + 1);
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ execution: executions.get(identity) }));
  }, (raw, baseURL) => {
    const group = raw.groups[0]; delete group.upstreamApiKey; delete group.routes;
    group.type = 'merged'; group.upstreams = [{ id: 'pool', protocol: 'chat', baseURL, apiKeys: ['sk-mock-account-a', 'sk-mock-account-b'] }];
  });
  const retry = () => f.request('/v1/chat/completions', { model: 'model', messages: [] }, { headers: { 'idempotency-key': 'mock-operation' } });
  const responses = await Promise.all(Array.from({ length: 4 }, retry));
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
  assert.equal(executions.size, 1);
  const selected = f.calls[0].headers.authorization.slice('Bearer '.length);
  f.raw.groups[0].upstreams[0].apiKeys.reverse();
  f.raw.groups[0].upstreams[0].apiKeys.push('sk-mock-account-c');
  f.router.reload(f.raw);
  assert.equal((await retry()).status, 200);
  assert.equal(executions.size, 1);
  f.raw.groups[0].upstreams[0].apiKeys = f.raw.groups[0].upstreams[0].apiKeys.filter(key => key !== selected);
  f.router.reload(f.raw);
  const before = f.calls.length;
  assert.equal((await retry()).status, 409);
  assert.equal(f.calls.length, before);
});

test('review mock: draft bindings, project context and config validation agree across admin endpoints', async t => {
  const f = await fixture(t, (call, res) => {
    const context = call.headers['openai-project'] === 'proj-b' && call.headers['openai-organization'] === 'org-b';
    res.statusCode = context ? 200 : 403; res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(call.path.endsWith('/models') ? { data: [{ id: 'model-b' }] } : { choices: [{ message: { role: 'assistant', content: 'mock' } }] }));
  });
  const configPath = join(f.dir, 'config.json'); await atomicWriteConfig(configPath, f.raw);
  const admin = await createAdmin({ configPath, runDir: join(f.dir, 'admin'), projectRoot: join(f.dir, 'project'), adminPort: 0, reload: next => f.router.reload(next) });
  f.admins.push(admin); const base = await listen(admin); let cookie = '', csrf = '';
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(base + path, { method, headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, body: await response.json() };
  }
  csrf = (await api('/api/auth/setup', { password: 'review-mock-password' })).body.csrfToken;
  let result = await api('/api/groups', { id: 'merged', type: 'merged',
    upstreams: [{ id: 'a', protocol: 'chat', baseURL: f.baseURL + '/a', apiKeys: ['sk-mock-a'] }, { id: 'b', protocol: 'chat', baseURL: f.baseURL + '/b', apiKeys: ['sk-mock-b'], project: 'proj-b', organization: 'org-b' }],
    models: [{ id: 'saved-model', upstreamIds: null }],
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.group.upstreams[1].project, 'proj-b');
  assert.equal(result.body.group.upstreams[1].organization, 'org-b');
  result = await api('/api/groups/merged/probe-protocols', { model: 'draft-model', upstreamIds: ['b'], protocols: ['chat'] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.protocols, ['chat']);
  assert.equal(f.calls.at(-1).path, '/b/v1/chat/completions');
  result = await api('/api/groups/merged/discover', { upstreamId: 'b' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(f.calls.at(-1).headers['openai-project'], 'proj-b');
  const before = f.calls.length;
  assert.equal((await api('/api/groups/merged/probe-protocols', { model: 'draft-model', upstreamIds: ['missing'], protocols: ['chat'] })).status, 400);
  assert.equal(f.calls.length, before);
  const bytes = await readFile(configPath, 'utf8');
  for (const invalid of [{ adminHost: 123 }, { adminHttps: { enabled: true } }]) {
    result = await api('/api/config/import', { config: { ...JSON.parse(bytes), ...invalid } });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(await readFile(configPath, 'utf8'), bytes);
  }
  result = await api('/api/config/import', { config: { ...JSON.parse(bytes), adminHost: '0.0.0.0' } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body.restartRequired.length > 0);
});
