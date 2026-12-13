import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { openLogStore, DAY } from '../src/log-store.mjs';
import { createTokenUsageStore } from '../src/token-usage.mjs';
import { gzipSync } from 'node:zlib';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createRouter } from '../src/router.mjs';
import { createAdmin } from '../src/admin.mjs';

const CLIENT_KEY = 'synthetic-audit-client-key-2026';
const UPSTREAM_KEY = 'synthetic-audit-upstream-key-2026';
const MODEL = 'audit-model';
const IP = '198.51.100.23';
const fingerprint = createHash('sha256').update(CLIENT_KEY).digest('hex').slice(0, 16);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, audit) {
  const dir = await mkdtemp(join(tmpdir(), 'mr-audit-e2e-'));
  const servers = [], upstreamRequests = [];
  const logStore = await openLogStore({ directory: join(dir, 'run/logs') });
  const tokenUsageStore = createTokenUsageStore({ directory: join(dir, 'run/token-usage') });
  let handler = async (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }));
  };
  t.after(async () => {
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await Promise.all([logStore.close(), tokenUsageStore.close()]);
    await rm(dir, { recursive: true, force: true });
  });
  const upstream = http.createServer((request, response) => {
    (async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      upstreamRequests.push({ path: request.url, headers: request.headers, parsed: body ? JSON.parse(body) : null });
      await handler(request, response);
    })().catch(error => response.destroy(error));
  });
  servers.push(upstream);
  const upstreamUrl = await listen(upstream);
  const config = {
    host: '127.0.0.1', port: 0, upstreamTimeoutMs: 10000, requestTimeoutMs: 15000,
    groups: [{
      id: 'audit-group', virtualApiKeys: [CLIENT_KEY], upstreamApiKey: UPSTREAM_KEY,
      routes: Object.fromEntries(['chat', 'responses', 'messages'].map(protocol => [protocol, { baseURL: upstreamUrl + '/v1' }])),
      models: [{ id: MODEL, upstreamModel: 'actual-model', maxOutputTokens: null,
        pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.1, multiplier: 2 },
        defaults: {
        chat: { messages: [{ role: 'system', content: '默认系统提示 中文🙂' }] },
        responses: { instructions: 'Responses default instructions' },
        messages: { system: [{ type: 'text', text: 'Anthropic default system' }] },
      } }],
    }],
    ...(audit === undefined ? {} : { audit }),
  };
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const router = createRouter(config, { logStore, tokenUsageStore });
  servers.push(router);
  const api = await listen(router);
  const admin = await createAdmin({
    configPath, runDir: join(dir, 'run'), authPath: join(dir, 'auth.private.json'),
    projectRoot: fileURLToPath(new URL('../', import.meta.url)), adminPort: 0,
    logStore, tokenUsageStore, reload: next => router.reload(next),
  });
  servers.push(admin);
  const management = await listen(admin);
  const setup = await fetch(management + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'synthetic-audit-admin-password-2026' }),
  });
  assert.equal(setup.status, 200);
  const { csrfToken } = await setup.json();
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  async function manage(path, body) {
    const response = await fetch(management + path, {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: await response.json() };
  }
  function request(path = '/v1/chat/completions', { body = { model: MODEL }, headers = {}, localAddress = '127.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
      const outgoing = http.request(api + path, { method: 'POST', localAddress, agent: false, headers: {
        authorization: 'Bearer ' + CLIENT_KEY, 'content-type': 'application/json', 'cf-connecting-ip': IP, ...headers,
      } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
      });
      outgoing.on('error', reject);
      outgoing.end(JSON.stringify(body));
    });
  }
  const download = path => fetch(management + '/api/logs/export?' + path, { headers: { cookie } });
  const latest = async () => (await logStore.query()).items[0];
  return { config, configPath, router, api, management, manage, request, logStore, tokenUsageStore, download, latest,
    upstreamRequests, setHandler: next => { handler = next; } };
}

function assertNoRawSecrets(value) {
  const text = JSON.stringify(value);
  assert.equal(text.includes(CLIENT_KEY), false);
  assert.equal(text.includes(UPSTREAM_KEY), false);
}

test('logging only exposes authenticated journal endpoints and persists IP preferences safely', async t => {
  const f = await fixture(t, { enabled: true, fields: { systemPrompt: true } });
  for (const path of ['/api/logs', '/api/logs/export']) {
    const response = await fetch(f.management + path);
    assert.equal(response.status, 401);
    await response.text();
  }
  for (const path of ['/api/request-audit', '/api/audit', '/api/requests']) assert.equal((await f.manage(path)).status, 404);
  for (const path of ['?limit=101', '?kind=other', '?cursor=invalid', '?from=100&to=99', '?billing=unknown', '?q=a&q=b']) {
    assert.equal((await f.manage('/api/logs' + path)).status, 400);
  }
  const first = await f.manage('/api/settings', { logging: { ipSource: 'socket' } });
  assert.equal(first.status, 200);
  const second = await f.manage('/api/settings', { logging: { requestIp: false } });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json.settings.logging, { requestIp: false, ipSource: 'socket', trustedProxies: ['127.0.0.1', '::1'] });
  const before = await readFile(f.configPath, 'utf8');
  assert.equal((await stat(f.configPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(before).logging, second.json.settings.logging);
  assert.equal('audit' in JSON.parse(before), false);
  for (const logging of [null, [], { requestIp: 'yes' }, { systemPrompt: true }, { trustedProxies: ['127.0.0.0/8'] }, { ipSource: 'forwarded' }]) {
    const response = await f.manage('/api/settings', { logging });
    assert.equal(response.status, 400, JSON.stringify(response));
    assert.equal(await readFile(f.configPath, 'utf8'), before);
  }
  assert.equal((await f.request()).status, 200);
  assert.equal('requestIp' in await f.latest(), false);
  const { json } = await f.manage('/api/state');
  assert.ok(!('recentAudit' in json) && !('requestAudit' in json) && !('recent' in json.stats));
  assert.ok(!('audit' in json.settings) && !('accessLog' in json.settings));
});

test('trusted IP and independent platform, local, provider and response IDs remain searchable with the exact ledger charge', async t => {
  const f = await fixture(t);
  f.setHandler(async (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'anthropic-id', 'x-request-id': 'provider-id' });
    res.end(JSON.stringify({ id: 'chatcmpl-demo', model: 'returned-model', choices: [{ text: 'private-answer' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } }));
  });
  const response = await f.request('/v1/chat/completions', {
    headers: { 'x-aihub-request-id': 'Hub-493', 'x-request-id': 'client-01', 'request-id': 'another-01' },
    body: { model: MODEL, messages: [{ role: 'user', content: 'private-input' }] },
  });
  const id = response.headers['x-amerge-request-id'];
  assert.equal(response.headers['x-request-id'], 'provider-id');
  assert.ok(id && id !== 'provider-id');
  const row = await f.latest();
  assert.equal(row.requestId, id);
  assert.equal(row.attempts[0].sentRequestId, 'client-01');
  assert.equal(row.requestIp, IP);
  assert.equal(row.ipSource, 'cloudflare');
  assert.equal(row.model, MODEL);
  assert.equal(row.forwardedModel, 'actual-model');
  assert.equal(row.reportedModel, 'returned-model');
  assert.equal(row.billing.state, 'settled');
  assert.equal(row.billing.chargeNanos, 32800);
  assert.equal(row.billing.chargeNanos, (await f.tokenUsageStore.snapshot()).billing.total.USD * 1e9);
  for (const q of [id, 'Hub-493', 'client-01', 'another-01', 'provider-id', 'anthropic-id', 'chatcmpl-demo', IP, fingerprint]) {
    const page = await f.manage('/api/logs?exact=1&q=' + encodeURIComponent(q));
    assert.deepEqual(page.json.items.map(item => item.requestId), [id], q);
  }
  assert.deepEqual((await f.manage('/api/logs?exact=1&q=hub-493')).json.items, []);
  assert.equal((await f.manage('/api/logs?q=hub-49&status=200&protocol=chat&billing=settled')).json.items.length, 1);
  assert.equal((await f.request('/v1/chat/completions', { localAddress: '127.0.0.2', headers: { 'cf-connecting-ip': '203.0.113.99' } })).status, 200);
  assert.equal((await f.latest()).requestIp, '127.0.0.2');
  const all = (await f.manage('/api/logs')).json;
  assertNoRawSecrets(all);
  assert.doesNotMatch(JSON.stringify(all), /private-input|private-answer/);
});

test('JSON and fragmented gzip SSE record usage and key fingerprints while excluding prompts', { timeout: 20000 }, async t => {
  const f = await fixture(t, { enabled: true, fields: { systemPrompt: true, key: true } });
  const variants = [
    { path: '/v1/chat/completions', protocol: 'chat', prompt: '默认系统提示 中文🙂', json: { usage: { prompt_tokens: 21, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 3 } } }, events: [{ usage: { prompt_tokens: 21, completion_tokens: 2 } }, { usage: { completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 3 } } }], expected: { inputTokens: 21, outputTokens: 8, reasoningTokens: 3 } },
    { path: '/v1/responses', protocol: 'responses', prompt: 'Responses default instructions', json: { id: 'resp_audit', usage: { input_tokens: 22, output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 } } }, events: [{ type: 'response.created', response: { id: 'resp_stream_audit' } }, { type: 'response.completed', response: { usage: { input_tokens: 22, output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 } } } }], expected: { inputTokens: 22, outputTokens: 9, reasoningTokens: 4 } },
    { path: '/v1/messages', protocol: 'messages', prompt: 'Anthropic default system', json: { usage: { input_tokens: 23, output_tokens: 10 } }, events: [{ type: 'message_start', message: { usage: { input_tokens: 23, output_tokens: 0 } } }, { type: 'message_delta', usage: { output_tokens: 6 } }, { type: 'message_delta', usage: { output_tokens: 10 } }], expected: { inputTokens: 23, outputTokens: 10 } },
  ];
  for (const variant of variants) {
    for (const streaming of [false, true]) {
      const body = streaming
        ? ': 中文🙂\r\n' + variant.events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n'
        : JSON.stringify(variant.json);
      f.setHandler(async (request, response) => {
        response.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json', ...(streaming ? { 'content-encoding': 'gzip' } : {}) });
        if (!streaming) { response.end(body); return; }
        const compressed = gzipSync(Buffer.from(body));
        for (let index = 0; index < compressed.length; index += 3) {
          if (response.destroyed) return;
          response.write(compressed.subarray(index, index + 3));
          await nextTurn();
        }
        response.end();
      });
      const response = await f.request(variant.path, { body: { model: MODEL, ...(streaming ? { stream: true } : {}) } });
      assert.equal(response.status, 200);
      assert.equal(response.body, body);
      assert.equal(response.headers['content-encoding'], undefined);
      const entry = await f.latest();
      assert.equal(entry.protocol, variant.protocol);
      assert.ok(!JSON.stringify(entry).includes(variant.prompt));
      assert.equal('systemPrompt' in entry, false);
      assert.equal(entry.model, MODEL);
      assert.equal(entry.group, 'audit-group');
      assert.equal(entry.key, fingerprint);
      for (const field of ['inputTokens', 'outputTokens', 'reasoningTokens']) {
        if (Object.hasOwn(variant.expected, field)) assert.equal(entry.usage[field], variant.expected[field]);
        else assert.equal(field in entry.usage, false);
      }
      const upstream = f.upstreamRequests.at(-1);
      assert.equal(variant.protocol === 'messages' ? upstream.headers['x-api-key'] : upstream.headers.authorization, variant.protocol === 'messages' ? UPSTREAM_KEY : 'Bearer ' + UPSTREAM_KEY);
    }
  }
  f.setHandler(async (request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":31}'); });
  assert.equal((await f.request('/v1/messages/count_tokens')).status, 200);
  const entry = await f.latest();
  assert.equal(entry.usage.inputTokens, 31);
  assert.equal('outputTokens' in entry.usage, false);
  const snapshot = (await f.manage('/api/logs')).json;
  assert.equal(snapshot.items.length, 7);
  assertNoRawSecrets(snapshot);
});

test('disabling IP logging during a response keeps the pending entry private', async t => {
  const f = await fixture(t);
  const started = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.setHandler(async (request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"usage":{"prompt_tokens":100}}\n\n');
    started.resolve();
    await release.promise;
    response.end('data: {"usage":{"completion_tokens":20}}\n\n');
  });
  const pending = f.request('/v1/chat/completions', { body: { model: MODEL, stream: true } });
  await started.promise;
  assert.equal((await f.manage('/api/settings', { logging: { requestIp: false } })).status, 200);
  release.resolve();
  assert.equal((await pending).status, 200);
  const entry = await f.latest();
  assert.equal(entry.usage.totalTokens, 120);
  assert.equal('requestIp' in entry, false);
});

test('HTTP failures, upstream socket failure and client abort each record exactly once', { timeout: 20000 }, async t => {
  const f = await fixture(t, { enabled: true });
  f.setHandler(async (request, response) => {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('{"error":{"message":"synthetic failure"}}');
  });
  assert.equal((await f.request()).status, 500);
  assert.equal((await f.latest()).outcome, 'error');
  f.setHandler(async (request, response) => response.destroy());
  assert.equal((await f.request()).status, 502);
  assert.equal((await f.latest()).outcome, 'api_error');
  const upstreamClosed = deferred();
  f.setHandler(async (request, response) => {
    response.once('close', upstreamClosed.resolve);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"usage":{"prompt_tokens":9}}\n\n');
  });
  await new Promise((resolve, reject) => {
    const outgoing = http.request(f.api + '/v1/chat/completions', {
      method: 'POST', agent: false, headers: {
        authorization: 'Bearer ' + CLIENT_KEY, 'content-type': 'application/json', 'cf-connecting-ip': IP,
      },
    }, response => { response.destroy(); resolve(); });
    outgoing.on('error', error => { if (error.code === 'ECONNRESET') resolve(); else reject(error); });
    outgoing.end(JSON.stringify({ model: MODEL, stream: true }));
  });
  await upstreamClosed.promise;
  await nextTurn();
  const { items } = (await f.manage('/api/logs')).json;
  assert.equal(items[0].outcome, 'aborted');
  assert.equal(new Set(items.map(entry => entry.requestId)).size, 3);
  assert.deepEqual(items.map(entry => entry.status), [499, 502, 500]);
  assertNoRawSecrets(items);
});

test('exports paginate over raw and archived data, guard spreadsheet cells and log the operation', async t => {
  const f = await fixture(t);
  const time = Date.now();
  for (let i = 0; i < 104; i++) f.logStore.record({
    kind: 'request', time: time - (i < 50 ? 0 : 8 * DAY), requestId: 'batch-' + i, status: 201,
    model: '=MODEL("fixture")', outcome: 'success',
  });
  await f.logStore.flush();
  await f.logStore.maintain();
  const response = await f.download('format=jsonl&status=201');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const rows = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(new Set(rows.map(row => row.requestId)).size, 104);
  assert.equal(rows.filter(row => row.archived).length, 54);
  const csv = await f.download('format=csv&q=batch-5&exact=1');
  const text = await csv.text();
  assert.equal(text.trim().split('\n').length, 2);
  assert.match(text, /"'=MODEL\(""fixture""\)"/);
  assert.equal((await f.manage('/api/logs?kind=admin&q=logs.export')).json.items.length, 2);
  assert.equal((await f.download('format=raw')).status, 400);
});
