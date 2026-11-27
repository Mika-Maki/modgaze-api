import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createGroupRoutes } from '../src/admin-routes-groups.mjs';
import { createGroupTest, probeModelProtocols } from '../src/admin-probe.mjs';

const protocols = ['chat', 'responses', 'messages', 'embeddings', 'images', 'google'];
const source = await readFile(new URL('../public/assets/js/model-discovery.js', import.meta.url), 'utf8');
function ui(group, api) {
  const fields = { id: { value: 'new-model' }, upstreamModel: { value: '' }, inheritProtocols: { checked: true } };
  const bindings = group.upstreams.map(u => ({ name: 'upstreamIds', value: u.id, checked: u.id === 'b' }));
  const choices = protocols.map(value => ({ value, checked: false }));
  const probes = protocols.map(value => ({ value, checked: false }));
  const button = {}, status = {}, listeners = {};
  const form = {
    dataset: { group: group.id },
    querySelector(s) {
      if (s === '[data-probe-run]') return button;
      if (s === '[data-probe-status]' || s === '[data-catalog-status]') return status;
      return fields[s.match(/name="([^"]+)/)?.[1]] ?? null;
    },
    querySelectorAll(s) { return s.includes('upstreamIds') ? bindings : s.includes('probeProtocol') ? probes : choices; },
    addEventListener(name, fn) { listeners[name] = fn; },
    removeEventListener(name) { delete listeners[name]; },
  };
  const feature = vm.runInNewContext(source.replace(/^import .*;$/gm, '').replace(/export function/g, 'function') + ';({mountModelCatalog})', { api, AbortController, PROTOCOL_LABEL: Object.fromEntries(protocols.map(p => [p,p])), window: { confirm: () => true } });
  const close = feature.mountModelCatalog(form, group);
  return { fields, bindings, choices, probes, status, close, run() { listeners.click({ target: { closest: s => s === '[data-probe-run]' ? button : null } }); }, change(binding) { listeners.change({ target: binding }); } };
}
async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function until(predicate) {
  for (let n = 0; n < 200; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('UI did not finish its mock request');
}

test('UI draft binding B reaches the real admin API and only local upstream B; discovery and tests retain context headers', async t => {
  const calls = [];
  const upstream = await listen(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'new-model' }] } : { choices: [{ message: { role: 'assistant', content: 'mock' } }] }));
  });
  const group = { id: 'g', type: 'merged', routes: {}, apiKeys: [], virtualApiKeys: [], models: [{ id: 'saved', upstreamIds: ['b'] }], upstreams: ['a','b'].map(id => ({ id, protocol: 'chat', baseURL: upstream + '/' + id + '/v1', apiKeys: ['synthetic-' + id], project: 'project-' + id, organization: 'org-' + id })) };
  const store = { readVersioned: async () => ({ raw: { groups: [group] }, resolved: { groups: [group] } }) };
  const sendJson = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const routes = createGroupRoutes({ store, sendJson, readJson: async req => { let body = ''; for await (const chunk of req) body += chunk; return JSON.parse(body); } });
  const admin = await listen(t, (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    routes.handleGroups(req, res, url.pathname.split('/').filter(Boolean), url).catch(error => sendJson(res, error.status || 500, { error: error.message }));
  });
  const requests = [];
  const api = async (path, options) => {
    requests.push(JSON.parse(JSON.stringify(options.body)));
    const response = await fetch(admin + path, { method: options.method, body: JSON.stringify(options.body), headers: { 'content-type': 'application/json' }, signal: options.signal });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value;
  };
  const h = ui(group, api); t.after(h.close);
  h.probes.find(p => p.value === 'chat').checked = true; h.run();
  await until(() => h.status.textContent?.includes('已确认'));
  assert.deepEqual(requests[0], { model: 'new-model', protocols: ['chat'], upstreamIds: ['b'] });
  assert.deepEqual(calls.map(c => c.path), ['/b/v1/chat/completions']);
  assert.equal(h.choices.find(c => c.value === 'chat').checked, true);
  assert.deepEqual(group.models, [{ id: 'saved', upstreamIds: ['b'] }], 'probe must not persist the draft');
  await api('/api/groups/g/discover', { method: 'POST', body: { protocol: 'chat', upstreamId: 'b' } });
  const groupTest = createGroupTest({ store });
  for (const mode of ['models','generate']) assert.equal((await groupTest({ id: 'g', model: 'saved', protocol: 'chat', mode })).ok, true);
  assert.deepEqual(calls.map(c => c.path), ['/b/v1/chat/completions', '/b/v1/models', '/b/v1/models', '/b/v1/chat/completions']);
  for (const call of calls) {
    assert.equal(call.headers.authorization, 'Bearer synthetic-b');
    assert.equal(call.headers['openai-project'], 'project-b');
    assert.equal(call.headers['openai-organization'], 'org-b');
  }
  const before = calls.length;
  await assert.rejects(api('/api/groups/g/probe-protocols', { method: 'POST', body: { model: 'new-model', protocols: ['chat'], upstreamIds: ['missing'] } }), /已保存/);
  assert.equal(calls.length, before);
});

test('binding changes cancel pending probes, refresh protocols and discard late positives', async () => {
  const group = { id: 'g', type: 'merged', upstreams: [{ id: 'a', protocol: 'messages' }, { id: 'b', protocol: 'chat' }, { id: 'disabled', protocol: 'google', enabled: false }] };
  let resolve, signal;
  const h = ui(group, (_path, options) => { signal = options.signal; return new Promise(done => { resolve = done; }); });
  const chat = h.probes.find(p => p.value === 'chat'), messages = h.probes.find(p => p.value === 'messages');
  assert.equal(chat.disabled, false); assert.equal(messages.disabled, true);
  chat.checked = true; h.run();
  h.bindings[1].checked = false; h.bindings[0].checked = true; h.change(h.bindings[0]);
  assert.equal(signal.aborted, true); assert.equal(chat.disabled, true); assert.equal(chat.checked, false); assert.equal(messages.disabled, false);
  resolve({ protocols: ['chat'], results: [{ protocol: 'chat', state: 'supported' }] });
  await new Promise(done => setImmediate(done));
  assert.equal(h.fields.inheritProtocols.checked, true); assert.equal(h.choices.some(c => c.checked), false);
  h.bindings[0].checked = false; h.change(h.bindings[0]);
  assert.equal(chat.disabled, false); assert.equal(messages.disabled, false);
  assert.equal(h.probes.find(p => p.value === 'google').disabled, true); h.close();
});

test('draft binding validates IDs before spending and overrides only merged saved bindings', async () => {
  const group = { type: 'merged', upstreams: [{ id: 'a', protocol: 'chat', baseURL: 'https://a.invalid', apiKeys: ['synthetic-a'] }, { id: 'b', protocol: 'chat', baseURL: 'https://b.invalid', apiKeys: ['synthetic-b'] }, { id: 'off', enabled: false, protocol: 'chat', baseURL: 'https://off.invalid', apiKeys: ['synthetic-off'] }], models: [{ id: 'saved', upstreamIds: ['a'] }] };
  const calls = [], options = { fetchImpl: async url => { calls.push(url.hostname); return Response.json({ choices: [{ message: { role: 'assistant' } }] }); } };
  for (const upstreamIds of [['missing'], ['b','b'], 'b', null, ['off']]) await assert.rejects(probeModelProtocols(group, { model: 'saved', protocols: ['chat'], upstreamIds }, options));
  await assert.rejects(probeModelProtocols({ ...group, type: 'standard' }, { model: 'saved', protocols: ['chat'], upstreamIds: [] }, options));
  assert.equal(calls.length, 0);
  await probeModelProtocols(group, { model: 'saved', protocols: ['chat'], upstreamIds: ['b'] }, options);
  await probeModelProtocols(group, { model: 'saved', protocols: ['chat'], upstreamIds: [] }, options);
  await probeModelProtocols(group, { model: 'saved', protocols: ['chat'] }, options);
  assert.deepEqual(calls, ['b.invalid', 'a.invalid', 'a.invalid']);
  assert.deepEqual(group.models[0].upstreamIds, ['a']);
});
