import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuditObserver } from '../src/request-audit.mjs';

async function observe(source, type = 'application/json', size = 71, protocol = 'responses') {
  const seen = [], wire = [];
  const stream = createAuditObserver(type, value => seen.push(value), { tokenUsage: true, protocol });
  stream.on('data', chunk => wire.push(chunk));
  const done = new Promise((resolve, reject) => { stream.on('end', resolve); stream.on('error', reject); });
  const bytes = Buffer.from(source);
  for (let i = 0; i < bytes.length; i += size) stream.write(bytes.subarray(i, i + size));
  stream.end(); await done;
  assert.equal(Buffer.concat(wire).toString(), source);
  return seen;
}

test('bounded projection reads usage after multi-megabyte JSON strings and arrays', async () => {
  const text = JSON.stringify({ output: [{ content: '雪'.repeat(400000), usage: { input_tokens: 999 } }], vectors: Array(100000).fill(1.25), usage: { input_tokens: 12, output_tokens: 7 } });
  assert.ok(Buffer.byteLength(text) > 1024 * 1024);
  assert.deepEqual(await observe(text), [{ inputTokens: 12, outputTokens: 7, totalTokens: 19 }]);
});

test('large SSE frames and byte-split CRLF keep cumulative usage and UTF-8 intact', async () => {
  const large = JSON.stringify({ type: 'response.completed', response: { output: [{ text: 'x'.repeat(1100000) }], usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.deepEqual(await observe('event: response.completed\r\ndata: ' + large + '\r\n\r\ndata: [DONE]\r\n\r\n', 'text/event-stream', 4093), [{ inputTokens: 10, outputTokens: 5, totalTokens: 15 }]);
  assert.deepEqual(await observe('data: {"usage":\r\ndata: {"input_tokens":3,"output_tokens":2}}\r\n\r\n', 'text/event-stream', 1), [{ inputTokens: 3, outputTokens: 2, totalTokens: 5 }]);
});

test('projection observes only validated usage paths and respects duplicate replacement', async () => {
  for (const text of [
    '{"usage":{"input_tokens":3},}',
    '{"usage":{"input_tokens":3}} trailing',
    '{"usage":{"input_tokens":3}',
    '{"usage.input_tokens":3,"output":[{"usage":{"input_tokens":999}}]}',
    '{"usage":{"input_tokens":3},"usage":{}}',
    '{"usage":{"input_tokens":3},"usage":[]}',
    '{"usage":{"input_tokens":3},"usage":"invalid"}',
  ]) assert.deepEqual(await observe(text, 'application/json', 1), [], text);
  assert.deepEqual(await observe('{"usage":{"input_tokens":3},"usage":{"input_tokens":5,"output_tokens":2}}', 'application/json', 1), [{ inputTokens: 5, outputTokens: 2, totalTokens: 7 }]);
  assert.deepEqual(await observe('{"usage":{"input_tokens":3},"response":{"usage":{}}}', 'application/json', 1), []);
  assert.deepEqual(await observe('{"usage":{"input_tokens":3},"response":{"usage":null}}', 'application/json', 1), [{ inputTokens: 3 }]);
});

test('oversized irrelevant keys and strings do not mask following usage; malformed SSE recovers', async () => {
  const text = '{' + JSON.stringify('a'.repeat(100000)) + ':"ignored","usage":{"input_tokens":2e1,"output_tokens":3}}';
  assert.deepEqual(await observe(text), [{ inputTokens: 20, outputTokens: 3, totalTokens: 23 }]);
  assert.deepEqual(await observe('data: {"usage":{"input_tokens":99},}\n\ndata: {"usage":{"input_tokens":2}}', 'text/event-stream', 1), [{ inputTokens: 2 }]);
  assert.deepEqual(await observe('{"unrelated":' + '9'.repeat(10000) + ',"usage":{"input_tokens":7}}'), [{ inputTokens: 7 }]);
  await assert.rejects(observe('{"nested":' + '['.repeat(257) + '0' + ']'.repeat(257) + ',"usage":{"input_tokens":7}}'), /nesting limit/);
});
