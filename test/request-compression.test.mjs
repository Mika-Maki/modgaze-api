import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { createRouter, compileConfig } from '../src/router.mjs';
import { createAdmin } from '../src/admin.mjs';
import { atomicWriteConfig } from '../src/config.mjs';
import { redactedConfig } from '../src/admin-config-redaction.mjs';
import { encodeUpstreamBody, fetchWithFallback } from '../src/request-compression.mjs';
import { probeModelProtocols } from '../src/admin-probe.mjs';
import { discoverUpstreamModels } from '../src/admin-discovery.mjs';

const compressed = 'https://compressed.invalid';
const plain = 'https://compressed.invalid.other.invalid';
const group = {
  id: 'merged', type: 'merged', apiKeys: ['test-client'], models: [{ id: 'sample', upstreamModel: 'actual' }],
  upstreams: [compressed, plain].map((baseURL, index) => ({
    id: 'up' + index, baseURL, protocol: 'responses', apiKeys: ['fake-' + index],
  })),
};
const config = { groups: [group], zstdRequestOrigins: [compressed] };
const backup = 'https://backup.invalid';
const failover = {
  zstdRequestOrigins: [compressed, backup],
  zstdRequestFallbacks: { [compressed]: backup },
};
const needsZstd = { skip: !zlib.zstdCompress && 'This Node.js version lacks Zstandard' };
const input = Array.from({ length: 2000 }, (_, i) =>
  '样本 ' + (i % 41) + ' / ' + ((i * 7919) % 151) + ' ' + 'words '.repeat(i % 16)).join('\n');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function captureUpstream(t, statuses = []) {
  const calls = [];
  const baseURL = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ headers: req.headers, bytes: Buffer.concat(chunks), url: req.url });
    const status = statuses.shift() ?? 200;
    if (status === 'disconnect') return req.socket.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status !== 200 ? { error: { message: 'busy' } }
      : req.method === 'GET' ? { data: [{ id: 'sample' }] } : { object: 'response', output: [] }));
  }));
  return { baseURL, calls };
}

async function request(api, key = 'test-client', model = 'sample', headers = {}) {
  const response = await fetch(api + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, input }),
  });
  await response.text();
  return response.status;
}

async function assertEncoding({ headers, bytes }, level) {
  assert.equal(Number(headers['content-length']), bytes.length);
  assert.equal(headers['content-encoding'], level ? 'zstd' : undefined);
  const raw = level ? zlib.zstdDecompressSync(bytes) : bytes;
  if (level) {
    const expected = await promisify(zlib.zstdCompress)(raw, {
      pledgedSrcSize: raw.length,
      params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
    });
    assert.ok(bytes.equals(expected), 'expected Zstd level ' + level);
  }
  return JSON.parse(raw);
}

test('legacy Zstd lists accept only canonical HTTPS origins', () => {
  for (const invalid of ['*', [123], [null], ['http://example.invalid'], [compressed + '/v1'], ['https://user@compressed.invalid']]) {
    assert.throws(() => compileConfig({ ...config, zstdRequestOrigins: invalid }), /zstdRequestOrigins/);
  }
  if (!zlib.zstdCompress) return;
  for (const bad of [null, [], { [compressed]: plain }, { [compressed]: compressed },
    { [compressed]: backup, [backup]: compressed }, { [plain]: backup }]) {
    assert.throws(() => compileConfig({ ...config, ...failover, zstdRequestFallbacks: bad }), /zstdRequestFallbacks/);
  }
});

test('legacy origins encode only matching upstreams on a merged retry', needsZstd, async t => {
  const { baseURL, calls } = await captureUpstream(t, [503]);
  const api = await listen(t, createRouter(config));
  t.mock.method(https, 'request', (url, opts) => http.request(baseURL + url.pathname, opts));
  assert.equal(await request(api), 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(await assertEncoding(calls[0], 3), { model: 'actual', input });
  assert.deepEqual(await assertEncoding(calls[1], null), { model: 'actual', input });
  assert.deepEqual(zlib.zstdDecompressSync(calls[0].bytes), calls[1].bytes);
});

test('admin model checks honor the same upstream encoding', needsZstd, async () => {
  const captures = [];
  const result = await probeModelProtocols(group, { model: 'sample', protocols: ['responses'] }, {
    zstdRequestOrigins: config.zstdRequestOrigins,
    fetchImpl: async (target, options) => {
      captures.push(options);
      return Response.json({ object: 'response', output: [] });
    },
  });
  assert.deepEqual(result.protocols, ['responses']);
  assert.equal(captures[0].headers['content-encoding'], 'zstd');
  assert.equal(JSON.parse(zlib.zstdDecompressSync(captures[0].body)).model, 'actual');
});

for (const merged of [false, true]) {
  test('network failure and 503 switch origin with the same body and key, merged=' + merged, needsZstd, async t => {
    const { baseURL, calls } = await captureUpstream(t, ['disconnect', 200, 503, 200, 200, 429, 401, 502, 504]);
    const origins = [];
    const route = { baseURL: compressed + '/v1', upstreamApiKey: 'fake-0' };
    const configured = merged ? { ...group, upstreams: group.upstreams.slice(0, 1) } :
      { id: 'plain', apiKeys: group.apiKeys, models: group.models, routes: { responses: route } };
    const api = await listen(t, createRouter({ groups: [configured], ...failover }));
    t.mock.method(https, 'request', (url, opts) => {
      origins.push(url.origin);
      return http.request(baseURL + url.pathname + url.search, opts);
    });
    for (const status of [200, 200, 200, 429, 401, 504]) {
      assert.equal(await request(api, 'test-client', 'sample', { 'idempotency-key': 'stable' }), status);
    }
    assert.deepEqual(origins, [compressed, backup, compressed, backup, compressed, compressed, compressed, compressed, backup]);
    for (const call of calls) {
      assert.equal(call.url, '/v1/responses');
      assert.equal(call.headers.authorization, 'Bearer fake-0');
      assert.equal(call.headers['content-encoding'], 'zstd');
      assert.equal(call.headers['idempotency-key'], calls[0].headers['idempotency-key']);
      assert.equal(Number(call.headers['content-length']), call.bytes.length);
      assert.deepEqual(call.bytes, calls[0].bytes);
      assert.equal(JSON.parse(zlib.zstdDecompressSync(call.bytes)).model, 'actual');
    }
  });
}

test('admin probes and saved model discovery retry only the configured origin', needsZstd, async () => {
  const calls = [];
  const fetchImpl = async (target, options) => {
    calls.push({ target, options });
    if (target.origin === compressed) return new Response(null, { status: 503 });
    return Response.json(options.method === 'GET' ? { data: [{ id: 'sample' }] } : { object: 'response', output: [] });
  };
  const result = await probeModelProtocols(group, { model: 'sample', protocols: ['responses'] }, { ...failover, fetchImpl });
  assert.deepEqual(result.protocols, ['responses']);
  const models = await discoverUpstreamModels({
    baseURL: compressed + '/v1', upstreamApiKey: 'fake-0', protocols: ['responses'],
  }, { ...failover, fetchImpl });
  assert.equal(models.models[0].id, 'sample');
  assert.deepEqual(calls.map(c => c.target.origin), [compressed, backup, compressed, backup]);
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.equal(calls[1].options.headers['content-encoding'], 'zstd');
  assert.equal(calls[3].options.body, undefined);
  assert.equal(calls[3].options.headers['content-encoding'], undefined);
});

test('compression settings are validated on groups, routes, model overrides and pool entries', () => {
  const standard = { id: 'one', models: [{ id: 'sample' }], routes: { responses: { baseURL: plain } } };
  for (const zstdRequest of [null, [], true, {}, { enabled: 1 }, { enabled: false, extra: 1 },
    ...[0, 23, 1.5, '3', null].map(level => ({ enabled: false, level }))]) {
    const route = { baseURL: plain, zstdRequest };
    for (const configured of [
      { ...standard, zstdRequest },
      { ...standard, routes: { responses: route } },
      { ...standard, models: [{ id: 'sample', routes: { responses: route } }] },
      { ...group, upstreams: [{ ...group.upstreams[0], zstdRequest }] },
    ]) assert.throws(() => compileConfig({ groups: [configured] }), /zstdRequest/);
  }
  const compile = zstdRequest => compileConfig({ groups: [{ ...standard, zstdRequest }] }).config.groups[0].zstdRequest;
  assert.deepEqual(compile({ enabled: false }), { enabled: false, level: 3 });
  if (!zlib.zstdCompress) {
    assert.throws(() => compile({ enabled: true }), /Zstandard support/);
    return;
  }
  for (const level of [1, 22]) assert.deepEqual(compile({ enabled: true, level }), { enabled: true, level });
});

test('upstreamFallbacks requires one-way HTTPS origins independently of compression', () => {
  const compile = (upstreamFallbacks, extra = {}) => compileConfig({ groups: [group], upstreamFallbacks, ...extra });
  const map = { [compressed]: backup };
  assert.doesNotThrow(() => compile(map));
  for (const invalid of [null, [], { '*': backup }, { [compressed]: 'http://example.invalid' },
    { [plain + '/path']: backup }, { [compressed]: compressed }, { ...map, [backup]: plain }]) {
    assert.throws(() => compile(invalid), /upstreamFallbacks/);
  }
  assert.throws(() => compile(map, { zstdRequestFallbacks: {} }), /upstreamFallbacks/);
});

test('only non-empty outbound bodies are compressed and compressed client requests still get 415', needsZstd, async t => {
  const { baseURL, calls } = await captureUpstream(t);
  const configured = { ...group, zstdRequest: { enabled: true }, upstreams: [{ ...group.upstreams[0], baseURL }] };
  for (const body of [undefined, '', Buffer.alloc(0)]) {
    const headers = {};
    assert.equal(await encodeUpstreamBody(body, headers, configured.upstreams[0], configured), body);
    assert.deepEqual(headers, {});
  }
  const api = await listen(t, createRouter({ groups: [configured] }));
  const response = await fetch(api + '/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer test-client', 'content-type': 'application/json', 'content-encoding': 'zstd' },
    body: zlib.zstdCompressSync(JSON.stringify({ model: 'sample', input })),
  });
  assert.equal(response.status, 415);
  await response.text();
  assert.equal(calls.length, 0);
});

test('admin fallback respects cancellation and never replays redirects or client errors', async () => {
  const target = new URL(compressed + '/v1/models?after=abc');
  const map = { [compressed]: backup };
  for (const status of [307, 400, 401, 415, 429]) {
    const calls = [];
    const result = await fetchWithFallback(async url => {
      calls.push(url.href);
      return new Response(null, { status });
    }, target, { redirect: 'manual' }, map);
    assert.equal(result.status, status);
    assert.deepEqual(calls, [target.href]);
  }
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(fetchWithFallback(async url => {
    calls.push(url.href);
    controller.abort();
    return new Response(null, { status: 503 });
  }, target, { signal: controller.signal }, map), { name: 'AbortError' });
  assert.deepEqual(calls, [target.href]);
});

test('a same-origin pool retry re-encodes each attempt using its own override or group default', needsZstd, async t => {
  const { baseURL, calls } = await captureUpstream(t, [503, 503]);
  const upstreams = [undefined, { enabled: false }, { enabled: true, level: 9 }].map((zstdRequest, index) => ({
    id: 'provider-' + index, baseURL, protocol: 'responses', apiKeys: ['provider-key-' + index], zstdRequest,
  }));
  const api = await listen(t, createRouter({ groups: [{ ...group, zstdRequest: { enabled: true, level: 1 }, upstreams }] }));
  assert.equal(await request(api), 200);
  assert.equal(calls.length, 3);
  for (const [index, level] of [1, null, 9].entries()) {
    assert.equal(calls[index].headers.authorization, 'Bearer provider-key-' + index);
    assert.deepEqual(await assertEncoding(calls[index], level), { model: 'actual', input });
  }
  assert.ok(!calls[0].bytes.equals(calls[2].bytes));
});

test('explicit settings override legacy origins and the backup keeps the selected wire format', needsZstd, async t => {
  const { baseURL, calls } = await captureUpstream(t, [503, 200, 503, 200]);
  const origins = [];
  t.mock.method(https, 'request', (url, opts) => {
    origins.push(url.origin);
    return http.request(baseURL + url.pathname, opts);
  });
  const api = await listen(t, createRouter({
    zstdRequestOrigins: [compressed], upstreamFallbacks: { [compressed]: backup },
    groups: [{
      ...group, zstdRequest: { enabled: false },
      upstreams: [
        group.upstreams[0],
        { ...group.upstreams[1], baseURL: compressed, zstdRequest: { enabled: true, level: 6 } },
      ],
      models: [{ id: 'sample', upstreamIds: ['up0'] }, { id: 'custom', upstreamIds: ['up1'] }],
    }],
  }));
  for (const [model, level] of [['sample', null], ['custom', 6]]) {
    assert.equal(await request(api, 'test-client', model), 200);
    assert.deepEqual(await assertEncoding(calls.at(-1), level), { model, input });
    assert.deepEqual(calls.at(-1).bytes, calls.at(-2).bytes);
  }
  assert.deepEqual(origins, [compressed, backup, compressed, backup]);
});

test('admin changes hot-reload independently for groups, protocol routes, model routes and pool entries', needsZstd, async t => {
  const { baseURL, calls } = await captureUpstream(t);
  const dir = await mkdtemp(join(tmpdir(), 'modgaze-zstd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const initial = { groups: [{
    id: 'one', apiKeys: ['test-client'], upstreamApiKey: 'test-upstream',
    routes: { responses: { baseURL } }, models: [{ id: 'sample' }, { id: 'custom' }],
  }] };
  await atomicWriteConfig(configPath, initial);
  const router = createRouter(initial);
  const api = await listen(t, router);
  const management = await listen(t, await createAdmin({
    configPath, runDir: join(dir, 'run'), projectRoot: dir, adminPort: 0, reload: next => router.reload(next),
  }));
  const setup = await fetch(management + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-integration-test' }),
  });
  assert.equal(setup.status, 200);
  const headers = {
    'content-type': 'application/json', cookie: setup.headers.get('set-cookie').split(';')[0],
    'x-csrf-token': (await setup.json()).csrfToken,
  };
  async function manage(path, body, method = 'PATCH', status = 200) {
    const response = await fetch(management + '/api/groups' + path, { method, headers, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data.error));
    return data;
  }
  async function check(level, key = 'test-client', model = 'sample') {
    assert.equal(await request(api, key, model), 200);
    assert.deepEqual(await assertEncoding(calls.at(-1), level), { model, input });
  }

  await check(null);
  const enabled = await manage('/one', { zstdRequest: { enabled: true } });
  assert.deepEqual(enabled.group.zstdRequest, { enabled: true, level: 3 });
  await check(3);
  await manage('/one', { zstdRequest: { level: 7 } });
  await manage('/one', { name: 'renamed' });
  await check(7);
  await manage('/one/routes/responses', { zstdRequest: { enabled: false } }, 'PUT');
  await check(null);
  const override = { enabled: true, level: 8 };
  const custom = await manage('/one/models/custom/routes/responses', { baseURL, zstdRequest: override }, 'PUT');
  assert.deepEqual(custom.group.models.find(model => model.id === 'custom').routes.responses.zstdRequest, override);
  await check(8, 'test-client', 'custom');
  const clone = await manage('/one/clone', { id: 'copy' }, 'POST');
  assert.deepEqual(clone.group.zstdRequest, { enabled: true, level: 7 });
  assert.equal(clone.group.routes.responses.zstdRequest.enabled, false);
  const saved = await readFile(configPath, 'utf8');
  const shared = redactedConfig(JSON.parse(saved));
  assert.deepEqual(shared.groups[0].models[1].routes.responses.zstdRequest, override);
  assert.ok(!JSON.stringify(shared).includes('test-upstream'));
  await manage('/one', { zstdRequest: { level: 23 } }, 'PATCH', 400);
  await manage('/one/routes/responses', { zstdRequest: { enabled: 'yes' } }, 'PUT', 400);
  assert.equal(await readFile(configPath, 'utf8'), saved);
  await manage('/one/models/custom/routes/responses', { zstdRequest: null }, 'PUT');
  await check(7, 'test-client', 'custom');
  const cleared = await manage('/one/routes/responses', { zstdRequest: null }, 'PUT');
  assert.equal(cleared.group.routes.responses.zstdRequest, null);
  await check(7);

  const created = await manage('', {
    ...group, apiKeys: ['pool-client'], models: [{ id: 'sample' }], zstdRequest: { enabled: true, level: 4 },
    upstreams: [{ ...group.upstreams[0], baseURL, zstdRequest: override }],
  }, 'POST');
  assert.deepEqual(created.group.upstreams[0].zstdRequest, override);
  await check(8, 'pool-client');
  const pool = zstdRequest => manage('/merged', { upstreams: [{ id: 'up0', zstdRequest }] });
  const off = await pool({ enabled: false });
  assert.deepEqual(off.group.upstreams[0].zstdRequest, { enabled: false, level: 8 });
  await check(null, 'pool-client');
  await pool(null);
  await check(4, 'pool-client');
  await manage('/one', { zstdRequest: null });
  await check(null);
  const disk = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(disk.groups[0].zstdRequest, undefined);
  assert.equal(disk.groups.find(g => g.id === 'merged').upstreams[0].zstdRequest, undefined);

  const test = { mode: 'generate', protocol: 'responses', model: 'sample', prompt: input.slice(0, 3900) };
  assert.ok((await manage('/merged/test', test, 'POST')).result.ok);
  assert.equal((await assertEncoding(calls.at(-1), 4)).model, 'sample');
  await manage('/merged/test', { mode: 'models' }, 'POST');
  assert.equal(calls.at(-1).headers['content-encoding'], undefined);
  assert.equal(calls.at(-1).bytes.length, 0);
  const probe = () => manage('/merged/probe-protocols', { model: 'sample', protocols: ['responses'] }, 'POST');
  assert.deepEqual((await probe()).protocols, ['responses']);
  assert.equal((await assertEncoding(calls.at(-1), 4)).model, 'sample');
  await pool({ enabled: false });
  assert.deepEqual((await probe()).protocols, ['responses']);
  assert.equal((await assertEncoding(calls.at(-1), null)).model, 'sample');
});
