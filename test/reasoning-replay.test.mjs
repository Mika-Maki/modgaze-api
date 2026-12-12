import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { createReasoningReplay, needsReasoningReplay } from '../src/reasoning-replay.mjs';
import { replyCompatibility } from '../src/reply-compat.mjs';

const thought = {type:'reasoning',id:'rs_a',summary:[],content:[{type:'reasoning_text',text:'fixture analysis'}]};
const call = {type:'function_call',call_id:'call_a',name:'lookup',arguments:'{}'};
const doc = {object:'response',status:'completed',output:[thought,call]};
const request = {input:[call,{type:'function_call_output',call_id:'call_a',output:'ok'}]};
const events = wire => wire.split(/\r\n|[\r\n]/).filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)));
async function observe(cache, wire, protocol='responses', contentType='text/event-stream') {
  const chunks = [...Buffer.from(wire)].map(byte=>Buffer.from([byte]));
  const result = await text(Readable.from(chunks).pipe(cache.observe('scope',protocol,contentType)));
  assert.equal(result,wire);
}

test('fills a stripped reasoning item, preserves caller content, and never duplicates complete reasoning',()=>{
  const cache=createReasoningReplay();cache.remember('scope','responses',doc);
  const stripped={...thought,content:[]};
  assert.deepEqual(cache.restore('scope','responses',{input:[stripped,call]}).input,[thought,call]);
  assert.deepEqual(stripped.content,[]);
  for(const item of [thought,{...thought,id:'caller-reasoning'},{...thought,content:[{type:'reasoning_text',text:'caller content'}]},{type:'reasoning',id:'rs_a',encrypted_content:'opaque',summary:[]}]) {
    const body={input:[item,call]};assert.deepEqual(cache.restore('scope','responses',body),body);
  }
  assert.deepEqual(cache.restore('scope','responses',request).input,[thought,...request.input]);
  assert.deepEqual(request.input,[call,{type:'function_call_output',call_id:'call_a',output:'ok'}]);
});

test('replay requires identical scope, protocol, tool id, name and arguments',()=>{
  const cache=createReasoningReplay();cache.remember('scope','responses',doc);
  assert.deepEqual(cache.restore('other-route-or-owner','responses',request),request);
  for(const patch of [{call_id:'other'},{name:'other'},{arguments:'{"changed":true}'}]) {
    const body={input:[{...call,...patch}]};assert.deepEqual(cache.restore('scope','responses',body),body);
  }
  assert.deepEqual(cache.restore('scope','chat',request),request);
});

test('parallel calls share one replayed item; successive tool rounds retain their own reasoning',()=>{
  const cache=createReasoningReplay(), second={...call,call_id:'call_b'}, next={...thought,id:'rs_b'}, third={...call,call_id:'call_c'};
  cache.remember('scope','responses',{output:[thought,call,second,next,third]});
  const body={input:[call,second,{type:'function_call_output',call_id:'call_a',output:'ok'},third]};
  assert.deepEqual(cache.restore('scope','responses',body).input,[thought,call,second,body.input[2],next,third]);
});

test('custom tools are restored by call id and exact input',()=>{
  const cache=createReasoningReplay(), tool={type:'custom_tool_call',call_id:'custom_a',name:'patch',input:'fixture patch'};
  cache.remember('scope','responses',{output:[thought,tool]});
  assert.deepEqual(cache.restore('scope','responses',{input:[tool]}).input,[thought,tool]);
});

test('cache enforces TTL, entry and byte limits and returns independent copies',()=>{
  let now=0;const cache=createReasoningReplay({maxEntries:2,maxBytes:2048,ttlMs:10,now:()=>now});
  cache.remember('scope','responses',doc);assert.equal(cache.size,2);
  const restored=cache.restore('scope','responses',request);restored.input[0].content[0].text='mutation';
  assert.equal(cache.restore('scope','responses',request).input[0].content[0].text,'fixture analysis');
  cache.remember('other','responses',doc);assert.equal(cache.size,2);assert.ok(cache.bytes<=2048);
  assert.deepEqual(cache.restore('scope','responses',request),request);
  now=11;assert.equal(cache.size,0);assert.equal(cache.bytes,0);
  const tiny=createReasoningReplay({maxBytes:100});tiny.remember('scope','responses',doc);assert.equal(tiny.size,0);
  for(const options of [{maxEntries:0},{maxBytes:-1},{ttlMs:NaN}])assert.throws(()=>createReasoningReplay(options));
});

test('only DeepSeek upstream identities enable replay',()=>{
  const route={baseURL:'https://example.invalid/v1'};
  assert.equal(needsReasoningReplay({id:'deepseek-flash'},route),true);
  assert.equal(needsReasoningReplay({id:'alias',upstreamModel:'deepseek-v4-pro'},route),true);
  assert.equal(needsReasoningReplay({id:'alias'},{baseURL:'https://api.deepseek.com/v1'}),true);
  assert.equal(needsReasoningReplay({id:'deepseek-alias',upstreamModel:'other'},route),false);
});

for(const ending of ['\n','\r\n','\r'])test('stream observer handles UTF-8 and split '+JSON.stringify(ending),async()=>{
  const cache=createReasoningReplay();
  const wire=[{type:'response.output_item.done',output_index:0,item:thought},{type:'response.output_item.done',output_index:1,item:call},{type:'response.completed',response:{status:'completed',output:[]}}].map(value=>'data: '+JSON.stringify(value)+ending+ending).join('');
  await observe(cache,wire);assert.deepEqual(cache.restore('scope','responses',request).input,[thought,...request.input]);
});

test('failed, interrupted, malformed and oversized replies never create replay state',async()=>{
  for(const wire of ['data: '+JSON.stringify({type:'response.output_item.done',output_index:0,item:thought})+'\n\n',
    'data: '+JSON.stringify({type:'response.failed',response:doc})+'\n\n',
    'data: not-json\n\ndata: '+JSON.stringify({type:'response.completed',response:doc})+'\n\n']) {
    const cache=createReasoningReplay();await observe(cache,wire);assert.equal(cache.size,0);
  }
  for(const value of [{...doc,error:{message:'failed'}},{...doc,status:'failed'},{...doc,padding:'x'.repeat(2*1024*1024)}]) {
    const cache=createReasoningReplay(),wire=JSON.stringify(value);
    assert.equal(await text(Readable.from([wire]).pipe(cache.observe('scope','responses','application/json'))),wire);assert.equal(cache.size,0);
  }
});

test('Chat restores reasoning_text and leaves explicit reasoning unchanged',()=>{
  const cache=createReasoningReplay(), tool={id:'call_a',type:'function',function:{name:'lookup',arguments:'{}'}};
  cache.remember('scope','chat',{choices:[{message:{role:'assistant',reasoning_text:'native thinking',tool_calls:[tool]}}]});
  const message={role:'assistant',tool_calls:[tool],content:null};
  assert.equal(cache.restore('scope','chat',{messages:[message]}).messages[0].reasoning_text,'native thinking');
  assert.equal(cache.restore('scope','chat',{messages:[{...message,reasoning_text:'caller thinking'}]}).messages[0].reasoning_text,'caller thinking');
});

test('JSON-to-SSE compatibility emits complete reasoning text events',async()=>{
  const {transform}=replyCompatibility({protocol:'responses',model:{id:'deepseek-flash'},contentType:'application/json',streamRequested:true});
  const wire=await text(Readable.from([JSON.stringify(doc)]).pipe(transform));
  const result=events(wire);
  assert.equal(result.find(e=>e.type==='response.reasoning_text.delta').delta,'fixture analysis');
  assert.equal(result.find(e=>e.type==='response.reasoning_text.done').text,'fixture analysis');
  assert.deepEqual(result.at(-1).response,doc);
});

test('tool-route binding survives appended developer context, but ends at a new user turn',()=>{
  const cache=createReasoningReplay();cache.remember('route-a','responses',doc,{affinityScope:'owner-model'});
  assert.equal(cache.route('owner-model','responses',request),'route-a');
  assert.equal(cache.route('owner-model','responses',{input:[...request.input,{role:'developer',content:'runtime context'}]}),'route-a');
  assert.equal(cache.route('owner-model','responses',{input:[...request.input,{role:'user',content:'new task'}]}),undefined);
  assert.equal(cache.route('different-owner','responses',request),undefined);
  assert.equal(cache.route('owner-model','responses',{input:[call]}),undefined);
});

test('route indexes share replay TTL and byte/entry budgets',()=>{
  let now=0;const cache=createReasoningReplay({ttlMs:10,maxEntries:3,now:()=>now});
  cache.remember('route-a','responses',doc,{affinityScope:'owner-model'});
  assert.equal(cache.size,3);assert.equal(cache.route('owner-model','responses',request),'route-a');
  cache.remember('route-b','responses',doc,{affinityScope:'other-owner'});
  assert.equal(cache.size,3);assert.equal(cache.route('owner-model','responses',request),undefined);
  assert.equal(cache.route('other-owner','responses',request),'route-b');
  now=10;assert.equal(cache.route('other-owner','responses',request),undefined);assert.equal(cache.bytes,0);
});

test('conflicting active tool routes and colliding call identities reject locally',()=>{
  const cache=createReasoningReplay(),callB={...call,call_id:'call_b'};
  cache.remember('route-a','responses',doc,{affinityScope:'owner-model'});
  cache.remember('route-b','responses',{output:[thought,callB]},{affinityScope:'owner-model'});
  const mixed={input:[call,callB,{type:'function_call_output',call_id:call.call_id,output:'ok'},{type:'function_call_output',call_id:callB.call_id,output:'ok'}]};
  assert.throws(()=>cache.route('owner-model','responses',mixed),e=>e.status===409);
  cache.remember('route-b','responses',doc,{affinityScope:'owner-model'});
  assert.throws(()=>cache.route('owner-model','responses',request),e=>e.status===409);
});

test('over-budget cached fragments are rejected before cloning for every wire protocol', t => {
  const cache = createReasoningReplay();
  const tool = {id:'call_a', type:'tool_use', name:'lookup', input:{}};
  const chatTool = {id:'call_a', type:'function', function:{name:'lookup', arguments:'{}'}};
  const parts = [{type:'thinking', thinking:'fixture analysis', signature:'sig'}, tool];
  cache.remember('scope','responses',doc);
  cache.remember('scope','messages',{type:'message',role:'assistant',content:parts});
  cache.remember('scope','chat',{choices:[{message:{role:'assistant',reasoning_content:'fixture analysis',tool_calls:[chatTool]}}]});
  const clone = t.mock.method(globalThis, 'structuredClone');
  const reject = () => { throw new RangeError('budget exhausted'); };
  for (const [protocol, body] of [
    ['responses', request],
    ['responses', {input:[{type:'reasoning', id:thought.id}]}],
    ['messages', {messages:[{role:'assistant',content:[tool]}]}],
    ['messages', {messages:[{role:'assistant',content:[{type:'thinking',thinking:'fixture analysis'},tool]}]}],
    ['chat', {messages:[{role:'assistant',tool_calls:[chatTool]}]}],
  ]) assert.throws(() => cache.restore('scope', protocol, body, reject), /budget exhausted/);
  assert.equal(clone.mock.callCount(), 0);
});
