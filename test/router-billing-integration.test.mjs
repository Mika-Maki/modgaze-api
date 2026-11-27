import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../src/router.mjs';
import { createTokenUsageStore } from '../src/token-usage.mjs';
import { chargeNanos, normalizeBillingLimits, normalizePricing } from '../src/billing.mjs';

const usd = {currency:'USD',inputPerMillion:2,outputPerMillion:4,cachedInputPerMillion:.5,multiplier:1.25};
const usage = {prompt_tokens:1000,prompt_tokens_details:{cached_tokens:200},completion_tokens:100};

test('price arithmetic is fixed point, cached input is not billed twice, zero is not missing', () => {
  assert.equal(chargeNanos(usd,{inputTokens:1000,cachedTokens:200,outputTokens:100}),2625000);
  assert.equal(chargeNanos({...usd,multiplier:0},{inputTokens:1000}),0);
  assert.equal(chargeNanos({currency:'CNY',inputPerMillion:.05,outputPerMillion:1},{inputTokens:1,cachedTokens:1}),50);
  assert.equal(chargeNanos(usd,{totalTokens:100}),null);
  assert.equal(chargeNanos(null,{outputTokens:100}),null);
  for(const price of [{...usd,currency:'EUR'},{...usd,inputPerMillion:null},{...usd,multiplier:-1}])assert.throws(()=>normalizePricing(price));
  assert.throws(()=>normalizeBillingLimits({CNY:Infinity}));
});

test('router bills the admission tariff, applies the matching settled Key cap and keeps currencies separate', {timeout:12000}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'amerge-router-billing-'));
  const store=createTokenUsageStore({directory:dir});
  const servers=[];let release;const gate=new Promise(r=>{release=r});let entered;const waiting=new Promise(r=>{entered=r});let hits=0;
  t.after(async()=>{release();for(const s of servers.reverse()){const done=new Promise(r=>s.close(r));s.closeAllConnections();await done;}await store.close();await rm(dir,{recursive:true,force:true});});
  const serve=async s=>{servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port};
  const baseURL=await serve(http.createServer(async(req,res)=>{for await(const _ of req){}hits++;if(hits===1){entered();await gate;}res.setHeader('content-type','application/json');res.end(JSON.stringify({id:'chat-fixture',choices:[],usage}));}));
  const key='mr-fixture-billing',digest=createHash('sha256').update(key).digest('hex');
  const config=price=>({groups:[{id:'g',virtualApiKeys:[key],upstreamApiKey:'fixture-origin-key',virtualKeyMeta:{[digest.slice(0,16)]:{billingLimits:{USD:.002625}}},routes:{chat:{baseURL}},models:[{id:'dollar',pricing:price},{id:'yuan',pricing:{currency:'CNY',inputPerMillion:3,outputPerMillion:10}}]}]});
  const gateway=createRouter(config(usd),{tokenUsageStore:store}),base=await serve(gateway);
  const post=async model=>{const r=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({model,messages:[]}),signal:AbortSignal.timeout(5000)});return {status:r.status,body:await r.json()}};
  const first=post('dollar');await waiting;gateway.reload(config({...usd,multiplier:2}));release();assert.equal((await first).status,200);await store.drain();
  const denied=await post('dollar');assert.equal(denied.status,429);assert.equal(denied.body.error.type,'billing_quota_exceeded');assert.equal(hits,1);
  assert.equal((await post('yuan')).status,200);await store.drain();assert.equal(hits,2);
  for(const selector of [{},{keyId:digest}]){const s=await store.snapshot(selector);assert.deepEqual(s.billing.total,{USD:.002625,CNY:.004});assert.deepEqual(s.billing.today,s.billing.total);}
});
