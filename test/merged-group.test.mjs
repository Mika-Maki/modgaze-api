import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileConfig, createRouter, PROTOCOLS } from '../src/router.mjs';
import { atomicWriteConfig, validateConfig } from '../src/config.mjs';
import { createAdmin } from '../src/admin.mjs';
import { normalizeUpstreams, sanitizeGroup } from '../src/admin-store.mjs';
import { createMetrics } from '../src/metrics.mjs';

const CLIENT = 'mr-merged-client-test';
const KEYS = ['sk-pool-alpha-one', 'sk-pool-alpha-two', 'sk-pool-beta-one'];
function config(base = 'http://127.0.0.1:1') {
  return { host: '127.0.0.1', port: 0, groups: [{
    id: 'merged', type: 'merged', virtualApiKeys: [CLIENT],
    upstreams: [
      { id: 'alpha', protocol: 'chat', baseURL: base + '/alpha/v1', apiKeys: KEYS.slice(0, 2) },
      { id: 'beta', protocol: 'chat', baseURL: base + '/beta/v1', apiKeys: KEYS.slice(2) },
    ],
    models: [{ id: 'shared' }, { id: 'bound', upstreamModel: 'native-model', upstreamIds: ['beta'] }],
  }] };
}
async function listen(t, server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function request(base, path, body, method = body ? 'POST' : 'GET', key = CLIENT) {
  const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) };
}
async function fixture(t, configure = () => {}, handler) {
  const calls = [];
  const base = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const call = { path: req.url, method: req.method, headers: req.headers, body: text ? JSON.parse(text) : null };
    calls.push(call);
    res.setHeader('content-type', 'application/json');
    if (handler) return handler(req, res, call, calls.length);
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  }));
  const raw = config(base);
  configure(raw, base);
  const router = createRouter(raw);
  const origin = await listen(t, router);
  return { raw, router, origin, calls, base };
}

test('MergedGroup validates pool bindings and includes every pool secret in redaction', () => {
  const raw = config();
  const compiled = compileConfig(raw);
  for (const key of KEYS) assert.ok(compiled.secrets.includes(key));
  assert.deepEqual(raw.groups[0].upstreams[0].apiKeys, KEYS.slice(0, 2), 'compilation does not mutate input');
  const invalid = [
    g => { g.type = 'other'; },
    g => { g.type = 'standard'; },
    g => { g.upstreams = []; },
    g => { g.upstreams[1].id = 'alpha'; },
    g => { g.upstreams[0].protocol = 'other'; },
    g => { g.upstreams[0].baseURL = 'https://user:pass@example.test'; },
    g => { g.upstreams[0].apiKeys = []; },
    g => { g.upstreams[0].apiKeys = ['bad key']; },
    g => { g.upstreams[0].apiKeys = [KEYS[0], KEYS[0]]; },
    g => { g.upstreams[0].apiKeys = [CLIENT]; },
    g => { g.models[0].upstreamIds = ['missing']; },
    g => { g.upstreams[1].enabled = false; },
    g => { g.routes = { chat: { baseURL: 'https://example.test' } }; },
    g => { g.models[0].routes = { chat: { baseURL: 'https://example.test' } }; },
  ];
  for (const mutate of invalid) { const value = config(); mutate(value.groups[0]); assert.throws(() => compileConfig(value), undefined, mutate.toString()); }
});

test('pool secrets resolve environment references and retain by ID without being exposed', () => {
  const name = 'MODGAZE_MERGED_TEST_KEY';
  const before = process.env[name];
  process.env[name] = 'sk-env-pool-secret';
  try {
    const raw = config();
    raw.groups[0].upstreams[0].apiKeys = [{ env: name }, KEYS[1]];
    const validated = validateConfig(raw);
    const view = sanitizeGroup(raw.groups[0], validated.resolved.groups[0]);
    assert.equal(view.type, 'merged');
    assert.deepEqual(view.protocols, ['chat']);
    assert.equal(view.counts.upstreamKeys, 3);
    assert.equal(view.upstreams[0].apiKeys[0].env, name);
    for (const key of [...KEYS, process.env[name]]) assert.ok(!JSON.stringify(view).includes(key));
    const pool = normalizeUpstreams([{ id: 'alpha', apiKeys: [{ id: view.upstreams[0].apiKeys[0].id }, 'sk-added'] }], raw.groups[0].upstreams, validated.resolved.groups[0].upstreams);
    assert.deepEqual(pool[0].apiKeys, [{ env: name }, 'sk-added']);
    assert.deepEqual(normalizeUpstreams([{ id: 'alpha', name: 'renamed' }], pool)[0].apiKeys, pool[0].apiKeys);
    assert.throws(() => normalizeUpstreams([{ id: 'alpha', apiKeys: [{ id: 'stale' }] }], pool), /密钥已变化/);
    assert.deepEqual(validated.summary.protocols, ['chat']);
  } finally { if (before === undefined) delete process.env[name]; else process.env[name] = before; }
});

test('requests retain the first successful URL/key and obey per-model bindings', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) assert.equal((await request(f.origin, '/v1/chat/completions', { model: 'shared', messages: [] })).status, 200);
  assert.deepEqual(f.calls.map(c => c.headers.authorization), Array(6).fill('Bearer ' + KEYS[0]));
  assert.deepEqual(f.calls.map(c => c.path), Array(6).fill('/alpha/v1/chat/completions'));
  assert.equal((await request(f.origin, '/v1/chat/completions', { model: 'bound', messages: [] })).status, 200);
  assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + KEYS[2]);
  assert.equal(f.calls.at(-1).body.model, 'native-model');
  assert.equal((await request(f.origin, '/v1/chat/completions', { model: 'unknown', messages: [] })).status, 404);
  assert.equal((await request(f.origin, '/v1/messages', { model: 'shared', messages: [] })).status, 400);
  const listing = await request(f.origin, '/v1/models');
  assert.deepEqual(listing.json.data.map(m => m.id), ['shared', 'bound']);
  assert.deepEqual(listing.json.data[0].supported_endpoints, ['chat']);
  for (const secret of [...KEYS, f.base]) assert.ok(!listing.text.includes(secret));
});

test('models sharing a pool retain its current Key while restricted subsets select their own first Key', async t => {
  const fourth = 'sk-pool-beta-two';
  const f = await fixture(t, raw => {
    raw.groups[0].upstreams[1].apiKeys.push(fourth);
    raw.groups[0].models.push({ id: 'shared-alias' });
  });
  await request(f.origin, '/v1/models');
  for (let i = 0; i < 4; i++) {
    await request(f.origin, '/v1/chat/completions', { model: i % 2 ? 'shared-alias' : 'shared' });
    await request(f.origin, '/v1/chat/completions', { model: 'bound' });
  }
  assert.deepEqual(f.calls.filter((_, i) => i % 2 === 0).map(c => c.headers.authorization), Array(4).fill('Bearer ' + KEYS[0]));
  assert.deepEqual(f.calls.filter((_, i) => i % 2 === 1).map(c => c.headers.authorization), Array(4).fill('Bearer ' + KEYS[2]));
});

test('all six native protocols select only matching pool entries and credentials', async t => {
  const f = await fixture(t, (raw, base) => {
    raw.groups[0].upstreams = PROTOCOLS.map(protocol => ({ id: protocol, protocol, baseURL: base + '/' + protocol, apiKeys: ['sk-native-' + protocol] }));
    raw.groups[0].models = [{ id: 'shared' }];
  });
  const paths = ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/embeddings', '/v1/images/generations', '/v1beta/models/shared:generateContent'];
  for (let i = 0; i < paths.length; i++) {
    const protocol = PROTOCOLS[i];
    assert.equal((await request(f.origin, paths[i], protocol === 'google' ? { contents: [] } : { model: 'shared', messages: [], input: 'hi' })).status, 200);
    const call = f.calls.at(-1);
    assert.ok(call.path.startsWith('/' + protocol + '/'));
    const header = protocol === 'google' ? 'x-goog-api-key' : protocol === 'messages' ? 'x-api-key' : 'authorization';
    assert.equal(call.headers[header], (header === 'authorization' ? 'Bearer ' : '') + 'sk-native-' + protocol);
  }
});

test('Responses resources and continuations stay pinned to their original URL/key across rotation and reload', async t => {
  const f = await fixture(t, raw => {
    raw.groups[0].upstreams.forEach(u => { u.protocol = 'responses'; });
    raw.groups[0].models = [{ id: 'shared' }];
  }, (req, res, call, n) => {
    if(call.body?.rejectKey === call.headers.authorization) {res.statusCode=429;res.end('{}');return;}
    res.end(JSON.stringify({ id: req.method === 'POST' ? 'resp_pool_' + n : req.url.split('/').at(-1), object: 'response', output: [] }));
  });
  const first = await request(f.origin, '/v1/responses', { model: 'shared', input: 'hello' });
  const second = await request(f.origin, '/v1/responses', { model: 'shared', input: 'hello', rejectKey:'Bearer '+KEYS[0] });
  const third = await request(f.origin, '/v1/responses', { model: 'shared', input: 'hello', rejectKey:'Bearer '+KEYS[1] });
  assert.equal((await request(f.origin, '/v1/responses/' + second.json.id)).status, 200);
  assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + KEYS[1]);
  assert.equal((await request(f.origin, '/v1/responses', { model: 'shared', input: 'continue', previous_response_id: third.json.id })).status, 200);
  assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + KEYS[2]);
  assert.equal((await request(f.origin, '/v1/responses/' + first.json.id, undefined, 'GET', 'unknown')).status, 401);
  f.raw.groups[0].upstreams.reverse();
  f.router.reload(f.raw);
  assert.equal((await request(f.origin, '/v1/responses/' + second.json.id)).status, 200);
  assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + KEYS[1]);
  f.raw.groups[0].upstreams.find(u => u.id === 'alpha').apiKeys = [KEYS[0]];
  f.router.reload(f.raw);
  const count = f.calls.length;
  assert.equal((await request(f.origin, '/v1/responses/' + second.json.id)).status, 404);
  assert.equal(f.calls.length, count);
});

test('pool errors try each configured Key once and redact the final response', async t => {
  const f = await fixture(t, () => {}, (req, res) => { res.statusCode = 429; res.end(JSON.stringify({ error: { message: KEYS.join(' ') } })); });
  const result = await request(f.origin, '/v1/chat/completions', { model: 'shared' });
  assert.equal(result.status, 429);
  assert.equal(f.calls.length, 3);
  for (const key of KEYS) assert.ok(!result.text.includes(key));
});

test('admin creates and hot-reloads MergedGroups; pool edits, cloning, discovery and exports preserve ordinary workflows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'modgaze-merged-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const base = await listen(t, http.createServer(async (req, res) => {
    for await (const chunk of req) {}
    calls.push({ path: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [{ id: 'discovered' }] } : { choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  }));
  const initial = { host: '127.0.0.1', port: 0, groups: [{ id: 'normal', upstreamApiKey: 'sk-normal', virtualApiKeys: ['mr-normal'], routes: { chat: { baseURL: base } }, models: [{ id: 'normal' }] }] };
  const configPath = join(dir, 'local.json');
  await atomicWriteConfig(configPath, initial);
  const router = createRouter(initial);
  const origin = await listen(t, router);
  const admin = await createAdmin({ configPath, runDir: join(dir, 'run'), projectRoot: join(dir, 'project'), authPath: join(dir, 'auth.json'), adminPort: 0, routerPort: () => router.address().port, metrics: createMetrics(), reload: next => router.reload(next) });
  const adminBase = await listen(t, admin);
  let cookie = '', csrf = '';
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(adminBase + path, { method, headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text), text };
  }
  csrf = (await api('/api/auth/setup', { password: 'merged-admin-password-test' })).json.csrfToken;
  const payload = config(base).groups[0];
  delete payload.virtualApiKeys;
  let result = await api('/api/groups', payload);
  assert.equal(result.status, 200, result.text);
  const client = result.json.generatedKey;
  const keyId = result.json.group.upstreams[0].apiKeys[1].id;
  assert.equal(result.json.group.type, 'merged');
  assert.equal(result.json.group.counts.upstreamKeys, 3);
  for (const key of KEYS) assert.ok(!result.text.includes(key));
  assert.equal((await request(origin, '/v1/chat/completions', { model: 'shared' }, 'POST', client)).status, 200);
  result = await api('/api/groups/merged', { upstreams: [{ id: 'alpha', apiKeys: [{ id: keyId }, 'sk-pool-added'] }, { id: 'beta' }] }, 'PATCH');
  assert.equal(result.status, 200, result.text);
  let raw = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(raw.groups[1].upstreams[0].apiKeys, [KEYS[1], 'sk-pool-added']);
  const snapshot = await readFile(configPath, 'utf8');
  assert.equal((await api('/api/groups/merged', { upstreams: [{ id: 'alpha' }] }, 'PATCH')).status, 400, 'bound model prevents removal of beta');
  assert.equal(await readFile(configPath, 'utf8'), snapshot);
  assert.equal((await api('/api/groups/merged/models/bound', { upstreamIds: ['alpha'] }, 'PATCH')).status, 200);
  assert.equal((await api('/api/groups/merged/models/bound', { upstreamIds: ['missing'] }, 'PATCH')).status, 400);
  result = await api('/api/groups/merged/discover', { upstreamId: 'beta' });
  assert.equal(result.status, 200, result.text);
  assert.equal(calls.at(-1).headers.authorization, 'Bearer ' + KEYS[2]);
  assert.equal((await api('/api/groups/merged/discover', { upstreamId: 'beta', baseURL: base })).status, 400);
  result = await api('/api/groups/merged/test', { mode: 'generate', protocol: 'chat', model: 'bound' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.result.ok, true);
  assert.equal(calls.at(-1).headers.authorization, 'Bearer ' + KEYS[1]);
  result = await api('/api/groups/merged/probe-protocols', { model: 'bound', protocols: ['chat'] });
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.json.protocols, ['chat']);
  result = await api('/api/groups/merged/clone', { id: 'merged-copy' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.group.type, 'merged');
  assert.equal(result.json.group.counts.upstreamKeys, 3);
  assert.notEqual(result.json.group.virtualKeys[0].value, client);
  assert.equal((await api('/api/groups/merged', { enabled: false }, 'PATCH')).status, 200);
  assert.equal((await request(origin, '/v1/models', undefined, 'GET', client)).status, 401);
  assert.equal((await api('/api/groups/merged', { enabled: true }, 'PATCH')).status, 200);
  assert.equal((await request(origin, '/v1/models', undefined, 'GET', client)).status, 200);
  const exported = await api('/api/config/export?mode=redacted');
  assert.equal(exported.status, 200);
  for (const key of [...KEYS, 'sk-pool-added', client]) assert.ok(!exported.text.includes(key));
  const backup = await api('/api/backups', { label: 'merged' });
  const downloaded = await api('/api/backups/' + backup.json.name + '/download');
  assert.equal(downloaded.status, 200);
  for (const key of [...KEYS, 'sk-pool-added', client]) assert.ok(!downloaded.text.includes(key));
  assert.equal((await api('/api/groups/merged-copy', undefined, 'DELETE')).status, 200);
});
