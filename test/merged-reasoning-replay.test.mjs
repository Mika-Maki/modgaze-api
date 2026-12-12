import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRouter } from '../src/router.mjs';

const errorText = 'The ' + String.fromCharCode(96) + 'reasoning_text' + String.fromCharCode(96) + ' in the thinking mode must be passed back to the API.';
const paths = {responses:'/v1/responses',chat:'/v1/chat/completions',messages:'/v1/messages'};
const frame = value => 'event: '+value.type+'\ndata: '+JSON.stringify(value)+'\n\n';
function continuation(protocol, doc) {
  if (protocol === 'responses') {
    const [thought,call] = doc.output;
    return {input:[{type:'reasoning',id:thought.id,summary:[]},call,{type:'function_call_output',call_id:call.call_id,output:'ok'}]};
  }
  if (protocol === 'messages') {
    const call=doc.content[1];
    return {messages:[{role:'assistant',content:[call]},{role:'user',content:[{type:'tool_result',tool_use_id:call.id,content:'ok'}]}]};
  }
  const {reasoning_content,...message}=doc.choices[0].message;
  return {messages:[message,{role:'tool',tool_call_id:message.tool_calls[0].id,content:'ok'}]};
}
async function fixture(t, {protocol='responses',stream=false,compatibility=false,singleUpstream=false,allowKeyMigration=false}={}) {
  const servers=[],calls=[], issued=new Map();let serial=0, failNext=false;
  async function listen(server) {servers.push(server);await new Promise(r=>server.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+server.address().port;}
  t.after(async()=>{for(const server of servers.reverse()){server.closeAllConnections();await new Promise(r=>server.close(r));}});
  const baseURL=await listen(http.createServer(async(req,res)=>{
    let wire='';for await(const chunk of req)wire+=chunk;const body=JSON.parse(wire);
    const origin=req.url+'|'+(req.headers.authorization??req.headers['x-api-key']);calls.push({origin,body});
    if(failNext){failNext=false;res.writeHead(429,{'content-type':'application/json'});res.end('{"error":{"message":"fixture Key failure"}}');return;}
    const replayCalls=protocol==='responses'?(body.input??[]).filter?.(x=>x?.type==='function_call')??[]:
      protocol==='messages'?(body.messages??[]).filter(x=>x.role==='assistant').flatMap(x=>x.content.filter(p=>p.type==='tool_use')):
      (body.messages??[]).filter(x=>x.role==='assistant').flatMap(x=>x.tool_calls??[]);
    for(const call of replayCalls) {
      const previous=issued.get(call.call_id??call.id);
      const hasThinking=protocol==='responses'?body.input.some(x=>x.type==='reasoning'&&x.content?.[0]?.text===previous?.thought):
        protocol==='messages'?body.messages.some(x=>x.role==='assistant'&&x.content.some(p=>p.type==='thinking'&&p.thinking===previous?.thought)):
        body.messages.some(x=>x.role==='assistant'&&x.reasoning_content===previous?.thought);
      if(!previous || !hasThinking || (!allowKeyMigration && previous.origin!==origin)) {res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:errorText}}));return;}
    }
    const id='call_'+(++serial),thought='fixture reasoning '+serial;issued.set(id,{origin,thought});
    const doc=protocol==='responses'?{id:'resp_'+serial,object:'response',status:'completed',output:[{id:'rs_'+serial,type:'reasoning',summary:[],content:[{type:'reasoning_text',text:thought}]},{id:'fc_'+serial,type:'function_call',call_id:id,name:'lookup',arguments:'{}'}]}:
      protocol==='messages'?{id:'msg_'+serial,type:'message',role:'assistant',content:[{type:'thinking',thinking:thought,signature:'signature_'+serial},{type:'tool_use',id,name:'lookup',input:{}}],stop_reason:'tool_use'}:
      {id:'chat_'+serial,choices:[{index:0,message:{role:'assistant',content:null,reasoning_content:thought,tool_calls:[{id,type:'function',function:{name:'lookup',arguments:'{}'}}]},finish_reason:'tool_calls'}]};
    res.setHeader('content-type',stream?'text/event-stream':'application/json');
    if(!stream)res.end(JSON.stringify(doc));
    else if(protocol==='responses')res.end(frame({type:'response.completed',response:doc}));
    else if(protocol==='messages')res.end(frame({type:'message_start',message:{...doc,content:[]}})+doc.content.map((content_block,index)=>frame({type:'content_block_start',index,content_block})+frame({type:'content_block_stop',index})).join('')+frame({type:'message_stop'}));
    else res.end('data: '+JSON.stringify({choices:[{index:0,delta:doc.choices[0].message,finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
  }));
  const raw={groups:[{id:'merged',type:'merged',virtualApiKeys:['mr-owner-a','mr-owner-b'],upstreams:[
    {id:'first',protocol,baseURL:baseURL+'/first',apiKeys:['sk-a','sk-b']},
    {id:'second',protocol,baseURL:baseURL+'/second',apiKeys:['sk-c']},
  ],models:[{id:'deepseek-flash',responseCompatibility:compatibility}]}]};
  if(singleUpstream) {
    raw.groups[0].upstreams=[{id:'official',protocol,baseURL,apiKeys:['sk-a','sk-b','sk-c']}];
    raw.groups[0].models=[{id:'deepseek-flash-purge',upstreamModel:'deepseek-flash',upstreamIds:['official'],responseCompatibility:compatibility}];
  }
  const router=createRouter(raw),origin=await listen(router);
  async function post(body={},headers={}) {
    const response=await fetch(origin+paths[protocol],{method:'POST',headers:{authorization:'Bearer mr-owner-a','content-type':'application/json',...headers},body:JSON.stringify({model:raw.groups[0].models[0].id,stream,...body})});
    const wire=await response.text();let doc;
    if(!stream||!response.ok)doc=JSON.parse(wire);
    else {
      const data=wire.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
      if(protocol==='responses')doc=data.at(-1).response;
      else if(protocol==='messages')doc={content:data.filter(e=>e.type==='content_block_start').map(e=>e.content_block)};
      else doc={choices:[{message:data[0].choices[0].delta}]};
    }
    return {status:response.status,doc,wire};
  }
  return {raw,router,calls,post,failNext:()=>{failNext=true;}};
}

for(const protocol of Object.keys(paths))for(const stream of [false,true])test('Merged '+protocol+' pins tool rounds across three credentials; SSE='+stream,async t=>{
  const f=await fixture(t,{protocol,stream});
  let result=await f.post();assert.equal(result.status,200);const original=f.calls.at(-1).origin;
  for(let i=0;i<3;i++) {
    result=await f.post(continuation(protocol,result.doc));
    assert.equal(result.status,200,result.wire);assert.equal(f.calls.at(-1).origin,original);
  }
  const fresh=await f.post();assert.equal(fresh.status,200);assert.equal(f.calls.at(-1).origin,original);
});

for(const compatibility of [false,true])test('interleaved Merged tool conversations and new idempotency keys retain their own origin; compatibility='+compatibility,async t=>{
  const f=await fixture(t,{compatibility,stream:true});
  const a=await f.post(),originA=f.calls.at(-1).origin;f.failNext();const b=await f.post(),originB=f.calls.at(-1).origin;
  assert.notEqual(originA,originB);
  for(const [response,origin,key] of [[a,originA,'round-a'],[b,originB,'round-b'],[a,originA,'round-a']]) {
    const result=await f.post(continuation('responses',response.doc),{'idempotency-key':key});
    assert.equal(result.status,200,result.wire);assert.equal(f.calls.at(-1).origin,origin);
  }
});

test('removed original credential refuses a known continuation before upstream I/O',async t=>{
  const f=await fixture(t),first=await f.post();
  f.raw.groups[0].upstreams[0].apiKeys.shift();f.router.reload(f.raw);
  const result=await f.post(continuation('responses',first.doc));
  assert.equal(result.status,409,result.wire);assert.equal(f.calls.length,1);
});

test('tool affinity is isolated by MR owner',async t=>{
  const f=await fixture(t),first=await f.post(),origin=f.calls.at(-1).origin;
  const result=await f.post(continuation('responses',first.doc),{authorization:'Bearer mr-owner-b'});
  assert.equal(result.status,400);assert.notEqual(f.calls.at(-1).origin,origin);
  assert.ok(!f.calls.at(-1).body.input[0].content);
});

test('pool reorder and additions preserve active tool affinity',async t=>{
  const f=await fixture(t),first=await f.post(),origin=f.calls.at(-1).origin;
  f.raw.groups[0].upstreams.reverse();f.raw.groups[0].upstreams[0].apiKeys.push('sk-added');f.router.reload(f.raw);
  const result=await f.post(continuation('responses',first.doc));
  assert.equal(result.status,200,result.wire);assert.equal(f.calls.at(-1).origin,origin);
});

test('existing idempotency route conflicts reject rather than changing tool origin',async t=>{
  const f=await fixture(t),first=await f.post();
  f.failNext();
  const other=await f.post();
  const accepted=await f.post(continuation('responses',other.doc),{'idempotency-key':'bound-to-other'});
  assert.equal(accepted.status,200,accepted.wire);const count=f.calls.length;
  const result=await f.post(continuation('responses',first.doc),{'idempotency-key':'bound-to-other'});
  assert.equal(result.status,409,result.wire);assert.equal(f.calls.length,count);
});

test('a credential authentication-mode change invalidates tool affinity',async t=>{
  const f=await fixture(t),first=await f.post();
  f.raw.groups[0].upstreams[0].auth='x-api-key';f.router.reload(f.raw);
  const result=await f.post(continuation('responses',first.doc));
  assert.equal(result.status,409,result.wire);assert.equal(f.calls.length,1);
});

for(const compatibility of [false,true])test('configured single-upstream three-Key model binding replays a growing tool history; compatibility='+compatibility,async t=>{
  const f=await fixture(t,{singleUpstream:true,stream:true,compatibility});
  let result=await f.post(),input=[];const origin=f.calls.at(-1).origin;
  for(let turn=0;turn<4;turn++) {
    input.push(...continuation('responses',result.doc).input);
    result=await f.post({input:[...input,{role:'developer',content:'runtime instructions'}]});
    assert.equal(result.status,200,result.wire);assert.equal(f.calls.at(-1).origin,origin);
    assert.equal(f.calls.at(-1).body.model,'deepseek-flash');
  }
});

for(const protocol of Object.keys(paths))test('Key failover migrates '+protocol+' thinking history and tool affinity',async t=>{
  const f=await fixture(t,{protocol,stream:true,allowKeyMigration:true});
  const first=await f.post(),originA=f.calls.at(-1).origin,historyA=continuation(protocol,first.doc);
  f.failNext();const second=await f.post(historyA),originB=f.calls.at(-1).origin;
  assert.equal(second.status,200,second.wire);assert.notEqual(originA,originB);
  const retried=await f.post(historyA);assert.equal(retried.status,200,retried.wire);assert.equal(f.calls.at(-1).origin,originB);
  const historyB=continuation(protocol,second.doc),field=protocol==='responses'?'input':'messages';
  const history={[field]:[...historyA[field],...historyB[field]]};
  f.failNext();const third=await f.post(history),originC=f.calls.at(-1).origin;
  assert.equal(third.status,200,third.wire);assert.notEqual(originC,originB);
  const again=await f.post(history);assert.equal(again.status,200,again.wire);assert.equal(f.calls.at(-1).origin,originC);
});

for (const protocol of Object.keys(paths)) test(protocol + ' cumulative replay enforces the final UTF-8 byte limit before forwarding', async t => {
  const f = await fixture(t, {protocol});
  const first = await f.post();
  const next = continuation(protocol, first.doc);
  const field = protocol === 'responses' ? 'input' : 'messages';
  next[field] = [...next[field], ...next[field]];
  const model = f.raw.groups[0].models[0];
  model.systemPrompt = '预算 \u2603';
  model.defaults = { [protocol]:{temperature:0.2} };
  f.router.reload(f.raw);
  assert.equal((await f.post(next)).status, 200);
  const expected = f.calls.at(-1).body;
  const bytes = Buffer.byteLength(JSON.stringify(expected));
  f.raw.maxBodyBytes = bytes - 1;
  f.router.reload(f.raw);
  const calls = f.calls.length;
  const refused = await f.post(next, {'idempotency-key':'budget'});
  assert.equal(refused.status, 413);
  assert.equal(refused.doc.error.type, 'request_expansion_limit');
  assert.equal(f.calls.length, calls);
  f.raw.maxBodyBytes = bytes;
  f.router.reload(f.raw);
  assert.equal((await f.post(next, {'idempotency-key':'budget'})).status, 200);
  assert.deepEqual(f.calls.at(-1).body, expected);
});
