import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { compileConfig, createRouter } from '../src/router.mjs';
import { normalizeModel, sanitizeGroup } from '../src/admin-store.mjs';
import { applyReasoningPreset } from '../src/reasoning-presets.mjs';

const standard = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const light = standard.filter(v => v !== 'xhigh');
const group = (baseURL, models) => ({ id: 'test', apiKeys: ['synthetic-client-key'], routes: { chat: { baseURL }, responses: { baseURL } }, models });
async function serve(t, server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('preset can be selected, retained on unrelated edits, changed or cleared; old models stay opt-in', () => {
  const old = { id: 'my-model', reasoningEfforts: { off: null } };
  let model = normalizeModel({ reasoningPreset: 'openai-standard' }, old);
  model = normalizeModel({name:'edited'}, model);
  assert.equal(model.reasoningPreset,'openai-standard');
  const read = m => { const g = group('http://127.0.0.1:1', [m]); return sanitizeGroup(g,g).models[0]; };
  assert.equal(read(model).reasoningPreset,'openai-standard');
  assert.deepEqual(read(model).reasoningEfforts, old.reasoningEfforts);
  model = normalizeModel({reasoningPreset:'openai-light'},model);
  assert.equal(read(model).reasoningPreset,'openai-light');
  assert.equal(read(model).availableReasoningEfforts,null);
  assert.deepEqual(normalizeModel({reasoningPreset:null},model).reasoningEfforts, old.reasoningEfforts);
  assert.throws(() => normalizeModel({id:'x',reasoningPreset:'unknown'}), e => e.status === 400);
  assert.throws(() => compileConfig({groups:[group('http://127.0.0.1:1',[{id:'x',reasoningPreset:'unknown'}])]}),/reasoningPreset/);
});

test('verify actual upstream payloads and advertised levels for both OpenAI presets',async t=>{
  const received=[];
  const upstream=await serve(t,http.createServer(async(req,res)=>{const chunks=[];for await (const c of req) chunks.push(c);received.push(JSON.parse(Buffer.concat(chunks)));res.setHeader('content-type','application/json');res.end('{}');}));
  const origin=await serve(t,createRouter({groups:[group(upstream,[{id:'standard',reasoningPreset:'openai-standard'},{id:'lite',reasoningPreset:'openai-light'},{id:'legacy',reasoningEfforts:{off:null}},{id:'defaults',reasoningPreset:'openai-standard',defaults:{responses:{reasoning:{effort:'off',summary:'auto'}}}}])]}));
  const headers={authorization:'Bearer synthetic-client-key','content-type':'application/json'};
  const post=async(path,body)=>{const response=await fetch(origin+path,{method:'POST',headers,body:JSON.stringify(body)});assert.equal(response.status,200,await response.text());return received.at(-1);};
  const catalog=(await (await fetch(origin+'/v1/models',{headers})).json()).data;
  for (const [id, levels] of [['standard',standard],['lite',light]]) {
    assert.deepEqual(catalog.find(m=>m.id===id).available_reasoning_efforts,levels);
    for (const effort of levels) {
      const expected=effort==='off'?'none':effort;
      const chat=await post('/v1/chat/completions',{model:id,messages:[],reasoning_effort:effort});assert.equal(chat.reasoning_effort,expected);assert.ok(!('reasoning' in chat));
      const responses=await post('/v1/responses',{model:id,input:'test',reasoning:{effort,summary:'auto'}});assert.deepEqual(responses.reasoning,{effort:expected,summary:'auto'});assert.ok(!('reasoning_effort' in responses));
    }
    assert.ok(!('reasoning_effort' in await post('/v1/chat/completions',{model:id,messages:[]})));
    assert.deepEqual((await post('/v1/responses',{model:id,reasoning:{summary:'auto'}})).reasoning,{summary:'auto'});
  }
  assert.deepEqual((await post('/v1/responses',{model:'defaults'})).reasoning,{effort:'none',summary:'auto'});
  assert.equal((await post('/v1/responses',{model:'defaults',reasoning:{effort:'high'}})).reasoning.effort,'high');
  assert.equal((await post('/v1/chat/completions',{model:'legacy',reasoning_effort:'off'})).reasoning_effort,'off');
  const untouched={reasoning_effort:'off'};assert.strictEqual(applyReasoningPreset(untouched,{reasoningPreset:'openai-standard'},'/v1/completions'),untouched);
});
