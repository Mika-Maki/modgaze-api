import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Copy the actual entrypoint: run/ is derived from import.meta.url, not cwd.
async function launch(dir) {
  const child = spawn(process.execPath, ['src/server.mjs','--no-admin','--config','local.json'], {
    cwd: dir, env: { PATH:process.env.PATH }, stdio: ['ignore','pipe','pipe'],
  });
  const exited = once(child,'exit');
  const lines = createInterface({input:child.stdout});
  let diagnostics = ''; child.stderr.on('data', chunk => { diagnostics=(diagnostics+chunk).slice(-2048); });
  const startup = setTimeout(() => child.kill('SIGKILL'), 10000);
  try {
    for await (const line of lines) {
      const event = JSON.parse(line);
      if (event.event === 'listening') return {
        base:'http://127.0.0.1:'+event.port,
        async stop() { child.kill('SIGTERM'); const [status] = await exited; assert.equal(status,0,diagnostics); },
      };
    }
    throw new Error('Router exited before listening: '+diagnostics);
  } finally { clearTimeout(startup); lines.close(); }
}

test('the production router restores only genuine, owner- and route-bound Responses IDs after process restart', {timeout:30000}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'modgaze-response-restart-'));
  let current;
  t.after(async () => {
    // All durable stores must be closed before unlinking their directories.
    try { if (current) await current.stop(); }
    finally { await rm(dir, {recursive:true, force:true}); }
  });
  await cp(new URL('../src/',import.meta.url),join(dir,'src'),{recursive:true});
  await cp(new URL('../scripts/',import.meta.url),join(dir,'scripts'),{recursive:true});
  await cp(new URL('../package.json',import.meta.url),join(dir,'package.json'));
  await mkdir(join(dir,'run'), {mode:0o700});
  const calls=[];
  const upstream=createServer(async (req,res)=>{
    const chunks=[]; for await(const chunk of req) chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks)):null;
    calls.push({path:req.url,body});
    if (body?.input==='synthetic') {res.writeHead(200,{'content-type':'text/plain'});res.end('visible reply');return;}
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({id:body?.previous_response_id?'resp_second':'resp_original',object:'response',status:'completed',output:[]}));
  });
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening');
  t.after(async()=>{upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));});
  const [owner,other]=['mr-test-scope-owner','mr-test-scope-other'];
  const config={host:'127.0.0.1',port:0,groups:[{id:'primary',virtualApiKeys:[owner,other],upstreamApiKey:'upstream-test-one',routes:{responses:{baseURL:'http://127.0.0.1:'+upstream.address().port+'/v1'}},models:[{id:'local',responseCompatibility:true}]}]};
  const save=()=>writeFile(join(dir,'local.json'),JSON.stringify(config),{mode:0o600});
  await save(); current=await launch(dir);
  async function restart(){ const old=current; current=null; await old.stop(); current=await launch(dir); }
  async function request(key, path, body) {
    const res=await fetch(current.base+'/v1/responses'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:body?JSON.stringify({model:'local',...body}):undefined,signal:AbortSignal.timeout(5000)});
    return {status:res.status,data:await res.json()};
  }
  const create=await request(owner,'',{input:'first turn'}); assert.equal(create.status,200); assert.equal(create.data.id,'resp_original');
  const synthetic=await request(owner,'',{input:'synthetic'}); assert.equal(synthetic.status,200); assert.match(synthetic.data.id,/^resp_/); assert.notEqual(synthetic.data.id,create.data.id);
  await restart();
  const read=await request(owner,'/resp_original'); assert.equal(read.status,200,'genuine ID still belongs to the original caller after restarting'); assert.equal(read.data.id,'resp_original');
  const next=await request(owner,'',{input:'continue',previous_response_id:create.data.id}); assert.equal(next.status,200); assert.equal(next.data.id,'resp_second'); assert.equal(calls.at(-1).body.previous_response_id,create.data.id);
  async function denied(key,id){
    const before=calls.length;
    assert.equal((await request(key,'/'+id)).status,404);
    assert.equal((await request(key,'',{input:'resume',previous_response_id:id})).status,404);
    assert.equal(calls.length,before,'unauthorized references never reach the upstream');
  }
  await denied(other,create.data.id); await denied(owner,synthetic.data.id);
  config.groups[0].upstreamApiKey='upstream-test-rotated'; await save(); await restart();
  await denied(owner,create.data.id);
});
