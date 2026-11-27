import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function browserModule(path, bindings = {}) {
  const source = await readFile(new URL('../public/assets/js/' + path, import.meta.url), 'utf8');
  const names = [...source.matchAll(/export\s*\{([^}]+)\};/g)].flatMap(match => match[1].split(',').map(name => name.trim()));
  names.push(...[...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]));
  const script = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '').replace(/export\s*\{[^}]+\};/g, '').replace(/export\s+(?=(?:async\s+)?function)/g, '');
  return vm.runInNewContext(script + '\n;({' + names.join(',') + '});', { Date, Intl, ...bindings }, { filename: path });
}
const plain = value => JSON.parse(JSON.stringify(value));
const limits = { totalTokens: 1000, inputTokens: 600, outputTokens: 400, cachedTokens: 200, dayTokens: 500 };
const emptyLimits = Object.fromEntries(Object.keys(limits).map(name => [name, 0]));
const usage = { day: '2026-11-11', timeZone: 'Asia/Singapore', today: { inputTokens: 12, outputTokens: 8, cachedTokens: 5, totalTokens: 20, requests: 2 }, total: { inputTokens: 120, outputTokens: 80, cachedTokens: 50, totalTokens: 200, requests: 20 } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function usageHarness() {
  const document = { querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {} } };
  const core = await browserModule('core.js', { document });
  Object.assign(core.app, { authenticated: true, csrf: 'session', viewSequence: 1 });
  const node = { innerHTML: '' };
  const dashboard = await browserModule('views/dashboard.js', { ...core, $$: () => [node] });
  const calls = [], replies = [];
  const data = await browserModule('data.js', { ...core, document, updateTokenUsage: dashboard.updateTokenUsage, api: async path => { calls.push(path); const response = await replies.shift(); if (response instanceof Error) throw response; return response; } });
  return { ...core, ...dashboard, ...data, node, calls, replies };
}

test('homepage requests persisted usage on every visit and displays server day, In, Out and Cached without double counting', async () => {
  const h = await usageHarness();
  assert.match(h.renderTokenUsage(), /DayToken/);
  assert.match(h.renderTokenUsage(), /TotalToken/);
  assert.doesNotMatch(h.renderTokenUsage(), /<strong>0<\/strong>/);
  h.replies.push({ usage });
  assert.equal(await h.loadTokenUsage(), true);
  assert.deepEqual(h.calls, ['/api/token-usage']);
  for (const label of ['DayToken', 'TotalToken', 'In', 'Out', 'Cached', 'Asia/Singapore', '2026-11-11', 'Total = In + Out']) assert.ok(h.node.innerHTML.includes(label));
  assert.match(h.node.innerHTML, /<strong>20<\/strong>/);
  assert.match(h.node.innerHTML, /<strong>200<\/strong>/);
  h.app.route = { name: 'keys' };
  assert.equal(await h.loadTokenUsage(), false);
  h.app.route = { name: 'overview' }; h.app.viewSequence += 1;
  h.replies.push({ usage: { ...usage, total: { ...usage.total, totalTokens: 201 } } });
  assert.equal(await h.loadTokenUsage(), true);
  assert.equal(h.calls.length, 2);
  assert.match(h.node.innerHTML, /<strong>201<\/strong>/);
});

test('usage failures preserve the last successful values and unknown usage remains dashes', async () => {
  const h = await usageHarness();
  h.replies.push(new Error('offline'));
  assert.equal(await h.loadTokenUsage(), false);
  assert.match(h.node.innerHTML, /暂时无法加载用量/);
  assert.match(h.node.innerHTML, /<strong>—<\/strong>/);
  h.replies.push({ usage }); await h.loadTokenUsage();
  h.replies.push({ usage: { ...usage, total: {} } });
  assert.equal(await h.loadTokenUsage(), false);
  assert.match(h.node.innerHTML, /保留上次用量/);
  assert.equal(h.app.tokenUsage, usage);
});

test('late usage reads cannot affect another route, a newer visit, or a new login', async () => {
  for (const change of ['route', 'visit', 'session']) {
    const h = await usageHarness(), pending = deferred();
    h.replies.push(pending.promise); const request = h.loadTokenUsage();
    if (change === 'route') h.app.route = { name: 'keys' };
    if (change === 'visit') h.app.viewSequence += 1;
    if (change === 'session') h.app.csrf = 'new-session';
    pending.resolve({ usage });
    assert.equal(await request, false);
    assert.equal(h.app.tokenUsage, null);
  }
  const h = await usageHarness(), pending = deferred();
  h.replies.push(pending.promise, { usage });
  const old = h.loadTokenUsage(); await h.loadTokenUsage();
  pending.resolve({ usage: { ...usage, day: 'stale' } }); await old;
  assert.equal(h.app.tokenUsage.day, usage.day);
});

test('the shipped hub render starts a separate usage refresh on each entry', async () => {
  const h = await usageHarness();
  h.app.data = {};
  const view = { querySelector: () => null }; let refreshes = 0;
  const router = await browserModule('router.js', { ...h, document: { body: { dataset: {} }, querySelector: () => null }, clearTimeout() {}, buildRemaining: () => 0, stopEye() {}, $: selector => selector === '#view' ? view : null, updateChrome() {}, renderHub: () => 'hub', mountHub() {}, applyKeyReveals() {}, filterGroups() {}, filterKeys() {}, updateLiveStats() {}, loadTokenUsage() { refreshes += 1; }, setTimeout() {} });
  router.render(); router.render();
  assert.equal(refreshes, 2);
  assert.equal(h.app.viewSequence, 3);
});

async function formHarness({ ignorePricing = false } = {}) {
  const core = await browserModule('core.js', { document: { querySelector() {}, querySelectorAll: () => [] } });
  core.app.data = { groups: [{ id: 'demo', name: 'Demo', models: [], virtualKeys: [] }] };
  let modal; const calls = [];
  const dialogs = await browserModule('dialogs.js', { ...core, renderModelCatalog: () => '', renderModelProtocolFields: () => '', renderReasoningEditor: () => '', openModal: options => { modal = options; } });
  const forms = await browserModule('forms.js', { ...core, reasoningFromForm: () => ({}), FormData: class { constructor(form) { this.fields = form.fields; } get(name) { return this.fields[name] ?? ''; } getAll() { return ['chat']; } }, api: async (path, options) => { calls.push(plain({ path, ...options })); const model = options.body.model ?? options.body; return { group: { id: 'created', models: [{ id: model.id, pricing: ignorePricing ? undefined : model.pricing }], virtualKeys: [] } }; }, closeModal() {}, loadState: async () => true, navigate() {}, toast() {}, openSecretModal() {} });
  async function submit(kind, overrides = {}, source = 'virtual', dataset = {}) {
    const error = { textContent: '', classList: { add() {}, remove() {} } };
    const form = { dataset: { form: kind, source, keyId: 'key-1', group: 'demo', ...dataset }, fields: { id: 'created', group: 'demo', baseURL: 'http://127.0.0.1:1', upstreamApiKey: 'synthetic', models: 'model', rateRpm: '0', rateMaxConcurrent: '0', ...overrides }, querySelector: selector => selector === '.form-error' ? error : null };
    await forms.handleSubmit({ target: { closest: () => form }, preventDefault() {} });
    return error.textContent;
  }
  return { core, dialogs, calls, submit, get modal() { return modal; } };
}

test('MR creation, clone and edit forms expose five limits and submit them alongside expiry', async () => {
  const h = await formHarness();
  for (const open of [() => h.dialogs.openVirtualKeyModal('demo'), () => h.dialogs.openCreateGroupModal(), () => h.dialogs.openCloneModal(h.core.app.data.groups[0]), () => h.dialogs.openKeyLabelModal({ id: 'key-1', tokenLimits: limits }, 'virtual', 'demo')]) {
    open();
    for (const name of Object.keys(limits)) assert.ok(h.modal.body.includes('name="tokenLimit_' + name + '"'));
    assert.match(h.modal.body, /服务器本地时区/);
    assert.match(h.modal.body, /MR Expires at/);
  }
  const fields = Object.fromEntries(Object.entries(limits).map(([name, amount]) => ['tokenLimit_' + name, String(amount)]));
  for (const kind of ['virtual-key', 'create-group', 'clone-group', 'key-label']) {
    assert.equal(await h.submit(kind, fields), '');
    assert.deepEqual(h.calls.at(-1).body.tokenLimits, limits);
    assert.equal(h.calls.at(-1).body.expiresAt, null);
    assert.equal(await h.submit(kind), '');
    assert.deepEqual(h.calls.at(-1).body.tokenLimits, emptyLimits);
  }
  h.dialogs.openKeyLabelModal({ id: 'direct' }, 'api', 'demo');
  assert.doesNotMatch(h.modal.body, /tokenLimit_/);
  assert.equal(await h.submit('key-label', fields, 'api'), '');
  assert.equal(h.calls.at(-1).body.tokenLimits, undefined);
});

test('negative, fractional, unsafe and nonnumeric MR limits fail before any request', async () => {
  const h = await formHarness();
  for (const name of Object.keys(limits)) for (const value of ['-1', '0.5', '9007199254740992', 'NaN', 'Infinity', 'invalid']) {
    assert.match(await h.submit('virtual-key', { ['tokenLimit_' + name]: value }), /非负安全整数/);
  }
  assert.equal(h.calls.length, 0);
});

test('model editor serializes explicit zero, optional rates, currency and clearing without pricing legacy models', async () => {
  const h = await formHarness();
  const group = h.core.app.data.groups[0];
  const pricing = { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 1.23, cachedInputPerMillion: 0, multiplier: 0.25 };
  group.models.push({ id: 'priced', pricing });
  h.dialogs.openModelModal(group, group.models[0]);
  assert.match(h.modal.body, /value="CNY" selected/);
  assert.match(h.modal.body, /name="pricing_inputPerMillion" value="0"/);
  assert.match(h.modal.body, /name="pricing_multiplier" value="0.25"/);
  const fields = { pricingCurrency: 'CNY', pricing_inputPerMillion: '0', pricing_outputPerMillion: '1.23', pricing_cachedInputPerMillion: '0', pricing_multiplier: '0.25' };
  assert.equal(await h.submit('model', fields), '');
  assert.deepEqual(h.calls.at(-1).body.model.pricing, pricing);
  assert.equal(await h.submit('model', { ...fields, pricing_cachedInputPerMillion: '', pricing_multiplier: '' }), '');
  assert.deepEqual(h.calls.at(-1).body.model.pricing, { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 1.23 });
  await h.submit('model'); assert.equal(h.calls.at(-1).body.model.pricing, undefined);
  await h.submit('model', {}, 'virtual', { modelId: 'priced' }); assert.equal(h.calls.at(-1).body.pricing, null);
  const count = h.calls.length;
  for (const invalid of [{ pricing_outputPerMillion: '' }, { pricing_multiplier: 'NaN' }, { pricingCurrency: 'EUR' }, { pricing_inputPerMillion: '-1' }, { pricing_outputPerMillion: '1000000.000001' }, { pricing_cachedInputPerMillion: '0.0000001' }]) {
    assert.ok(await h.submit('model', { ...fields, ...invalid }));
  }
  assert.equal(h.calls.length, count);
});

test('a successful HTTP response that dropped the tariff is a failed price save', async () => {
  const h = await formHarness({ ignorePricing: true });
  assert.match(await h.submit('model', { pricingCurrency: 'USD', pricing_inputPerMillion: '1', pricing_outputPerMillion: '2' }), /未确认保存模型单价/);
});

test('all MR cap dialogs support independent six-decimal limits; pass-through keys have no billing fields', async () => {
  const h = await formHarness(), group = h.core.app.data.groups[0];
  for (const open of [() => h.dialogs.openVirtualKeyModal(group.id), () => h.dialogs.openCreateGroupModal(), () => h.dialogs.openCloneModal(group), () => h.dialogs.openKeyLabelModal({ id: 'k', billingLimits: { CNY: 2 } }, 'virtual', group.id)]) {
    open(); assert.match(h.modal.body, /name="billingLimit_USD"/); assert.match(h.modal.body, /name="billingLimit_CNY"/);
    assert.match(h.modal.body, /已结算/); assert.match(h.modal.body, /上游账单/);
  }
  assert.match(h.modal.body, /data-billing-currencies="CNY"/); assert.match(h.modal.body, /name="billingLimit_CNY" value="2"/);
  for (const kind of ['virtual-key', 'create-group', 'clone-group', 'key-label']) {
    assert.equal(await h.submit(kind, { billingLimit_USD: '0.000001' }), '');
    assert.deepEqual(h.calls.at(-1).body.billingLimits, { USD: 0.000001 });
    assert.equal(await h.submit(kind), ''); assert.equal(h.calls.at(-1).body.billingLimits, undefined);
  }
  await h.submit('key-label', {}, 'virtual', { billingCurrencies: 'CNY' });
  assert.deepEqual(h.calls.at(-1).body.billingLimits, { CNY: 0 });
  const count = h.calls.length;
  for (const bad of ['9007199.254741', '-1', '1e-7', 'Infinity']) assert.ok(await h.submit('virtual-key', { billingLimit_CNY: bad }));
  assert.equal(h.calls.length, count);
  h.dialogs.openKeyLabelModal({ id: 'k' }, 'api', group.id); assert.doesNotMatch(h.modal.body, /billingLimit_/);
  await h.submit('key-label', { billingLimit_CNY: '2' }, 'api'); assert.equal(h.calls.at(-1).body.billingLimits, undefined);
});

const billing = { today: { USD: 0, CNY: 0.000000001 }, total: { USD: 27.123456789, CNY: 2.5 } };
test('home shows settled native currencies independently, validates new data and preserves the previous snapshot', async () => {
  const h = await usageHarness();
  assert.match(h.renderTokenUsage(), /USD <b>—/);
  h.replies.push({ usage: { ...usage, billing } }); assert.equal(await h.loadTokenUsage(), true);
  assert.match(h.node.innerHTML, /今日已结算费用.*?USD <b>0.00<.*?CNY <b>0.000000001</);
  assert.match(h.node.innerHTML, /累计已结算费用.*?USD <b>27.123456789<.*?CNY <b>2.50</);
  h.replies.push({ usage: { ...usage, billing: { ...billing, total: { USD: -1, CNY: 0 } } } });
  assert.equal(await h.loadTokenUsage(), false); assert.match(h.node.innerHTML, /保留上次用量/); assert.match(h.node.innerHTML, /27.123456789/);
});

test('per-key spend reads only the selected identity, reports failures and ignores detached or logged-out views', async () => {
  for (const outcome of ['success', 'error', 'detach', 'session']) {
    const h = await usageHarness(), pending = deferred(), calls = []; let modal;
    const dialogs = await browserModule('dialogs.js', { ...h, api: async path => { calls.push(path); return pending.promise; }, openModal: options => { modal = options; } });
    dialogs.openKeyUsageModal({ id: 'a/b', label: 'Client' }, 'group west');
    const panel = { isConnected: true, textContent: 'pending', innerHTML: '' };
    const done = modal.onMount({ querySelector: () => panel });
    if (outcome === 'detach') panel.isConnected = false;
    if (outcome === 'session') h.app.csrf = 'different-session';
    pending.resolve(outcome === 'error' ? {} : { usage: { ...usage, billing }, billingLimits: { CNY: 12.5 } });
    await done; assert.deepEqual(calls, ['/api/token-usage?group=group%20west&keyId=a%2Fb']);
    if (outcome === 'success') { assert.match(panel.innerHTML, /USD 不限 · CNY 12.50/); assert.match(panel.innerHTML, /27.123456789/); }
    else if (outcome === 'error') assert.match(panel.textContent, /暂时无法加载/);
    else { assert.equal(panel.innerHTML, ''); assert.equal(panel.textContent, 'pending'); }
  }
});

test('entry build defers deep links, carries focus and rejects stale session or route callbacks', async () => {
  for (const invalidation of ['none', 'logout', 'session', 'route', 'hash', 'detached']) {
    const app = { authenticated: true, csrf: 'session-a', route: { name: 'groups' }, data: {} };
    const location = { hash: '#/groups' };
    const stage = { isConnected: true };
    let remaining = 300;
    let callback;
    let focused = 0;
    const heading = { setAttribute() {}, focus() { focused += 1; } };
    const view = { querySelector: selector => selector === 'h1' ? heading : null };
    const router = await browserModule('router.js', {
      app, location, document: { body: { dataset: {} }, querySelector: () => stage },
      clearTimeout() {}, setTimeout(fn) { callback = fn; return 1; }, buildRemaining: () => remaining,
      $: selector => selector === '#view' ? view : null, updateChrome() {}, renderGroupsPage: () => 'groups',
      stopEye() {}, cleanupOrbit() {}, standDownCrt() {}, loadGroupTokenUsage() {},
      applyKeyReveals() {}, filterGroups() {}, filterKeys() {}, updateLiveStats() {},
    });
    router.render({ focus: true });
    assert.equal(view.innerHTML, undefined);
    assert.equal(focused, 0);
    remaining = 0;
    if (invalidation === 'logout') app.authenticated = false;
    if (invalidation === 'session') app.csrf = 'session-b';
    if (invalidation === 'route') app.route = { name: 'keys' };
    if (invalidation === 'hash') location.hash = '#/keys';
    if (invalidation === 'detached') stage.isConnected = false;
    callback();
    assert.equal(focused, invalidation === 'none' ? 1 : 0, invalidation);
    if (invalidation === 'none') {
      router.render();
      assert.equal(focused, 1, 'background refresh preserves focus');
    } else assert.equal(view.innerHTML, undefined);
  }
});
