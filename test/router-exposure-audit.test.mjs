import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compileConfig, createRouter } from '../src/router.mjs';
import { validateResourceReferences } from '../src/resource-policy.mjs';

function group(id, baseURL) {
  return {
    id, virtualApiKeys: ['fixture-client'], upstreamApiKey: 'fixture-upstream',
    routes: { responses: { baseURL } }, models: [{ id: 'fixture-model' }],
  };
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

test('duplicate inbound keys fail configuration validation in either group order', () => {
  const active = group('active', 'http://127.0.0.1');
  const disabled = { ...active, id: 'disabled', enabled: false };
  for (const groups of [[disabled, active], [active, disabled]]) {
    assert.throws(() => compileConfig({ groups }), /Duplicate API key/);
  }
});

test('untracked shell resources and abbreviated response item references fail validation', () => {
  for (const environment of [
    { type: 'container_reference', container_id: 'fixture-container' },
    { type: 'container_auto', file_ids: ['fixture-file'] },
    { type: 'container_auto', skills: [{ type: 'skill_reference', skill_id: 'fixture-skill' }] },
  ]) {
    assert.throws(() => validateResourceReferences({ tools: [{ type: 'shell', environment }] }, 'responses'), { status: 403 });
  }
  assert.throws(() => validateResourceReferences({ input: [{ id: 'fixture-item' }] }, 'responses'), { status: 400 });
  for (const environment of [{ type: 'local' }, { type: 'container_auto', file_ids: [] }]) {
    validateResourceReferences({
      input: [{ role: 'user', content: 'ordinary text' }],
      tools: [{ type: 'shell', environment }],
    }, 'responses');
  }
});

test('upstream receives canonical JSON and failed configuration reload preserves admission', async t => {
  const messages = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    messages.push({ type: req.headers['content-type'], body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  }));
  const active = group('active', upstream);
  const router = createRouter({ groups: [active] });
  const origin = await listen(t, router);
  assert.throws(() => router.reload({ groups: [{ ...active, id: 'disabled', enabled: false }, active] }), /Duplicate API key/);
  const body = { model: 'fixture-model', input: 'hello' };
  const response = await fetch(origin + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer fixture-client', 'content-type': 'text/plain' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(messages, [{ type: 'application/json', body }]);
});
