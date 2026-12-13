import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { openPrivateFile } from '../scripts/private-files.mjs';

const { directory, policy, day, realtime } = workerData;
const file = join(directory, 'logs.sqlite');
const archiveAge = policy.rawDays * day;
const retention = policy.retentionDays * day;
const appId = 0x4d474c47; // MGLG
let db, held, identity, folder, insert, timer, scheduledAt = Infinity;
const privateFile = info => info.isFile() && info.uid === process.geteuid() &&
  info.nlink === 1 && (info.mode & 0o777) === 0o600;

function verify() {
  const stat = lstatSync(file), dir = lstatSync(directory);
  if (!privateFile(stat) || stat.ino !== identity.ino || stat.dev !== identity.dev ||
      !dir.isDirectory() || dir.ino !== folder.ino || dir.dev !== folder.dev ||
      dir.uid !== process.geteuid() || (dir.mode & 0o777) !== 0o700) throw new Error('Invalid log file identity');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (sidecar && !privateFile(sidecar)) throw new Error('Invalid log journal');
  }
}

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

async function open() {
  if (!zlib.zstdCompressSync || !zlib.zstdDecompressSync) throw new Error('Zstandard unavailable');
  folder = lstatSync(directory);
  held = await openPrivateFile(file, { create: true });
  identity = await held.stat();
  verify();
  db = new DatabaseSync(file);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;');
  const app = db.prepare('PRAGMA application_id').get().application_id;
  if (app === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    db.exec('PRAGMA auto_vacuum=INCREMENTAL');
    transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS logs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        time INTEGER NOT NULL, kind TEXT NOT NULL, request_id TEXT NOT NULL,
        category TEXT NOT NULL, protocol TEXT, status INTEGER, billing TEXT, pending INTEGER NOT NULL, search TEXT NOT NULL,
        encoding INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL, payload BLOB NOT NULL,
        UNIQUE(kind,request_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chronological ON logs(time DESC,seq DESC);
      CREATE INDEX IF NOT EXISTS by_kind ON logs(kind,time DESC,seq DESC);
      CREATE INDEX IF NOT EXISTS to_archive ON logs(time) WHERE encoding=0;
      PRAGMA application_id=${appId}; PRAGMA user_version=1;
    `));
  }
  if (db.prepare('PRAGMA application_id').get().application_id !== appId ||
      db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Unknown log schema');
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=4194304');
  verify();
  insert = db.prepare(`INSERT INTO logs(time, kind, request_id, category, protocol, status, billing, pending, search, size, payload)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind,request_id) DO NOTHING`);
  return { imported: Boolean(db.prepare("SELECT 1 FROM metadata WHERE name='legacy'").get()) };
}

function searchable(entry) {
  const keys = [entry.requestId, entry.clientRequestId, entry.clientHeaderId, entry.platformRequestId,
    entry.responseId, entry.previousResponseId, entry.group, entry.model, entry.forwardedModel, entry.reportedModel,
    entry.key, entry.requestIp, entry.endpoint, entry.providerError, entry.action, entry.target, entry.decision, entry.outcome];
  for (const attempt of entry.attempts ?? []) {
    keys.push(attempt.requestId, attempt.headerId, attempt.sentRequestId, attempt.upstreamKey, attempt.upstream, attempt.origin);
  }
  return '\n' + [...new Set(keys.filter(Boolean))].join('\n') + '\n';
}

function category(entry) {
  if (entry.outcome === 'aborted' || entry.status === 499 || entry.responseStatus === 'cancelled') return 'aborted';
  if (entry.ok === false || entry.status >= 400 || entry.providerError || entry.responseStatus === 'failed' ||
      entry.billing?.state === 'failed' || (entry.outcome && entry.outcome !== 'success')) return 'error';
  return 'success';
}

function append(records, now) {
  transaction(() => {
    for (const entry of records) {
      if (!Number.isSafeInteger(entry.time) || entry.time <= now - retention) continue;
      const bytes = Buffer.from(JSON.stringify(entry));
      const result = insert.run(entry.time, entry.kind, entry.requestId, category(entry), entry.protocol ?? null,
        entry.status ?? null, entry.billing?.state ?? null, Number(Boolean(entry.billing?.pending)),
        searchable(entry), bytes.length, bytes);
      if (!result.changes && !entry.legacy) throw new Error('Duplicate log');
    }
  });
  if (realtime && records.some(entry => entry.time + archiveAge < scheduledAt)) schedule();
}

function decode(row) {
  const bytes = row.encoding === policy.zstdLevel
    ? zlib.zstdDecompressSync(row.payload, { maxOutputLength: row.size })
    : Buffer.from(row.payload);
  if (bytes.length !== row.size) throw new Error('Invalid log size');
  return { ...JSON.parse(bytes.toString('utf8')), seq: row.seq, category: row.category, archived: row.encoding !== 0 };
}

function query(options, now) {
  const { kind = 'request', from = 0, to = now, limit = 30, cursor, status, protocol, billing, q, exact } = options;
  const clauses = ['time > ?', 'time >= ?', 'time <= ?'];
  const asOf = Math.min(now, to);
  const args = [now - retention, from, asOf];
  if (kind !== 'all') { clauses.push('kind = ?'); args.push(kind); }
  if (status) {
    clauses.push(/^\d{3}$/.test(status) ? 'status = ?' : 'category = ?');
    args.push(status);
  }
  if (protocol) { clauses.push('protocol = ?'); args.push(protocol); }
  if (billing === 'pending') clauses.push("(pending = 1 OR billing = 'pending')");
  else if (billing) { clauses.push('billing = ?'); args.push(billing); }
  if (q) {
    clauses.push(exact ? 'instr(search, ?) > 0' : 'instr(lower(search), ?) > 0');
    args.push(exact ? '\n' + q + '\n' : q.toLowerCase());
  }
  if (cursor) {
    clauses.push('(time,seq) < (?,?)');
    args.push(cursor.time, cursor.seq);
  }
  const rows = db.prepare('SELECT seq, category, encoding, size, payload FROM logs WHERE ' +
    clauses.join(' AND ') + ' ORDER BY time DESC, seq DESC LIMIT ?').all(...args, limit + 1);
  const items = rows.slice(0, limit).map(decode);
  const last = items.at(-1);
  const next = last && rows.length > limit ? { time: last.time, seq: last.seq } : null;
  const skipped = db.prepare("SELECT value FROM metadata WHERE name='legacy'").get()?.value ?? 0;
  return { items, next, skipped, asOf };
}

function schedule(retry = false) {
  if (!realtime) return;
  clearTimeout(timer);
  timer = null;
  scheduledAt = Infinity;
  const raw = db.prepare('SELECT min(time) AS oldest FROM logs WHERE encoding=0').get().oldest;
  const first = db.prepare('SELECT min(time) AS oldest FROM logs').get().oldest;
  if (first === null) return;
  const deadline = Math.min(first + retention, raw === null ? Infinity : raw + archiveAge);
  scheduledAt = deadline;
  const delay = Math.min(0x7fffffff, Math.max(retry ? 60000 : 1000, deadline - Date.now()));
  timer = setTimeout(() => {
    try { maintain(Date.now()); }
    catch {
      parentPort.postMessage({ error: 'maintenance' });
      schedule(true);
    }
  }, delay);
  timer.unref();
}

// Each payload is an independent checksummed Zstd frame. The compact lookup
// index stays searchable. Old and new data change atomically in one WAL commit.
function maintain(now) {
  verify();
  const expired = db.prepare('DELETE FROM logs WHERE time<=?').run(now - retention).changes;
  const select = db.prepare('SELECT seq, payload FROM logs WHERE encoding=0 AND time<=? ORDER BY time LIMIT 128');
  const update = db.prepare('UPDATE logs SET encoding=?,payload=? WHERE seq=? AND encoding=0');
  let compressed = 0;
  for (;;) {
    const rows = select.all(now - archiveAge);
    if (!rows.length) break;
    const frames = rows.map(row => {
      const bytes = zlib.zstdCompressSync(row.payload, { params: {
        [zlib.constants.ZSTD_c_compressionLevel]: policy.zstdLevel,
        [zlib.constants.ZSTD_c_checksumFlag]: 1,
      } });
      if (!zlib.zstdDecompressSync(bytes, { maxOutputLength: row.payload.length }).equals(row.payload)) {
        throw new Error('Invalid archive round trip');
      }
      return { seq: row.seq, bytes };
    });
    transaction(() => {
      for (const { seq, bytes } of frames) compressed += update.run(policy.zstdLevel, bytes, seq).changes;
    });
  }
  if (expired || compressed) db.exec('PRAGMA incremental_vacuum(1024); PRAGMA wal_checkpoint(PASSIVE)');
  schedule();
  return { expired, compressed };
}

async function handle({ action, data, now }) {
  if (action === 'open') return open();
  if (action === 'close') {
    clearTimeout(timer);
    try { db.close(); } finally { await held.close(); }
    return;
  }
  verify();
  switch (action) {
    case 'append': return append(data, now);
    case 'imported':
      db.prepare("INSERT OR REPLACE INTO metadata(name,value) VALUES('legacy',?)").run(data);
      return;
    case 'maintain': return maintain(now);
    case 'query': return query(data, now);
    case 'flush':
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      await held.sync();
      return;
    default: throw new Error('Unknown log action');
  }
}

parentPort.on('message', async command => {
  try {
    const value = await handle(command);
    parentPort.postMessage({ id: command.id, value });
  } catch {
    // No disk paths, provider headers or client data are sent to stderr.
    parentPort.postMessage({ id: command.id, error: 'Log storage failed: ' + command.action });
  }
});
