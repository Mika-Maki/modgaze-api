import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, writeFile, symlink, stat, chmod, rename, copyFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openResponseLedger } from '../src/response-ledger.mjs';
const owner='a'.repeat(64), other='b'.repeat(64), fingerprint='c'.repeat(64);
const binding={modelId:'public-model',fingerprint,instructionsEcho:{length:4,digest:'d'.repeat(64)}};
async function tmp(t){const dir=await mkdtemp(join(tmpdir(),'response-ledger-'));t.after(()=>rm(dir,{force:true,recursive:true}));return dir;}
const missing=f=>assert.throws(f,e=>e.status===404);

test('private bindings survive reopen, do not migrate to a new route, and store no raw response IDs or extra fields',async t=>{
  const directory=await tmp(t),id='resp_diagnostic_synthetic_string';
  let ledger=await openResponseLedger({directory});
  ledger.remember(owner,id,{...binding,body:'synthetic-private-body'});ledger.close();
  const filename=join(directory,'response-scope.sqlite');
  const raw=await readFile(filename);assert.ok(!raw.includes(id));assert.ok(!raw.includes('synthetic-private-body'));
  assert.equal((await stat(filename)).mode&0o777,0o600);assert.equal((await stat(directory)).mode&0o777,0o700);
  ledger=await openResponseLedger({directory});t.after(()=>ledger.close());
  missing(()=>ledger.require(other,id));ledger.remember(owner,id,{...binding,fingerprint:other});ledger.remember(owner,id,{...binding,modelId:'other'});
  const row=ledger.require(owner,id);assert.equal(row.modelId,binding.modelId);assert.equal(row.fingerprint,fingerprint);assert.deepEqual(row.instructionsEcho,binding.instructionsEcho);
  ledger.forget(other,id);assert.equal(ledger.size,1);ledger.forget(owner,id);missing(()=>ledger.require(owner,id));
});

test('TTL and capacity eviction hold across restart and refreshed ownership retains its place',async t=>{
  let clock=10;const opts={directory:await tmp(t),maxEntries:2,ttlMs:5,now:()=>clock};
  let ledger=await openResponseLedger(opts);ledger.remember(owner,'one',binding);ledger.remember(owner,'two',binding);
  clock++;ledger.remember(owner,'one',binding);ledger.remember(owner,'three',binding);assert.equal(ledger.size,2);ledger.close();
  ledger=await openResponseLedger(opts);t.after(()=>ledger.close());missing(()=>ledger.require(owner,'two'));assert.equal(ledger.require(owner,'one').modelId,'public-model');
  clock+=5;missing(()=>ledger.require(owner,'one'));assert.equal(ledger.size,0);
});

test('corrupt files, unsafe journals and changes to private file permissions cannot grant access',async t=>{
  const directory=await tmp(t),path=join(directory,'response-scope.sqlite');const ledger=await openResponseLedger({directory});ledger.remember(owner,'one',binding);
  await chmod(path,0o644);assert.throws(()=>ledger.require(owner,'one'),e=>e.status===503);ledger.close();
  await chmod(path,0o600);await symlink(path,path+'-journal');await assert.rejects(openResponseLedger({directory}));await rm(path+'-journal');
  await writeFile(path,'not a database');await assert.rejects(openResponseLedger({directory}));
});

const down = f => assert.throws(f, e => e.status === 503);
async function recovery(t, options={}) {
  const directory=await tmp(t), path=join(directory,'response-scope.sqlite');
  const ledger=await openResponseLedger({directory,retryMinMs:10,retryMaxMs:20,...options});
  t.after(()=>ledger.close());
  t.mock.timers.enable({apis:['setTimeout']});
  return {directory,path,ledger,tick:ms=>t.mock.timers.tick(ms)};
}

test('recover only on bounded exponential retry; replay forget but never remember or extend TTL',async t=>{
  let now=100;
  const {path,ledger,tick}=await recovery(t,{now:()=>now,ttlMs:20});
  for(const id of ['keep','delete','expire'])ledger.remember(owner,id,binding);
  now=105; ledger.remember(owner,'keep',binding);
  await chmod(path,0o644); down(()=>ledger.forget(owner,'delete'));
  assert.equal(ledger.available,false);
  down(()=>ledger.remember(owner,'new',binding)); down(()=>ledger.require(owner,'keep'));
  for (const n of [10,20,20]) { tick(n); assert.equal(ledger.available,false); }
  await chmod(path,0o600); now=120;
  tick(19); down(()=>ledger.require(owner,'keep'));
  tick(1); assert.equal(ledger.available,true);
  assert.equal(ledger.require(owner,'keep').expires,125); missing(()=>ledger.require(other,'keep'));
  for(const id of ['delete','expire','new'])missing(()=>ledger.require(owner,id));
  await chmod(path,0o644); down(()=>ledger.size); await chmod(path,0o600);
  tick(9); assert.equal(ledger.available,false); tick(1); assert.equal(ledger.available,true,'backoff resets after recovery');
});

test('missing path, valid replacement database and unsafe journal cannot recover until original identity is restored',async t=>{
  const {path,ledger,tick}=await recovery(t);
  ledger.remember(owner,'original',binding);
  await rename(path,path+'.original'); down(()=>ledger.require(owner,'original')); tick(10);
  await assert.rejects(stat(path),{code:'ENOENT'});
  await copyFile(path+'.original',path); await chmod(path,0o600); tick(20); down(()=>ledger.require(owner,'original'));
  await rm(path); await rename(path+'.original',path); await symlink(path,path+'-journal');
  tick(20); down(()=>ledger.require(owner,'original')); await rm(path+'-journal'); tick(20);
  assert.equal(ledger.require(owner,'original').modelId,binding.modelId);
});

test('a truncated original inode, altered schema, or malformed row fails recovery integrity checks',async t=>{
  const {path,ledger,tick}=await recovery(t);
  ledger.remember(owner,'real',binding);
  await chmod(path,0o644); down(()=>ledger.size); const bytes=await readFile(path);
  await writeFile(path,''); await chmod(path,0o600); tick(10); down(()=>ledger.size);
  assert.equal((await stat(path)).size,0,'never initialize a truncated original during recovery');
  await writeFile(path,bytes);
  const modify=sql=>{const db=new DatabaseSync(path);try{db.exec(sql);}finally{db.close();}};
  modify('CREATE TRIGGER changed AFTER DELETE ON bindings BEGIN SELECT 1; END'); tick(20); down(()=>ledger.size);
  modify("DROP TRIGGER changed; UPDATE bindings SET route='bad'"); tick(20); down(()=>ledger.size);
  await writeFile(path,bytes); tick(20); assert.equal(ledger.require(owner,'real').fingerprint,fingerprint);
});

test('bounded pending forgets fail safe on overflow; close flushes revocations and permanently stops retries',async t=>{
  const {directory,path,ledger,tick}=await recovery(t,{maxEntries:2});
  ledger.remember(owner,'one',binding);ledger.remember(owner,'two',binding);
  await chmod(path,0o644); down(()=>ledger.size);
  for(const id of ['one','other','more'])down(()=>ledger.forget(owner,id));
  await chmod(path,0o600); await ledger.close(); await ledger.close();
  tick(1000); down(()=>ledger.require(owner,'one')); assert.equal(ledger.available,false);
  const reopened=await openResponseLedger({directory}); try { assert.equal(reopened.size,0); } finally { await reopened.close(); }
});
