import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp,readFile,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAdmin } from '../src/admin.mjs';
import { createRouter } from '../src/router.mjs';

async function serve(t, server) {
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));});
  return 'http://127.0.0.1:'+server.address().port;
}
test('discover, save metadata, explicitly probe and enforce a model protocol through the native router', async t=>{
  const calls=[];
  const upstream=await serve(t,http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    calls.push({url:req.url,method:req.method,key:req.headers['x-goog-api-key'],body:chunks.length?JSON.parse(Buffer.concat(chunks)):null});
    res.setHeader('content-type','application/json');
    if(req.url==='/v1beta/models') res.end(JSON.stringify({models:[{name:'models/gem-fixture',displayName:'Fixture Gemini',inputTokenLimit:12345,outputTokenLimit:128,supportedGenerationMethods:['generateContent']}]}));
    else if(req.url==='/v1beta/models/gem-fixture:generateContent') res.end(JSON.stringify({candidates:[{content:{parts:[{text:'ok'}]}}]}));
    else {res.statusCode=404;res.end('{}');}
  }));
  const dir=await mkdtemp(join(tmpdir(),'modgaze-native-integration-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const cfg=join(dir,'config.json');const group={id:'fixture',upstreamApiKey:'mock-upstream-secret',virtualApiKeys:['mock-local-client'],routes:{google:{baseURL:upstream},chat:{baseURL:upstream}},models:[{id:'seed'}]};
  await writeFile(cfg,JSON.stringify({groups:[group]}),{mode:0o600});
  const admin=await serve(t,await createAdmin({configPath:cfg,authPath:join(dir,'auth.json'),runDir:join(dir,'run'),adminPort:0}));
  const setup=await fetch(admin+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'test-only-fixture-password'})});
  assert.equal(setup.status,200);const cookie=setup.headers.getSetCookie()[0].split(';')[0];const {csrfToken}=await setup.json();
  const post=async(path,body)=>{const r=await fetch(admin+'/api/groups/fixture/'+path,{method:'POST',headers:{cookie,'x-csrf-token':csrfToken,'content-type':'application/json'},body:JSON.stringify(body)});const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;};
  const catalog=await post('discover',{protocol:'google'});const model=catalog.models[0];assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');assert.equal(model.maxInputTokens,12345);assert.deepEqual(model.protocols,['google']);
  await post('models',{id:'local-gem',upstreamModel:model.id,name:model.name,maxInputTokens:model.maxInputTokens,maxOutputTokens:model.maxOutputTokens,supportedProtocols:model.protocols});assert.equal(calls.length,1,'saving a model does not generate content');
  const result=await post('probe-protocols',{model:'local-gem',protocols:['google']});assert.deepEqual(result.protocols,['google']);
  const router=await serve(t,createRouter(JSON.parse(await readFile(cfg,'utf8'))));const opts={method:'POST',headers:{'x-goog-api-key':'mock-local-client','content-type':'application/json'},body:JSON.stringify({contents:[{role:'user',parts:[{text:'hello'}]}]})};
  const response=await fetch(router+'/v1beta/models/local-gem:generateContent',opts);assert.equal(response.status,200,await response.text());assert.equal(calls.at(-1).url,'/v1beta/models/gem-fixture:generateContent');assert.ok(calls.every(c=>c.key==='mock-upstream-secret'));
  const n=calls.length;const denied=await fetch(router+'/v1/chat/completions',{...opts,body:JSON.stringify({model:'local-gem',messages:[]})});assert.equal(denied.status,400);assert.equal(calls.length,n);
});
