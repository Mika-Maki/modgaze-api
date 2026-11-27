import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomBytes,createCipheriv,createHmac} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {createRouter} from '../src/router.mjs';
const key=randomBytes(32), envName='MODGAZE_TEST_REPLY_KEY';
function seal(text){const iv=randomBytes(16), cipher=createCipheriv('aes-128-cbc',key.subarray(16),iv);const header=Buffer.alloc(9);header[0]=128;const signed=Buffer.concat([header,iv,cipher.update(text,'utf8'),cipher.final()]);return Buffer.concat([signed,createHmac('sha256',key.subarray(0,16)).update(signed).digest()]).toString('base64url');}
async function fixture(t){const servers=[];let media,wire;
  async function serve(s){servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port;}
  t.after(async()=>{for(const s of servers.reverse()){s.closeAllConnections();await new Promise(r=>s.close(r));}});
  const upstream=await serve(http.createServer((req,res)=>{req.resume();res.writeHead(200,{'content-type':media,'content-encoding':'gzip'});res.end(gzipSync(wire));}));
  const router=await serve(createRouter({groups:[{id:'g',apiKeys:['compat-test-client'],routes:{chat:{baseURL:upstream},responses:{baseURL:upstream}},models:[{id:'wrapped',responseCompatibility:true,fernetKeyEnv:envName},{id:'native'}]}]}));
  return (protocol,value,type='application/json',stream=false,model='wrapped')=>{media=type;wire=typeof value==='string'?value:JSON.stringify(value);return fetch(router+'/v1/'+(protocol==='chat'?'chat/completions':'responses'),{method:'POST',headers:{authorization:'Bearer compat-test-client','content-type':'application/json'},body:JSON.stringify({model,stream})});};
}
function useKey(t){const saved=process.env[envName];process.env[envName]=key.toString('base64url');t.after(()=>{if(saved===undefined)delete process.env[envName];else process.env[envName]=saved;});}
const events=text=>text.split(/\r?\n/).filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)));
test('opt-in converts authenticated assistant replies without publishing private state or losing usage/tools',async t=>{useKey(t);const call=await fixture(t);const usage={total_tokens:12},tool={type:'function',id:'call_x',function:{name:'lookup',arguments:'{}'}};
  for(const protocol of ['chat','responses']){const res=await call(protocol,{encrypted_reply:seal('公开答复'),reasoning:'not for clients',tool_calls:[tool],usage});assert.equal(res.status,200);const doc=await res.json();assert.deepEqual(doc.usage,usage);assert.ok(!JSON.stringify(doc).includes('not for clients'));
    if(protocol==='chat'){assert.equal(doc.choices[0].message.content,'公开答复');assert.deepEqual(doc.choices[0].message.tool_calls,[tool]);}else {assert.equal(doc.output_text,'公开答复');assert.equal(doc.output[0].content[0].text,'公开答复');assert.equal(doc.output[1].call_id,'call_x');}}
  const baseline=' {"reply":"untouched"} ';assert.equal(await (await call('chat',baseline,'application/json',false,'native')).text(),baseline);
});
test('normal responses, assistant encrypted_content, and reasoning payloads remain separate',async t=>{useKey(t);const call=await fixture(t);const standard=' {"choices":[{"message":{"role":"assistant","content":"ok"}}],"id":9007199254740993} ';assert.equal(await(await call('chat',standard)).text(),standard);
  for(const [output,expected] of [[[ {type:'message',role:'assistant',encrypted_content:seal('visible reply'),content:[]} ],'visible reply'],[[{type:'reasoning',encrypted_content:seal(JSON.stringify({reply:'explicit public answer',internal:'private'}))}],'explicit public answer'],[[{type:'reasoning',encrypted_content:seal('private thoughts')}],undefined]]){const res=await call('responses',{object:'response',output});const doc=await res.json();assert.equal(doc.output_text,expected);assert.ok(!JSON.stringify(doc).includes('private'));}
  const doc=await(await call('responses',{object:'response',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'primary'}],encrypted_content:'malformed'}]})).json();assert.equal(doc.output[0].content[0].text,'primary');
});
test('missing keys and tampering fail with a safe 502, and a streaming failure has a protocol error',async t=>{useKey(t);const call=await fixture(t);const bad=seal('not public')+'x';for(const badKey of [true,false]){if(!badKey)delete process.env[envName];const value=badKey?bad:seal('private');const res=await call('responses',{encrypted_reply:value});assert.equal(res.status,502);assert.doesNotMatch(await res.text(),/gAAAAA|private|not public/);}
  const stream=await call('chat',': keepalive\n\ndata: '+JSON.stringify({encrypted_reply:bad})+'\n\ndata: [DONE]\n\n','text/event-stream',true);const body=await stream.text();assert.match(body, /"error"/);assert.doesNotMatch(body,/gAAAAA/);
});
test('text and duplicated nonstandard SSE snapshots produce one protocol text delta and a terminal event',async t=>{useKey(t);const call=await fixture(t);for(const protocol of ['chat','responses']){for(const packed of [false,true]){const frame='data: '+JSON.stringify({reply:seal('answer')})+'\r\n\r\n';const res=await call(protocol,packed?frame+frame+'data: [DONE]\r\n\r\n':'answer',packed?'text/event-stream':'text/plain',true);const wire=await res.text(), ev=events(wire);assert.match(res.headers.get('content-type'),/event-stream/);assert.equal(protocol==='chat'?ev.filter(e=>e.choices[0].delta.content==='answer').length:ev.filter(e=>e.type==='response.output_text.delta'&&e.delta==='answer').length,1);assert.ok(protocol==='chat'?wire.endsWith('data: [DONE]\n\n'):ev.at(-1).type==='response.completed');}}});
test('held Chat deltas retain frame metadata on a false prefix and an authenticated token',async t=>{
  useKey(t);const call=await fixture(t), done='data: [DONE]\n\n';
  for(const encrypted of [false,true]){
    const value=encrypted?seal('restored'):'good', cut=encrypted?24:1;
    const chunk=(content,extra,choice={})=>({choices:[{index:0,delta:{content},finish_reason:null,...choice}],...extra});
    const frames=[chunk(value.slice(0,cut),{id:'a'}),
      {id:'b',choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:'{}'}}]},finish_reason:null}]},
      chunk(value.slice(cut),{id:'c',usage:{total_tokens:12}},{finish_reason:'length',logprobs:{content:[]}}),
      {id:'d',choices:[],usage:{total_tokens:13}}];
    const input=frames.map((o,i)=>'id: '+i+'\ndata: '+JSON.stringify(o)+'\n\n').join('')+done;
    const wire=await(await call('chat',input,'text/event-stream',true)).text();
    const all=events(wire),contents=all.flatMap(o=>o.choices.map(c=>c.delta.content??''));
    assert.equal(contents.join(''),encrypted?'restored':'good');
    assert.ok(wire.endsWith(done));
    assert.deepEqual(wire.match(/^id: \d+$/gm),['id: 0','id: 1','id: 2','id: 3']);
    const metadata=o=>({...o,choices:o.choices.map(c=>{const {content,...delta}=c.delta;return {...c,delta};})});
    assert.deepEqual(all.map(metadata),frames.map(metadata));
    if(encrypted){assert.ok(!wire.includes(value.slice(0,cut)));assert.ok(!wire.includes(value.slice(cut)));}
  }
});
test('Fernet split over native and wrapper delta events is authenticated before emitting text',async t=>{useKey(t); const call=await fixture(t); const value=seal('restored'), fragments=[value.slice(0,1),value.slice(1,9),value.slice(9,104),value.slice(104)].filter(Boolean);
 for(const mode of ['chat','responses','wrapped']){const input=fragments.map(s=>mode==='chat'?{choices:[{index:0,delta:{content:s},finish_reason:null}]}:mode==='responses'?{type:'response.output_text.delta',item_id:'msg_x',output_index:0,content_index:0,delta:s}:{type:'reply.delta',encrypted_reply:s}); const wire=input.map(o=>'data: '+JSON.stringify(o)+'\n\n').join('')+'data: [DONE]\n\n'; const protocol=mode==='chat'?'chat':'responses';const body=await(await call(protocol,wire,'text/event-stream',true)).text();assert.doesNotMatch(body,/gAAAAA/);assert.ok(!body.includes(value.slice(10,60)));const all=events(body);const text=all.map(o=>protocol==='chat'?o.choices[0]?.delta?.content ?? '':o.type==='response.output_text.delta'?o.delta:'').join('');assert.equal(text,'restored');}
});
