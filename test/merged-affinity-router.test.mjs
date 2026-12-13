import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRouter } from '../src/router.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, { dropFirst = false, type = 'merged', routerOptions } = {}) {
  const operations = new Map(), calls = [];
  let executions = 0, dropped = false;
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) {}
    const idem = req.headers['idempotency-key'];
    const key = JSON.stringify([req.url, req.headers.authorization, idem ?? ++executions]);
    if (!operations.has(key)) operations.set(key, idem ? ++executions : executions);
    const execution = operations.get(key);
    calls.push({ path: req.url, key: req.headers.authorization.slice(7), idem, execution });
    if (dropFirst && !dropped) { dropped = true; req.socket.destroy(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ execution, id: 'resp_' + execution, object: 'response', output: [] }));
  });
  const baseURL = await listen(t, upstream);
  const group = { id: 'g', type, virtualApiKeys: ['mr-affinity-client'], models: [{ id: 'm' }] };
  if (type === 'merged') group.upstreams = [
    { id: 'a', protocol: 'chat', baseURL: baseURL + '/a', apiKeys: ['sk-account-a', 'sk-account-b'] },
    { id: 'b', protocol: 'chat', baseURL: baseURL + '/b', apiKeys: ['sk-account-c'] },
  ];
  else { group.routes = { chat: { baseURL } }; group.upstreamApiKey = 'sk-account-a'; }
  const raw = { groups: [group] }, router = createRouter(raw, routerOptions);
  const origin = await listen(t, router);
  const send = async (idem, { target = origin, path = '/v1/chat/completions', body = { model: 'm', messages: [] } } = {}) => {
    const response = await fetch(target + path, { method: 'POST', headers: { authorization: 'Bearer mr-affinity-client', 'content-type': 'application/json', ...(idem === undefined ? {} : { 'idempotency-key': idem }) }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  };
  return { raw, router, origin, baseURL, calls, send, executions: () => executions };
}

for (const type of ['standard', 'merged']) test(type + ': identical concurrent retries execute once in an account-scoped upstream', async t => {
  const f = await fixture(t, { type });
  const responses = await Promise.all(Array.from({ length: 10 }, () => f.send('same-operation')));
  assert.ok(responses.every(response => response.status === 200 && response.json.execution === 1));
  assert.equal(f.executions(), 1);
  assert.equal(new Set(f.calls.map(call => call.key)).size, 1);
});

test('retry after execution and a lost response stays in the original idempotency domain', async t => {
  const f = await fixture(t, { dropFirst: true });
  assert.equal((await f.send('lost-response')).status, 502);
  const retried = await f.send('lost-response');
  assert.equal(retried.status, 200);
  assert.equal(retried.json.execution, 1);
  assert.equal(f.executions(), 1);
});

test('live retries survive reorder/addition, but removed credentials fail without an upstream call', async t => {
  const f = await fixture(t);
  await f.send('reload-operation');
  const original = f.calls.at(-1);
  f.raw.groups[0].upstreams.reverse();
  f.raw.groups[0].upstreams.push({ id: 'new', protocol: 'chat', baseURL: f.baseURL + '/new', apiKeys: ['sk-new-account'] });
  f.router.reload(f.raw);
  assert.equal((await f.send('reload-operation')).json.execution, 1);
  assert.equal(f.calls.at(-1).key, original.key);
  for (const upstream of f.raw.groups[0].upstreams) upstream.apiKeys = upstream.apiKeys.filter(key => key !== original.key);
  f.raw.groups[0].upstreams = f.raw.groups[0].upstreams.filter(upstream => upstream.apiKeys.length);
  f.router.reload(f.raw);
  const before = f.calls.length;
  assert.equal((await f.send('reload-operation')).status, 409);
  assert.equal(f.calls.length, before);
});

test('same configuration on a fresh router preserves first idempotent selection', async t => {
  const f = await fixture(t);
  await f.send('restart-operation');
  const restarted = createRouter(f.raw);
  const target = await listen(t, restarted);
  assert.equal((await f.send('restart-operation', { target })).json.execution, 1);
  assert.equal(f.executions(), 1);
});

test('requests without Idempotency-Key retain the first successful URL/key', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) assert.equal((await f.send()).status, 200);
  assert.deepEqual(f.calls.map(call => call.key), Array(6).fill('sk-account-a'));
});

test('Responses continuation pin and idempotent retry agree on the original URL/key', async t => {
  const f = await fixture(t);
  f.raw.groups[0].upstreams.forEach(upstream => { upstream.protocol = 'responses'; });
  f.router.reload(f.raw);
  const first = await f.send(undefined, { path: '/v1/responses', body: { model: 'm', input: 'hello' } });
  const original = f.calls.at(-1);
  const options = { path: '/v1/responses', body: { model: 'm', input: 'continue', previous_response_id: first.json.id } };
  const second = await f.send('continuation', options);
  const third = await f.send('continuation', options);
  assert.equal(second.status, 200);
  assert.equal(third.status, 200);
  assert.equal(second.json.execution, third.json.execution);
  assert.equal(f.calls.at(-1).key, original.key);
});

test('resource, expanded-body and quota refusals leave affinity capacity available for dispatch', async t => {
  const events = [];
  let denied = true;
  const f = await fixture(t, {routerOptions:{
    logStore: { recordRequest: event => events.push(event) },
    tokenUsageStore:{ check() { if (denied) throw Object.assign(new Error('Quota exhausted'), {status:429}); } },
  }});
  const group = f.raw.groups[0];
  const keyId = createHash('sha256').update(group.virtualApiKeys[0]).digest('hex').slice(0,16);
  group.virtualKeyMeta = { [keyId]:{tokenLimits:{totalTokens:1}} };
  group.models[0].systemPrompt = 'Configured system prompt for dispatch';
  f.raw.maxBodyBytes = 70;
  f.router.reload(f.raw);
  assert.equal((await f.send('authorization', {body:{model:'m', file_id:'unowned'}})).status, 403);
  assert.equal((await f.send('size')).status, 413);
  f.raw.maxBodyBytes = 256;
  f.router.reload(f.raw);
  assert.equal((await f.send('quota')).status, 429);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(events.map(event => [event.affinity.entries, event.affinity.rejectedBeforeSend]), [[0,true],[0,true],[0,true]]);
  assert.equal(events[1].bodyBytes.upstream, 0);
  assert.equal(events[1].bodyBytes.limit, 70);
  denied = false;
  assert.equal((await f.send('quota')).status, 200);
  assert.equal(events.at(-1).affinity.entries, 1);
  assert.equal(events.at(-1).affinity.rejectedBeforeSend, false);
});
