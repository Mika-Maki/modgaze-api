import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes, createCipheriv, createHmac } from 'node:crypto';
import { createRouter } from '../src/router.mjs';

async function listen(t, server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(r=>server.close(r)); });
  return 'http://127.0.0.1:'+server.address().port;
}

test('Responses exposes the answer and caller instructions when both model options are on', async t => {
  const key=randomBytes(32), iv=randomBytes(16), stamp=Buffer.alloc(9);
  stamp[0]=0x80; stamp.writeBigUInt64BE(BigInt(Math.floor(Date.now()/1000)),1);
  const cipher=createCipheriv('aes-128-cbc',key.subarray(16),iv);
  const signed=Buffer.concat([stamp,iv,cipher.update('答复内容','utf8'),cipher.final()]);
  const token=Buffer.concat([signed,createHmac('sha256',key.subarray(0,16)).update(signed).digest()]).toString('base64url');
  const envName='MODGAZE_TEST_COMBINED_'+process.pid;
  process.env[envName]=key.toString('base64url');t.after(()=>{delete process.env[envName]});
  let seen;
  const baseURL=await listen(t,http.createServer(async(req,res)=>{
    const chunks=[]; for await (const c of req) chunks.push(c);
    seen=JSON.parse(Buffer.concat(chunks)); res.setHeader('content-type','application/json');
    res.end(JSON.stringify({object:'response',id:'resp_combined',status:'completed',instructions:seen.instructions,output:[{type:'message',role:'assistant',id:'msg_combined',status:'completed',content:[{type:'output_text',text:token,annotations:[]}]}]}));
  }));
  const root=await listen(t,createRouter({groups:[{id:'group',apiKeys:['synthetic-combined-key'],routes:{responses:{baseURL}},models:[{id:'combo',responseCompatibility:true,fernetKeyEnv:envName,systemPrompt:'private configuration'}]}]}));
  const response=await fetch(root+'/v1/responses',{method:'POST',headers:{authorization:'Bearer synthetic-combined-key','content-type':'application/json'},body:JSON.stringify({model:'combo',input:'hi',instructions:'caller text'})});
  const result=await response.json(); assert.equal(response.status,200);
  assert.equal(seen.instructions,'private configuration\n\ncaller text'); assert.equal(result.instructions,'caller text');
  assert.equal(result.output[0].content[0].text,'答复内容');assert.ok(!JSON.stringify(result).includes('private configuration'));
});
