import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { openResponseLedger } from '../src/response-ledger.mjs';
import {createRouter} from '../src/router.mjs';
import {createResponseScope} from '../src/response-scope.mjs';
async function fixture(t,options={},beforeReply=()=>{}) {
  const servers=[];let media,wire;
  async function serve(s){servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port;}
  t.after(async()=>{for(const s of servers.reverse()){s.closeAllConnections();await new Promise(r=>s.close(r));}});
  const origin=await serve(http.createServer(async (req,res)=>{req.resume();await beforeReply(req);res.setHeader('content-type',req.method==='POST'?media:'application/json');res.end(req.method==='POST'?wire:'{}');}));
  const base=await serve(createRouter({groups:[{id:'test',apiKeys:['fixture-client'],routes:{responses:{baseURL:origin}},models:[{id:'m',responseCompatibility:true}]}]},options));
  const headers={authorization:'Bearer fixture-client','content-type':'application/json'};
  return {async create(body,type='application/json'){media=type;wire=body;const r=await fetch(base+'/v1/responses',{method:'POST',headers,body:JSON.stringify({model:'m'})});assert.equal(r.status,200);return r.text();},async status(id,method='GET'){const r=await fetch(base+'/v1/responses/'+id,{method,headers});await r.text();return r.status;}};
}
test('only original upstream response IDs become retrievable, including compatible reply envelopes',async t=>{
  const f=await fixture(t,{responseScope:createResponseScope()});
  const generated=JSON.parse(await f.create('plain answer','text/plain'));assert.ok(generated.id);assert.equal(await f.status(generated.id),404);
  for(const [id,wire,media] of [['declared','{"id":"declared","reply":"yes"}','application/json'],['wrapped_sse','data: {"type":"reply","id":"wrapped_sse","reply":"yes"}\n\ndata: [DONE]\n\n','text/event-stream'],['native','{"object":"response","id":"native"}','application/json']]) {await f.create(wire,media);assert.equal(await f.status(id),200);}
  await f.create('{"id":"item","role":"assistant","type":"message","reply":"yes"}');
  await f.create('data: {"response":{"id":"metadata"},"type":"codex.response.metadata"}\n\nevent: response.output_item.done\ndata: {"response_id":"from_tool"}\n\nevent: response.created\ndata: {"type":"response.completed","response":{"id":"mismatch"}}\n\n','text/event-stream');
  for(const id of ['item','metadata','from_tool','mismatch'])assert.equal(await f.status(id),404);
});
for(const method of ['remember','require','forget'])test('failure of injected scope '+method+' disables subsequent references safely',async t=>{
 const scope=createResponseScope(),errors=[];const f=await fixture(t,{responseScope:{...scope,[method](){throw Error('private diagnostic');}},onResponseScopeError(){errors.push('failed');}});
 await f.create('{"id":"test_real","object":"response"}');if(method==='forget')await f.status('test_real','DELETE');assert.equal(await f.status('test_real'),503);assert.deepEqual(errors,['failed']);
});

test('router denies references while ledger is down and delivers an in-flight DELETE before resuming', {timeout:8000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'router-ledger-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'response-scope.sqlite');
  const responseScope=await openResponseLedger({directory,retryMinMs:10,retryMaxMs:25});
  t.after(()=>responseScope.close());
  let errors=0,calls=0,startDelete,releaseDelete;
  const deleting=new Promise(resolve=>{startDelete=resolve;});
  const resume=new Promise(resolve=>{releaseDelete=resolve;});
  const f=await fixture(t,{responseScope,onResponseScopeError:()=>errors++},async req=>{
    calls++;
    if(req.method==='DELETE'){startDelete();await resume;}
  });
  const create=id=>f.create(JSON.stringify({object:'response',id}));
  await create('keep');await create('deleted');
  const done=f.status('deleted','DELETE');
  await deleting;
  try {
    await chmod(path,0o644);const before=calls;
    assert.equal(await f.status('keep'),503);assert.equal(await f.status('missing'),503);
    assert.equal(calls,before,'503 never reaches upstream');await create('untracked');
  } finally {releaseDelete();}
  assert.equal(await done,200);
  await chmod(path,0o600);
  for(let n=0;n<100 && !responseScope.available;n++)await wait(10);
  assert.equal(await f.status('keep'),200);
  assert.equal(await f.status('deleted'),404);assert.equal(await f.status('untracked'),404);
  assert.equal(errors,1,'log once for this outage');
});
