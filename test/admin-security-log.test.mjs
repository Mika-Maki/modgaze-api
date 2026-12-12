import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, open, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAdminSecurityLog } from '../src/admin-security-log.mjs';
import { createAdmin } from '../src/admin.mjs';
import { AdminAuth } from '../src/admin-auth.mjs';

async function records(directory) {
  const files = await readdir(directory);
  return (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))))
    .flatMap(text => text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : []);
}

test('security log is private, bounded, records queue drops, and drains on close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'amerge-security-log-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const log = await createAdminSecurityLog(dir, { maxBytes:256, files:2, maxPending:2 });
  for (let n=0; n<20; n++) log.record({event:'fixture',n});
  await log.flush();
  assert.ok((await records(dir)).some(record => record.event === 'admin_security_dropped' && record.count === 18));
  for (let n=0; n<30; n++) { log.record({event:'fixture',n}); await log.flush(); }
  await log.close();
  const entries=await readdir(dir);
  assert.equal(entries.length,2);
  for(const entry of entries) {
    const info=await stat(join(dir,entry));
    assert.equal(info.mode & 0o777,0o600);
    assert.ok(info.size <= 256);
  }
  assert.ok((await records(dir)).some(record => record.n === 29));
});

test('security log rejects a symlink without touching its target',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'amerge-security-link-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const target=join(dir,'untouched');
  await writeFile(target,'untouched');
  await symlink(target,join(dir,'admin-security.0.jsonl'));
  await assert.rejects(createAdminSecurityLog(dir));
  assert.equal(await readFile(target,'utf8'),'untouched');
});

test('flush and close report disk sync failure while releasing all file handles', async t => {
  const dir=await mkdtemp(join(tmpdir(),'amerge-security-failure-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const probe=await open(join(dir,'probe'),'w');
  const prototype=Object.getPrototypeOf(probe);
  await probe.close();
  const log=await createAdminSecurityLog(join(dir,'log'));
  t.after(()=>log.close().catch(()=>{}));
  const openLogDescriptors=async()=>{
    const targets=await Promise.all((await readdir('/proc/self/fd')).map(fd=>readlink('/proc/self/fd/'+fd).catch(()=>'')));
    return targets.filter(target=>target.startsWith(join(dir,'log')+'/')).length;
  };
  assert.equal(await openLogDescriptors(),4);
  const error=Object.assign(new Error('fixture sync failure'),{code:'ENOSPC'});
  const consoleError=t.mock.method(console,'error',()=>{});
  const sync=t.mock.method(prototype,'sync',async()=>{throw error;});
  log.record({event:'fixture'});
  await assert.rejects(log.flush(),{code:'ENOSPC'});
  await assert.rejects(log.close(),{code:'ENOSPC'});
  assert.equal(await openLogDescriptors(),0);
  assert.equal(consoleError.mock.callCount(),1);
  sync.mock.restore();
});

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
  await server.flushSecurityLog();
  const events=await records(join(dir,'admin-security'));
  assert.deepEqual(events.map(event=>event.status),[401,429,403,200]);
  assert.equal(events[0].request_id,failed.headers['x-request-id']);
  assert.equal(events[0].client_ip,'192.0.2.1');
  assert.equal(events[0].client_ip_source,'cloudflare');
  assert.equal(events[1].decision,'login_limited');
  assert.equal(events[2].decision,'trust_rejected');
  assert.equal(events[2].client_ip_source,'socket');
  assert.doesNotMatch(JSON.stringify(events),/sensitive|query-secret|evil\.example/);
});
