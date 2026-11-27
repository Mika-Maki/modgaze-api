import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { createRouter } from '../src/router.mjs';
import { cleanResponseJSON, responsePrivacyStream, fernetTextStream } from '../src/response-privacy.mjs';

// Non-secret, invalid MAC by construction. Never use captured envelopes here.
const token = 'gA' + 'AAAA' + 'B'.repeat(92) + '==';
const publicEvent = 'event: response.output_text.delta\r\ndata: {"delta":"你好"}\r\n\r\n';
const byName = 'event: codex.rate_limits\r\ndata: {"plan_type":"private-plan"}\r\n\r\n';
const byType = 'data: {"headers":{"x-codex-turn-state":"private-state"},\r\ndata: "type":"codex.response.metadata"}\r\n\r\n';
const wire = publicEvent + byName + byType + 'data: [DONE]\r\n\r\n';
const expected = publicEvent + 'data: [DONE]\r\n\r\n';
async function fragmented(transform, text) {
  const result = []; for await (const chunk of Readable.from([...Buffer.from(text)].map(n => Buffer.from([n]))).pipe(transform)) result.push(chunk);
  return Buffer.concat(result).toString();
}

test('split SSE frames remove both private event shapes without modifying UTF-8 or CRLF', async () => {
  assert.equal(await fragmented(responsePrivacyStream('text/event-stream', 65536),wire),expected);
});

test('instruction filtering preserves only public SSE end markers across byte splits', async () => {
  const end = 'data: [DONE]\r\n\r\n';
  const privateEnd = 'event: codex.rate_limits\r\n' + end;
  const malformed = 'data: [DONE] extra\r\n\r\n';
  const filter = responsePrivacyStream('text/event-stream', 65536, {length: -1});
  assert.equal(await fragmented(filter, privateEnd + malformed + publicEvent + end), publicEvent + end);
});

test('public JSON values, duplicate members and numeric spelling survive metadata removal', () => {
  const source = '{"codex":{"response":{"metadata":{"secret":1},"public":2}},"plan_type":"account","id":9007199254740993,"id":1e+1,"output":[{"arguments":"{}","encrypted_content":"' + token + '","encrypted_function_args":"' + token + '"}],"extra":"a ' + token + ' z"}';
  const result = cleanResponseJSON(source);
  assert.match(result,/"id":9007199254740993,"id":1e\+1/);
  assert.deepEqual(JSON.parse(result),{codex:{response:{public:2}},id:10,output:[{arguments:'{}'}],extra:'a [REDACTED] z'});
  assert.equal(cleanResponseJSON('{"type":"codex.rate_limits","type":"other"}'),null);
});

test('fragmented plain text masks full candidates without consuming ordinary short prefixes', async () => {
  assert.equal(await fragmented(fernetTextStream(),'gAxx '+token+' tail gAAAAAB'),'gAxx [REDACTED] tail gAAAAAB');
});

test('Responses route filters compressed private SSE events, header values and JSON items', async t => {
  const servers=[]; t.after(async () => {for(const s of servers.reverse()){ s.closeAllConnections(); await new Promise(resolve=>s.close(resolve)); }});
  async function serve(s){ servers.push(s); await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));return 'http://127.0.0.1:'+s.address().port; }
  const upstream=await serve(http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c); const stream=JSON.parse(Buffer.concat(chunks)).stream;
    res.writeHead(200,{'content-encoding':'gzip','content-type':stream?'text/event-stream':'application/json','x-codex-turn-state':'private-state','request-id':token});
    res.end(gzipSync(stream ? wire : JSON.stringify({id:'resp_public',output:[{type:'function_call',arguments:'{"ok":true}',encrypted_function_args:token}],extra:token})));
  }));
  const router=await serve(createRouter({groups:[{id:'g',apiKeys:['test-client'],routes:{responses:{baseURL:upstream}},models:[{id:'m'}]}]}));
  for(const stream of [true,false]) {
    const res=await fetch(router+'/v1/responses',{method:'POST',headers:{authorization:'Bearer test-client','content-type':'application/json'},body:JSON.stringify({model:'m',stream})});
    assert.equal(res.status,200);assert.equal(res.headers.get('x-codex-turn-state'),null);assert.equal(res.headers.get('request-id'),'[REDACTED]');
    if(stream)assert.equal(await res.text(),expected);else assert.deepEqual(await res.json(),{id:'resp_public',output:[{type:'function_call',arguments:'{"ok":true}'}],extra:'[REDACTED]'});
  }
});
