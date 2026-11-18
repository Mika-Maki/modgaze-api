import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';

async function fixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'modgaze-tunnel-runtime-'));
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe,'listening');
  const address = '127.0.0.1:' + probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  for (const sub of ['bin', 'scripts', 'cf']) await mkdir(join(directory, sub));
  for (const file of ['tunnelup.sh', 'scripts/boot-start.sh', 'scripts/boot-state.mjs', 'scripts/secure-launch.mjs', 'scripts/private-files.mjs']) {
    await writeFile(join(directory, file), await readFile(new URL('../' + file, import.meta.url)));
  }
  await mkdir(join(directory, 'config')); await mkdir(join(directory, 'src'));
  await writeFile(join(directory,'config/local.json'),'{}');
  await writeFile(join(directory,'src/server.mjs'),"import {writeFileSync} from 'node:fs';writeFileSync(process.env.MOCK_ROOT+'/api-marker','ready');setInterval(()=>{},1000);");
  await writeFile(join(directory, 'token'), 'test-only-token', { mode: 0o600 });
  await writeFile(join(directory, 'scripts/tunnel-network.mjs'),
    String.raw`import {appendFileSync} from 'node:fs';
if(process.env.MOCK_CLEAN_FAIL && process.argv[2]==='remove')process.exit(1);
appendFileSync(process.env.MOCK_ROOT+'/network.log',process.argv[2]+'\n');
appendFileSync(process.env.MOCK_ROOT+'/network-modes.jsonl',JSON.stringify({action:process.argv[2],mode:process.env.TUNNEL_ANDROID_BYPASS})+'\n');`);
  await writeFile(join(directory, 'bin/cloudflared'), String.raw`#!/usr/bin/env node
const fs=require('node:fs');
fs.appendFileSync(process.env.MOCK_ROOT+'/launches.jsonl',JSON.stringify(process.argv.slice(2))+'\n');
if(!process.env.MOCK_NO_LISTENER) require('node:net').createServer(s=>s.end()).listen(Number(process.argv[process.argv.indexOf('--metrics')+1].split(':')[1]),'127.0.0.1');
console.log('Registered tunnel connection');
setInterval(()=>{},1000);
`, { mode: 0o700 });
  await writeFile(join(directory, 'bin/curl'), String.raw`#!/usr/bin/env node
const fs=require('node:fs'),root=process.env.MOCK_ROOT,args=process.argv.slice(2);
fs.appendFileSync(root+'/curl.jsonl',JSON.stringify(args)+'\n');
if(args.some(x=>x.endsWith('/healthz'))) process.exit(!process.env.MOCK_MANAGED_API || fs.existsSync(root+'/api-marker')?0:1);
try {process.kill(JSON.parse(fs.readFileSync(root+'/run/cloudflared-tunnelup.pid','utf8')).pid,0)} catch {process.exit(7)}
let n=0;try{n=Number(fs.readFileSync(root+'/polls','utf8'))}catch{}
fs.writeFileSync(root+'/polls',String(++n));
const ready=n>=Number(process.env.MOCK_READY_AFTER||1);
console.log(JSON.stringify({status:ready?200:503,readyConnections:ready?4:0}));
process.exit(!ready&&args.some(x=>x==='-fsS')?22:0);
`, { mode: 0o700 });
  const env = { ...process.env, TUNNEL_PROTOCOL: 'http2', TUNNEL_EDGE_IP_VERSION: '4',
    TUNNEL_METRICS_ADDRESS: address, TUNNEL_START_TIMEOUT: '5',
    TUNNEL_ANDROID_BYPASS: 'off', TUNNEL_TOKEN_FILE: join(directory, 'token'),
    MOCK_ROOT: directory, PATH: join(directory, 'bin') + ':' + process.env.PATH, ...extra };
  t.after(async () => {
    for (const kind of ['cloudflared','modgaze']) {
      try { const record = JSON.parse(await readFile(join(directory, 'run',kind+'-tunnelup.pid'),'utf8')); if(record.root===directory && record.pid>1) process.kill(-record.pid,'SIGTERM'); } catch {}
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, env, invoke(action, changes = {}) {
    return spawnSync('bash', [join(directory, 'tunnelup.sh'), action],
      { env: { ...env, ...changes }, encoding: 'utf8', timeout: 15000 });
  }, invokeBoot(changes = {}) {
    return spawnSync('bash', [join(directory, 'scripts/boot-start.sh')],
      { env: { ...env, ...changes }, encoding: 'utf8', timeout: 15000 });
  }, async lines(file) {
    return (await readFile(join(directory, file), 'utf8')).trim().split('\n');
  } };
}

test('start waits for live readiness and forwards transport settings without proxying loopback', async t => {
  const f = await fixture(t, { MOCK_READY_AFTER: '3', TUNNEL_START_TIMEOUT: '90' });
  const result = f.invoke('start');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /tunnel: ready/);
  assert.match(result.stdout, /tunnel: waiting for connection \(timeout=90s\)/);
  const launches = (await f.lines('launches.jsonl')).map(JSON.parse);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].slice(0, 8), ['tunnel', '--protocol', 'http2', '--edge-ip-version', '4', '--metrics', f.env.TUNNEL_METRICS_ADDRESS, 'run']);
  assert.ok(Number(await readFile(join(f.directory, 'polls'), 'utf8')) >= 3);
  for (const args of (await f.lines('curl.jsonl')).map(JSON.parse)) {
    assert.equal(args[args.indexOf('--noproxy') + 1], '*');
  }
});

test('start defaults to automatic transport selection when no protocol is set', async t => {
  const f = await fixture(t, { TUNNEL_PROTOCOL: undefined });
  const result = f.invoke('start');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const launches = (await f.lines('launches.jsonl')).map(JSON.parse);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].slice(0, 3), ['tunnel', '--protocol', 'auto']);
});

test('a live process and historical registration log cannot hide an unready tunnel', async t => {
  const f = await fixture(t, { MOCK_READY_AFTER: '10000', TUNNEL_START_TIMEOUT: '1' });
  const result = f.invoke('start');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /未在 1 秒内就绪/);
  assert.match(result.stderr, /Registered tunnel connection/);
  assert.match(await readFile(join(f.directory, 'run/cloudflared-tunnelup.log'), 'utf8'), /Registered tunnel connection/);
  const status = f.invoke('status');
  assert.equal(status.status, 1);
  assert.match(status.stdout, /process running, not ready/);
  assert.equal(f.invoke('start').status, 1);
  assert.equal((await f.lines('network.log')).filter(action => action === 'ensure').length, 2);
  assert.equal((await f.lines('launches.jsonl')).length, 1);
});

test('boot uses automatic transport and normal routing by default and preserves an explicit bypass opt-in', async t => {
  const f = await fixture(t, { TUNNEL_PROTOCOL: undefined });
  const first = f.invokeBoot({ TUNNEL_ANDROID_BYPASS: undefined });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const before = await readFile(join(f.directory, 'run/cloudflared-tunnelup.pid'), 'utf8');
  const second = f.invokeBoot({ TUNNEL_ANDROID_BYPASS: 'auto' });
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(await readFile(join(f.directory, 'run/cloudflared-tunnelup.pid'), 'utf8'), before);
  const launches = (await f.lines('launches.jsonl')).map(JSON.parse);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].slice(0, 3), ['tunnel', '--protocol', 'auto']);
  const calls = (await f.lines('network-modes.jsonl')).map(JSON.parse);
  assert.deepEqual(calls.filter(call => call.action === 'ensure'),
    [{ action: 'ensure', mode: 'off' }, { action: 'ensure', mode: 'auto' }]);
});

for (const protocol of ['http2', 'quic']) {
  test(`boot preserves an explicit ${protocol} transport override`, async t => {
    const f = await fixture(t, { TUNNEL_PROTOCOL: protocol });
    const result = f.invokeBoot();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const launches = (await f.lines('launches.jsonl')).map(JSON.parse);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].slice(0, 3), ['tunnel', '--protocol', protocol]);
  });
}

test('restart-tunnel replaces only the connector and validates unsafe metrics binding', async t => {
  const f = await fixture(t);
  assert.equal(f.invoke('start').status, 0);
  const before = await readFile(join(f.directory, 'run/cloudflared-tunnelup.pid'), 'utf8');
  const restart = f.invoke('restart-tunnel', { TUNNEL_PROTOCOL: 'quic', TUNNEL_EDGE_IP_VERSION: '6' });
  assert.equal(restart.status, 0, restart.stderr + restart.stdout);
  assert.notEqual(await readFile(join(f.directory, 'run/cloudflared-tunnelup.pid'), 'utf8'), before);
  const launches = (await f.lines('launches.jsonl')).map(JSON.parse);
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[1].slice(0, 5), ['tunnel', '--protocol', 'quic', '--edge-ip-version', '6']);
  assert.ok((await f.lines('network.log')).includes('remove'));
  assert.equal(f.invoke('start', { TUNNEL_METRICS_ADDRESS: '0.0.0.0:20241' }).status, 1);
  assert.equal(f.invoke('start', { TUNNEL_PROTOCOL: 'unsupported' }).status, 1);
  assert.equal((await f.lines('launches.jsonl')).length, 2);
});

test('stop attempts the API even after routing cleanup fails, ignoring bad launch settings', async t => {
  const f = await fixture(t,{MOCK_MANAGED_API:'1'});
  const start=f.invoke('start'); assert.equal(start.status,0,start.stdout+start.stderr);
  const record=JSON.parse(await readFile(join(f.directory,'run/modgaze-tunnelup.pid'),'utf8'));
  const stop=f.invoke('stop',{MOCK_CLEAN_FAIL:'1',TUNNEL_START_TIMEOUT:'broken',TUNNEL_PROTOCOL:'broken'});
  assert.equal(stop.status,1); assert.match(stop.stdout,/modgaze: stopped/);
  await assert.rejects(readFile(join(f.directory,'run/modgaze-tunnelup.pid')),{code:'ENOENT'});
  const stat=await readFile('/proc/'+record.pid+'/stat','utf8').catch(()=>null);
  assert.ok(!stat || stat.slice(stat.lastIndexOf(')')+1).trim().startsWith('Z'));
});
test('status uses the saved metrics port and a foreign listener cannot satisfy readiness',async t=>{
  const f=await fixture(t);
  const start=f.invoke('start');assert.equal(start.status,0,start.stdout+start.stderr);
  assert.equal(f.invoke('status',{TUNNEL_METRICS_ADDRESS:'bad'}).status,0);
  assert.equal(f.invoke('stop').status,0);
  const stranger=createServer();stranger.listen(Number(f.env.TUNNEL_METRICS_ADDRESS.split(':')[1]),'127.0.0.1');await once(stranger,'listening');
  t.after(()=>new Promise(resolve=>stranger.close(resolve)));
  const unready=f.invoke('start',{MOCK_NO_LISTENER:'1',TUNNEL_START_TIMEOUT:'1'});
  assert.equal(unready.status,1);assert.match(unready.stderr,/未在 1 秒内就绪/);
  assert.equal(f.invoke('stop').status,0);assert.ok(stranger.listening);
});
