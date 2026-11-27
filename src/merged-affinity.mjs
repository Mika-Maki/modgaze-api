import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const fail = (status, message, type) => Object.assign(new Error(message), { status, type });

// This is routing affinity, not a response cache or an exactly-once executor.
// Keep a fixed 24-hour retry window, matching common upstream idempotency windows.
// Entries contain only hashes. Never evict a live binding to admit new work: doing
// so could execute an older retry in a different upstream idempotency domain.
// After expiry, or process restart, rendezvous hashing reproduces the selection
// for an unchanged candidate set. A changed set across either boundary requires
// the caller to treat retries as a new operation; no durable binding is implied.
export function createMergedAffinity({ maxEntries = 10000, ttlMs = 86400000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Invalid merged affinity bounds');
  const entries = new Map();
  let lastTime = -Infinity;
  const time = () => (lastTime = Math.max(lastTime, now()));
  function prune(timestamp) {
    // Fixed expiry and a monotonic clock preserve insertion/expiry ordering.
    for (const [key, entry] of entries) {
      if (entry.expires > timestamp) break;
      entries.delete(key);
    }
  }
  return {
    select({ owner, scope, idempotencyKey, routes, fingerprint, preferredFingerprint, defaultFingerprint }) {
      if (idempotencyKey === undefined) return undefined;
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.length || idempotencyKey.length > 8192) throw fail(400, 'Invalid Idempotency-Key', 'invalid_request_error');
      const timestamp = time();
      prune(timestamp);
      const bindingKey = digest(JSON.stringify([owner, scope, idempotencyKey]));
      const candidates = new Map(routes.map(route => [fingerprint(route), route]));
      const previous = entries.get(bindingKey);
      if (previous) {
        if (!candidates.has(previous.fingerprint) || (preferredFingerprint !== undefined && preferredFingerprint !== previous.fingerprint)) throw fail(409, 'Idempotency-Key is bound to an unavailable or different upstream route', 'idempotency_error');
        return candidates.get(previous.fingerprint);
      }
      if (!candidates.size) throw fail(409, 'No upstream route available for Idempotency-Key', 'idempotency_error');
      if (entries.size >= maxEntries) throw fail(503, 'Idempotency routing capacity is full; retry later', 'api_error');
      let selected = preferredFingerprint ?? defaultFingerprint;
      if (selected !== undefined && !candidates.has(selected)) throw fail(409, 'Response route is unavailable for Idempotency-Key', 'idempotency_error');
      if (selected === undefined) {
        let bestScore = '';
        for (const candidate of candidates.keys()) {
          const score = digest(JSON.stringify([bindingKey, candidate]));
          if (score > bestScore) { bestScore = score; selected = candidate; }
        }
      }
      entries.set(bindingKey, { fingerprint: selected, expires: timestamp + ttlMs });
      return candidates.get(selected);
    },
    advance({owner, scope, idempotencyKey, from, to}) {
      if (idempotencyKey === undefined) return;
      prune(time());
      const entry = entries.get(digest(JSON.stringify([owner, scope, idempotencyKey])));
      if (!entry || ![from,to].includes(entry.fingerprint)) throw fail(409, 'Idempotency route changed during failover', 'idempotency_error');
      entry.fingerprint = to;
    },
    get size() { prune(time()); return entries.size; },
  };
}
