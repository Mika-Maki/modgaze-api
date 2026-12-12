import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { createRouter } from '../src/router.mjs';

const key = 'mr-deadline-test';
const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, check, requestTimeoutMs, finishChatStream) {
  const baseURL = await listen(t, http.createServer((req, res) => { req.resume(); res.end('{}'); }));
  const dispatch = t.mock.method(http, 'request'); // fetch uses a separate downstream transport.
  const config = { requestTimeoutMs, rateLimits: { api: { maxConcurrent: 1 } }, groups: [{
    id: 'deadline', virtualApiKeys: [key], upstreamApiKey: 'deadline-upstream',
    virtualKeyMeta: { [createHash('sha256').update(key).digest('hex').slice(0, 16)]: { tokenLimits: { totalTokens: 1 } } },
    models: [{ id: 'm' }], routes: { chat: { baseURL } },
  }] };
  const base = await listen(t, createRouter(config, { tokenUsageStore: { check, finishChatStream } }));
  return { base, dispatch, post: (body = {}) => fetch(base + '/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model: 'm', ...body }), signal: AbortSignal.timeout(5000),
  }) };
}

test('a pending quota check times out and releases admission before the check settles', async t => {
  let allow, checks = 0;
  const gate = new Promise(resolve => { allow = resolve; });
  t.after(allow);
  const f = await fixture(t, () => { checks++; return gate; }, 200);
  const response = await f.post();
  assert.equal(checks, 1);
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.type, 'timeout_error');
  const models = await fetch(f.base + '/v1/models', { headers });
  assert.equal(models.status, 200, 'the only admission slot is available with quota still pending');
  await models.text();
  allow();
  await tick();
  assert.equal(f.dispatch.mock.callCount(), 0, 'late quota success cannot dispatch');
});

test('metered Chat admission settling after the local deadline releases the unsent request', async t => {
  let release, admitted;
  const finished = [];
  const pending = new Promise(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, (_key, _limits, _billing, _currency, row) => {
    admitted = row;
    return pending;
  }, 200, result => finished.push(result));
  const response = await f.post({stream:true});
  assert.equal(response.status, 504);
  await response.text();
  assert.deepEqual(finished, []);
  release();
  await tick();
  assert.equal(f.dispatch.mock.callCount(), 0);
  assert.deepEqual(finished, [{requestId:admitted.requestId, outcome:'rejected', usage:undefined}]);
});

test('a quota success in the same event-loop turn as deadline exhaustion cannot dispatch', async t => {
  const now = Date.now;
  const requestTimeoutMs = 5000;
  const f = await fixture(t, () => {
    // Advance the wall clock without running timers: the dispatch guard must check the deadline itself.
    t.mock.method(Date, 'now', () => now() + requestTimeoutMs);
  }, requestTimeoutMs);
  const response = await f.post();
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.type, 'timeout_error');
  assert.equal(f.dispatch.mock.callCount(), 0);
});
