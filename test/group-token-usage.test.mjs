import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createTokenUsageStore } from '../src/token-usage.mjs';
import { createAdmin } from '../src/admin.mjs';

const keyA = createHash('sha256').update('group-usage-key-a').digest('hex');

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'modgaze-group-tokens-'));
  const store = createTokenUsageStore({ directory, ...options });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store };
}

test('group usage aggregates in the same transaction, deduplicates retries and keeps global/key totals unchanged', async t => {
  let time = new Date(2026, 10, 12, 10).getTime();
  const { store } = await fixture(t, { now: () => time });
  const record = { requestId: 'group-request-a', keyId: keyA, group: 'alpha', usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40, totalTokens: 120 } };
  assert.equal((await store.record(record)).recorded, true);
  assert.equal((await store.record(record)).recorded, false, 'retried request is counted once for the group too');
  await store.record({ requestId: 'group-request-b', keyId: keyA, group: 'beta', usage: { inputTokens: 7, outputTokens: 3 } });
  await store.record({ requestId: 'group-request-c', keyId: keyA, group: 'alpha', usage: { totalTokens: 10 } });

  const usage = await store.groupsSnapshot({ groups: ['alpha', 'beta', 'empty', 'alpha'] });
  assert.equal(usage.day, '2026-11-12');
  assert.equal(typeof usage.timeZone, 'string');
  assert.deepEqual(Object.keys(usage.groups), ['alpha', 'beta', 'empty'], 'duplicate IDs collapse and unknown groups are zero-filled');
  assert.equal(usage.groups.alpha.total.totalTokens, 120 + 10);
  assert.equal(usage.groups.alpha.total.inputTokens, 100);
  assert.equal(usage.groups.alpha.total.outputTokens, 20);
  assert.equal(usage.groups.alpha.total.cachedTokens, 40);
  assert.equal(usage.groups.alpha.total.requests, 2);
  assert.deepEqual(usage.groups.alpha.today, usage.groups.alpha.total);
  assert.equal(usage.groups.beta.total.totalTokens, 10);
  assert.equal(usage.groups.beta.total.observed.totalTokens, 0, 'derived totals keep the observed flags');
  assert.deepEqual(usage.groups.empty.total, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0, observed: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 } });

  const global = await store.snapshot();
  assert.equal(global.total.totalTokens, 140, 'group rows must not be added to the global identity');
  assert.equal((await store.snapshot({ keyId: keyA })).total.totalTokens, 140);
  assert.equal((await store.check(keyA, { totalTokens: 141 })).total.totalTokens, 140);

  time = new Date(2026, 10, 13, 1).getTime();
  const nextDay = await store.groupsSnapshot({ groups: ['alpha'] });
  assert.equal(nextDay.groups.alpha.today.totalTokens, 0, 'group day counters reset at local midnight');
  assert.equal(nextDay.groups.alpha.total.totalTokens, 130);
});

test('requests without a group or with an unusable group name still record global and key usage', async t => {
  const { store } = await fixture(t);
  await store.record({ requestId: 'no-group', keyId: keyA, usage: { totalTokens: 4 } });
  await store.record({ requestId: 'bad-group', keyId: keyA, group: 'bad\u0000name', usage: { totalTokens: 6 } });
  const usage = await store.groupsSnapshot({ groups: [] });
  assert.deepEqual(usage.groups, {});
  assert.equal((await store.snapshot()).total.totalTokens, 10);
  await assert.rejects(store.groupsSnapshot({ groups: ['ok', ''] }), TypeError);
  await assert.rejects(store.groupsSnapshot({ groups: 'alpha' }), TypeError);
});

async function adminFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'modgaze-group-admin-'));
  const store = createTokenUsageStore({ directory: join(directory, 'token-usage') });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({
    groups: [
      { id: 'alpha', virtualApiKeys: ['mr-group-alpha-key'], upstreamApiKey: 'sk-alpha', routes: { chat: { baseURL: 'http://127.0.0.1:1/v1' } }, models: [{ id: 'alpha-model' }] },
      { id: 'paused', enabled: false, virtualApiKeys: ['mr-group-paused-key'], upstreamApiKey: 'sk-paused', routes: { chat: { baseURL: 'http://127.0.0.1:1/v1' } }, models: [{ id: 'paused-model' }] },
    ],
  }), { mode: 0o600 });
  await chmod(configPath, 0o600);
  const server = await createAdmin({ configPath, authPath: join(directory, 'auth.json'), runDir: join(directory, 'run'), adminPort: 0, tokenUsageStore: store });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'group-usage-admin-password' }) });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.getSetCookie()[0].split(';')[0];
  const { csrfToken } = await setup.json();
  return { base, cookie, store, csrfToken, configPath };
}

test('GET /api/token-usage/groups requires a session and reports every configured group in one read', async t => {
  const f = await adminFixture(t);
  await f.store.record({ requestId: 'admin-group-a', keyId: keyA, group: 'alpha', usage: { inputTokens: 30, outputTokens: 5, cachedTokens: 10, totalTokens: 35 } });
  const denied = await fetch(f.base + '/api/token-usage/groups');
  assert.equal(denied.status, 401);
  const response = await fetch(f.base + '/api/token-usage/groups', { headers: { cookie: f.cookie } });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.deepEqual(Object.keys(payload.usage.groups).sort(), ['alpha', 'paused'], 'disabled groups stay visible');
  assert.equal(payload.usage.groups.alpha.today.totalTokens, 35);
  assert.equal(payload.usage.groups.alpha.total.inputTokens, 30);
  assert.equal(payload.usage.groups.paused.total.totalTokens, 0);
  assert.equal(typeof payload.usage.day, 'string');
});

test('renaming preserves the old ledger including in-flight writes; reusing the name and cloning start fresh', async t => {
  const f = await adminFixture(t);
  const headers = { cookie: f.cookie, 'x-csrf-token': f.csrfToken, 'content-type': 'application/json' };
  const mutate = async (method, path, body) => {
    const response = await fetch(f.base + path, { method, headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  const totals = async () => {
    const response = await fetch(f.base + '/api/token-usage/groups', { headers });
    assert.equal(response.status, 200);
    return Object.fromEntries(Object.entries((await response.json()).usage.groups).map(([id, u]) => [id, u.total.totalTokens]));
  };
  const record = (id, group, totalTokens) => f.store.record({ requestId: id, keyId: keyA, group, usage: { totalTokens } });
  await record('before', 'alpha', 37);
  await mutate('PATCH', '/api/groups/alpha', { newId: 'renamed' });
  await mutate('POST', '/api/groups', { id: 'alpha', models: ['fresh'], upstreamApiKey: 'synthetic-upstream', routes: { chat: { baseURL: 'http://127.0.0.1:1' } } });
  await mutate('POST', '/api/groups/renamed/clone', { id: 'copy' });
  await record('late-request-from-old-config', 'alpha', 5);
  assert.deepEqual(await totals(), { renamed: 42, paused: 0, alpha: 0, copy: 0 });
  const raw = JSON.parse(await readFile(f.configPath, 'utf8'));
  const fresh = raw.groups.find(g => g.id === 'alpha');
  await f.store.record({ requestId: 'fresh-request', keyId: keyA, group: fresh.id, groupUsageIdentity: fresh.groupUsageIdentity, usage: { totalTokens: 3 } });
  await mutate('PATCH', '/api/groups/alpha', { newId: 'again' });
  assert.deepEqual(await totals(), { renamed: 42, paused: 0, again: 3, copy: 0 });
  assert.equal((await f.store.snapshot()).total.totalTokens, 45);
});

async function browserModule(path, bindings = {}) {
  const source = await readFile(new URL('../public/assets/js/' + path, import.meta.url), 'utf8');
  const names = [...source.matchAll(/export\s*\{([^}]+)\};/g)].flatMap(match => match[1].split(',').map(name => name.trim()));
  names.push(...[...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]));
  const script = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
    .replace(/export\s*\{[^}]+\};/g, '').replace(/export\s+(?=(?:async\s+)?function)/g, '');
  return vm.runInNewContext(script + '\n;({' + names.join(',') + '});', bindings, { filename: path });
}

const usage = {
  day: '2026-11-12', timeZone: 'Asia/Shanghai',
  groups: {
    alpha: {
      today: { inputTokens: 1200, outputTokens: 300, cachedTokens: 400, totalTokens: 1500, requests: 3, observed: { inputTokens: 3, outputTokens: 3, cachedTokens: 2, totalTokens: 2 } },
      total: { inputTokens: 5000, outputTokens: 900, cachedTokens: 700, totalTokens: 5900, requests: 9, observed: { inputTokens: 9, outputTokens: 9, cachedTokens: 4, totalTokens: 5 } },
    },
    silent: {
      today: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 2, observed: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 1 } },
      total: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 2, observed: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 1 } },
    },
  },
};

test('group card line and detail panel render per-group counters with dashes for missing components', async () => {
  const nodes = [{ dataset: { groupTokenUsage: 'alpha' }, innerHTML: '' }, { dataset: { groupTokenUsage: 'missing' }, innerHTML: '' }];
  const panels = [{ dataset: { groupTokenPanel: 'alpha' }, innerHTML: '' }];
  const document = {
    querySelector: () => null,
    querySelectorAll: selector => selector === '[data-group-token-usage]' ? nodes : selector === '[data-group-token-panel]' ? panels : [],
  };
  const core = await browserModule('core.js', { document });
  Object.assign(core.app, { csrf: 'session', groupTokenUsageSession: 'session', groupTokenUsage: usage });
  assert.equal(core.renderGroupTokenLine('alpha'), 'Token 今日 1,500 · 累计 5,900');
  assert.equal(core.renderGroupTokenLine('missing'), '暂无 Token 统计');
  assert.equal(core.renderGroupTokenLine('silent'), 'Token 今日 0 · 累计 0', 'upstream-reported zero totals stay visible');
  assert.match(core.renderGroupTokenUsage('silent'), /In <b>—<\/b>.*Out <b>—<\/b>/, 'unobserved input/output components stay dashes instead of being estimated');
  const panel = core.renderGroupTokenUsage('alpha');
  assert.match(panel, /In <b>1,200<\/b>/);
  assert.match(panel, /Out <b>300<\/b>/);
  assert.match(panel, /Cached <b>400<\/b>/);
  assert.match(panel, /2026-11-12 · 日界时区 Asia\/Shanghai/);
  assert.doesNotMatch(panel, /undefined/);
  assert.match(core.renderGroupTokenUsage('missing'), /—/);
  core.updateGroupTokenUsage();
  assert.equal(nodes[0].innerHTML, 'Token 今日 1,500 · 累计 5,900');
  assert.equal(nodes[1].innerHTML, '暂无 Token 统计');
  assert.match(panels[0].innerHTML, /In <b>1,200<\/b>/);

  core.app.groupTokenUsageSession = 'other-session';
  assert.equal(core.renderGroupTokenLine('alpha'), '暂无 Token 统计', 'another admin session cannot read the previous counters');
  core.app.groupTokenUsageLoading = true;
  assert.equal(core.renderGroupTokenLine('alpha'), 'Token 载入中…');
  core.app.groupTokenUsageLoading = false;
  core.app.groupTokenUsageError = '暂时不可用';
  assert.equal(core.renderGroupTokenLine('alpha'), 'Token 暂不可用');
});
