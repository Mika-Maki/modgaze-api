import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMergedAffinity } from '../src/merged-affinity.mjs';

const routes = ['a', 'b', 'c'].map(id => ({ id }));
const fingerprint = route => route.id;
const request = (affinity, overrides = {}) => affinity.select({ owner: 'owner-a', scope: 'chat', idempotencyKey: 'operation', routes, fingerprint, ...overrides });

test('affinity is stable across concurrent retries, reordered candidates and same-config restarts', async () => {
  const affinity = createMergedAffinity();
  const selected = request(affinity);
  const repeated = await Promise.all(Array.from({ length: 40 }, async () => request(affinity)));
  assert.ok(repeated.every(route => route === selected));
  assert.equal(request(affinity, { routes: [...routes].reverse() }), selected);
  assert.equal(request(createMergedAffinity(), { routes: [...routes].reverse() }), selected);
  assert.equal(affinity.size, 1);
});

test('live affinity survives candidate additions and rejects removal without silently rerouting', () => {
  const affinity = createMergedAffinity();
  const selected = request(affinity);
  assert.equal(request(affinity, { routes: [...routes, { id: 'new-upstream' }] }), selected);
  const remaining = routes.filter(route => route !== selected);
  assert.throws(() => request(affinity, { routes: remaining }), { status: 409, type: 'idempotency_error' });
  assert.equal(request(affinity), selected);
});

test('Responses resource pinning takes precedence on first selection and conflicts fail closed', () => {
  const affinity = createMergedAffinity();
  assert.equal(request(affinity, { preferredFingerprint: 'b' }), routes[1]);
  assert.equal(request(affinity), routes[1]);
  assert.throws(() => request(affinity, { preferredFingerprint: 'a' }), { status: 409 });
  assert.throws(() => request(createMergedAffinity(), { preferredFingerprint: 'missing' }), { status: 409 });
});

test('owner, scope and operation have separate bindings; absent keys do not consume capacity', () => {
  const affinity = createMergedAffinity();
  request(affinity);
  request(affinity, { owner: 'owner-b' });
  request(affinity, { scope: 'responses' });
  request(affinity, { idempotencyKey: 'operation-2' });
  assert.equal(request(affinity, { idempotencyKey: undefined }), undefined);
  assert.equal(affinity.size, 4);
  for (const value of ['', [], null, 'x'.repeat(8193)]) assert.throws(() => request(affinity, { idempotencyKey: value }), { status: 400 });
});

test('capacity rejects new work rather than evicting live retries; fixed expiry frees capacity', () => {
  let clock = 100;
  const affinity = createMergedAffinity({ maxEntries: 1, ttlMs: 50, now: () => clock });
  const selected = request(affinity);
  assert.throws(() => request(affinity, { idempotencyKey: 'second' }), { status: 503 });
  clock = 149;
  assert.equal(request(affinity), selected);
  clock = 150;
  assert.equal(affinity.size, 0);
  request(affinity, { idempotencyKey: 'second' });
  assert.equal(affinity.size, 1);
});

test('clock rollback cannot reorder expiry or bypass an active binding', () => {
  let clock = 100;
  const affinity = createMergedAffinity({ ttlMs: 50, now: () => clock });
  request(affinity);
  clock = 10;
  request(affinity, { idempotencyKey: 'second' });
  clock = 150;
  assert.equal(affinity.size, 0);
});

test('affinity rejects invalid limits and empty candidates', () => {
  for (const options of [{ maxEntries: 0 }, { maxEntries: 1.5 }, { ttlMs: 0 }, { ttlMs: Infinity }]) assert.throws(() => createMergedAffinity(options));
  assert.throws(() => request(createMergedAffinity(), { routes: [] }), { status: 409 });
});

test('localhost account-scoped idempotency executes concurrent affinity retries only once', async t => {
  const operations = new Map();
  let executions = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) {}
    const key = JSON.stringify([req.headers.authorization, req.headers['idempotency-key']]);
    if (!operations.has(key)) operations.set(key, ++executions);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ execution: operations.get(key) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const affinity = createMergedAffinity();
  const send = async () => {
    const route = request(affinity);
    const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST', headers: { authorization: 'Bearer fake-' + route.id, 'idempotency-key': 'same-operation' }, body: 'same body' });
    return response.json();
  };
  const results = await Promise.all(Array.from({ length: 12 }, send));
  assert.equal(executions, 1);
  assert.ok(results.every(result => result.execution === 1));
});

test('uncommitted selections take no capacity; owner limits span protocols and expire with live bindings', () => {
  let now = 0;
  const affinity = createMergedAffinity({maxEntries:2, ttlMs:10, now:() => now});
  const options = {owner:'a', scope:'chat', idempotencyKey:'one', routes, fingerprint};
  const first = affinity.prepare(options);
  const otherRoute = affinity.prepare({...options, preferredFingerprint:routes.find(route => route !== first.route).id});
  assert.equal(affinity.size, 0);
  first.commit();
  assert.throws(() => otherRoute.commit(), {status:409});
  assert.throws(() => affinity.select({...options, scope:'responses'}), {status:503});
  assert.equal(affinity.select(options), first.route);
  affinity.select({...options, owner:'b'});
  assert.equal(affinity.size, 2);
  assert.equal(affinity.capacityRejections, 1);
  now = 10;
  affinity.select({...options, idempotencyKey:'two'});
  assert.equal(affinity.size, 1);
});
