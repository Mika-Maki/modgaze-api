import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRouter, upstreamURL } from '../src/router.mjs';
import { cleanResponseJSON } from '../src/response-privacy.mjs';

const thought = {type:'reasoning', id:'rs_fixture', summary:[], content:[{type:'reasoning_text', text:'fixture thinking'}]};
const call = {type:'function_call', id:'fc_fixture', call_id:'call_fixture', name:'lookup', arguments:'{}'};
const thinking = {type:'thinking', thinking:'fixture thinking', signature:'gAAAAA'+'B'.repeat(92)+'=='};
const tool = {type:'tool_use', id:'tool_fixture', name:'lookup', input:{}};
const paths = {responses:'/v1/responses', messages:'/v1/messages', chat:'/v1/chat/completions'};
const frame = value => 'event: '+value.type+'\r\ndata: '+JSON.stringify(value)+'\r\n\r\n';
async function fixture(t, {protocol='responses', stream=false, compatibility=false}={}) {
  const servers=[], requests=[];
  async function listen(server) {servers.push(server); await new Promise(r=>server.listen(0,'127.0.0.1',r)); return 'http://127.0.0.1:'+server.address().port;}
  t.after(async()=>{for(const server of servers.reverse()){server.closeAllConnections();await new Promise(r=>server.close(r));}});
  const baseURL=await listen(http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;requests.push(JSON.parse(body));
    const doc=protocol==='responses'?{id:'resp_fixture',object:'response',status:'completed',output:[thought,call]}:
      protocol==='messages'?{id:'msg_fixture',type:'message',role:'assistant',content:[thinking,tool],stop_reason:'tool_use',usage:{input_tokens:2,output_tokens:3}}:
      {id:'chat_fixture',choices:[{index:0,message:{role:'assistant',content:null,reasoning_content:'fixture thinking',tool_calls:[{id:'call_fixture',type:'function',function:{name:'lookup',arguments:'{}'}}]},finish_reason:'tool_calls'}]};
    res.setHeader('content-type',stream?'text/event-stream':'application/json');
    const wire=stream?protocol==='responses'?frame({type:'response.output_item.done',output_index:0,item:thought})+frame({type:'response.output_item.done',output_index:1,item:call})+frame({type:'response.completed',response:doc}):
      protocol==='messages'?frame({type:'message_start',message:{...doc,content:[]}})+frame({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}})+frame({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:thinking.thinking}})+frame({type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:thinking.signature}})+frame({type:'content_block_stop',index:0})+frame({type:'content_block_start',index:1,content_block:tool})+frame({type:'content_block_stop',index:1})+frame({type:'message_stop'}):
      'data: '+JSON.stringify({choices:[{index:0,delta:doc.choices[0].message,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n':JSON.stringify(doc);
    for(const byte of Buffer.from(wire))res.write(Buffer.from([byte]));res.end();
  }));
  const origin=await listen(createRouter({groups:[{id:'g',apiKeys:['fixture-a','fixture-b'],routes:{[protocol]:{baseURL}},models:[{id:'deepseek-flash',responseCompatibility:compatibility}]}]}));
  return {requests,post:(body,key='fixture-a')=>fetch(origin+paths[protocol],{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({model:'deepseek-flash',stream,...body})})};
}

for(const protocol of ['responses','messages','chat'])for(const stream of [false,true])test(protocol+' restores missing thinking on tool replay; stream='+stream,async t=>{
  const f=await fixture(t,{protocol,stream});
  const first=await f.post(protocol==='responses'?{input:'hi'}:{messages:[{role:'user',content:'hi'}]});
  assert.equal(first.status,200);
  const wire=await first.text();
  if(protocol==='messages')assert.ok(wire.includes(thinking.signature));
  const next=protocol==='responses'?{input:[call,{type:'function_call_output',call_id:call.call_id,output:'ok'}]}:
    protocol==='messages'?{messages:[{role:'assistant',content:[tool]},{role:'user',content:[{type:'tool_result',tool_use_id:tool.id,content:'ok'}]}]}:
    {messages:[{role:'assistant',content:null,tool_calls:[{id:'call_fixture',type:'function',function:{name:'lookup',arguments:'{}'}}]},{role:'tool',tool_call_id:'call_fixture',content:'ok'}]};
  await(await f.post(next)).text();
  const sent=f.requests[1];
  if(protocol==='responses')assert.deepEqual(sent.input,[thought,...next.input]);
  else if(protocol==='messages')assert.deepEqual(sent.messages[0].content,[thinking,tool]);
  else assert.equal(sent.messages[0].reasoning_content,'fixture thinking');
  await(await f.post(next,'fixture-b')).text();
  assert.deepEqual(protocol==='responses'?f.requests[2].input:f.requests[2].messages,protocol==='responses'?next.input:next.messages);
});

test('Messages opaque thinking signatures survive only in protocol slots',()=>{
  const doc={type:'message',role:'assistant',content:[thinking,{type:'redacted_thinking',data:thinking.signature}],metadata:{signature:thinking.signature}};
  const value=JSON.parse(cleanResponseJSON(JSON.stringify(doc),undefined,{preserveProtocolPayloads:true,protocol:'messages'}));
  assert.deepEqual(value.content,doc.content);assert.equal(value.metadata.signature,'[REDACTED]');
  const preview=JSON.parse(cleanResponseJSON(JSON.stringify(doc)));assert.equal(preview.content[0].signature,'[REDACTED]');
});

test('DeepSeek Messages accepts the provider root and OpenAI base prefix',()=>{
  for(const base of ['https://api.deepseek.com','https://api.deepseek.com/v1','https://api.deepseek.com/anthropic','https://api.deepseek.com/anthropic/v1'])
    assert.equal(upstreamURL(base,'/v1/messages').href,'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(upstreamURL('https://example.invalid/v1','/v1/messages').href,'https://example.invalid/v1/messages');
  assert.equal(upstreamURL('https://api.deepseek.com/v1','/v1/messages/count_tokens').pathname,'/anthropic/v1/messages/count_tokens');
  assert.equal(upstreamURL('https://api.deepseek.com/v1','/v1/responses').pathname,'/v1/responses');
});

test('Messages tool input is opaque data, including metadata-like keys',()=>{
  const input={type:'codex.rate_limits',plan_type:'ordinary argument',metadata:{encrypted_content:thinking.signature}};
  const doc={type:'message',role:'assistant',content:[{...tool,input}]};
  assert.deepEqual(JSON.parse(cleanResponseJSON(JSON.stringify(doc),undefined,{preserveProtocolPayloads:true,protocol:'messages'})),doc);
});
