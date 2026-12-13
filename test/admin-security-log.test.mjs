import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAdmin } from '../src/admin.mjs';
import { AdminAuth } from '../src/admin-auth.mjs';

test('admin logs authentication and early rejections with fixed fields and no request secrets',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'amerge-security-events-'));
  const configPath=join(dir,'config.json'),authPath=join(dir,'auth.json');
  const password='fixture-sensitive-password';
  await writeFile(configPath,JSON.stringify({groups:[{id:'test',apiKeys:['fixture-sensitive-key'],models:[{id:'test'}],routes:{chat:{baseURL:'http://127.0.0.1:1'}}}]}),{mode:0o600});
  await new AdminAuth(authPath).setPassword(password);
  const server=await createAdmin({configPath,authPath,runDir:dir,adminPort:0,publicOrigin:'https://admin.example',trustedProxy:{header:'cf-connecting-ip',addresses:['127.0.0.1']},rateLimits:{admin:{loginRpm:1}}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const headers={host:'admin.example','x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.1','content-type':'application/json',cookie:'sensitive-cookie','x-csrf-token':'sensitive-csrf'};
  const request=(path,options={})=>new Promise((resolve,reject)=>{
    const req=http.request(base+path,{...options,agent:false},res=>{
      res.resume();res.on('error',reject);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers}));
    });req.on('error',reject);req.end(options.body);
  });
  const failed=await request('/api/auth/login?secret=query-secret',{method:'POST',headers,body:JSON.stringify({password:'wrong-sensitive-password'})});
  assert.equal(failed.status,401);
  assert.equal((await request('/api/auth/login',{method:'POST',headers,body:JSON.stringify({password})})).status,429);
  assert.equal((await request('/api/auth/status',{headers:{...headers,origin:'https://evil.example'}})).status,403);
  assert.equal((await request('/api/auth/login',{method:'POST',headers:{...headers,'cf-connecting-ip':'192.0.2.2'},body:JSON.stringify({password})})).status,200);
  await server.logStore.flush();
  const events = (await server.logStore.query({ kind: 'security' })).items.reverse();
  assert.deepEqual(events.map(event=>event.status),[401,429,403,200]);
  assert.equal(events[0].requestId,failed.headers['x-request-id']);
  assert.equal(events[0].requestIp,'192.0.2.1');
  assert.equal(events[0].ipSource,'cloudflare');
  assert.equal(events[1].decision,'login_limited');
  assert.equal(events[2].decision,'trust_rejected');
  assert.equal(events[2].ipSource,'socket');
  assert.doesNotMatch(JSON.stringify(events),/sensitive|query-secret|evil\.example/);
});
