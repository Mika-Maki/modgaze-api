import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { normalizeLogConfig, logClient, logConfigFrom } from '../src/log-config.mjs';
import { createUsageObserver } from '../src/usage-observer.mjs';

const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
const resolveIp = (req, config) => logClient(req, config).requestIp;

async function observe(body, type = 'application/json', fragmentSize = 7) {
  const source = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const usages = [], output = [];
  const observer = createUsageObserver(type, usage => usages.push(usage));
  function* chunks() {
    for (let i = 0; i < source.length; i += fragmentSize) yield source.subarray(i, i + fragmentSize);
  }
  await pipeline(Readable.from(chunks()), observer, new Writable({ write(chunk, encoding, done) { output.push(chunk); done(); } }));
  assert.deepEqual(Buffer.concat(output), source, 'observer must preserve every byte');
  return usages;
}

test('logging keeps IP preferences across upgrade and excludes obsolete fields', () => {
  const defaults = normalizeLogConfig();
  assert.deepEqual(defaults, { requestIp: true, ipSource: 'cloudflare', trustedProxies: ['127.0.0.1', '::1'] });
  const old = { audit: { enabled: false, fields: { requestIp: false, systemPrompt: true }, ipSource: 'socket', trustedProxies: [] } };
  assert.deepEqual(logConfigFrom(old), { requestIp: false, ipSource: 'socket', trustedProxies: [] });
  assert.deepEqual(logClient(req('127.0.0.1'), logConfigFrom(old)), {});
  assert.deepEqual(logConfigFrom({ ...old, logging: defaults }), defaults);
  defaults.trustedProxies.push('192.0.2.1');
  assert.equal(normalizeLogConfig().trustedProxies.length, 2);
  assert.deepEqual(normalizeLogConfig({ trustedProxies: ['::ffff:127.0.0.1', '2001:0DB8:0:0:0:0:0:1'] }).trustedProxies, ['127.0.0.1', '2001:db8::1']);
});

test('logging rejects unknown keys, wrong types and invalid exact proxies', () => {
  for (const input of [null, [], true, 'yes', 0, new Date(), { typo: true }, { [Symbol('x')]: 1 }, { systemPrompt: true }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => normalizeLogConfig(input));
  }
  for (const requestIp of [null, 1, 'true', undefined, [], {}]) assert.throws(() => normalizeLogConfig({ requestIp }));
  for (const ipSource of [null, undefined, '', 'forwarded', 'Cloudflare']) assert.throws(() => normalizeLogConfig({ ipSource }));
  for (const trustedProxies of [null, '127.0.0.1', [null], [1], ['localhost'], ['127.0.0.0/8'], ['::/0'], ['127.0.0.1:80'], ['[::1]'], ['fe80::1%eth0'], [' 127.0.0.1'], ['999.0.0.1'], new Array(1)]) {
    assert.throws(() => normalizeLogConfig({ trustedProxies }));
  }
});

test('Cloudflare headers require trusted socket peers and invalid headers fall back', () => {
  const headers = { 'cf-connecting-ip': '198.51.100.9', 'x-forwarded-for': '192.0.2.1' };
  assert.equal(resolveIp(req('203.0.113.9', headers), normalizeLogConfig()), '203.0.113.9');
  assert.equal(resolveIp(req('127.0.0.1', headers), normalizeLogConfig()), '198.51.100.9');
  assert.equal(resolveIp(req('::ffff:127.0.0.1', headers), normalizeLogConfig()), '198.51.100.9');
  assert.equal(resolveIp(req('127.0.0.1', headers), normalizeLogConfig({ ipSource: 'socket' })), '127.0.0.1');
  assert.equal(resolveIp(req('127.0.0.1', headers), normalizeLogConfig({ trustedProxies: [] })), '127.0.0.1');
  for (const value of ['', 'unknown', '198.51.100.9, 192.0.2.1', ['198.51.100.9'], '[::1]', '1.2.3.4:443', 'fe80::1%eth0']) {
    assert.equal(resolveIp(req('::1', { 'cf-connecting-ip': value }), normalizeLogConfig()), '::1');
  }
  assert.equal(resolveIp(req('::1', { 'x-forwarded-for': '192.0.2.1' }), normalizeLogConfig()), '::1');
  assert.equal(resolveIp(req('not-an-ip', headers), normalizeLogConfig()), null);
  assert.equal(resolveIp({}, normalizeLogConfig()), null);
});

test('IPv6 canonicalization and mapped IPv4 apply equally to socket, headers and trust', () => {
  assert.equal(resolveIp(req('2001:0DB8:0:0:0:0:0:1'), normalizeLogConfig()), '2001:db8::1');
  assert.equal(resolveIp(req('0:0:0:0:0:ffff:c000:0201'), normalizeLogConfig()), '192.0.2.1');
  assert.equal(resolveIp(req('::1', { 'cf-connecting-ip': ' 2001:0DB8:0:0:0:0:0:9 ' }), normalizeLogConfig()), '2001:db8::9');
  assert.equal(resolveIp(req('::1', { 'cf-connecting-ip': '::FFFF:192.0.2.9' }), normalizeLogConfig()), '192.0.2.9');
  assert.equal(resolveIp(req('2001:db8::1', { 'cf-connecting-ip': '192.0.2.9' }), normalizeLogConfig({ trustedProxies: ['2001:0db8:0000::1'] })), '192.0.2.9');
});

test('XFF walks right to left, stops at first untrusted hop and rejects invalid chains', () => {
  const config = normalizeLogConfig({ ipSource: 'x-forwarded-for', trustedProxies: ['127.0.0.1', '::1', '10.0.0.2'] });
  const resolve = value => resolveIp(req('127.0.0.1', { 'x-forwarded-for': value }), config);
  assert.equal(resolve('198.51.100.1, 203.0.113.5, 10.0.0.2'), '203.0.113.5');
  assert.equal(resolve('2001:0DB8::8, ::ffff:10.0.0.2'), '2001:db8::8');
  assert.equal(resolve('::1, 10.0.0.2'), '::1');
  for (const value of ['bad, 10.0.0.2', '192.0.2.1, bad', '192.0.2.1,', '', ['192.0.2.1']]) assert.equal(resolve(value), '127.0.0.1');
  assert.equal(resolveIp(req('203.0.113.1', { 'x-forwarded-for': '192.0.2.1' }), config), '203.0.113.1');
});

test('JSON usage supports chat, Responses, Anthropic and count_tokens without invented fields', async () => {
  const cases = [
    [{ usage: { prompt_tokens: 10, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 3 } } }, { inputTokens: 10, outputTokens: 8, reasoningTokens: 3 }],
    [{ usage: { input_tokens: 11, output_tokens: 7, output_tokens_details: { reasoning_tokens: 2 } } }, { inputTokens: 11, outputTokens: 7, reasoningTokens: 2 }],
    [{ response: { usage: { input_tokens: 12, output_tokens: 6, output_tokens_details: { reasoning_tokens: 1 } } } }, { inputTokens: 12, outputTokens: 6, reasoningTokens: 1 }],
    [{ type: 'message_start', message: { usage: { input_tokens: 13, output_tokens: 0 } } }, { inputTokens: 13, outputTokens: 0 }],
    [{ type: 'message_delta', usage: { output_tokens: 5 } }, { outputTokens: 5 }],
    [{ input_tokens: 42 }, { inputTokens: 42 }],
    [{ usage: { prompt_tokens: 0, completion_tokens: null } }, { inputTokens: 0 }],
  ];
  for (const [value, expected] of cases) {
    if (expected.inputTokens != null && expected.outputTokens != null) expected.totalTokens = expected.inputTokens + expected.outputTokens;
    assert.deepEqual(await observe(JSON.stringify({ ...value, text: '中文🦉' }), 'application/json; charset=utf-8', 1), [expected]);
  }
  assert.deepEqual(await observe('{"usage":{"prompt_tokens":2}}', 'application/vnd.api+json'), [{ inputTokens: 2 }]);
  for (const body of ['{bad', 'null', '[]', '{"usage":null}', '{"usage":{"input_tokens":-1,"output_tokens":"3"}}', '{"input_tokens":1.5}', '{}']) assert.deepEqual(await observe(body), []);
  assert.deepEqual(await observe('{"input_tokens":5}', 'text/plain'), []);
});

test('fragmented CRLF SSE merges cumulative usage by latest value, not addition', async () => {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 0 } }, text: '中文🙂' },
    { type: 'message_delta', usage: { output_tokens: 5 } },
    { type: 'message_delta', usage: { output_tokens: 8 } },
    { response: { usage: { output_tokens: 7, output_tokens_details: { reasoning_tokens: 2 } } } },
  ];
  const body = ': heartbeat\r\nevent: message\r\n' + events.map(value => 'data: ' + JSON.stringify(value) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n';
  const usages = await observe(body, 'text/event-stream; charset=utf-8', 1);
  assert.deepEqual(usages, [
    { inputTokens: 100, totalTokens: 100, outputTokens: 0 }, { inputTokens: 100, totalTokens: 105, outputTokens: 5 },
    { inputTokens: 100, totalTokens: 108, outputTokens: 8 }, { inputTokens: 100, totalTokens: 107, outputTokens: 7, reasoningTokens: 2 },
  ]);
});

test('SSE accepts multiline data, bare CR, malformed frames and final unterminated frame', async () => {
  const body = 'data: {"usage":\rdata: {"prompt_tokens":3}}\r\rdata: nope\r\rdata\r\rdata: {"usage":{"completion_tokens":4}}';
  assert.deepEqual(await observe(body, 'text/event-stream', 2), [{ inputTokens: 3 }, { inputTokens: 3, outputTokens: 4, totalTokens: 7 }]);
});

test('observer forwards bytes before EOF and callback failures cannot damage traffic', async () => {
  const stream = createUsageObserver('text/event-stream', () => { throw new Error('usage callback failed'); });
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const frame = Buffer.from('data: {"input_tokens":1}\n\n');
  stream.write(frame);
  assert.deepEqual(Buffer.concat(chunks), frame);
  stream.end();
  await new Promise((resolve, reject) => { stream.on('end', resolve); stream.on('error', reject); });
});

test('usage is retained past 1 MiB and SSE recovers after malformed frames', async () => {
  const cap = 1024 * 1024;
  const prefix = '{"input_tokens":4,"padding":"', suffix = '"}';
  const atCap = prefix + 'x'.repeat(cap - prefix.length - suffix.length) + suffix;
  assert.deepEqual(await observe(atCap, 'application/json', 8191), [{ inputTokens: 4 }]);
  assert.deepEqual(await observe(atCap + ' ', 'application/json', 8191), [{ inputTokens: 4 }]);
  const oversized = 'data: ' + atCap + '\n\n';
  assert.deepEqual(await observe(oversized + 'data: {"input_tokens":8}\n\n', 'text/event-stream', 8191), [{ inputTokens: 4 }, { inputTokens: 8 }]);
  assert.deepEqual(await observe('data: ' + 'x'.repeat(cap * 3) + '\n\ndata: {"output_tokens":2}\n\n', 'text/event-stream', 65536), [{ outputTokens: 2 }]);
  assert.deepEqual(await observe((': ignored\n').repeat(120000) + '\ndata: {"input_tokens":9}\n\n', 'text/event-stream', 65536), [{ inputTokens: 9 }]);
});

test('short usage streams allocate small buffers and still grow for larger usage frames', async t => {
  const sizes = [], original = Buffer.allocUnsafe;
  t.mock.method(Buffer, 'allocUnsafe', function (size) { sizes.push(size); return original(size); });
  const usages = [], observer = createUsageObserver('text/event-stream', usage => usages.push(usage));
  observer.resume();
  for (let i = 0; i < 40; i++) observer.write('data: {"input_tokens":1}\n\n');
  assert.ok(sizes.reduce((sum, size) => sum + size, 0) <= 16384, 'short frames must not preallocate a 1MiB buffer');
  const large = 'data: ' + JSON.stringify({ padding: 'x'.repeat(128 * 1024), output_tokens: 3 }) + '\n\n';
  for (let i = 0; i < large.length; i += 4096) observer.write(large.slice(i, i + 4096));
  observer.end();
  await new Promise((resolve, reject) => { observer.on('end', resolve); observer.on('error', reject); });
  assert.deepEqual(usages.at(-1), { inputTokens: 1, outputTokens: 3, totalTokens: 4 });
  assert.ok(sizes.every(size => size <= 1024 * 1024));
});
