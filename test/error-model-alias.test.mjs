import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { createRouter } from '../src/router.mjs';
import { createReplacementStream } from '../src/secrets.mjs';

// Fake credentials and ephemeral localhost servers only.
const CLIENT = 'alias-test-client', SECRET = 'alias-test-upstream';
const LOCAL = 'gpt-6-luna', UPSTREAM = 'gpt-6-astra';
const unicode = value => value.split('').map(char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('');
async function replace(chunks, replacement = LOCAL, upstream = UPSTREAM) {
  const result = [];
  await pipeline(Readable.from(chunks), createReplacementStream(upstream, replacement, { wholeToken: true }), new Writable({
    write(chunk, encoding, callback) { result.push(chunk); callback(); },
  }));
  return Buffer.concat(result).toString();
}
async function everySplit(input, expected, replacement = LOCAL, upstream = UPSTREAM) {
  const bytes = Buffer.from(input);
  for (let split = 0; split <= bytes.length; split++) {
    assert.equal(await replace([bytes.subarray(0, split), bytes.subarray(split)], replacement, upstream), expected, 'split ' + split);
  }
  assert.equal(await replace([...bytes].map(byte => Buffer.from([byte])), replacement, upstream), expected, 'byte chunks');
}
async function listen(server, t) {
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function fixture(t, handler, models = [{ id: LOCAL, upstreamModel: UPSTREAM }], upstreamKey = SECRET) {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: req.url, body });
      await handler(req, res, body);
    } catch (error) { res.destroy(error); }
  });
  const origin = await listen(upstream, t);
  return { calls, origin: await listen(createRouter({
    requestTimeoutMs: 4000, upstreamTimeoutMs: 3000,
    groups: [{ id: 'alias', apiKeys: [CLIENT], upstreamApiKey: upstreamKey,
      routes: Object.fromEntries(['chat', 'responses', 'messages'].map(protocol => [protocol, { baseURL: origin }])), models }],
  }), t) };
}
function request(origin, path = '/v1/chat/completions', { method = 'POST', model = LOCAL, body = { model }, onData } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, origin), { method, agent: false,
      headers: { authorization: 'Bearer ' + CLIENT, 'content-type': 'application/json' } }, res => {
      const chunks = [];
      res.on('data', chunk => { chunks.push(chunk); onData?.(chunk); });
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('test request timeout')));
    req.end(method === 'POST' ? JSON.stringify(body) : undefined);
  });
}

test('replacement reuses raw, JSON and URI spellings across every chunk boundary', async () => {
  for (const spelling of [UPSTREAM, unicode(UPSTREAM), 'gpt-6-\\u0061stra']) {
    await everySplit('{"error":{"message":"Model ' + spelling + ' unavailable","model":"' + spelling + '"}}',
      '{"error":{"message":"Model ' + LOCAL + ' unavailable","model":"' + LOCAL + '"}}');
  }
  await everySplit('Model vendor%2Fastra unavailable', 'Model local unavailable', 'local', 'vendor/astra');
});

test('replacement does not change other model names, including escaped boundaries', async () => {
  for (const other of [UPSTREAM + '-preview', UPSTREAM + '.v2', UPSTREAM + '_mini', 'vendor/' + UPSTREAM,
    'prefix-' + UPSTREAM, UPSTREAM + '\\u002dmini', '\\u0078' + UPSTREAM, UPSTREAM + '%2Dmini',
    UPSTREAM + '\\u002e\\u00762', UPSTREAM + ':free', UPSTREAM + '\\u003afree']) {
    await everySplit('"' + other + '"', '"' + other + '"');
  }
  await everySplit('model:' + UPSTREAM + '. Done; ' + UPSTREAM, 'model:' + LOCAL + '. Done; ' + LOCAL);
});

test('Chinese error prose and raw or escaped terminal punctuation are model boundaries', async () => {
  for (const [input, expected] of [
    ['Model ' + UPSTREAM + '。', 'Model ' + LOCAL + '。'],
    ['Model ' + UPSTREAM + '，retry', 'Model ' + LOCAL + '，retry'],
    ['Model ' + UPSTREAM + '：unavailable', 'Model ' + LOCAL + '：unavailable'],
    ['模型' + UPSTREAM + '不可用', '模型' + LOCAL + '不可用'],
    [UPSTREAM + '\\u002e', LOCAL + '\\u002e'],
    [UPSTREAM + '\\u002e Done', LOCAL + '\\u002e Done'],
    [UPSTREAM + '%2e Done', LOCAL + '%2e Done'],
    [UPSTREAM + ': unavailable', LOCAL + ': unavailable'],
    [UPSTREAM + '\\u003a unavailable', LOCAL + '\\u003a unavailable'],
  ]) await everySplit(input, expected);
});

test('quoted and Unicode aliases stay valid JSON, and special upstream names match', async () => {
  const local = '本地"模型\\路径';
  const upstream = '上游"模型/α';
  const escaped = JSON.stringify(local).slice(1, -1);
  for (const spelling of [JSON.stringify(upstream).slice(1, -1), unicode(upstream)]) {
    const input = '{"error":{"model":"' + spelling + '"}}';
    await everySplit(input, '{"error":{"model":"' + escaped + '"}}', escaped, upstream);
    assert.equal(JSON.parse(await replace([Buffer.from(input)], escaped, upstream)).error.model, local);
  }
});

for (const path of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
  test('HTTP errors restore current model, preserve retry metadata and still mask secrets: ' + path, { timeout: 7000 }, async t => {
    const body = '{"error":{"message":"' + unicode(UPSTREAM) + ' unavailable; ' + SECRET + '","model":"' + UPSTREAM + '","details":{"model":"' + UPSTREAM + '","other":"' + UPSTREAM + '-preview"}},"code":"rate_limit"}';
    const f = await fixture(t, (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/problem+json', 'retry-after': '17', 'x-ratelimit-remaining-requests': '0', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
    const response = await request(f.origin, path);
    assert.equal(f.calls[0].body.model, UPSTREAM);
    assert.equal(response.status, 429);
    assert.equal(response.headers['retry-after'], '17');
    assert.equal(response.headers['x-ratelimit-remaining-requests'], '0');
    assert.equal(response.headers['content-length'], undefined);
    assert.deepEqual(JSON.parse(response.text), { error: { message: LOCAL + ' unavailable; [REDACTED]', model: LOCAL,
      details: { model: LOCAL, other: UPSTREAM + '-preview' } }, code: 'rate_limit' });
  });
}

for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync]]) {
  test('compressed and fragmented errors restore aliases after decoding: ' + encoding, { timeout: 7000 }, async t => {
    const body = compress(Buffer.from('Model ' + UPSTREAM + ' is unavailable. Credential ' + SECRET));
    const f = await fixture(t, async (_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain', 'content-encoding': encoding });
      for (let offset = 0; offset < body.length; offset += 3) {
        res.write(body.subarray(offset, offset + 3));
        await new Promise(resolve => setImmediate(resolve));
      }
      res.end();
    });
    const response = await request(f.origin);
    assert.equal(response.status, 503);
    assert.equal(response.headers['content-encoding'], undefined);
    assert.equal(response.text, 'Model ' + LOCAL + ' is unavailable. Credential [REDACTED]');
  });
}

test('successful JSON and SSE text/tool content remains byte-for-byte unchanged', { timeout: 7000 }, async t => {
  const json = '{"model":"' + UPSTREAM + '","choices":[{"message":{"content":"' + UPSTREAM + '","tool_calls":[{"arguments":"' + UPSTREAM + '"}]}}]}';
  const sse = 'event: response.output_text.delta\ndata: {"delta":"' + UPSTREAM + '"}\n\ndata: [DONE]\n\n';
  const f = await fixture(t, (_req, res, body) => {
    res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
    res.end(body.stream ? sse : json);
  });
  assert.equal((await request(f.origin)).text, json);
  assert.equal((await request(f.origin, undefined, { body: { model: LOCAL, stream: true } })).text, sse);
});

test('aliases cannot prevent masking original credentials or introduce unmasked credentials', { timeout: 7000 }, async t => {
  const secret = 'fake#' + UPSTREAM + '#private';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: secret + '; ' + UPSTREAM } }));
  }, [{ id: LOCAL, upstreamModel: UPSTREAM }], secret);
  assert.equal(JSON.parse((await request(f.origin)).text).error.message, '[REDACTED]; ' + LOCAL);
  const introduced = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { model: UPSTREAM } }));
  }, [{ id: SECRET, upstreamModel: UPSTREAM }]);
  assert.equal(JSON.parse((await request(introduced.origin, undefined, { model: SECRET })).text).error.model, '[REDACTED]');
});

test('JSON HTTP errors escape quoted Unicode aliases', { timeout: 7000 }, async t => {
  const local = '本地"模型\\路径';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { model: UPSTREAM } }));
  }, [{ id: local, upstreamModel: UPSTREAM }]);
  assert.equal(JSON.parse((await request(f.origin, undefined, { model: local })).text).error.model, local);
});

test('no alias and identity alias preserve error bytes', { timeout: 7000 }, async t => {
  const raw = '{ "error": {"model":"' + UPSTREAM + '"} }';
  const f = await fixture(t, (_req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(raw); },
    [{ id: LOCAL }, { id: 'identity', upstreamModel: 'identity' }]);
  assert.equal((await request(f.origin)).text, raw);
  assert.equal((await request(f.origin, undefined, { model: 'identity' })).text, raw);
});

test('Responses read, input_items, cancel and delete use the owned local model', { timeout: 7000 }, async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/responses') { res.end('{"id":"resp_alias","object":"response"}'); return; }
    res.statusCode = 503; res.end(JSON.stringify({ error: { model: UPSTREAM, message: UPSTREAM + ' unavailable' } }));
  });
  await request(f.origin, '/v1/responses');
  for (const [method, suffix] of [['GET', ''], ['GET', '/input_items'], ['POST', '/cancel'], ['DELETE', '']]) {
    const response = await request(f.origin, '/v1/responses/resp_alias' + suffix, { method, body: {} });
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(response.text).error.model, LOCAL);
  }
});

test('large error bodies remain incremental and native backpressure is bounded', async () => {
  const stream = createReplacementStream(UPSTREAM, LOCAL, { wholeToken: true });
  const emitted = []; stream.on('data', chunk => emitted.push(chunk));
  const first = 'data: ' + UPSTREAM + ' ';
  stream.write(first);
  assert.equal(Buffer.concat(emitted).toString(), 'data: ' + LOCAL + ' ');
  const ended = once(stream, 'end'); stream.end(); await ended;
  const slow = createReplacementStream(UPSTREAM, LOCAL, { wholeToken: true });
  let accepted = 0;
  const chunk = Buffer.alloc(4096, 0x78);
  while (slow.write(chunk)) assert.ok(++accepted < 128, 'unread stream must stop accepting input');
  assert.ok(slow.readableLength <= slow.readableHighWaterMark + chunk.length);
  slow.destroy();
});
