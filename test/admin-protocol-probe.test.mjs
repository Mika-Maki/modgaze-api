import assert from 'node:assert/strict';
import test from 'node:test';
import { probeModelProtocols } from '../src/admin-probe.mjs';
const protocols = ['chat','responses','messages','embeddings','images','google'];
const group = { upstreamApiKey:'synthetic-upstream', routes:Object.fromEntries(protocols.map(p=>[p,{baseURL:'https://fixture.invalid/edge'}])), models:[] };
test('explicit probes issue only selected native calls; success requires a matching body', async () => {
  const calls = [];
  const result = await probeModelProtocols(group, {model:'local',upstreamModel:'remote',protocols:['embeddings','images','google']}, {fetchImpl:async (url, init) => {
    calls.push([url.pathname, init.headers, JSON.parse(init.body)]);
    assert.equal(init.redirect,'manual');
    if (url.pathname.endsWith('embeddings')) return Response.json({data:[{embedding:[0.5]}]});
    if (url.pathname.endsWith('generations')) return Response.json({choices:[]});
    return Response.json({candidates:[{content:{parts:[{text:'ok'}]}}]});
  }});
  assert.deepEqual(calls.map(c=>c[0]), ['/edge/v1/embeddings','/edge/v1/images/generations','/edge/v1beta/models/remote:generateContent']);
  assert.equal(calls[0][2].model,'remote');assert.equal(calls[1][2].n,1);
  assert.equal(calls[2][1]['x-goog-api-key'],group.upstreamApiKey);assert.ok(!calls[2][1].authorization);
  assert.deepEqual(result.protocols,['embeddings','google']);assert.equal(result.results[1].state,'unknown');
});
test('probe validates the entire selection before spending; unknown is not an unsupported verdict', async () => {
  let calls=0;const opts={fetchImpl:async()=>{calls++;return new Response('synthetic-private-body',{status:429})}};
  await assert.rejects(probeModelProtocols({...group,routes:{chat:group.routes.chat}},{model:'m',protocols:['chat','images']},opts),/未配置/);
  await assert.rejects(probeModelProtocols(group,{model:'m',protocols:['chat'],baseURL:'https://elsewhere.invalid'},opts),/仅接受/);
  assert.equal(calls,0);const result=await probeModelProtocols(group,{model:'m',protocols:['chat','chat']},opts);
  assert.equal(calls,1);assert.equal(result.results[0].status,429);assert.equal(result.results[0].state,'unknown');
  assert.deepEqual(result.protocols,[]);assert.ok(!JSON.stringify(result).includes('synthetic-private-body'));
});
test('pending probe is cancelled before making additional paid calls',async()=>{
  const ctl=new AbortController(); let n=0;
  const result=await probeModelProtocols(group,{model:'m',protocols:['chat','images']},{signal:ctl.signal,fetchImpl:async()=>{n++;ctl.abort();return Response.json({choices:[{message:{role:'assistant'}}]});}});
  assert.equal(n,1);assert.equal(result.results[1].state,'unknown');
});

test('a valid JSON prefix cannot confirm a protocol after truncation or a failed read', async () => {
  const prefix = JSON.stringify({choices:[{message:{role:'assistant'}}]});
  const incomplete = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(prefix)); },
    pull(controller) { controller.error(new Error('incomplete upstream response')); },
  });
  for (const body of [prefix.padEnd(512 * 1024 + 1), incomplete]) {
    const result = await probeModelProtocols(group, {model:'m', protocols:['chat']}, {fetchImpl:async () => new Response(body)});
    assert.deepEqual(result.protocols, []);
    assert.equal(result.results[0].state, 'unknown');
  }
});
