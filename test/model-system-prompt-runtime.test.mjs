import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createRouter, PROTOCOLS } from '../src/router.mjs';
import { withModelSystemPrompt } from '../src/model-system-prompt.mjs';

async function listen(t, server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async () => {server.closeAllConnections(); await new Promise(done=>server.close(done));});
  return 'http://127.0.0.1:'+server.address().port;
}

test('native text requests prepend the configured prompt without altering caller blocks or unrelated endpoints', () => {
  const prompt='configured', message={role:'developer',content:'caller'}, block={type:'text',text:'caller',cache_control:{type:'ephemeral'}};
  const apply=(protocol,path,body)=>withModelSystemPrompt(body,prompt,protocol,path);
  assert.deepEqual(apply('chat','/v1/chat/completions',{messages:[message]}).messages,[{role:'system',content:prompt},message]);
  for (const path of ['/v1/messages','/v1/messages/count_tokens']) {
    assert.deepEqual(apply('messages',path,{system:[block]}).system,[{type:'text',text:prompt},block]);
    assert.equal(apply('messages',path,{system:'caller'}).system,'configured\n\ncaller');
  }
  for (const key of ['systemInstruction','system_instruction']) {
    const g=apply('google','/v1beta/models/m:generateContent',{[key]:{role:'system',parts:[{text:'caller'}]}});
    assert.deepEqual(g[key],{role:'system',parts:[{text:prompt},{text:'caller'}]});
  }
  const plain={input:'unchanged'};
  for (const [protocol,path] of [['embeddings','/v1/embeddings'],['images','/v1/images/generations'],['chat','/v1/completions']]) assert.equal(apply(protocol,path,plain),plain);
  assert.throws(()=>apply('responses','/v1/responses',{instructions:{}}),e=>e.status===400);
});

test('Responses instructions only reach upstream; JSON/SSE, saved GET after reload, catalog and audit protect the server prefix', async t => {
  const prompt='synthetic router instruction'; let last;
  const upstream=await listen(t,http.createServer(async (req,res)=>{
    if(req.method==='POST'){const data=[];for await(const c of req)data.push(c);last=JSON.parse(Buffer.concat(data));}
    const response={object:'response',id:'resp_prompt_test',instructions:last.instructions};
    if(last.stream&&req.method==='POST'){res.setHeader('content-type','text/event-stream');res.end('event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response})+'\n\ndata: [DONE]\n\n');}
    else{res.setHeader('content-type','application/json');res.end(JSON.stringify(response));}
  }));
  const cfg=systemPrompt=>({audit:{enabled:true,fields:{systemPrompt:true}},groups:[{id:'g',apiKeys:['client-prompt-test'],routes:{responses:{baseURL:upstream}},models:[{id:'model',systemPrompt}]}]});
  const logs = [];
  const router=createRouter(cfg(prompt), {logStore: {recordRequest: entry => logs.push(entry)}}), base=await listen(t,router), headers={authorization:'Bearer client-prompt-test','content-type':'application/json'};
  const post=async extras=>fetch(base+'/v1/responses',{method:'POST',headers,body:JSON.stringify({model:'model',input:'hi',...extras})});
  for(const [extras,expected] of [[{},null],[{instructions:''},''],[{instructions:'caller'},'caller']]) {
    const res=await post(extras); assert.equal(res.status,200);assert.equal((await res.json()).instructions,expected);
    assert.equal(last.instructions,expected===null?prompt:prompt+'\n\n'+expected);
  }
  const event=await(await post({instructions:'caller',stream:true})).text(); assert.ok(!event.includes(prompt));assert.match(event,/"instructions":"caller"/);
  assert.ok(event.endsWith('data: [DONE]\n\n'));
  router.reload(cfg('new synthetic prompt'));
  assert.equal((await(await fetch(base+'/v1/responses/resp_prompt_test',{headers})).json()).instructions,'caller');
  for(const path of ['/v1/models','/v1/models/model'])assert.ok(!(await(await fetch(base+path,{headers})).text()).includes('new synthetic prompt'));
  assert.equal(logs.length, 7);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic router instruction|new synthetic prompt|caller/);
});
