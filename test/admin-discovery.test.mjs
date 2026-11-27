import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverUpstreamModels, parseDiscoveredModels } from '../src/admin-discovery.mjs';
import { createAdmin } from '../src/admin.mjs';

const SECRET = 'sk-discovery-secret-123';
const input = { baseURL: 'https://upstream.invalid/v1', upstreamApiKey: SECRET, protocols: ['chat', 'responses'] };
const json = payload => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('discovery normalizes explicit router, provider and nested metadata without losing reasoning values', () => {
  const result = parseDiscoveredModels({ data: [
    { id: 'router-model', display_name: 'Router model', context_window: 200000, max_output_tokens: 16000, input_modalities: ['text', 'image'], reasoning_efforts: { off: null, low: 'low', high: 8192, native: false }, supported_endpoints: ['chat', '/v1/responses'] },
    { id: 'provider/model', name: 'Provider model', context_length: 128000, top_provider: { max_completion_tokens: 8192 }, architecture: { input_modalities: ['text'] }, supported_endpoints: ['/v1/chat/completions'] },
    { id: 'native-thinking', metadata: { contextWindow: 64000, maxOutputTokens: 4096, availableReasoningEfforts: ['low', 'high'], protocols: ['messages'] } },
  ] });
  assert.deepEqual(result.models[0], { id: 'router-model', name: 'Router model', contextWindow: 200000, maxOutputTokens: 16000, input: ['text', 'image'], reasoningEfforts: { off: null, low: 'low', high: 8192, native: false }, availableReasoningEfforts: ['off', 'low', 'high', 'native'], protocols: ['chat', 'responses'] });
  assert.deepEqual(result.models[1], { id: 'provider/model', name: 'Provider model', contextWindow: 128000, maxOutputTokens: 8192, input: ['text'], protocols: ['chat'] });
  assert.deepEqual(result.models[2], { id: 'native-thinking', contextWindow: 64000, maxOutputTokens: 4096, availableReasoningEfforts: ['low', 'high'], protocols: ['messages'] });
  assert.deepEqual(result.protocols, ['chat', 'responses', 'messages']);
});

test('discovery never guesses model capabilities and skips invalid metadata or duplicate IDs', () => {
  const result = parseDiscoveredModels({ data: [
    { id: 'gpt-5', capabilities: { reasoning: true }, context_window: '200000', max_output_tokens: -1 },
    { id: 'claude-opus', reasoning_efforts: JSON.parse('{"__proto__":"unsafe"}'), input: [null] },
    { id: 'gpt-5', context_window: 999 }, null, { id: 'bad id' }, { id: '' },
  ] });
  assert.deepEqual(result.models, [{ id: 'gpt-5' }, { id: 'claude-opus' }]);
  assert.deepEqual(result.protocols, []);
  assert.equal(result.skipped, 3);
  assert.throws(() => parseDiscoveredModels({ error: 'not a model list' }), { status: 502 });
  assert.deepEqual(parseDiscoveredModels({ models: ['plain-id'], supported_endpoints: ['messages'] }).models, [{ id: 'plain-id', protocols: ['messages'] }]);
});

test('discovery uses only GET, follows same-endpoint pagination and deduplicates models', async () => {
  const calls = [];
  const result = await discoverUpstreamModels(input, { fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    return json(calls.length === 1 ? { data: [{ id: 'a', context_window: 8192 }], has_more: true, last_id: 'a' } : { data: [{ id: 'a' }, { id: 'b', supported_endpoints: ['responses'] }], has_more: false });
  } });
  assert.deepEqual(result.models, [{ id: 'a', contextWindow: 8192 }, { id: 'b', protocols: ['responses'] }]);
  assert.deepEqual(result.protocols, ['responses']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://upstream.invalid/v1/models');
  assert.equal(calls[1].url, 'https://upstream.invalid/v1/models?after_id=a');
  for (const call of calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.headers.authorization, 'Bearer ' + SECRET);
    assert.equal(call.options.body, undefined);
    assert.equal(call.options.redirect, 'manual');
  }
  assert.equal(result.warnings.length, 1);
});

test('discovery supports selected Anthropic authentication without assuming Messages support', async () => {
  const calls = [];
  const result = await discoverUpstreamModels({ ...input, protocols: ['chat', 'messages'] }, { fetchImpl: async (_url, options) => {
    calls.push(options);
    return calls.length === 1 ? new Response(SECRET, { status: 401 }) : json({ data: [{ id: 'native-model' }] });
  } });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers['x-api-key'], SECRET);
  assert.equal(calls[1].headers['anthropic-version'], '2023-06-01');
  assert.equal(calls[1].headers.authorization, undefined);
  assert.deepEqual(result.protocols, []);
  assert.deepEqual(result.models, [{ id: 'native-model' }]);
});

test('discovery rejects redirects and foreign pagination without forwarding credentials', async () => {
  for (const response of [new Response(SECRET, { status: 302, headers: { location: 'https://other.invalid/models' } }), json({ data: [{ id: 'a' }], next: 'https://other.invalid/v1/models' }), json({ data: [{ id: 'a' }], next: '/billing' })]) {
    let calls = 0;
    await assert.rejects(discoverUpstreamModels(input, { fetchImpl: async () => { calls++; return response; } }), error => error.status === 502 && !error.message.includes(SECRET));
    assert.equal(calls, 1);
  }
});

test('a missing catalog skips other credentials for the same path and tries the selected native catalog', async () => {
  const paths = [];
  const result = await discoverUpstreamModels({ ...input, baseURL: 'https://upstream.invalid', protocols: ['chat', 'messages', 'google'] }, { fetchImpl: async url => {
    paths.push(url.pathname);
    return url.pathname === '/v1beta/models' ? json({ models: ['native'] }) : new Response('', { status: 404 });
  } });
  assert.deepEqual(paths, ['/v1/models', '/v1beta/models']);
  assert.deepEqual(result.models, [{ id: 'native' }]);
});

test('discovery bounds response bytes, pages and model counts and rejects malformed responses', async () => {
  await assert.rejects(discoverUpstreamModels(input, { maxResponseBytes: 32, fetchImpl: async () => json({ data: [{ id: 'too-large-' + 'x'.repeat(64) }] }) }), /列表过大/);
  await assert.rejects(discoverUpstreamModels(input, { maxModels: 1, fetchImpl: async () => json({ data: [{ id: 'a' }, { id: 'b' }] }) }), /数量过多/);
  await assert.rejects(discoverUpstreamModels(input, { maxPages: 1, fetchImpl: async () => json({ data: [{ id: 'a' }], has_more: true, last_id: 'a' }) }), /分页过多/);
  await assert.rejects(discoverUpstreamModels(input, { fetchImpl: async () => new Response('not JSON ' + SECRET) }), error => error.status === 502 && !error.message.includes(SECRET));
  await assert.rejects(discoverUpstreamModels(input, { fetchImpl: async () => new Response('error ' + SECRET, { status: 429 }) }), { status: 502, message: '获取上游模型失败（HTTP 429）' });
  await assert.rejects(discoverUpstreamModels(input, { fetchImpl: async () => { throw Object.assign(new Error(SECRET), { status: 503 }); } }), { status: 502, message: '无法连接上游模型接口，请检查地址和网络' });
});

test('discovery validates inputs before contacting upstream and redacts metadata safely', async () => {
  let calls = 0;
  const options = { fetchImpl: async () => { calls++; return json({ data: [] }); } };
  for (const overrides of [{ baseURL: 'file:///etc/passwd' }, { baseURL: 'https://user:secret@upstream.invalid' }, { baseURL: 'https://upstream.invalid?key=secret' }, { baseURL: 'https://upstream.invalid/#fragment' }, { upstreamApiKey: 'bad key' }, { upstreamApiKey: { env: 'SECRET' } }, { protocols: [] }, { protocols: ['unknown'] }]) {
    await assert.rejects(discoverUpstreamModels({ ...input, ...overrides }, options), { status: 400 });
  }
  assert.equal(calls, 0);
  const result = await discoverUpstreamModels(input, { fetchImpl: async () => json({ data: [{ id: 'valid', name: 'leak ' + SECRET, reasoning_efforts: { [SECRET]: SECRET }, api_key: SECRET }] }) });
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal(result.models[0].name, 'leak [REDACTED]');
  // A legal header value containing JSON syntax must never corrupt output JSON.
  const unusual = await discoverUpstreamModels({ ...input, upstreamApiKey: '"' }, { fetchImpl: async () => json({ data: [{ id: 'valid', name: 'quoted " name' }] }) });
  assert.equal(unusual.models[0].name, 'quoted [REDACTED] name');
});

test('declared endpoints take precedence over directory defaults, even when incompatible', () => {
  const result = parseDiscoveredModels({ protocols: ['chat'], data: [
    { id: 'embed', supported_endpoints: ['/v1/embeddings'] },
    { id: 'image', supported_endpoints: ['/v1/images/generations'] },
    { id: 'speech', supported_endpoints: ['/v1/audio/speech'] },
    { id: 'unknown' }, { id: 'explicit-empty', supportedProtocols: [] },
    { id: 'limits', max_input_tokens: 200000, max_tokens: 64000 },
  ] });
  assert.deepEqual(result.models.map(m => m.protocols), [['embeddings'], ['images'], [], ['chat'], [], ['chat']]);
  assert.deepEqual(result.models.at(-1), {id:'limits', protocols:['chat'], maxInputTokens:200000, maxOutputTokens:64000});
  assert.equal(parseDiscoveredModels({ data: [{id:'unknown'}] }).models[0].protocols, undefined);
});

test('Google native catalog uses header credentials, stable resource IDs, token pagination and explicit methods', async () => {
  for (const [prefix, path] of [['', '/v1beta/models'], ['/gateway/v1beta', '/gateway/v1beta/models'], ['/gateway/v1', '/gateway/v1/models']]) {
    const calls = [];
    const result = await discoverUpstreamModels({ ...input, baseURL: 'https://upstream.invalid' + prefix, protocols: ['google'] }, { fetchImpl: async (url, options) => {
      calls.push(String(url)); assert.equal(options.method, 'GET'); assert.equal(options.headers['x-goog-api-key'], SECRET); assert.equal(options.headers.authorization, undefined);
      return json(calls.length === 1 ? {models:[{name:'models/gem',displayName:'Gemini',inputTokenLimit:128000,outputTokenLimit:1024,supportedGenerationMethods:['generateContent','countTokens']}],nextPageToken:'a+b/='} : {models:[{name:'models/count',supportedGenerationMethods:['countTokens']},{name:'models/unknown'}]});
    } });
    assert.deepEqual(calls, ['https://upstream.invalid'+path, 'https://upstream.invalid'+path+'?pageToken=a%2Bb%2F%3D']);
    assert.deepEqual(result.models,[{id:'gem',name:'Gemini',maxInputTokens:128000,maxOutputTokens:1024,protocols:['google']},{id:'count',protocols:[]},{id:'unknown'}]);
    assert.deepEqual(result.protocols,['google']);
  }
});

test('never import a model under a redacted or colliding identifier', async () => {
  const result = await discoverUpstreamModels(input, { fetchImpl: async () => json({data:[{id:'a-'+SECRET,protocols:['messages']},{id:'a-[REDACTED]',protocols:['responses']}]}) });
  assert.deepEqual(result.models, [{id:'a-[REDACTED]',protocols:['responses']}]); assert.deepEqual(result.protocols,['responses']);
  assert.match(result.warnings.join(' '), /忽略 1/); assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('discovery timeout covers a slow upstream response body', async t => {
  const baseURL = await listen(t, http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":');
  }));
  await assert.rejects(discoverUpstreamModels({ ...input, baseURL }, { timeoutMs: 40 }), { status: 504 });
});

test('admin discovery requires session and CSRF, returns metadata and leaves configuration unchanged', async t => {
  const calls = [];
  const baseURL = await listen(t, http.createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, key:req.headers['x-api-key'], project:req.headers['openai-project'], organization:req.headers['openai-organization'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'discovered', context_window: 64000, max_output_tokens: 4096, reasoning_efforts: { low: 'low', high: 'high' }, supported_endpoints: ['chat', 'responses'] }] }));
  }));
  const dir = await mkdtemp(join(tmpdir(), 'mr-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const original = JSON.stringify({ groups: [{ id: 'existing', virtualApiKeys: ['mr-existing-client'], upstreamApiKey: SECRET, routes: { chat: { baseURL } }, models: [{ id: 'existing-model' }] }] });
  await writeFile(configPath, original, { mode: 0o600 });
  let reloads = 0;
  const adminURL = await listen(t, await createAdmin({ configPath, authPath: join(dir, 'auth.json'), runDir: join(dir, 'run'), adminPort: 0, reload: async () => { reloads++; } }));
  const setup = await fetch(adminURL + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'discovery-admin-password' }) });
  assert.equal(setup.status, 200);
  const session = await setup.json();
  const cookie = setup.headers.getSetCookie()[0].split(';')[0];
  const request = headers => fetch(adminURL + '/api/groups/discover', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...input, baseURL }) });
  assert.equal((await request({})).status, 401);
  assert.equal((await request({ cookie })).status, 403);
  assert.equal(calls.length, 0);
  const response = await request({ cookie, 'x-csrf-token': session.csrfToken });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.deepEqual(result.protocols, ['chat', 'responses']);
  assert.equal(result.models[0].contextWindow, 64000);
  assert.deepEqual(result.models[0].availableReasoningEfforts, ['low', 'high']);
  assert.deepEqual(calls, [{ method: 'GET', path: '/v1/models', authorization: 'Bearer ' + SECRET, key:undefined, project:undefined, organization:undefined }]);
  const contextual = body => fetch(adminURL + '/api/groups/discover', {method:'POST',headers:{'content-type':'application/json',cookie,'x-csrf-token':session.csrfToken},body:JSON.stringify({...input,baseURL,...body})});
  assert.equal((await contextual({auth:'x-api-key',project:'project-new',organization:'org-new'})).status,200);
  assert.equal(calls.at(-1).key,SECRET); assert.equal(calls.at(-1).authorization,undefined);
  assert.equal(calls.at(-1).project,'project-new'); assert.equal(calls.at(-1).organization,'org-new');
  const count = calls.length;
  for (const body of [{auth:'invalid'},{project:'bad header'},{organization:'bad\r\nheader'}]) assert.equal((await contextual(body)).status,400);
  assert.equal(calls.length,count);
  assert.equal(await readFile(configPath, 'utf8'), original);
  assert.equal(reloads, 0);
});

test('saved group discovery is read-only, resolves the selected route and rejects credentials in the request', async t => {
  const calls = [];
  const baseURL = await listen(t, http.createServer((req, res) => {
    calls.push({method:req.method, path:req.url, auth:req.headers.authorization, apiKey:req.headers['x-api-key']});
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({data:[{id:'dynamic', supported_endpoints:['/v1/embeddings']}, {id:'no-evidence'}]}));
  }));
  const dir = await mkdtemp(join(tmpdir(), 'saved-discovery-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const envKey = 'MODGAZE_TEST_DISCOVERY_ROUTE_KEY';
  const oldEnv = process.env[envKey]; process.env[envKey] = 'saved-route-key';
  t.after(() => { if (oldEnv === undefined) delete process.env[envKey]; else process.env[envKey] = oldEnv; });
  const groups = [
    {id:'g', upstreamApiKey:SECRET, apiKeys:['test-direct-client'], routes:{chat:{baseURL}, messages:{baseURL:baseURL+'/anthropic', auth:'x-api-key', upstreamApiKey:{env:envKey}}}, models:[{id:'m'}]},
    {id:'direct', apiKeys:['another-client'], routes:{chat:{baseURL}}, models:[{id:'x'}]},
  ];
  const configPath = join(dir,'config.json'), original = JSON.stringify({groups});
  await writeFile(configPath, original, {mode:0o600});
  const url = await listen(t, await createAdmin({configPath, authPath:join(dir,'auth.json'), runDir:join(dir,'run'), adminPort:0}));
  const setup = await fetch(url+'/api/auth/setup', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'test-saved-model-discovery'})});
  const {csrfToken} = await setup.json(), cookie = setup.headers.getSetCookie()[0].split(';')[0];
  const headers = {cookie,'x-csrf-token':csrfToken,'content-type':'application/json'};
  const request = (id, body, h=headers) => fetch(url+'/api/groups/'+id+'/discover', {method:'POST',headers:h,body:JSON.stringify(body)});
  for (const body of [{protocol:'chat',baseURL},{protocol:'chat',upstreamApiKey:'replace'},{protocol:'chat',auth:'bearer'},{protocol:'google'},{}]) assert.equal((await request('g',body)).status,400);
  assert.equal((await request('direct',{})).status,400);
  assert.equal((await request('missing',{protocol:'chat'})).status,404);
  assert.equal((await request('g',{protocol:'chat'},{'content-type':'application/json'})).status,401);
  assert.equal((await request('g',{protocol:'chat'},{cookie,'content-type':'application/json'})).status,403);
  assert.equal(calls.length,0);
  for (const protocol of ['messages','chat']) {
    const response = await request('g',{protocol}); assert.equal(response.status,200);
    const result = await response.json(); assert.deepEqual(result.models, [{id:'dynamic',protocols:['embeddings']},{id:'no-evidence'}]);
    assert.deepEqual(result.protocols,['embeddings']); assert.ok(!JSON.stringify(result).includes('saved-route-key'));
  }
  assert.deepEqual(calls,[{method:'GET',path:'/anthropic/v1/models',auth:undefined,apiKey:'saved-route-key'},{method:'GET',path:'/v1/models',auth:'Bearer '+SECRET,apiKey:undefined}]);
  assert.equal(await readFile(configPath,'utf8'),original);
  const save = body => fetch(url+'/api/groups/g/models/m',{method:'PATCH',headers,body:JSON.stringify(body)});
  for (const [declaration, effective] of [[['chat','google'],['chat']], [['google','embeddings','images'],[]], [[],[]], [null,['chat','messages']]]) {
    const response = await save({supportedProtocols: declaration}); assert.equal(response.status,200);
    const data = await response.json(); assert.deepEqual(data.group.models[0].supportedProtocols,declaration);
    assert.deepEqual(data.group.models[0].effectiveProtocols,effective);
    assert.deepEqual(data.group.protocols,['chat','messages']);
    const raw = JSON.parse(await readFile(configPath,'utf8')).groups[0].models[0];
    if (declaration === null) assert.equal(Object.hasOwn(raw,'supportedProtocols'),false); else assert.deepEqual(raw.supportedProtocols,declaration);
  }
  assert.equal((await save({supportedProtocols:['future']})).status,400);
});
