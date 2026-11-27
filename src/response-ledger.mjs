import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { ensurePrivateDirectory, openPrivateFile } from '../scripts/private-files.mjs';

const app = 0x4d475253;
const table = 'CREATE TABLE bindings (owner TEXT NOT NULL, id TEXT NOT NULL, model TEXT NOT NULL, route TEXT NOT NULL, expires INTEGER NOT NULL, echo_length INTEGER, echo_digest TEXT, UNIQUE(owner,id)) STRICT';
const index = 'CREATE INDEX expiry ON bindings(expires)';
const notFound = () => Object.assign(new Error('Response not available for this API key and route'), {status:404, type:'not_found_error'});
const unavailable = () => Object.assign(new Error('Response ownership ledger unavailable'), {status:503, type:'response_ledger_unavailable'});
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
const privateFile = s => s.isFile() && s.uid === process.geteuid() && s.nlink === 1 && (s.mode & 0o777) === 0o600;
const positive = n => Number.isSafeInteger(n) && n > 0;
const validEcho = (n,h) => n === null || n === -1 ? h === null : Number.isSafeInteger(n) && n >= 0 && digest(h);
const validBinding = row => typeof row.model === 'string' && row.model.length > 0 && digest(row.route) && positive(row.expires) && validEcho(row.echo_length,row.echo_digest);

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const value = work(); db.exec('COMMIT'); return value; }
  catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}

// Bindings contain only authorization metadata. Runtime faults never fall back to
// memory or bootstrap a database. Only the initial, exclusive create may initialize it.
export async function openResponseLedger({directory, maxEntries=10000, ttlMs=3600000, now=Date.now, retryMinMs=250, retryMaxMs=30000}={}) {
  if (typeof directory !== 'string' || !directory || typeof now !== 'function' ||
      ![maxEntries,ttlMs,retryMinMs,retryMaxMs].every(positive) || retryMinMs > retryMaxMs || retryMaxMs > 0x7fffffff) throw new Error('Invalid response ledger configuration');
  directory = resolve(directory);
  const path = join(directory,'response-scope.sqlite');
  const uri = pathToFileURL(path).href+'?mode=rw'; // SQLITE_OPEN_READWRITE, never CREATE
  await ensurePrivateDirectory(directory);
  const folder = lstatSync(directory);
  let held, created = false;
  try { held = await openPrivateFile(path,{create:true,exclusive:true}); created = true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; held = await openPrivateFile(path); }
  // Keep the original inode allocated even while there is no SQLite connection.
  let identity, store, timer, closing, closed = false, delay = retryMinMs;
  const revoked = new Set();
  let revokeAll = false;

  function verify() {
    const f = lstatSync(path), d = lstatSync(directory);
    if (!privateFile(f) || !same(f,identity) || !d.isDirectory() || !same(d,folder) || d.uid !== process.geteuid() || (d.mode & 0o777) !== 0o700) throw unavailable();
    for (const suffix of ['-journal','-wal','-shm']) {
      const s = lstatSync(path+suffix,{throwIfNoEntry:false});
      if (s && !privateFile(s)) throw unavailable();
    }
  }
  function time() {
    const t = now();
    if (!Number.isSafeInteger(t) || t < 0 || !Number.isSafeInteger(t+ttlMs)) throw unavailable();
    return t;
  }
  function connect(initialize) {
    verify();
    const db = new DatabaseSync(uri);
    try {
      verify();
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
      const next = transaction(db,()=>{
        if (initialize) db.exec(table+'; '+index+'; PRAGMA application_id='+app+'; PRAGMA user_version=1');
        if (db.prepare('PRAGMA application_id').get().application_id !== app ||
            db.prepare('PRAGMA user_version').get().user_version !== 1 ||
            db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') throw unavailable();
        const schema = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type').all();
        if (schema.length !== 2 || schema[0].sql !== index || schema[1].sql !== table) throw unavailable();
        for (const row of db.prepare('SELECT * FROM bindings').iterate()) {
          if (!digest(row.owner) || !digest(row.id) || !validBinding(row)) throw unavailable();
        }
        const queries = { db,
          prune: db.prepare('DELETE FROM bindings WHERE expires <= ?'),
          trim: db.prepare('DELETE FROM bindings WHERE rowid <= (SELECT rowid FROM bindings ORDER BY rowid DESC LIMIT 1 OFFSET ?)'),
          find: db.prepare('SELECT model,route,expires,echo_length,echo_digest FROM bindings WHERE owner=? AND id=? AND expires>?'),
          put: db.prepare('INSERT OR REPLACE INTO bindings(owner,id,model,route,expires,echo_length,echo_digest) VALUES(?,?,?,?,?,?,?)'),
          remove: db.prepare('DELETE FROM bindings WHERE owner=? AND id=?'),
          count: db.prepare('SELECT count(*) AS n FROM bindings WHERE expires>?'),
        };
        if (revokeAll) db.exec('DELETE FROM bindings');
        else for (const key of revoked) queries.remove.run(key.slice(0,64),key.slice(64));
        queries.prune.run(time()); queries.trim.run(maxEntries);
        verify();
        return queries;
      });
      verify();
      store = next;
      revoked.clear(); revokeAll = false; delay = retryMinMs;
    } catch (error) { try { db.close(); } catch {} throw error; }
  }
  function retry() {
    if (closed || timer) return;
    timer = setTimeout(()=>{
      timer = undefined;
      if (!closed) try { connect(false); } catch { retry(); }
    },delay);
    timer.unref();
    delay = Math.min(delay*2,retryMaxMs);
  }
  function guarded(work) {
    if (!store || closed) throw unavailable();
    try { verify(); return work(store); }
    catch {
      try { store.db.close(); } catch {}
      store = undefined; retry(); throw unavailable();
    }
  }
  try { identity = await held.stat(); connect(created); }
  catch (error) { await held.close(); throw error; }
  return {
    get available() { return !closed && !!store; },
    remember(owner,id,binding) {
      if (!validId(id)) return;
      guarded(q=>{
        if (!digest(owner) || !digest(binding?.fingerprint) || typeof binding.modelId !== 'string' || !binding.modelId) throw unavailable();
        const echo=binding.instructionsEcho, n=echo?.length??null, h=echo?.digest??null;
        if (!validEcho(n,h) || (echo!=null && n===null)) throw unavailable();
        const key=hash(id), t=time();
        transaction(q.db,()=>{
          q.prune.run(t);
          const old=q.find.get(owner,key,t);
          if (old && (old.model!==binding.modelId || old.route!==binding.fingerprint)) return;
          q.put.run(owner,key,binding.modelId,binding.fingerprint,t+ttlMs,n,h); q.trim.run(maxEntries);
        });
      });
    },
    require(owner,id) {
      if (!store || closed) throw unavailable();
      if (!digest(owner) || !validId(id)) throw notFound();
      const row=guarded(q=>{
        const found=q.find.get(owner,hash(id),time());
        if (found && !validBinding(found)) throw unavailable();
        return found;
      });
      if (!row) throw notFound();
      const out={modelId:row.model,fingerprint:row.route,expires:row.expires};
      if (row.echo_length!==null) out.instructionsEcho=row.echo_length===-1?{length:-1}:{length:row.echo_length,digest:row.echo_digest};
      return out;
    },
    forget(owner,id) {
      if (!digest(owner) || !validId(id)) return;
      if (closed) throw unavailable();
      const key=hash(id);
      try { guarded(q=>q.remove.run(owner,key)); }
      catch (error) {
        // Only denials are queued; never replay a remember from a failed write.
        // On overflow, conservatively revoke every row rather than evict a denial.
        if (!revokeAll) {
          revoked.add(owner+key);
          if (revoked.size > maxEntries) { revoked.clear(); revokeAll=true; }
        }
        throw error;
      }
    },
    get size() { return guarded(q=>q.count.get(time()).n); },
    close() {
      if (closing) return closing;
      closed = true; clearTimeout(timer);
      closing = (async()=>{
        try {
          // Never report a clean shutdown if an outstanding revocation cannot commit.
          if (revoked.size || revokeAll) connect(false);
          store?.db.close();
        } finally { store = undefined; await held.close(); }
      })();
      return closing;
    },
  };
}
