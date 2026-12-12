import { join } from 'node:path';
import { ensurePrivateDirectory, openPrivateFile } from '../scripts/private-files.mjs';

export async function createBoundedLog(directory, {
  prefix, errorEvent, droppedEvent, maxBytes = 8 * 1024 * 1024, files = 4, maxPending = 256, maxAgeMs,
}) {
  const limits = [maxBytes, files, maxPending];
  if (maxAgeMs !== undefined) limits.push(maxAgeMs);
  for (const value of limits) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid log limits');
  }
  await ensurePrivateDirectory(directory);
  const slots = [];
  let index = 0;
  let expiryTimer;
  let tail = Promise.resolve(), closing;
  let pending = 0, dropped = 0, failure;

  async function clear(slot) {
    await slot.handle.truncate(0);
    slot.size = 0;
    slot.expiresAt = Infinity;
  }
  async function expire() {
    const now = Date.now();
    for (const slot of slots) if (slot.expiresAt <= now) await clear(slot);
  }
  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    const earliest = Math.min(...slots.map(slot => slot.expiresAt));
    if (closing || !Number.isFinite(earliest)) return;
    // Retry a failed cleanup after a delay. A timer must not keep the process alive.
    const delay = Math.min(0x7fffffff, Math.max(1, earliest - Date.now(), failure ? 1000 : 0));
    expiryTimer = setTimeout(() => enqueue(expire).then(scheduleExpiry), delay);
    expiryTimer.unref();
  }

  try {
    let newest = -Infinity;
    for (let n = 0; n < files; n++) {
      const handle = await openPrivateFile(join(directory, prefix + '.' + n + '.jsonl'), { create: true, append: true });
      const slot = { handle, size: 0, expiresAt: Infinity };
      slots.push(slot);
      const info = await handle.stat();
      slot.size = info.size;
      if (slot.size && maxAgeMs !== undefined) {
        // The fixed first field identifies the slot's age without loading a prompt.
        const header = Buffer.alloc(40);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const match = /^\{"loggedAt":(\d{1,16})[,}]/.exec(header.toString('ascii', 0, bytesRead));
        const firstWrite = match ? Number(match[1]) : NaN;
        // A torn first line cannot supply a reliable retention deadline.
        slot.expiresAt = firstWrite <= Date.now() ? firstWrite + maxAgeMs : 0;
      }
      if (slot.size && info.mtimeMs > newest) { index = n; newest = info.mtimeMs; }
    }
    // Validate every named slot before any destructive cleanup.
    if (maxAgeMs !== undefined) {
      for (const slot of slots) if (slot.size > maxBytes) await clear(slot);
      await expire();
      scheduleExpiry();
    }
  } catch (error) {
    await Promise.allSettled(slots.map(slot => slot.handle.close()));
    throw error;
  }

  async function append(record) {
    const now = Date.now();
    const line = JSON.stringify(maxAgeMs === undefined ? record : { loggedAt: now, ...record }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > maxBytes) { dropped++; return; }
    let slot = slots[index];
    if (slot.expiresAt <= now) await clear(slot);
    if (slot.size + bytes > maxBytes) {
      index = (index + 1) % files;
      slot = slots[index];
      await clear(slot);
    }
    if (!slot.size && maxAgeMs !== undefined) {
      slot.expiresAt = now + maxAgeMs;
      scheduleExpiry();
    }
    try {
      await slot.handle.writeFile(line);
      slot.size += bytes;
    } catch (error) {
      // A partial append may have reached disk. Rotate before accepting more.
      slot.size = maxBytes;
      throw error;
    }
  }
  async function summary() {
    if (!dropped) return;
    const count = dropped;
    dropped = 0;
    await append({ event: droppedEvent, time: Date.now(), count });
  }
  function enqueue(work) {
    tail = tail.then(work).catch(error => {
      if (!failure) console.error(JSON.stringify({ event: errorEvent }));
      failure ??= error;
    });
    return tail;
  }
  async function drain() {
    await expire();
    await summary();
    await Promise.all(slots.map(slot => slot.handle.sync()));
  }
  return {
    record(record) {
      if (closing) return;
      if (pending >= maxPending) { dropped++; return; }
      pending++;
      enqueue(async () => {
        try { await summary(); await append(record); }
        finally { pending--; }
      });
    },
    async flush() {
      if (closing) return closing;
      await enqueue(drain);
      if (failure) throw failure;
    },
    close() {
      if (closing) return closing;
      clearTimeout(expiryTimer);
      closing = enqueue(drain).then(async () => {
        const results = await Promise.allSettled(slots.map(slot => slot.handle.close()));
        if (failure) throw failure;
        const rejected = results.find(result => result.status === 'rejected');
        if (rejected) throw rejected.reason;
      });
      return closing;
    },
  };
}
