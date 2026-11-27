import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createRouter} from '../src/router.mjs';

async function fixture(t, handler, extra={}, dependencies={}) {
  const calls=[],servers=[];
  async function listen(server){servers.push(server);await new Promise(r=>server.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+server.address().port;}
  t.after(async()=>{for(const s of servers.reverse()){s.closeAllConnections();await new Promise(r=>s.close(r));}});
  const baseURL=await listen(http.createServer(async(req,res)=>{
    let text='';for await(const c of req)text+=c;
    const call={key:req.headers.authorization.slice(7),path:req.url,body:JSON.parse(text),headers:req.headers};calls.push(call);
    if(await handler?.(call,req,res,calls))return;
    res.setHeader('content-type','application/json');res.end(JSON.stringify({object:'response',id:'resp_'+calls.length,output:[],usage:{input_tokens:2,output_tokens:1,total_tokens:3},key:call.key.replace('sk-','result-')}));
  }));
  const raw={...extra,groups:[{id:'merged',type:'merged',virtualApiKeys:['mr-test'],upstreams:[{id:'pool',protocol:'responses',baseURL,apiKeys:['sk-one','sk-two','sk-three']}],models:[{id:'model'}]}]};
  const router=createRouter(raw,dependencies),origin=await listen(router);
  const post=async(body={},headers={})=>{const res=await fetch(origin+'/v1/responses',{method:'POST',headers:{authorization:'Bearer mr-test','content-type':'application/json',...headers},body:JSON.stringify({model:'model',input:'hi',...body})});return {status:res.status,body:await res.text()};};
  return {calls,raw,router,post,origin};
}
const reject=(res,status=429)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'fixture failure',code:status}}));return true;};

test('successful requests reuse the first configured Key',async t=>{
  const f=await fixture(t);for(let i=0;i<4;i++)assert.equal((await f.post()).status,200);
  assert.deepEqual(f.calls.map(c=>c.key),Array(4).fill('sk-one'));
});
for(const status of [400,401,403,429,500,503])test('HTTP '+status+' retries next Key and retains it for new requests',async t=>{
  const f=await fixture(t,(call,req,res)=>call.key==='sk-one'&&reject(res,status));
  assert.equal((await f.post()).status,200);assert.equal((await f.post()).status,200);
  assert.deepEqual(f.calls.map(c=>c.key),['sk-one','sk-two','sk-two']);
});
test('all failed Keys are attempted once and the last error is returned',async t=>{
  const f=await fixture(t,(call,req,res)=>reject(res,call.key==='sk-three'?503:429));
  assert.equal((await f.post()).status,503);assert.deepEqual(f.calls.map(c=>c.key),['sk-one','sk-two','sk-three']);
});
test('a connection failure before response switches to the next Key',async t=>{
  const f=await fixture(t,(call,req)=>{if(call.key==='sk-one'){req.socket.destroy();return true;}});
  assert.equal((await f.post()).status,200);assert.deepEqual(f.calls.map(c=>c.key),['sk-one','sk-two']);
});
test('new idempotency keys start at the current Key; explicit HTTP rejection moves the binding',async t=>{
  const f=await fixture(t,(call,req,res)=>call.key==='sk-one'&&reject(res,429));
  for(const id of ['operation','operation','another'])assert.equal((await f.post({}, {'idempotency-key':id})).status,200);
  assert.deepEqual(f.calls.map(c=>c.key),['sk-one','sk-two','sk-two','sk-two']);
});
test('one overall deadline bounds all attempts',async t=>{
  const f=await fixture(t,async(call,req,res)=>{await new Promise(r=>setTimeout(r,35));return reject(res);},{requestTimeoutMs:55,upstreamTimeoutMs:100});
  const start=Date.now(),result=await f.post();assert.equal(result.status,504);assert.ok(Date.now()-start<500);assert.ok(f.calls.length<=2);
});
test('stateful previous_response_id stays with its original Key on rejection',async t=>{
  const f=await fixture(t,(call,req,res)=>call.body.previous_response_id&&reject(res,429));
  const first=JSON.parse((await f.post()).body);assert.equal((await f.post({previous_response_id:first.id})).status,429);
  assert.deepEqual(f.calls.map(c=>c.key),['sk-one','sk-one']);assert.equal((await f.post()).status,200);assert.equal(f.calls.at(-1).key,'sk-two');
});

test('a started SSE failure is not replayed and advances the next request',async t=>{
  const f=await fixture(t,(call,req,res)=>{
    if(call.key!=='sk-one')return false;
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\nevent: error\ndata: {"type":"error","error":{"message":"fixture failure"}}\n\n');return true;
  });
  const first=await f.post({stream:true});assert.equal(first.status,200);assert.match(first.body,/partial/);assert.equal(f.calls.length,1);
  assert.equal((await f.post()).status,200);assert.equal(f.calls.at(-1).key,'sk-two');
});

test('failed attempt usage is not charged or returned, and only the final response ID is bound',async t=>{
  const ledger=[];
  const f=await fixture(t,(call,req,res)=>{
    if(call.key!=='sk-one')return false;
    res.writeHead(429,{'content-type':'application/json'});res.end('{"id":"resp_rejected","error":{"message":"busy"},"usage":{"input_tokens":99999}}');return true;
  },{}, {tokenUsageStore:{record:entry=>{ledger.push(entry);}}});
  const result=await f.post();assert.equal(result.status,200);assert.doesNotMatch(result.body,/99999|resp_rejected/);
  const rejected=await fetch(f.origin+'/v1/responses/resp_rejected',{headers:{authorization:'Bearer mr-test'}});
  assert.equal(rejected.status,404);assert.equal(f.calls.length,2);
  assert.equal(ledger.length,1);assert.equal(ledger[0].usage.totalTokens,3);
});

test('successful current Key survives reorder and moves to the first entry when removed',async t=>{
  const f=await fixture(t,(call,req,res)=>call.key==='sk-one'&&reject(res));
  await f.post();f.raw.groups[0].upstreams[0].apiKeys.reverse();f.router.reload(f.raw);
  await f.post();assert.equal(f.calls.at(-1).key,'sk-two');
  f.raw.groups[0].upstreams[0].apiKeys=['sk-three','sk-one'];f.router.reload(f.raw);
  await f.post();assert.equal(f.calls.at(-1).key,'sk-three');
});

test('concurrent failures on an old Key do not skip further healthy Keys',async t=>{
  const f=await fixture(t,async(call,req,res)=>{if(call.key==='sk-one'){await new Promise(r=>setTimeout(r,10));return reject(res);}});
  const results=await Promise.all(Array.from({length:6},()=>f.post()));assert.ok(results.every(r=>r.status===200));
  assert.ok(f.calls.every(c=>['sk-one','sk-two'].includes(c.key)));
  await f.post();assert.equal(f.calls.at(-1).key,'sk-two');
});
