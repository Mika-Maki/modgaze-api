import { Worker } from 'node:worker_threads';
import { join, resolve } from 'node:path';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { openPrivateFile, ensurePrivateDirectory } from '../scripts/private-files.mjs';
import { logText } from './request-trace.mjs';

export const DAY = 86_400_000;
export const LOG_POLICY = Object.freeze({ rawDays: 7, retentionDays: 90, zstdLevel: 8 });

// The original JSONL files may contain prompts. Import only known public
// metadata, preserving the original timestamp. Do not copy raw lines to errors.
function legacyRecord(row, kind, redact) {
  if (!Number.isSafeInteger(row?.time) || row.time <= 0 || row.time > Date.now()) return;
  const text = value => logText(value, redact);
  const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const requestId = text(row.requestId ?? row.request_id);
  if (!requestId || !/^[\w.:-]{1,256}$/.test(requestId)) return;
  const ip = row.requestIp ?? row.client_ip;
  const base = {
    kind, requestId, time: row.time, legacy: true, requestIp: isIP(ip) ? ip : null,
    status: number(row.status), durationMs: number(row.durationMs ?? row.duration_ms),
  };
  if (kind === 'security' && row.event === 'admin_security') {
    return { ...base, action: text(row.action), decision: text(row.decision), transport: text(row.transport),
      ipSource: text(row.client_ip_source), peerIp: isIP(row.peer_ip) ? row.peer_ip : null };
  }
  if (kind !== 'request' || row.event !== 'audit') return;
  const usage = {};
  for (const field of ['inputTokens', 'outputTokens', 'reasoningTokens', 'cachedTokens', 'totalTokens']) {
    if (number(row[field]) !== null) usage[field] = row[field];
  }
  return {
    ...base, method: text(row.method), protocol: text(row.protocol), outcome: text(row.outcome),
    group: text(row.group), model: text(row.model), key: /^[0-9a-f]{16}$/.test(row.key) ? row.key : null,
    usage: Object.keys(usage).length ? usage : null, attempts: [], billing: { state: 'legacy' },
  };
}

async function importLegacy(runDir, redact, append) {
  let skipped = 0;
  for (const [prefix, kind] of [['request-audit', 'request'], ['admin-security', 'security']]) {
    for (let slot = 0; slot < 4; slot++) {
      const file = join(runDir, prefix, prefix + '.' + slot + '.jsonl');
      let handle;
      try { handle = await openPrivateFile(file); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      try {
        const input = handle.createReadStream({ autoClose: false });
        const lines = createInterface({ input, crlfDelay: Infinity });
        let batch = [];
        for await (const line of lines) {
          if (!line) continue;
          let record;
          try { record = legacyRecord(JSON.parse(line), kind, redact); } catch { /* truncated line */ }
          if (!record) { skipped++; continue; }
          batch.push(record);
          if (batch.length >= 100) { await append(batch); batch = []; }
        }
        if (batch.length) await append(batch);
      } finally { await handle.close(); }
    }
  }
  return skipped;
}

// A single worker owns SQLite and the Zstd codec. Only redacted data crosses
// the worker boundary. Flush waits for in-flight ledger receipts as well as I/O.
export async function openLogStore({ directory, now = Date.now, legacy, onError = () =>
  console.error(JSON.stringify({ event: 'log_store_error' })) } = {}) {
  directory = resolve(directory);
  await ensurePrivateDirectory(directory);
  const worker = new Worker(new URL('./log-worker.mjs', import.meta.url), {
    workerData: { directory, policy: LOG_POLICY, day: DAY, realtime: now === Date.now },
    // Let Node inherit only worker-compatible flags. --input-type is for stdin.
    ...(process.execArgv.some(arg => arg.startsWith('--input-type')) && { execArgv: [] }),
  });
  const commands = new Map(), writes = new Set();
  let next = 0, closed = false, closing, stopped, failure, failures = 0, skipped = 0;
  function report(error) {
    failures++;
    if (!failure) { try { onError(); } catch {} }
    failure ??= error;
  }
  function stop(error) {
    if (stopped) return;
    stopped = error;
    if (!closed) report(error);
    for (const task of commands.values()) task.reject(error);
    commands.clear();
  }
  worker.on('error', stop);
  worker.on('exit', () => stop(new Error('Log worker stopped')));
  worker.on('message', ({ id, value, error }) => {
    if (!id) { report(new Error('Log maintenance failed')); return; }
    const task = commands.get(id);
    if (!task) return;
    commands.delete(id);
    if (commands.size === 0) worker.unref();
    if (error) task.reject(new Error(error));
    else task.resolve(value);
  });
  function run(action, data) {
    if (stopped || closed) return Promise.reject(stopped ?? new Error('Log store closed'));
    const id = ++next;
    worker.ref();
    return new Promise((resolve, reject) => {
      commands.set(id, { resolve, reject });
      try { worker.postMessage({ id, action, data, now: now() }); }
      catch (error) {
        commands.delete(id);
        if (!commands.size) worker.unref();
        reject(error);
      }
    });
  }
  try {
    const { imported } = await run('open');
    if (legacy && !imported) {
      skipped = await importLegacy(legacy.runDir, legacy.redact, batch => run('append', batch));
      await run('imported', skipped);
    }
    await run('maintain');
  } catch (error) {
    closed = true;
    await worker.terminate();
    throw error;
  }
  function submit(operation) {
    if (closing || closed) { report(new Error('Late log write')); return; }
    const pending = operation().catch(report).finally(() => writes.delete(pending));
    writes.add(pending);
    return pending;
  }
  async function drain() {
    await Promise.all([...writes]);
    await run('flush');
    if (failure) throw failure;
  }
  return {
    record(entry) { return submit(() => run('append', [entry])); },
    recordRequest(entry, settlement) {
      return submit(() => Promise.resolve(settlement).catch(() => ({ state: 'failed' }))
        .then(billing => run('append', [{ ...entry, billing }])));
    },
    async query(options = {}) {
      await Promise.all([...writes]);
      const result = await run('query', options);
      return { ...result, policy: LOG_POLICY, failures, skipped: result.skipped ?? skipped };
    },
    maintain() { return run('maintain'); },
    flush: drain,
    close() {
      if (!closing) closing = (async () => {
        try { await drain(); }
        finally {
          try { await run('close'); }
          finally { closed = true; await worker.terminate(); }
        }
      })();
      return closing;
    },
  };
}
