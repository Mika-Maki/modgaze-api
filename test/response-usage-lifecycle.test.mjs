import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createRouter } from '../src/router.mjs';
import { createTokenUsageStore } from '../src/token-usage.mjs';
import { openLogStore } from '../src/log-store.mjs';
import { openResponseLedger } from '../src/response-ledger.mjs';

const key = 'mr-lifecycle-fixture', other = 'mr-lifecycle-other';
const digest = value => createHash('sha256').update(value).digest('hex');
const price = { currency: 'USD', inputPerMillion: 1, outputPerMillion: 1 };
const document = (usage, extra = {}) => ({ id: 'resp_lifecycle', object: 'response', status: 'completed', output: [], usage, ...extra });

async function fixture(t, { billingLimits = {}, tokenLimits = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'amerge-response-usage-'));
  const servers = new Set(); let store, scope, gateway, base, handler;
  const logs = await openLogStore({ directory: join(directory, 'logs') });
  const requests = [];
  const completed = new Set(), waiters = new Map();
  const finalized = requestId => completed.has(requestId) ? Promise.resolve() : new Promise(resolve => waiters.set(requestId, resolve));
  const listen = async server => { servers.add(server); await new Promise(r => server.listen(0, '127.0.0.1', r)); return 'http://127.0.0.1:' + server.address().port; };
  const close = async server => { server.closeAllConnections(); await new Promise(r => server.close(r)); servers.delete(server); };
  const baseURL = await listen(http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json'); await handler(req, res, requests.at(-1));
  }));
  const config = { groups: [{ id: 'g', groupUsageIdentity: 'gid:' + '1'.repeat(32), virtualApiKeys: [key, other], upstreamApiKey: 'fixture-upstream',
    virtualKeyMeta: { [digest(key).slice(0, 16)]: { billingLimits, tokenLimits } },
    routes: { responses: { baseURL }, chat: { baseURL } }, models: [{ id: 'm', pricing: { ...price } }] }] };
  const start = async () => {
    store = createTokenUsageStore({ directory: join(directory, 'tokens') });
    scope = await openResponseLedger({ directory: join(directory, 'ownership') });
    gateway = createRouter(config, { logStore: logs, tokenUsageStore: store, responseScope: scope, onRequest: ({ requestId }) => {
      completed.add(requestId); waiters.get(requestId)?.(); waiters.delete(requestId);
    } }); base = await listen(gateway);
  };
  await start();
  t.after(async () => { for (const server of [...servers].reverse()) await close(server); await store.close(); await scope.close(); await logs.close(); await rm(directory, { recursive: true, force: true }); });
  return { config, requests, logs, handler(fn) { handler = fn; }, reload() { gateway.reload(config); },
    async restart() { await close(gateway); await store.close(); await scope.close(); await start(); },
    async snapshot(options) { await store.drain(); return store.snapshot(options); },
    async request({ method = 'POST', path = '/v1/responses', body = { model: 'm', input: 'hello' }, apiKey = key, headers = {} } = {}) {
      const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
      try { return { status: response.status, text: await response.text() }; }
      finally { await finalized(response.headers.get('x-request-id')); await store.drain(); }
    },
  };
}

test('background usage settles once after restart at the admission tariff and enforces the next generation cap', async t => {
  const f = await fixture(t, { billingLimits: { USD: 0.001 } });
  f.handler((req, res, seen) => {
    if (req.method === 'POST') { assert.equal(seen.body.background, true); res.end(JSON.stringify(document(null, { status: 'queued' }))); }
    else res.end(JSON.stringify(document({ input_tokens: 1000, output_tokens: 1000 })));
  });
  assert.equal((await f.request({ body: { model: 'm', background: true, input: 'hello' } })).status, 200);
  assert.equal((await f.snapshot()).total.requests, 0);
  const pending = await f.request({ body: { model: 'm', background: true, input: 'another' } });
  assert.equal(pending.status, 429); assert.match(pending.text, /response_settlement_pending/);
  assert.equal(f.requests.length, 1);
  f.config.groups[0].models[0].pricing.outputPerMillion = 100;
  await f.restart();
  const stillPending = await f.request(); assert.equal(stillPending.status, 429); assert.match(stillPending.text, /response_settlement_pending/);
  const before = f.requests.length;
  assert.equal((await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle', apiKey: other })).status, 404);
  assert.equal(f.requests.length, before);
  const reads = await Promise.all(Array.from({ length: 5 }, () => f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' })));
  assert.ok(reads.every(r => r.status === 200));
  let snapshot = await f.snapshot();
  assert.equal(snapshot.total.totalTokens, 2000); assert.equal(snapshot.total.requests, 1); assert.equal(snapshot.billing.total.USD, 0.002);
  const calls = (await f.logs.query({ q: 'resp_lifecycle', exact: true })).items;
  assert.equal(calls.filter(row => row.billing.state === 'duplicate').length, 4);
  assert.equal(calls.filter(row => row.billing.state === 'pending').length, 1);
  assert.equal(calls.reduce((sum, row) => sum + (row.billing.chargeNanos ?? 0), 0), 2000000);
  const denied = await f.request(); assert.equal(denied.status, 429); assert.match(denied.text, /billing_quota_exceeded/);
  await f.restart();
  assert.equal((await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' })).status, 200);
  snapshot = await f.snapshot(); assert.equal(snapshot.total.totalTokens, 2000); assert.equal(snapshot.billing.total.USD, 0.002);
});

test('foreground POST, repeated GET and cancel share one settlement even after token exhaustion', async t => {
  const f = await fixture(t, { tokenLimits: { totalTokens: 12 } });
  f.handler((req, res) => res.end(JSON.stringify(document({ input_tokens: 10, output_tokens: 2 }))));
  assert.equal((await f.request()).status, 200);
  for (const [method, path] of [['GET', '/v1/responses/resp_lifecycle'], ['GET', '/v1/responses/resp_lifecycle'], ['POST', '/v1/responses/resp_lifecycle/cancel']]) {
    assert.equal((await f.request({ method, path, body: {} })).status, 200);
  }
  const snapshot = await f.snapshot(); assert.equal(snapshot.total.totalTokens, 12); assert.equal(snapshot.total.requests, 1); assert.equal(snapshot.billing.total.USD, 0.000012);
  assert.equal((await f.request()).status, 429);
});

for (const status of ['cancelled', 'failed']) test('background ' + status + ' closes pending admission without inventing usage', async t => {
  const f = await fixture(t, { tokenLimits: { totalTokens: 100 } });
  f.handler((req, res) => res.end(JSON.stringify(document(null, { status: req.url.endsWith('/cancel') || req.method === 'GET' ? status : 'queued' }))));
  assert.equal((await f.request({ body: { model: 'm', background: true, input: 'hello' } })).status, 200);
  assert.match((await f.request()).text, /response_settlement_pending/);
  const terminal = status === 'cancelled' ? { path: '/v1/responses/resp_lifecycle/cancel', body: {} } : { method: 'GET', path: '/v1/responses/resp_lifecycle' };
  assert.equal((await f.request(terminal)).status, 200);
  assert.equal((await f.request()).status, 200);
  assert.equal((await f.snapshot()).total.totalTokens, 0);
});

test('background completed without terminal usage keeps an explicit recoverable settlement gate', async t => {
  const f = await fixture(t, { billingLimits: { USD: 1 } });
  let reportUsage = false;
  f.handler((req, res) => res.end(JSON.stringify(document(reportUsage ? { input_tokens: 2, output_tokens: 1 } : null, { status: req.method === 'GET' ? 'completed' : 'queued' }))));
  await f.request({ body: { model: 'm', background: true, input: 'hello' } });
  await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' });
  assert.match((await f.request()).text, /response_settlement_pending/);
  reportUsage = true;
  await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' });
  assert.equal((await f.request()).status, 200);
});

test('a lost background reply retains its gate even with the same idempotency key', async t => {
  const f = await fixture(t, { billingLimits: { USD: 1 } });
  let lost = false;
  f.handler((req, res) => {
    if (req.method === 'GET') { res.end(JSON.stringify(document({ input_tokens: 2, output_tokens: 1 }))); return; }
    if (!lost) {
      lost = true; res.setHeader('content-type', 'text/event-stream');
      res.write('event: response.created\ndata: ' + JSON.stringify({ type: 'response.created', response: document(null, { status: 'queued' }) }) + '\n\n');
      setTimeout(() => res.destroy(), 30);
    } else res.end(JSON.stringify(document(null, { status: 'queued' })));
  });
  const retry = { body: { model: 'm', background: true, stream: true, input: 'hello' }, headers: { 'idempotency-key': 'recover-fixture' } };
  await assert.rejects(f.request(retry));
  assert.equal((await f.request()).status, 429);
  await f.restart();
  assert.equal((await f.request({ ...retry, headers: { 'idempotency-key': 'new-operation' } })).status, 429);
  assert.equal((await f.request({ ...retry, path: '/v1/chat/completions' })).status, 429);
  const replay = await f.request(retry); assert.equal(replay.status, 429); assert.match(replay.text, /administrator/);
  assert.equal(f.requests.length, 1);
  f.config.groups[0].routes.responses.upstreamApiKey = 'different-fixture-account'; f.reload();
  assert.equal((await f.request(retry)).status, 429); assert.equal(f.requests.length, 1);
  delete f.config.groups[0].routes.responses.upstreamApiKey; f.reload();
  assert.equal((await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' })).status, 200);
  assert.equal((await f.snapshot()).total.totalTokens, 3);
});

test('an upstream ignoring Idempotency-Key cannot bypass pending or an exhausted monetary quota', async t => {
  const f = await fixture(t, { billingLimits: { USD: 0.000003 } });
  let generations = 0;
  f.handler((req, res) => {
    // Deliberately ignore the header: every POST would create another task.
    if (req.method === 'POST') {
      generations++;
      res.end(JSON.stringify(document(null, { id: 'resp_ignored_' + generations, status: 'queued' })));
    } else res.end(JSON.stringify(document({ input_tokens: 2, output_tokens: 1 }, { id: 'resp_ignored_1' })));
  });
  const request = { body: { model: 'm', background: true, input: 'hello' }, headers: { 'idempotency-key': 'ignored-by-upstream' } };
  assert.equal((await f.request(request)).status, 200);
  for (let i = 0; i < 3; i++) {
    const denied = await f.request(request); assert.equal(denied.status, 429); assert.match(denied.text, /response_settlement_pending/);
  }
  assert.equal(generations, 1);
  await f.request({ method: 'GET', path: '/v1/responses/resp_ignored_1' });
  const exhausted = await f.request(request); assert.equal(exhausted.status, 429); assert.match(exhausted.text, /billing_quota_exceeded/);
  assert.equal(generations, 1);
});

test('partial SSE usage is extended, not replayed, and cached-input price correction is cumulative', async t => {
  const f = await fixture(t);
  f.config.groups[0].models[0].pricing.cachedInputPerMillion = 0;
  f.reload();
  f.handler((req, res) => {
    if (req.method === 'POST') {
      res.setHeader('content-type', 'text/event-stream');
      res.end('event: response.created\ndata: ' + JSON.stringify({ type: 'response.created', response: document({ input_tokens: 10, output_tokens: 0 }, { status: 'in_progress' }) }) + '\n\n');
    } else res.end(JSON.stringify(document({ input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 8 } })));
  });
  assert.equal((await f.request({ body: { model: 'm', stream: true, input: 'hi' } })).status, 200);
  assert.equal((await f.snapshot()).billing.total.USD, 0.00001);
  const originalId = digest(key), replacementId = digest('replacement-usage-identity');
  f.config.groups[0].virtualKeyMeta[originalId.slice(0, 16)].tokenUsageId = replacementId;
  f.config.groups[0].groupUsageIdentity = 'gid:' + '2'.repeat(32);
  f.config.groups[0].models[0].pricing.inputPerMillion = 100;
  f.reload();
  assert.equal((await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' })).status, 200);
  const snapshot = await f.snapshot(); assert.equal(snapshot.total.totalTokens, 12); assert.equal(snapshot.total.cachedTokens, 8); assert.equal(snapshot.total.requests, 1); assert.equal(snapshot.billing.total.USD, 0.000004);
  assert.equal((await f.snapshot({ keyId: originalId })).total.totalTokens, 12);
  assert.equal((await f.snapshot({ keyId: replacementId })).total.totalTokens, 0);
  const { items } = await f.logs.query({ q: 'resp_lifecycle', exact: true });
  assert.deepEqual(items.map(row => row.billing.chargeNanos), [-6000, 10000]);
  assert.equal(items[0].billing.pricing.inputPerMillion, 1);
  assert.equal(items[0].billing.cumulativeNanos, 4000);
  assert.equal(items[0].billing.tokens.inputTokens, 0);
  assert.equal(items[0].billing.tokens.outputTokens, 2);
});

test('an interrupted SSE settles observed usage and a later GET adds only the missing tokens', async t => {
  const f = await fixture(t);
  f.handler((req, res) => {
    if (req.method === 'POST') {
      res.setHeader('content-type', 'text/event-stream');
      res.write('event: response.created\ndata: ' + JSON.stringify({ type: 'response.created', response: document({ input_tokens: 20, output_tokens: 0 }, { status: 'in_progress' }) }) + '\n\n');
      setTimeout(() => res.destroy(), 30);
    } else res.end(JSON.stringify(document({ input_tokens: 20, output_tokens: 5 })));
  });
  await assert.rejects(f.request({ body: { model: 'm', stream: true, input: 'hi' } }));
  assert.equal((await f.snapshot()).total.totalTokens, 20);
  await f.restart();
  assert.equal((await f.request({ method: 'GET', path: '/v1/responses/resp_lifecycle' })).status, 200);
  const snapshot = await f.snapshot(); assert.equal(snapshot.total.totalTokens, 25); assert.equal(snapshot.total.requests, 1); assert.equal(snapshot.billing.total.USD, 0.000025);
});

for (const [type, compressed] of [['json', false], ['json', true], ['sse', false], ['sse', true]]) {
  test('large ' + type + (compressed ? ' gzip' : '') + ' payload retains reported usage and enforces quotas', async t => {
    const f = await fixture(t, { tokenLimits: { totalTokens: 12 } });
    const payload = document({ input_tokens: 10, output_tokens: 2 }, { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(1100000) }] }] });
    const text = type === 'json' ? JSON.stringify(payload) : 'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: payload }) + '\n\n';
    f.handler((req, res) => { res.setHeader('content-type', type === 'json' ? 'application/json' : 'text/event-stream'); if (compressed) res.setHeader('content-encoding', 'gzip'); res.end(compressed ? gzipSync(text) : text); });
    const response = await f.request(); assert.equal(response.status, 200); assert.equal(response.text, text);
    const snapshot = await f.snapshot(); assert.equal(snapshot.total.totalTokens, 12); assert.equal(snapshot.total.requests, 1); assert.equal(snapshot.billing.total.USD, 0.000012);
    assert.equal((await f.request()).status, 429);
  });
}
