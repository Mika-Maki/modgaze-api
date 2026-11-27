import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { createRouter } from '../src/router.mjs';
import { cleanResponseJSON, responsePrivacyStream } from '../src/response-privacy.mjs';

// Synthetic envelope, not a captured task, credential or decryptable payload.
const token = 'gAAAAA' + 'B'.repeat(92) + '==';
const options = { preserveProtocolPayloads: true };
const clean = value => JSON.parse(cleanResponseJSON(JSON.stringify(value), undefined, options));
const call = name => ({ type: 'function_call', id: 'fc_probe', call_id: 'call_probe',
  namespace: 'collaboration', name, encrypted_function_args: ['message'],
  arguments: JSON.stringify({ message: token }) });
const continuation = { type: 'reasoning', encrypted_content: token, summary: [] };
const assistantState = { type: 'message', role: 'assistant', encrypted_content: token, content: [] };
const agent = { type: 'agent_message', author: '/root', recipient: '/root/probe', content: [
  { type: 'input_text', text: 'NEW_TASK' }, { type: 'encrypted_content', encrypted_content: token },
] };
const frame = value => 'event: ' + value.type + '\r\ndata: ' + JSON.stringify(value) + '\r\n\r\n';
async function transform(text, contentType = 'text/event-stream') {
  let result = '';
  const chunks = [...Buffer.from(text)].map(byte => Buffer.from([byte]));
  for await (const chunk of Readable.from(chunks).pipe(responsePrivacyStream(contentType, 65536, undefined, options))) result += chunk;
  return result;
}

test('Responses protocol payloads survive while ordinary text and private metadata are filtered', () => {
  const output = [call('spawn_agent'), continuation, { type: 'compaction', encrypted_content: token },
    { type: 'message', role: 'assistant', encrypted_content: token, content: [] }, agent,
    { type: 'custom_tool_call', name: 'run', input: token }];
  const doc = clean({ object: 'response', output, note: token, metadata: { encrypted_content: token,
    nested: { type: 'reasoning', encrypted_content: token }, 'x-codex-turn-state': 'hidden', plan_type: 'hidden' },
    'codex.response.metadata': { secret: 'hidden' } });
  assert.deepEqual(doc.output, output);
  assert.equal(doc.note, '[REDACTED]');
  assert.deepEqual(doc.metadata, { nested: { type: 'reasoning' } });
  assert.equal('codex.response.metadata' in doc, false);
  // Previews and non-Responses consumers keep their existing redaction policy.
  assert.equal(JSON.parse(JSON.parse(cleanResponseJSON(JSON.stringify({ output }))).output[0].arguments).message, '[REDACTED]');
});

test('protocol allowlist does not exempt lookalike fields or normal assistant text', () => {
  const doc = clean({ output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: token }], arguments: token },
    { type: 'unknown', encrypted_content: token, arguments: token },
    { ...call('send_message'), note: token, metadata: { arguments: token, encrypted_content: token } },
  ], metadata: { output: [continuation], item: call('spawn_agent') }, arguments: token });
  assert.equal(doc.output[0].content[0].text, '[REDACTED]');
  assert.equal(doc.output[0].arguments, '[REDACTED]');
  assert.deepEqual(doc.output[1], { type: 'unknown', arguments: '[REDACTED]' });
  assert.equal(doc.output[2].note, '[REDACTED]');
  assert.deepEqual(doc.output[2].metadata, { arguments: '[REDACTED]' });
  assert.deepEqual(doc.metadata.output, [{ type: 'reasoning', summary: [] }]);
  assert.equal(JSON.parse(doc.metadata.item.arguments).message, '[REDACTED]');
  assert.equal(doc.arguments, '[REDACTED]');
});

test('opaque arguments, empty encryption markers, duplicate members and numeric wire spelling survive', () => {
  const source = '{"object":"response","id":9007199254740993,"id":1e+1,"output":['
    + '{"arguments":"' + token + '","encrypted_function_args":[],"type":"function_call"}]}';
  assert.equal(cleanResponseJSON(source, undefined, options), source);
  assert.equal(cleanResponseJSON('{"type":"codex.rate_limits","type":"other"}', undefined, options), null);
  const escaped = JSON.stringify({ output: [continuation] }).replaceAll('encrypted_content', '\\u0065ncrypted_content');
  assert.equal(cleanResponseJSON(escaped, undefined, options), escaped);
});

test('all Responses streaming payload shapes survive byte splits and preserve CRLF', async () => {
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: call('spawn_agent') },
    { type: 'response.output_item.done', output_index: 0, item: continuation },
    { type: 'response.content_part.added', part: agent.content[1] },
    { type: 'response.content_part.done', part: agent.content[1] },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_probe', delta: token },
    { type: 'response.function_call_arguments.done', item_id: 'fc_probe', arguments: token },
    { type: 'response.custom_tool_call_input.delta', item_id: 'fc_probe', delta: token },
    { type: 'response.custom_tool_call_input.done', item_id: 'fc_probe', input: token },
    { type: 'response.completed', response: { object: 'response', output: [agent, continuation] } },
  ];
  const wire = events.map(frame).join('') + 'data: [DONE]\r\n\r\n';
  assert.equal(await transform(wire), wire);
  const parts = [token.slice(0, 50), token.slice(50)];
  const split = parts.map(delta => frame({ type: 'response.function_call_arguments.delta', delta })).join('');
  assert.equal(await transform(split), split);
  assert.equal(await transform(frame({ type: 'codex.rate_limits', plan_type: 'hidden' })), '');
  assert.equal((await transform(frame({ type: 'response.output_text.delta', delta: token }))).includes(token), false);
  const header = 'id: ' + token + '\r\n' + frame(events[0]);
  const sanitized = await transform(header);
  assert.ok(sanitized.startsWith('id: [REDACTED]\n'));
  assert.ok(sanitized.includes(token));
});

test('input_items and compaction envelopes retain only actual protocol payloads', async () => {
  for (const value of [{ object: 'list', data: [agent, continuation] },
    { object: 'response.compaction', output: [continuation] }]) {
    const source = JSON.stringify(value);
    assert.equal(await transform(source, 'application/json'), source);
  }
});

test('complete relay preserves task ciphertext in JSON/gzip/SSE with compatibility on or off', async t => {
  const servers = [];
  t.after(async () => { for (const server of servers.reverse()) {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } });
  async function serve(server) {
    servers.push(server); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  let seen = 0;
  const upstream = await serve(http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.deepEqual(request.input, [agent]); seen++;
    const doc = { object: 'response', output: [call(request.metadata.tool), continuation, assistantState], note: token,
      credential: 'diagnostic-local-key', 'codex.response.metadata': { secret: 'hidden' } };
    const wire = request.stream ? frame({ type: 'response.completed', response: doc }) : JSON.stringify(doc);
    res.writeHead(request.metadata.status ?? 200, { 'content-type': request.stream ? 'text/event-stream' : 'application/json',
      'content-encoding': 'gzip', 'x-codex-turn-state': 'hidden' });
    res.end(gzipSync(wire));
  }));
  const router = await serve(createRouter({ groups: [{ id: 'diagnostic', apiKeys: ['diagnostic-local-key'],
    routes: { responses: { baseURL: upstream } }, models: [
      { id: 'plain' }, { id: 'compat', responseCompatibility: true },
    ] }] }));
  for (const model of ['plain', 'compat']) for (const stream of [false, true]) {
    for (const tool of ['spawn_agent', 'send_message', 'followup_task']) {
      const response = await fetch(router + '/v1/responses', { method: 'POST', headers: {
        authorization: 'Bearer diagnostic-local-key', 'content-type': 'application/json',
      }, body: JSON.stringify({ model, stream, input: [agent], metadata: { tool } }) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-codex-turn-state'), null);
      const wire = await response.text();
      const value = JSON.parse(stream ? wire.split('\n').find(line => line.startsWith('data: ')).slice(6) : wire);
      const doc = stream ? value.response : value;
      assert.deepEqual(doc.output, [call(tool), continuation, assistantState]);
      assert.equal(doc.note, '[REDACTED]');
      assert.equal(doc.credential, '[REDACTED]');
      assert.equal('codex.response.metadata' in doc, false);
    }
  }
  const error = await fetch(router + '/v1/responses', { method: 'POST', headers: {
    authorization: 'Bearer diagnostic-local-key', 'content-type': 'application/json',
  }, body: JSON.stringify({ model: 'plain', input: [agent], metadata: { tool: 'spawn_agent', status: 400 } }) });
  assert.equal(error.status, 400);
  assert.equal((await error.text()).includes(token), false);
  assert.equal(seen, 13);
});
