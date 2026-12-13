import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin } from '../src/admin.mjs';
import { createMetrics } from '../src/metrics.mjs';

const CLIENT_KEY = 'mr-client-test-key-123456';
const UPSTREAM_KEY = 'sk-upstream-secret-123456';
const ROTATED_KEY = 'sk-upstream-rotated-654321';

async function setup(t, configure = null, tokenUsageStore) {
  const dir = await mkdtemp(join(tmpdir(), 'mr-admin-test-'));
  const configPath = join(dir, 'local.json');
  const config = {
    host: '127.0.0.1',
    port: 0,
    upstreamTimeoutMs: 120000,
    requestTimeoutMs: 600000,
    groups: [{
      id: 'smoke',
      name: 'Smoke',
      virtualApiKeys: [CLIENT_KEY],
      upstreamApiKey: UPSTREAM_KEY,
      routes: { chat: { baseURL: 'http://127.0.0.1:1/v1', auth: 'bearer' } },
      models: [{ id: 'smoke-model', contextWindow: 128000, maxOutputTokens: 8192 }],
    }],
  };
  if (configure) configure(config);
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  await chmod(configPath, 0o600);
  let reloads = 0;
  const admin = await createAdmin({
    configPath,
    runDir: join(dir, 'run'),
    projectRoot: join(dir, 'project'),
    authPath: join(dir, 'admin-auth.private.json'),
    adminPort: 0,
    routerPort: () => 0,
    metrics: createMetrics(),
    tokenUsageStore,
    reload: async () => { reloads += 1; },
  });
  await new Promise((resolve, reject) => {
    admin.once('error', reject);
    admin.listen(0, '127.0.0.1', () => { admin.off('error', reject); resolve(); });
  });
  const base = 'http://127.0.0.1:' + admin.address().port;
  const session = { cookie: '', csrf: '' };
  t.after(async () => {
    admin.closeAllConnections?.();
    await new Promise(resolve => admin.close(resolve));
  });
  async function request(path, { method = 'GET', body, csrf = true, headers = {} } = {}) {
    const requestHeaders = { ...headers };
    if (session.cookie) requestHeaders.cookie = session.cookie;
    if (body !== undefined) requestHeaders['content-type'] = 'application/json';
    if (csrf && session.csrf) requestHeaders['x-csrf-token'] = session.csrf;
    const response = await fetch(base + path, { method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length) session.cookie = cookies[0].split(';')[0];
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, json, headers: response.headers, text: JSON.stringify(json) };
  }
  return { dir, configPath, admin, base, session, request, reloads: () => reloads, config };
}

test('admin UI requires a password setup, rejects unauthenticated API access and protects mutations with CSRF', async t => {
  const f = await setup(t);
  let response = await f.request('/api/auth/status');
  assert.equal(response.status, 200);
  assert.equal(response.json.configured, false);
  assert.equal((await f.request('/api/state')).status, 409);
  response = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  assert.equal(response.status, 200);
  assert.ok(response.json.csrfToken);
  f.session.csrf = response.json.csrfToken;
  assert.equal((await f.request('/assets/app.js')).status, 200);
  assert.equal((await f.request('/')).status, 200);
  const indexResponse = await fetch(f.base + '/');
  assert.equal(indexResponse.status, 200);
  const indexHtml = await indexResponse.text();
  assert.match(indexHtml, /Modgaze/);
  assert.match(indexHtml, /\/assets\/abyss\.css/);
  assert.match(indexHtml, /data-theme="dark"/);
  assert.doesNotMatch(indexHtml, /ModelRouter/);
  assert.doesNotMatch(indexHtml, /data-action="theme"/);
  const abyssCss = await fetch(f.base + '/assets/abyss.css');
  assert.equal(abyssCss.status, 200);
  assert.match(abyssCss.headers.get('content-type') || '', /text\/css/i);
  const abyssCssText = await abyssCss.text();
  assert.match(abyssCssText, /\.hub-stage/);
  assert.doesNotMatch(abyssCssText, /data-theme="light"/);
  const eyeScript = await fetch(f.base + '/assets/js/eye.js');
  assert.equal(eyeScript.status, 200);
  assert.match(await eyeScript.text(), /Math\.atan2/);
  const state = await f.request('/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.groups.length, 1);
  assert.equal(state.text.includes(UPSTREAM_KEY), false, 'upstream key must never be returned to the UI');
  assert.equal(state.text.includes('sk-upstream'), false);
  assert.equal(state.json.groups[0].upstreamKey.set, true);
  assert.equal(state.json.groups[0].virtualKeys[0].value, CLIENT_KEY);
  const withoutCsrf = await f.request('/api/groups/smoke', { method: 'PATCH', body: { note: 'x' }, csrf: false });
  assert.equal(withoutCsrf.status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: f.admin.address().port, path: '/api/state', headers: { host: 'evil.example:18888', cookie: f.session.cookie } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once('error', reject);
    request.end();
  });
  assert.equal(wrongHost, 403);
});

test('admin CRUD covers groups, upstream keys, routes, models, virtual keys and api keys', async t => {
  const f = await setup(t);
  const setupResponse = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  f.session.csrf = setupResponse.json.csrfToken;

  let response = await f.request('/api/groups', { method: 'POST', body: {
    id: 'second', name: 'Second group',
    upstreamApiKey: 'sk-second-upstream',
    routes: { responses: { baseURL: 'https://api.example.com/v1', auth: 'bearer' } },
    models: [{ id: 'second-model' }],
    label: 'Client key',
  } });
  assert.equal(response.status, 200, response.text);
  assert.ok(response.json.generatedKey.startsWith('mr-'));
  assert.equal((await f.request('/api/state')).json.groups.length, 2);

  response = await f.request('/api/groups/second', { method: 'PATCH', body: { name: 'Second renamed', upstreamApiKey: ROTATED_KEY } });
  assert.equal(response.status, 200);
  let raw = JSON.parse(await readFile(f.configPath, 'utf8'));
  assert.equal(raw.groups.find(group => group.id === 'second').upstreamApiKey, ROTATED_KEY);
  const state = await f.request('/api/state');
  assert.equal(state.text.includes(ROTATED_KEY), false);

  response = await f.request('/api/groups/second/models', { method: 'POST', body: { model: { id: 'second-model-2', contextWindow: 2000000 } } });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.models.length, 2);
  response = await f.request('/api/groups/second/models/second-model-2', { method: 'PATCH', body: { maxOutputTokens: 384000, input: ['text', 'image'] } });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.models.find(model => model.id === 'second-model-2').contextWindow, 2000000);
  response = await f.request('/api/groups/second/models/second-model-2', { method: 'DELETE' });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.models.length, 1);
  response = await f.request('/api/groups/second/models/second-model', { method: 'DELETE' });
  assert.equal(response.status, 409, 'the last model cannot be deleted');

  response = await f.request('/api/groups/second/routes/chat', { method: 'PUT', body: { baseURL: 'https://chat.example.com/v1', auth: 'bearer' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.routes.chat.baseURL, 'https://chat.example.com/v1');
  response = await f.request('/api/groups/second/routes/messages', { method: 'PUT', body: { baseURL: 'https://messages.example.com', auth: 'x-api-key' } });
  assert.equal(response.status, 200);
  response = await f.request('/api/groups/second/routes/messages', { method: 'DELETE' });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.routes.messages, undefined);

  response = await f.request('/api/groups/second/virtual-keys', { method: 'POST', body: { key: 'mr-custom-key-123456', label: 'custom' } });
  assert.equal(response.status, 200);
  const customId = response.json.group.virtualKeys.find(key => key.value === 'mr-custom-key-123456').id;
  response = await f.request('/api/groups/second/virtual-keys/' + customId + '/rotate', { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  assert.ok(response.json.key.startsWith('mr-'));
  assert.equal(response.json.group.virtualKeys.some(key => key.value === 'mr-custom-key-123456'), false, 'old key is gone');
  const rotatedId = response.json.group.virtualKeys.find(key => key.value === response.json.key).id;
  response = await f.request('/api/groups/second/virtual-keys/' + rotatedId, { method: 'PATCH', body: { label: 'renamed' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.virtualKeys.find(key => key.id === rotatedId).label, 'renamed');
  response = await f.request('/api/groups/second/virtual-keys/' + rotatedId, { method: 'DELETE' });
  assert.equal(response.status, 200);

  response = await f.request('/api/groups/second/api-keys', { method: 'POST', body: { key: 'sk-passthrough-client', label: 'legacy' } });
  assert.equal(response.status, 200);
  const apiKey = response.json.group.apiKeys[0];
  assert.equal(apiKey.value, null, 'passthrough keys are never echoed');
  response = await f.request('/api/groups/second/api-keys/' + apiKey.id, { method: 'DELETE' });
  assert.equal(response.status, 200);

  response = await f.request('/api/groups/second/clone', { method: 'POST', body: { id: 'third', name: 'Clone' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.group.id, 'third');
  assert.ok(response.json.group.virtualKeys.length >= 1);
  response = await f.request('/api/groups/third', { method: 'DELETE' });
  assert.equal(response.status, 200);
  response = await f.request('/api/groups/second', { method: 'DELETE' });
  assert.equal(response.status, 200);
  response = await f.request('/api/groups/smoke', { method: 'DELETE' });
  assert.equal(response.status, 409, 'at least one group must remain');

  raw = JSON.parse(await readFile(f.configPath, 'utf8'));
  assert.deepEqual(raw.groups.map(group => group.id), ['smoke']);
});

test('pricing and per-currency MR caps survive admin writes, group cloning and key rotation', async t => {
  const totals = { total: { USD: 1, CNY: 0.2 }, today: { USD: 0, CNY: 0.2 } };
  const lookupKeys = [];
  const f = await setup(t, null, { async snapshot({ keyId } = {}) { lookupKeys.push(keyId); return { billing: totals }; } });
  const login = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  f.session.csrf = login.json.csrfToken;
  const call = async (path, method, body, status = 200) => {
    const r = await f.request('/api/' + path, { method, body });
    assert.equal(r.status, status, r.text);
    assert.ok(!r.text.includes(UPSTREAM_KEY));
    return r.json;
  };
  const groupPath = 'groups/billed';
  const modelPath = groupPath + '/models/one';
  const keyPath = groupPath + '/virtual-keys';
  const price = { currency: 'USD', inputPerMillion: 1, outputPerMillion: 4, cachedInputPerMillion: 0.1, multiplier: 0.75 };
  const caps = { USD: 2.25, CNY: 4.5 };
  const config = { id: 'billed', upstreamApiKey: UPSTREAM_KEY, routes: { chat: { baseURL: 'http://localhost:1' } }, models: [{ id: 'one', pricing: price }], billingLimits: caps };
  const created = (await call('groups', 'POST', config)).group;
  assert.deepEqual(created.models[0].pricing, price);
  assert.deepEqual(created.virtualKeys[0].billingLimits, caps);
  const sourceId = created.virtualKeys[0].id;
  const newKey = (await call(keyPath, 'POST', { key: 'mr-billed-second', billingLimits: { CNY: 3 } })).group.virtualKeys[1];
  assert.deepEqual(newKey.billingLimits, { USD: 0, CNY: 3 });
  const cloned = (await call(groupPath + '/clone', 'POST', { id: 'billed-copy', billingLimits: { USD: 1 } })).group;
  assert.deepEqual(cloned.models[0].pricing, price);
  assert.notEqual(cloned.virtualKeys[0].id, sourceId);
  assert.deepEqual(cloned.virtualKeys[0].billingLimits, { USD: 1, CNY: 0 });
  const patchModel = async body => (await call(modelPath, 'PATCH', body)).group.models[0].pricing;
  assert.deepEqual(await patchModel({ name: 'renamed' }), price);
  const cnyPrice = { currency: 'CNY', inputPerMillion: 0.125, outputPerMillion: 2 };
  assert.deepEqual(await patchModel({ pricing: cnyPrice }), cnyPrice);
  const patchKey = async (id, body) => (await call(keyPath + '/' + id, 'PATCH', body)).group.virtualKeys.find(k => k.id === id);
  assert.deepEqual((await patchKey(sourceId, { label: 'same caps' })).billingLimits, caps);
  assert.deepEqual((await patchKey(sourceId, { billingLimits: { USD: 0 } })).billingLimits, { USD: 0, CNY: 4.5 });
  const usagePath = 'token-usage?group=billed&keyId=';
  const before = await call(usagePath + sourceId, 'GET');
  assert.deepEqual(before.billingLimits, { USD: 0, CNY: 4.5 });
  assert.deepEqual(before.usage.billing, totals);
  const rotated = (await call(keyPath + '/' + sourceId + '/rotate', 'POST', {})).group.virtualKeys[0];
  assert.notEqual(rotated.id, sourceId);
  assert.deepEqual(rotated.billingLimits, before.billingLimits);
  const after = await call(usagePath + rotated.id, 'GET');
  assert.deepEqual(after.billingLimits, before.billingLimits);
  assert.equal(lookupKeys.at(-1), lookupKeys.at(-2), 'rotated key looks up the same ledger');
  const rawGroup = async () => JSON.parse(await readFile(f.configPath)).groups.find(g => g.id === 'billed');
  const stored = await rawGroup();
  assert.deepEqual(stored.models[0].pricing, cnyPrice);
  assert.deepEqual(stored.virtualKeyMeta[rotated.id].billingLimits, { USD: 0, CNY: 4.5 });
  const direct = (await call(groupPath + '/api-keys', 'POST', { key: 'direct-billing-test' })).group.apiKeys[0];
  assert.equal(direct.billingLimits, undefined);
  await call(groupPath + '/api-keys/' + direct.id, 'PATCH', { billingLimits: caps }, 400);
  await call(groupPath + '/api-keys', 'POST', { key: 'direct-billing-test2', billingLimits: caps }, 400);
  const saved = await readFile(f.configPath, 'utf8');
  for (const bad of [{ ...price, currency: 'EUR' }, { ...price, multiplier: -1 }, { ...price, extra: 1 }, { currency: 'CNY' }]) {
    await call(modelPath, 'PATCH', { pricing: bad }, 400);
    const imported = JSON.parse(saved);
    imported.groups[0].models[0].pricing = bad;
    await call('config/import', 'POST', { config: imported, dryRun: true }, 400);
  }
  for (const bad of ['2', [], { USD: '2' }, { USD: -1 }, { EUR: 1 }]) {
    await call(keyPath + '/' + rotated.id, 'PATCH', { billingLimits: bad }, 400);
    await call(keyPath, 'POST', { billingLimits: bad }, 400);
  }
  assert.equal(await readFile(f.configPath, 'utf8'), saved, 'invalid changes do not persist');
  assert.equal(await patchModel({ pricing: null }), null);
  assert.deepEqual((await patchKey(rotated.id, { billingLimits: null })).billingLimits, { USD: 0, CNY: 0 });
  const cleared = await rawGroup();
  assert.ok(!Object.hasOwn(cleared.models[0], 'pricing'));
  assert.ok(!Object.hasOwn(cleared.virtualKeyMeta[rotated.id], 'billingLimits'));
});

test('admin settings, validation, backups, password rotation and logout work', async t => {
  const f = await setup(t);
  const setupResponse = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  f.session.csrf = setupResponse.json.csrfToken;

  let response = await f.request('/api/settings', { method: 'PATCH', body: { upstreamTimeoutMs: 130000, logging: { requestIp: false } } });
  assert.equal(response.status, 200);
  assert.equal(response.json.settings.upstreamTimeoutMs, 130000);
  assert.equal(response.json.settings.logging.requestIp, false);

  const raw = JSON.parse(await readFile(f.configPath, 'utf8'));
  response = await f.request('/api/config/validate', { method: 'POST', body: { config: raw } });
  assert.equal(response.status, 200);
  assert.equal(response.json.summary.groups, 1);
  response = await f.request('/api/config/import', { method: 'POST', body: { config: raw, dryRun: true } });
  assert.equal(response.status, 200);
  assert.equal(response.json.dryRun, true);

  response = await f.request('/api/backups', { method: 'POST', body: { label: 'unit' } });
  assert.equal(response.status, 200);
  assert.ok(response.json.name.startsWith('backup-'));
  const backupName = response.json.name;
  response = await f.request('/api/backups');
  assert.ok(response.json.backups.some(backup => backup.name === backupName));

  response = await f.request('/api/settings', { method: 'PATCH', body: { upstreamTimeoutMs: 140000 } });
  assert.equal(response.status, 200);
  response = await f.request('/api/backups/' + encodeURIComponent(backupName) + '/restore', { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  response = await f.request('/api/settings');
  assert.equal(response.json.settings.upstreamTimeoutMs, 130000, 'restore must bring back the backed-up settings');

  response = await f.request('/api/auth/password', { method: 'POST', body: { currentPassword: 'admin-test-password-123', newPassword: 'admin-test-password-456' } });
  assert.equal(response.status, 200);
  assert.ok(response.json.csrfToken);
  f.session.csrf = response.json.csrfToken;
  assert.equal((await f.request('/api/state')).status, 200);

  response = await f.request('/api/auth/logout', { method: 'POST', body: {} });
  assert.equal(response.status, 200);
  assert.equal((await f.request('/api/state')).status, 401);
  response = await f.request('/api/auth/login', { method: 'POST', body: { password: 'wrong-password-000' }, csrf: false });
  assert.equal(response.status, 401);
  response = await f.request('/api/auth/login', { method: 'POST', body: { password: 'admin-test-password-456' }, csrf: false });
  assert.equal(response.status, 200);
  f.session.csrf = response.json.csrfToken;
  assert.equal((await f.request('/api/state')).status, 200);
});

test('upstream connectivity uses resolved credentials and never returns them', async t => {
  const calls = [];
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'smoke-model' }] }));
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', () => { upstream.off('error', reject); resolve(); });
  });
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;
  process.env.MR_ADMIN_TEST_UPSTREAM = 'sk-env-resolved-secret-123';
  t.after(() => { delete process.env.MR_ADMIN_TEST_UPSTREAM; });
  const f = await setup(t, config => {
    config.groups[0].upstreamApiKey = { env: 'MR_ADMIN_TEST_UPSTREAM' };
    config.groups[0].routes.chat.baseURL = 'http://127.0.0.1:' + upstreamPort + '/v1';
  });
  const setupResponse = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  f.session.csrf = setupResponse.json.csrfToken;

  let response = await f.request('/api/groups/smoke/test', { method: 'POST', body: { mode: 'models', protocol: 'chat' } });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.result.ok, true);
  assert.equal(response.json.result.status, 200);
  assert.equal(calls[0].url, '/v1/models');
  assert.equal(calls[0].authorization, 'Bearer sk-env-resolved-secret-123');

  response = await f.request('/api/groups/smoke/test', { method: 'POST', body: { mode: 'generate', protocol: 'chat', model: 'smoke-model', prompt: 'hello' } });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.result.ok, true);
  assert.equal(calls[1].url, '/v1/chat/completions');
  assert.match(calls[1].body, /"model":"smoke-model"/);
  assert.equal(response.text.includes('sk-env-resolved-secret-123'), false, 'test result must be redacted');
  const state = await f.request('/api/state');
  assert.equal(state.text.includes('sk-env-resolved-secret-123'), false);
});

test('raw config export requires password step-up and backup downloads are redacted', async t => {
  const f = await setup(t);
  const setupResponse = await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false });
  assert.equal(setupResponse.status, 200, setupResponse.text);
  f.session.csrf = setupResponse.json.csrfToken;

  const rawGet = await f.request('/api/config/export?mode=raw&download=1');
  assert.equal(rawGet.status, 403, rawGet.text);
  assert.equal(rawGet.json.error.code, 'step_up_required');

  const redactedGet = await f.request('/api/config/export?mode=redacted');
  assert.equal(redactedGet.status, 200);
  assert.equal(redactedGet.json.redacted, true);
  assert.equal(JSON.stringify(redactedGet.json).includes(UPSTREAM_KEY), false);

  const withoutCsrf = await f.request('/api/config/export', { method: 'POST', body: { mode: 'raw', password: 'admin-test-password-123' }, csrf: false });
  assert.equal(withoutCsrf.status, 403, withoutCsrf.text);

  const wrongPassword = await f.request('/api/config/export', { method: 'POST', body: { mode: 'raw', password: 'wrong-password-123' } });
  assert.equal(wrongPassword.status, 401, wrongPassword.text);

  const raw = await f.request('/api/config/export', { method: 'POST', body: { mode: 'raw', password: 'admin-test-password-123' } });
  assert.equal(raw.status, 200, raw.text);
  assert.equal(raw.json.config.groups[0].upstreamApiKey, UPSTREAM_KEY);
  assert.equal(raw.json.config.groups[0].virtualApiKeys[0], CLIENT_KEY);

  const created = await f.request('/api/backups', { method: 'POST', body: { label: 'redact' } });
  assert.equal(created.status, 200, created.text);
  const proxiedDownload = await fetch(f.base + '/api/backups/' + encodeURIComponent(created.json.name) + '/download', { headers: { cookie: f.session.cookie, 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(proxiedDownload.status, 403, 'backup download must be local-only');
  const proxiedPassword = await f.request('/api/auth/password', { method: 'POST', body: { currentPassword: 'admin-test-password-123', newPassword: 'another-password-123' }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(proxiedPassword.status, 403, 'password change must be local-only');
  const proxiedState = await f.request('/api/state', { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(proxiedState.status, 403, 'a plaintext proxy needs a configured HTTPS public origin');
  const download = await fetch(f.base + '/api/backups/' + encodeURIComponent(created.json.name) + '/download', { headers: { cookie: f.session.cookie } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') || '', /redacted\.json/);
  const text = await download.text();
  assert.equal(text.includes(UPSTREAM_KEY), false, 'backup download must not contain upstream keys');
  assert.equal(text.includes(CLIENT_KEY), false, 'backup download must not contain virtual keys');
  assert.match(text, /__REDACTED__/);
});

test('first-time setup requires a loopback Host header even behind a local tunnel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mr-admin-setup-host-'));
  const configPath = join(dir, 'local.json');
  await writeFile(configPath, JSON.stringify({
    groups: [{ id: 'smoke', virtualApiKeys: [CLIENT_KEY], routes: { chat: { baseURL: 'http://127.0.0.1:1/v1', upstreamApiKey: 'sk-test-upstream' } }, models: [{ id: 'smoke-model' }] }],
  }));
  await chmod(configPath, 0o600);
  const admin = await createAdmin({
    configPath,
    runDir: join(dir, 'run'),
    authPath: join(dir, 'admin-auth.private.json'),
    adminPort: 0,
    routerPort: () => 0,
    allowedHosts: ['admin.example.com'],
    reload: async () => {},
  });
  await new Promise((resolve, reject) => { admin.once('error', reject); admin.listen(0, '127.0.0.1', () => { admin.off('error', reject); resolve(); }); });
  t.after(async () => { admin.closeAllConnections?.(); await new Promise(resolve => admin.close(resolve)); });
  const port = admin.address().port;
  const attempt = (host, extra = {}) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ password: 'admin-test-password-123' });
    const request = http.request({
      hostname: '127.0.0.1', port, path: '/api/auth/setup', method: 'POST',
      headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text }));
    });
    request.on('error', reject);
    request.end(body);
  });
  const tunnel = await attempt('admin.example.com:' + port);
  assert.equal(tunnel.status, 403, tunnel.text);
  const forwarded = await attempt('127.0.0.1:' + port, { 'x-forwarded-for': '203.0.113.9' });
  assert.equal(forwarded.status, 403, 'forwarded identity headers must never count as local');
  const local = await attempt('127.0.0.1:' + port);
  assert.equal(local.status, 200, local.text);
});

test('model options round trip through the admin API without publishing private settings or key material', async t => {
  const f = await setup(t);
  f.session.csrf = (await f.request('/api/auth/setup', { method: 'POST', body: { password: 'admin-test-password-123' }, csrf: false })).json.csrfToken;
  const envName = 'MODGAZE_TEST_MODEL_FERNET_KEY';
  const before = process.env[envName];
  process.env[envName] = Buffer.alloc(32, 19).toString('base64url') + '=';
  t.after(() => { if (before === undefined) delete process.env[envName]; else process.env[envName] = before; });
  const options = { systemPrompt: '\nline one\nline two </textarea>\n', responseCompatibility: true, fernetKeyEnv: envName };
  const target = '/api/groups/smoke/models';
  const create = await f.request(target, { method: 'POST', body: { model: { id: 'custom', ...options } } });
  assert.equal(create.status, 200);
  const find = async () => (await f.request('/api/state')).json.groups[0].models.find(m => m.id === 'custom');
  const getOptions = model => Object.fromEntries(Object.keys(options).map(k => [k,model[k]]));
  assert.deepEqual(getOptions(await find()), options);
  const raw = await readFile(f.configPath, 'utf8');
  assert.deepEqual(getOptions(JSON.parse(raw).groups[0].models[1]), options);
  assert.ok(!raw.includes(process.env[envName]));
  const {createRouter,compileConfig} = await import('../src/router.mjs');
  for (const invalid of [{systemPrompt: {}},{systemPrompt: 'x'.repeat(65537)},{responseCompatibility: 'false'},{fernetKeyEnv: process.env[envName]},{fernetKey: 'inline-not-supported'}]) {
    const reject = await f.request(target + '/custom', { method: 'PATCH', body: invalid });
    assert.equal(reject.status, 400);
    const bad = JSON.parse(raw); Object.assign(bad.groups[0].models[1], invalid);
    assert.throws(() => compileConfig(bad));
  }
  const server = createRouter(JSON.parse(raw));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try {
    for (const path of ['/v1/models','/v1/models/custom']) {
      const res = await fetch('http://127.0.0.1:'+server.address().port+path, { headers: { authorization: 'Bearer '+CLIENT_KEY } });
      assert.equal(res.status,200); const data = await res.json(); const model = path.endsWith('custom') ? data : data.data.find(m => m.id==='custom');
      for (const k of Object.keys(options)) assert.equal(Object.hasOwn(model,k),false);
      const text = JSON.stringify(data); for (const value of [envName, 'line one', process.env[envName]]) assert.ok(!text.includes(value));
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  const patch = body => f.request(target + '/custom', { method: 'PATCH', body });
  assert.equal((await patch({ name:'rename only' })).status,200); assert.deepEqual(getOptions(await find()), options);
  assert.equal((await patch({systemPrompt:'', responseCompatibility:false, fernetKeyEnv:null})).status,200);
  assert.deepEqual(getOptions(await find()), {systemPrompt:null,responseCompatibility:false,fernetKeyEnv:null});
});
