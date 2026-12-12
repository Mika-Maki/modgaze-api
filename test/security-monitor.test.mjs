import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin } from '../src/admin.mjs';
import { createRouter } from '../src/router.mjs';
import { AdminAuth } from '../src/admin-auth.mjs';
import { checkExposure } from '../scripts/security-monitor.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'amerge-security-monitor-'));
  const configPath=join(dir,'config.json'), authPath=join(dir,'auth.json');
  const config={host:'127.0.0.1',adminHost:'127.0.0.1',adminPublicOrigin:'https://monitor.example',rateLimits:{api:{maxConcurrent:8,perKeyMaxConcurrent:2}},groups:[{id:'fixture',apiKeys:['fixture-only-key'],routes:{chat:{baseURL:'http://127.0.0.1:1'}},models:[{id:'fixture'}]}]};
  await writeFile(configPath,JSON.stringify(config),{mode:0o600});
  await new AdminAuth(authPath).setPassword('fixture-only-password');
  const admin=await createAdmin({configPath,authPath,runDir:dir,adminPort:0,publicOrigin:config.adminPublicOrigin});
  const router=createRouter(config);
  for(const server of [admin,router]) await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for(const server of [admin,router]) {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    await rm(dir,{recursive:true,force:true});
  });
  return {...config,port:router.address().port,adminPort:admin.address().port};
}

test('exposure monitor accepts patched origin and never performs a password verification',async t=>{
  const config=await fixture(t);
  const verify=t.mock.method(AdminAuth.prototype,'verify',()=>{throw new Error('Monitor must not log in');});
  const report=await checkExposure(config);
  assert.equal(report.ok,true,JSON.stringify(report));
  assert.equal(report.checks.length,10);
  assert.deepEqual(report.alerts,[]);
  assert.equal(verify.mock.callCount(),0);
  assert.doesNotMatch(JSON.stringify(report),/fixture-only-key|fixture-only-password|csrfToken/);
});

test('exposure monitor reports an origin accepting plaintext proxy API requests',async t=>{
  const config=await fixture(t);
  const server=http.createServer((req,res)=>{
    const status=req.url==='/api/state'?401:req.headers.host==='audit.invalid'||req.headers.origin?403:req.url==='/'?308:200;
    res.writeHead(status,status===308?{location:config.adminPublicOrigin+'/'}:{});res.end('{}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const report=await checkExposure({...config,adminPort:server.address().port});
  assert.equal(report.ok,false);
  assert.deepEqual(report.alerts.map(x=>x.id),['proxy-http-denied','proxy-missing-scheme-denied']);
});
