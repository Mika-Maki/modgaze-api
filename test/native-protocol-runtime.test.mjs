import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createRouter, upstreamURL} from '../src/router.mjs';

const client = 'fixture-client-token', secret = 'fixture-upstream-token';
const paths = {embeddings:'/v1/embeddings', images:'/v1/images/generations', google:'/v1beta/models/local:generateContent'};
const usageMetadata = {promptTokenCount:10, candidatesTokenCount:3, cachedContentTokenCount:2, thoughtsTokenCount:4, totalTokenCount:17};
async function listen(t, server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async () => {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));});
  return 'http://127.0.0.1:'+server.address().port;
}
async function fixture(t, options={}) {
  const calls=[], ledger=[], logs=[];
  const origin = await listen(t, http.createServer(async (req,res) => {
    let text=''; for await (const chunk of req) text+=chunk;
    const call={path:req.url, headers:req.headers, body:JSON.parse(text)}; calls.push(call);
    if (options.reply) { options.reply(call,res); return; }
    if(req.url.includes(':streamGenerateContent')) {res.writeHead(200,{'content-type':'text/event-stream'}); res.write('data: {"candidates":[]}\n\n');res.end('data: '+JSON.stringify({usageMetadata})+'\n\n');return;}
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify(req.url.includes('generateContent') ? {candidates:[],usageMetadata} : {data:[],usage:{prompt_tokens:5,total_tokens:5}}));
  }));
  const routes=Object.fromEntries(['chat','embeddings','images','google'].map(p => [p,{baseURL:origin+(p==='google'?'/gateway/v1beta':'/v1'), ...(options.auth && p==='google'?{auth:options.auth}:{})}]));
  const model={id:'local',upstreamModel:'provider-model',maxInputTokens:12345,maxOutputTokens:42,supportedProtocols:['embeddings','images','google'],...options.model};
  const server=createRouter({groups:[{id:'fixture',virtualApiKeys:[client],upstreamApiKey:secret,routes,models:[model]}]}, {logStore:{recordRequest:entry=>logs.push(entry)},tokenUsageStore:{record:entry=>{ledger.push(entry);}}});
  const router=await listen(t,server);
  return {calls, ledger, logs, server, get:p=>fetch(router+p,{headers:{'x-goog-api-key':client}}),post:(p,body,headers={})=>fetch(router+p,{method:'POST',headers:{'content-type':'application/json','x-goog-api-key':client,...headers},body:JSON.stringify(body)})};
}
for (const [protocol, native] of [['embeddings',{input:['one','two'],dimensions:12}],['images',{prompt:'sample',size:'1024x1024'}]]) test(protocol+' routes JSON without generation token fields', async t=>{
  const f=await fixture(t); const res=await f.post(paths[protocol],{model:'local',...native}); assert.equal(res.status,200); await res.json();
  assert.deepEqual(f.calls[0].body,{model:'provider-model',...native}); assert.equal(f.calls[0].path,paths[protocol]);assert.equal(f.calls[0].headers.authorization,'Bearer '+secret);assert.ok(!f.calls[0].headers['x-goog-api-key']); assert.equal(f.ledger[0].usage.totalTokens,5);
});
test('native Google uses a scoped action URL, authenticates via header, and accounts native metadata',async t=>{
  const f=await fixture(t,{model:{upstreamModel:'models/gemini-2.0'}});const body={contents:[{parts:[{text:'hello'},{inlineData:{mimeType:'image/png',data:'AA=='}}]}],systemInstruction:{parts:[{text:'system'}]}};
  const r=await f.post(paths.google,body);assert.equal(r.status,200);assert.deepEqual((await r.json()).usageMetadata,usageMetadata);
  assert.deepEqual(f.calls[0].body,{...body,generationConfig:{maxOutputTokens:42}});assert.equal(f.calls[0].path,'/gateway/v1beta/models/gemini-2.0:generateContent');assert.equal(f.calls[0].headers['x-goog-api-key'],secret);assert.ok(!f.calls[0].headers.authorization);assert.ok(!f.calls[0].headers['x-api-key']);
  assert.deepEqual(f.ledger[0].usage,{inputTokens:10,outputTokens:3,cachedTokens:2,totalTokens:17});
  assert.equal(f.logs[0].usage.reasoningTokens, 4);
  assert.equal(f.logs[0].forwardedModel, 'gemini-2.0');
  assert.doesNotMatch(JSON.stringify(f.logs), /system|hello|AA==/);
  assert.equal(upstreamURL('https://example.invalid/p','/v1beta/models/x:generateContent').pathname,'/p/v1beta/models/x:generateContent');
});
test('Google streamGenerateContent selects SSE once; configured bearer overrides native auth',async t=>{
  const f=await fixture(t,{auth:'bearer'});const path=paths.google.replace(':generateContent',':streamGenerateContent');for(const query of ['', '?alt=sse']){const r=await f.post(path+query,{contents:[]}); assert.equal(r.status,200);assert.match(await r.text(),/data: .*usageMetadata/);assert.equal(f.calls.at(-1).path,'/gateway/v1beta/models/provider-model:streamGenerateContent?alt=sse');assert.equal(f.calls.at(-1).headers.authorization,'Bearer '+secret);assert.equal(f.calls.at(-1).headers['x-goog-api-key'],undefined);}assert.equal(f.ledger.length,2);assert.equal(f.ledger.at(-1).usage.totalTokens,17);
});
test('metadata and actual forwarding enforce intersection of configured and supported protocols',async t=>{
  const f=await fixture(t,{model:{supportedProtocols:['embeddings']}});const model=await (await f.get('/v1/models/local')).json();assert.deepEqual(model.supported_endpoints,['embeddings']);assert.equal(model.max_input_tokens,12345);
  for (const [p,b] of [[paths.google,{}],[paths.images,{model:'local'}],['/v1/chat/completions',{model:'local'}]]) assert.equal((await f.post(p,b)).status,400);assert.equal(f.calls.length,0);
});
test('rejects ambiguous credentials, path escapes and provider resource references before I/O',async t=>{
  const f=await fixture(t);const cases=[[paths.google+'?key=other',{},400],[paths.google,{model:'other'},400],[paths.google,{cachedContent:'cachedContents/example'},403],[paths.google,{contents:[{parts:[{file_data:{file_uri:'files/example'}}]}]},403],[paths.google,{system_instruction:{parts:[{fileData:{fileUri:'files/example'}}]}},403],[paths.google,{tools:[{fileSearch:{fileSearchStoreNames:['s']}}]},403],[paths.google,{generationConfig:{maxOutputTokens:100}},400],['/v1beta/models/foo%2Fbar:generateContent',{},400],[paths.google,{},401,{authorization:'Bearer different'}]];
  for(const [p,b,status,headers] of cases){const r=await f.post(p,b,headers);assert.equal(r.status,status,p);const {error}=await r.json();assert.equal(error.code,status);assert.equal(typeof error.status,'string');}assert.equal(f.calls.length,0);
  const opaque={contents:[{parts:[{functionCall:{name:'f',args:{fileData:'ordinary'}}}]}]};assert.equal((await f.post(paths.google,opaque)).status,200);
});
test('an invalid configured Google alias cannot change upstream route',async t=>{
  const f=await fixture(t,{model:{upstreamModel:'../other'}});assert.equal((await f.post(paths.google,{})).status,400);assert.equal(f.calls.length,0);
});
for(const upstream of ['model','429']) test('JSON errors preserve keys, numeric types and large integers for alias '+upstream,async t=>{
 const f=await fixture(t,{model:{upstreamModel:upstream},reply:(_,res)=>{res.writeHead(429,{'content-type':'application/json'});res.end('{"error":{"model":"'+upstream+'","code":429,"message":"models/'+upstream+' is busy '+secret+'","id":9007199254740993}}');}});const response=await f.post(paths.google,{});assert.equal(response.status,429);const text=await response.text();assert.match(text,/9007199254740993/);const {error}=JSON.parse(text);assert.equal(error.code,429);assert.equal(error.model,'local');assert.equal(error.message,'models/local is busy [REDACTED]');
});
test('fragmented native SSE error preserves event boundaries and structured values',async t=>{
 const f=await fixture(t,{model:{upstreamModel:'429'},reply:(_,res)=>{res.writeHead(429,{'content-type':'text/event-stream'});res.write('event: error\r\ndata: {"error":{"code":429,\r');res.end('\ndata: "message":"429 unavailable"}}\r\n\r\n');}});const r=await f.post(paths.google.replace(':generateContent',':streamGenerateContent'),{});const text=await r.text();assert.match(text,/^event: error/m);const json=text.split('\n').filter(s=>s.startsWith('data:')).map(s=>s.slice(5)).join('\n');assert.deepEqual(JSON.parse(json),{error:{code:429,message:'local unavailable'}});
});
