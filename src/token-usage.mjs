import { createHash } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isUsageLimited } from './usage-policy.mjs';
import { createTokenBackups } from './token-backups.mjs';
import { chargeNanos, normalizeBillingLimits, normalizePricing } from './billing.mjs';

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens'];
const LIMIT_FIELDS = ['totalTokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'dayTokens'];
const COLUMNS = ['input_tokens', 'output_tokens', 'cached_tokens', 'total_tokens'];
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;
const APPLICATION_ID = 1297568853;
const NANOS_PER_UNIT = 1_000_000_000;
const SELECT_TOTALS = `SELECT usage_totals.*, usd_nanos, cny_nanos FROM usage_totals
  LEFT JOIN billing_totals USING (identity, period) WHERE usage_totals.identity=? AND usage_totals.period=?`;

function balances(totalRow, todayRow) {
  const money = row => ({ USD: (row?.usd_nanos ?? 0) / NANOS_PER_UNIT, CNY: (row?.cny_nanos ?? 0) / NANOS_PER_UNIT });
  return { total: totalsFromRow(totalRow), today: totalsFromRow(todayRow), billing: { total: money(totalRow), today: money(todayRow) } };
}
// This queue only orders disk operations; it never contains token balances.
const directories = new Map();

function integer(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return value;
}

export function normalizeTokenLimits(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('tokenLimits must be an object');
  for (const field of Object.keys(raw)) {
    if (!LIMIT_FIELDS.includes(field)) throw new TypeError(`Unknown tokenLimits field: ${field}`);
  }
  return Object.fromEntries(LIMIT_FIELDS.map(field => [field, raw[field] === undefined ? 0 : integer(raw[field], `tokenLimits.${field}`)]));
}

function quotaError(snapshot, limits, billingLimits, currency, time, tokenLimited, pendingResponse) {
  // Idempotency headers never authorize a quota exception: upstreams may
  // ignore them. Every generation must pass both balances and settlement.
  for (const field of LIMIT_FIELDS) {
    const used = field === 'dayTokens' ? snapshot.today.totalTokens : snapshot.total[field];
    if (limits[field] > 0 && used >= limits[field]) {
      const error = Object.assign(new Error(`Token quota exceeded: ${field}`), {
        status: 429, statusCode: 429, type: 'token_quota_exceeded', code: 'token_quota_exceeded', field,
      });
      if (field === 'dayTokens') {
        const tomorrow = new Date(time);
        tomorrow.setHours(24, 0, 0, 0);
        error.retryAfter = Math.max(1, Math.ceil((tomorrow.getTime() - Number(new Date(time))) / 1000));
      }
      return error;
    }
  }
  if ((currency === 'USD' || currency === 'CNY') && billingLimits?.[currency] > 0 && snapshot.billing.total[currency] >= billingLimits[currency]) {
    return Object.assign(new Error('Billing quota exceeded: ' + currency), {
      status: 429, statusCode: 429, type: 'billing_quota_exceeded', code: 'billing_quota_exceeded', currency,
    });
  }
  if (pendingResponse && (tokenLimited || billingLimits?.[currency] > 0)) {
    return Object.assign(new Error('A background response is awaiting usage settlement; retrieve its terminal result or cancel it while the response is accessible. If it is unavailable, ask the administrator to review usage before adjusting the quota or replacing the key'), {
      status: 429, statusCode: 429, type: 'response_settlement_pending', code: 'response_settlement_pending',
    });
  }
}

function keyIdentity(keyId) {
  if (typeof keyId !== 'string' || !/^[a-f0-9]{64}$/.test(keyId)) throw new TypeError('keyId must be a full lowercase SHA-256 digest');
  return keyId;
}

// Group counters share the same identity column as keys. The prefix keeps them
// apart, and an unusable group name only skips group aggregation: request
// accounting and quotas must keep working even for hand-edited configs.
function legacyGroupIdentity(group) {
  if (typeof group !== 'string' || !group || group.length > 200 || /[\x00-\x1f\x7f]/.test(group)) return null;
  return 'group:' + group;
}

// Old ledgers keyed groups by their display ID. Pin that existing row on first
// rename; new groups get a separate namespace, without rewriting the database.
export function groupUsageIdentity(group, explicit) {
  if (explicit === undefined) return legacyGroupIdentity(group);
  if (typeof explicit === 'string' && (/^gid:[0-9a-f]{32}$/.test(explicit) ||
      (explicit.startsWith('group:') && legacyGroupIdentity(explicit.slice(6)) === explicit))) return explicit;
  throw new TypeError('Invalid groupUsageIdentity');
}

function localDay(time) {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid token usage time');
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function unavailable(cause) {
  return Object.assign(new Error('Persistent token usage is unavailable', { cause }), {
    status: 503, statusCode: 503, type: 'token_usage_unavailable', code: 'token_usage_unavailable',
  });
}

function assertRegularFile(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe token ledger file');
  return stat;
}

function prepareDirectory(directory) {
  const root = parse(directory).root;
  let current = root;
  for (const part of directory.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, part);
    try { mkdirSync(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe token ledger directory');
  }
  const handle = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fchmodSync(handle, 0o700); } finally { closeSync(handle); }
}

function secureFiles(filename) {
  for (const path of [filename, `${filename}-wal`, `${filename}-shm`, `${filename}-journal`]) {
    const stat = assertRegularFile(path);
    if (stat && path !== filename && (stat.mode & 0o777) !== 0o600) throw new Error('Unsafe token ledger permissions');
  }
}

function emptyTotals() {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0,
    observed: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 } };
}

function totalsFromRow(row) {
  if (!row) return emptyTotals();
  const result = { requests: row.requests, observed: {} };
  TOKEN_FIELDS.forEach((field, index) => {
    result[field] = row[COLUMNS[index]];
    result.observed[field] = row[`observed_${COLUMNS[index]}`];
  });
  return result;
}

/**
 * Disk is authoritative: every read runs a SQLite query, every write is one
 * FULL-synchronous WAL transaction. The request digest table grows by one small
 * row per measured request so retries remain idempotent across restarts.
 */
export function createTokenUsageStore({ directory, now = Date.now, onBackupError = () => console.error(JSON.stringify({ event: 'token_backup_error' })) } = {}) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('Token usage directory is required');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  directory = resolve(directory);
  const filename = join(directory, 'usage.sqlite');
  const backups = createTokenBackups(directory, now);
  let shared = directories.get(directory);
  if (!shared) { shared = { tail: Promise.resolve(), failure: null, references: 0 }; directories.set(directory, shared); }
  shared.references++;
  let database;
  let fileIdentity;
  let directoryIdentity;
  let closed = false;
  let closing = false;
  let closePromise;

  function verifyIdentity() {
    const file = assertRegularFile(filename);
    const folder = lstatSync(directory);
    if (!file || file.dev !== fileIdentity.dev || file.ino !== fileIdentity.ino || (file.mode & 0o777) !== 0o600
      || !folder.isDirectory() || folder.isSymbolicLink() || folder.dev !== directoryIdentity.dev
      || folder.ino !== directoryIdentity.ino || (folder.mode & 0o777) !== 0o700) {
      throw new Error('Token ledger identity or permissions changed');
    }
    secureFiles(filename);
  }

  function openDatabase() {
    if (database) { verifyIdentity(); return database; }
    prepareDirectory(directory);
    directoryIdentity = lstatSync(directory);
    secureFiles(filename);
    const handle = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(handle);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe token ledger file');
      fchmodSync(handle, 0o600);
      fileIdentity = stat;
    } finally { closeSync(handle); }
    const db = new DatabaseSync(filename);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-32; PRAGMA wal_autocheckpoint=64; PRAGMA trusted_schema=OFF;');
      db.exec('BEGIN IMMEDIATE');
      try {
        const version = db.prepare('PRAGMA user_version').get().user_version;
        const application = db.prepare('PRAGMA application_id').get().application_id;
        if (version === 0 && application === 0) {
          if (db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'").get().count !== 0) throw new Error('Unrecognized token ledger');
          const counters = [...COLUMNS, 'requests', ...COLUMNS.map(column => `observed_${column}`)];
          db.exec(`
            CREATE TABLE usage_totals (
              identity TEXT NOT NULL, period TEXT NOT NULL,
              ${counters.map(column => `${column} INTEGER NOT NULL CHECK(typeof(${column})='integer' AND ${column} BETWEEN 0 AND ${MAX_INTEGER})`).join(',')},
              PRIMARY KEY(identity, period)
            ) WITHOUT ROWID;
            CREATE TABLE measured_requests (digest BLOB PRIMARY KEY NOT NULL CHECK(length(digest)=32)) WITHOUT ROWID;
            PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1;
          `);
        } else if (![1, 2, 3, 4].includes(version) || application !== APPLICATION_ID) {
          throw new Error('Unsupported token ledger schema');
        }
        // Separate counters preserve legacy token rows and never reprice history.
        if (version < 2) db.exec(`
          CREATE TABLE billing_totals (
            identity TEXT NOT NULL, period TEXT NOT NULL,
            usd_nanos INTEGER NOT NULL CHECK(typeof(usd_nanos)='integer' AND usd_nanos BETWEEN 0 AND ${MAX_INTEGER}),
            cny_nanos INTEGER NOT NULL CHECK(typeof(cny_nanos)='integer' AND cny_nanos BETWEEN 0 AND ${MAX_INTEGER}),
            PRIMARY KEY(identity, period)
          ) WITHOUT ROWID;
          PRAGMA user_version=2;
        `);
        if (version < 3) db.exec(`
          CREATE TABLE response_usage (
            response_key TEXT PRIMARY KEY NOT NULL, key_id TEXT NOT NULL, group_identity TEXT,
            pricing TEXT NOT NULL, currency TEXT,
            pending INTEGER NOT NULL DEFAULT 0 CHECK(pending IN (0,1)), usage TEXT NOT NULL DEFAULT '{}',
            charge_nanos INTEGER NOT NULL DEFAULT 0 CHECK(charge_nanos BETWEEN 0 AND ${MAX_INTEGER}),
            day TEXT, measured INTEGER NOT NULL DEFAULT 0 CHECK(measured IN (0,1))
          ) WITHOUT ROWID;
          CREATE INDEX response_usage_pending ON response_usage(key_id,currency) WHERE pending=1;
          PRAGMA user_version=3;
        `);
        if (version < 4) db.exec(`
          CREATE TABLE IF NOT EXISTS chat_stream_pending (
            request_id TEXT PRIMARY KEY NOT NULL, key_id TEXT NOT NULL, group_identity TEXT,
            pricing TEXT NOT NULL, currency TEXT, admit_day TEXT NOT NULL, admitted_at TEXT NOT NULL, require_cached INTEGER NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('in_flight','interrupted','missing_usage'))
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS chat_pending_owner ON chat_stream_pending(key_id,currency);
          PRAGMA user_version=4;
        `);
        db.exec('CREATE TABLE IF NOT EXISTS backup_state (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      verifyIdentity();
      database = db;
      return db;
    } catch (error) { db.close(); throw error; }
  }

  function enqueue(operation, { fatal = true } = {}) {
    if (closing || closed) return Promise.reject(unavailable(new Error('Token ledger is closed')));
    const result = shared.tail.then(() => {
      if (shared.failure) throw unavailable(shared.failure);
      try { return operation(openDatabase()); } catch (error) {
        // Never accept more traffic after a write/read failure with an uncertain balance.
        if (fatal) shared.failure = error;
        throw unavailable(error);
      }
    });
    shared.tail = result.catch(() => {});
    return result;
  }

  function readSnapshot(db, keyId, time) {
    const day = localDay(time);
    const select = db.prepare(SELECT_TOTALS);
    const result = balances(select.get(keyId ?? '', ''), select.get(keyId ?? '', day));
    return { day, date: day, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...result };
  }

  function transaction(db, begin, work) {
    db.exec(begin);
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function aggregate(db, identities, day, values, observations, requests, pricing, charge) {
    const counters = [...COLUMNS, 'requests', ...COLUMNS.map(column => `observed_${column}`)];
    const update = db.prepare(`INSERT INTO usage_totals(identity,period,${counters.join(',')})
      VALUES (${Array(counters.length + 2).fill('?').join(',')})
      ON CONFLICT(identity,period) DO UPDATE SET ${counters.map(column => `${column}=${column}+excluded.${column}`).join(',')}`);
    const bill = charge > 0 && db.prepare(`INSERT INTO billing_totals(identity,period,usd_nanos,cny_nanos) VALUES (?,?,?,?)
      ON CONFLICT(identity,period) DO UPDATE SET usd_nanos=usd_nanos+excluded.usd_nanos, cny_nanos=cny_nanos+excluded.cny_nanos`);
    // Learning cached input later can reduce the cumulative price. Apply that
    // correction to the original accounting day, not to a new day's balance.
    const refund = charge < 0 && db.prepare('UPDATE billing_totals SET usd_nanos=usd_nanos+?,cny_nanos=cny_nanos+? WHERE identity=? AND period=?');
    for (const identity of identities) for (const period of ['', day]) {
      update.run(identity, period, ...values, requests, ...observations);
      const usd = pricing?.currency === 'USD' ? charge : 0, cny = pricing?.currency === 'CNY' ? charge : 0;
      if (bill) bill.run(identity, period, usd, cny);
      if (refund && refund.run(usd, cny, identity, period).changes !== 1) throw new Error('Missing original response charge');
    }
  }

  function backupOnWrite(db) {
    // Activity-driven: no timer or file scan while idle. A failed backup
    // never rolls back committed usage, and the next write retries it.
    try {
      const backupDay = localDay(now());
      const previous = db.prepare('SELECT value FROM backup_state WHERE name=?').get('automatic_day');
      if (previous?.value !== backupDay) {
        backups.create(db, 'auto');
        db.prepare('INSERT INTO backup_state(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run('automatic_day', backupDay);
      }
    } catch { try { onBackupError(); } catch {} }
  }

  return {
    // Called only for genuine IDs observed on an authorized creation response.
    // All metadata is frozen at creation; later GETs cannot change ownership or
    // tariff. Only hashes and accounting metadata enter this durable table.
    bindResponse({ responseKey, keyId, group, groupUsageIdentity: identity, pricing, background = false } = {}) {
      keyIdentity(responseKey); keyIdentity(keyId);
      if (typeof background !== 'boolean') throw new TypeError('background must be a boolean');
      const groupKey = groupUsageIdentity(group, identity);
      const normalized = normalizePricing(pricing), tariff = JSON.stringify(normalized);
      return enqueue(db => db.prepare('INSERT OR IGNORE INTO response_usage(response_key,key_id,group_identity,pricing,currency,pending) VALUES (?,?,?,?,?,?)')
        .run(responseKey, keyId, groupKey, tariff, normalized?.currency ?? null, Number(background)));
    },
    completeResponse({ responseKey, status, hasUsage = false, includeReceipt = false } = {}) {
      keyIdentity(responseKey);
      const terminal = ['completed', 'incomplete', 'failed', 'cancelled'].includes(status);
      if (!terminal && !includeReceipt) return Promise.resolve();
      return enqueue(db => {
        const failed = status === 'failed' || status === 'cancelled';
        // Terminal success requires usage in the terminal response, not merely
        // an earlier zero/partial snapshot. A confirmed failure/cancel closes
        // admission even when the provider reports no consumed tokens.
        if (terminal && (failed || hasUsage)) db.prepare('UPDATE response_usage SET pending=0 WHERE response_key=? AND (?=1 OR measured=1)')
          .run(responseKey, Number(failed));
        if (includeReceipt) {
          const row = db.prepare('SELECT pricing, pending FROM response_usage WHERE response_key=?').get(responseKey);
          if (row) return { pricing: JSON.parse(row.pricing), pending: Boolean(row.pending) };
        }
      });
    },
    async record({ requestId, keyId, group, groupUsageIdentity: identity, usage, pricing, time, responseKey, includeReceipt = false } = {}) {
      keyIdentity(keyId);
      if (responseKey !== undefined) keyIdentity(responseKey);
      if (typeof requestId !== 'string' || !requestId || requestId.length > 1024) throw new TypeError('requestId must be a nonempty string of at most 1024 characters');
      if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new TypeError('usage must be an object');
      const present = TOKEN_FIELDS.map(field => usage[field] !== undefined && usage[field] !== null);
      const values = TOKEN_FIELDS.map((field, index) => present[index] ? integer(usage[field], field) : 0);
      if (!present.some(Boolean)) return { recorded: false };
      if (!present[3]) values[3] = integer(values[0] + values[1], 'derived totalTokens');
      const day = localDay(time ?? now());
      const digest = createHash('sha256').update(requestId).digest();
      return enqueue(db => {
        db.exec('BEGIN IMMEDIATE');
        try {
          let inserted = false;
          let receipt;
          if (responseKey !== undefined) {
            const row = db.prepare('SELECT * FROM response_usage WHERE response_key=?').get(responseKey);
            // A pre-upgrade ownership entry has no trustworthy historical price
            // or settlement marker. Never reprice or count its echoed usage.
            if (row) {
              const previous = JSON.parse(row.usage), next = { ...previous };
              for (const [i, field] of TOKEN_FIELDS.entries()) if (present[i]) next[field] = Math.max(previous[field] ?? 0, values[i]);
              const priorTotal = Math.max(previous.totalTokens ?? 0, (previous.inputTokens ?? 0) + (previous.outputTokens ?? 0));
              const nextTotal = Math.max(next.totalTokens ?? 0, (next.inputTokens ?? 0) + (next.outputTokens ?? 0));
              integer(nextTotal, 'cumulative totalTokens');
              const deltas = TOKEN_FIELDS.map((field, i) => i === 3 ? nextTotal - priorTotal : (next[field] ?? 0) - (previous[field] ?? 0));
              const observations = TOKEN_FIELDS.map(field => Number(next[field] !== undefined && previous[field] === undefined));
              const tariff = JSON.parse(row.pricing);
              const priced = chargeNanos(tariff, next);
              const charge = priced ?? 0;
              inserted = !row.measured || deltas.some(Boolean) || observations.some(Boolean) || charge !== row.charge_nanos;
              // Return the committed difference, including late cache credits. The
              // provider's cumulative usage is not a debit on every lifecycle GET.
              if (includeReceipt) receipt = {
                state: !inserted ? 'duplicate' : priced != null ? 'settled' : tariff ? 'insufficient_usage' : 'unpriced',
                day: row.day ?? day, pricing: tariff, chargeNanos: priced == null ? null : charge - row.charge_nanos,
                cumulativeNanos: priced, pending: Boolean(row.pending),
                tokens: Object.fromEntries(TOKEN_FIELDS.flatMap((field, index) =>
                  next[field] !== undefined || field === 'totalTokens' ? [[field, deltas[index]]] : [])),
              };
              if (inserted) {
                aggregate(db, row.group_identity ? ['', row.key_id, row.group_identity] : ['', row.key_id], row.day ?? day,
                  deltas, observations, row.measured ? 0 : 1, tariff, charge - row.charge_nanos);
                db.prepare('UPDATE response_usage SET usage=?,charge_nanos=?,day=?,measured=1 WHERE response_key=?')
                  .run(JSON.stringify(next), charge, row.day ?? day, responseKey);
              }
            } else if (includeReceipt) receipt = { state: 'unlinked' };
          } else {
            inserted = db.prepare('INSERT OR IGNORE INTO measured_requests(digest) VALUES (?)').run(digest).changes;
            if (inserted) {
              const groupKey = groupUsageIdentity(group, identity);
              const charge = chargeNanos(pricing, usage);
              aggregate(db, groupKey ? ['', keyId, groupKey] : ['', keyId], day, values, present.map(Number), 1, pricing, charge ?? 0);
              if (includeReceipt) receipt = {
                state: charge != null ? 'settled' : pricing ? 'insufficient_usage' : 'unpriced',
                day, pricing: pricing ?? null, chargeNanos: charge, tokens: { ...usage, totalTokens: values[3] },
              };
            } else if (includeReceipt) receipt = { state: 'duplicate', chargeNanos: 0 };
          }
          db.exec('COMMIT');
          if (inserted) backupOnWrite(db);
          return { recorded: Boolean(inserted), ...(receipt ? { receipt } : {}) };
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
    },
    async snapshot({ keyId } = {}) {
      if (keyId !== undefined) keyIdentity(keyId);
      const time = now();
      localDay(time);
      return enqueue(db => transaction(db, 'BEGIN', () => readSnapshot(db, keyId, time)));
    },
    // One read transaction for the whole groups page; unknown groups report
    // zeros instead of requiring a query each.
    async groupsSnapshot({ groups = [] } = {}) {
      if (!Array.isArray(groups)) throw new TypeError('groups must be an array');
      const identities = new Map();
      for (const entry of groups) {
        const id = typeof entry === 'string' ? entry : entry?.id;
        if (typeof id !== 'string' || !id) throw new TypeError('Expected non-empty group ID');
        identities.set(id, groupUsageIdentity(id, entry?.groupUsageIdentity));
      }
      const time = now();
      localDay(time);
      return enqueue(db => {
        const day = localDay(time);
        const select = db.prepare(SELECT_TOTALS);
        db.exec('BEGIN');
        try {
          const rows = [];
          for (const [group, identity] of identities) {
            rows.push([group, balances(select.get(identity, ''), select.get(identity, day))]);
          }
          const result = Object.fromEntries(rows);
          db.exec('COMMIT');
          return { day, date: day, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, groups: result };
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
    },
    async check(keyId, rawLimits = {}, rawBillingLimits = {}, currency, admission) {
      keyIdentity(keyId);
      const limits = normalizeTokenLimits(rawLimits), billingLimits = normalizeBillingLimits(rawBillingLimits);
      const tokenLimited = Object.values(limits).some(value => value > 0);
      const time = now(), day = localDay(time);
      // Older embedders passed a fifth, ignored idempotency digest.
      const chat = admission && typeof admission === 'object' && isUsageLimited(limits, billingLimits, currency);
      if (chat && (typeof admission.requestId !== 'string' || !admission.requestId || admission.requestId.length > 1024)) throw new TypeError('Invalid Chat request ID');
      const groupKey = chat ? groupUsageIdentity(admission.group, admission.groupUsageIdentity) : null;
      const pricing = chat ? normalizePricing(admission.pricing) : null;
      const result = await enqueue(db => transaction(db, chat ? 'BEGIN IMMEDIATE' : 'BEGIN', () => {
        const snapshot = readSnapshot(db, keyId, time);
        const pendingResponse = db.prepare('SELECT 1 FROM response_usage WHERE key_id=? AND pending=1 AND (?=1 OR currency=?) LIMIT 1')
          .get(keyId, Number(tokenLimited), currency ?? null);
        const denied = quotaError(snapshot, limits, billingLimits, currency, time, tokenLimited, pendingResponse);
        if (denied) return { denied };
        if (isUsageLimited(limits, billingLimits, currency)) {
          const pending = db.prepare('SELECT request_id,state FROM chat_stream_pending WHERE key_id=? AND (?=1 OR currency=?) LIMIT 1')
            .get(keyId, Number(tokenLimited), currency ?? null);
          if (pending) return { denied: Object.assign(new Error('Chat usage settlement is pending (' + pending.state + '), request ' + pending.request_id), {
            status: 429, statusCode: 429, type: 'chat_settlement_pending', code: 'chat_settlement_pending',
          }) };
        }
        if (chat) db.prepare(`INSERT INTO chat_stream_pending(request_id,key_id,group_identity,pricing,currency,admit_day,admitted_at,require_cached,state)
          VALUES(?,?,?,?,?,?,?,?,'in_flight')`).run(admission.requestId, keyId, groupKey, JSON.stringify(pricing), currency ?? null, day, new Date(time).toISOString(),
            Number(limits.cachedTokens > 0 || (billingLimits[currency] > 0 && pricing?.cachedInputPerMillion !== undefined && pricing.cachedInputPerMillion !== pricing.inputPerMillion)));
        return { snapshot };
      }));
      if (result.denied) throw result.denied;
      return result.snapshot;
    },
    listPendingChatStreams() {
      return enqueue(db => db.prepare(`SELECT request_id AS requestId, admitted_at AS admittedAt,
        substr(key_id,1,16) AS usageIdentityPrefix, state, currency, require_cached AS requireCached
        FROM chat_stream_pending ORDER BY admitted_at,request_id`).all().map(row => ({ ...row, requireCached: Boolean(row.requireCached) })));
    },
    async finishChatStream({ requestId, outcome, usage, includeReceipt = false } = {}) {
      if (!['completed', 'rejected', 'interrupted', 'missing_usage'].includes(outcome)) throw new TypeError('Invalid settlement outcome');
      if (typeof requestId !== 'string' || !requestId) throw new TypeError('Invalid Chat request ID');
      if (outcome === 'completed') {
        integer(usage?.inputTokens, 'inputTokens'); integer(usage.outputTokens, 'outputTokens');
        const sum = integer(usage.inputTokens + usage.outputTokens, 'derived totalTokens');
        if (usage.totalTokens !== undefined && usage.totalTokens !== sum) throw new TypeError('Inconsistent totalTokens');
        if (usage.cachedTokens !== undefined && integer(usage.cachedTokens, 'cachedTokens') > usage.inputTokens) throw new TypeError('Inconsistent cachedTokens');
      }
      return enqueue(db => {
        const result = transaction(db, 'BEGIN IMMEDIATE', () => {
          const row = db.prepare('SELECT * FROM chat_stream_pending WHERE request_id=?').get(requestId);
          if (!row) return { found: false };
          if (outcome === 'completed' && row.require_cached && usage.cachedTokens === undefined) outcome = 'missing_usage';
          if (outcome === 'interrupted' || outcome === 'missing_usage') {
            db.prepare('UPDATE chat_stream_pending SET state=? WHERE request_id=?').run(outcome, requestId);
            return { found: true, state: outcome };
          }
          let receipt;
          if (outcome === 'completed') {
            const digest = createHash('sha256').update(requestId).digest();
            db.prepare('INSERT INTO measured_requests(digest) VALUES(?)').run(digest);
            const pricing = JSON.parse(row.pricing);
            const counts = [usage.inputTokens, usage.outputTokens, usage.cachedTokens ?? 0, usage.inputTokens + usage.outputTokens];
            const charge = chargeNanos(pricing, usage);
            aggregate(db, row.group_identity ? ['', row.key_id, row.group_identity] : ['', row.key_id], row.admit_day,
              counts, [1, 1, Number(usage.cachedTokens !== undefined), Number(usage.totalTokens !== undefined)], 1, pricing, charge ?? 0);
            if (includeReceipt) receipt = {
              state: charge == null ? 'unpriced' : 'settled', day: row.admit_day, pricing, chargeNanos: charge, tokens: usage,
            };
          }
          db.prepare('DELETE FROM chat_stream_pending WHERE request_id=?').run(requestId);
          return { found: true, state: outcome, ...(receipt ? { receipt } : {}) };
        });
        if (result.state === 'completed') backupOnWrite(db);
        return result;
      });
    },
    createBackup() { return enqueue(db => backups.create(db), { fatal: false }); },
    listBackups() { return enqueue(() => backups.list(), { fatal: false }); },
    openBackup(name) { return enqueue(() => backups.open(name), { fatal: false }); },
    async drain() { await shared.tail; if (shared.failure) throw unavailable(shared.failure); },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = shared.tail.then(() => {
        try { if (database) { database.close(); database = undefined; } } finally {
          closed = true;
          shared.references--;
          if (shared.references === 0 && directories.get(directory) === shared) directories.delete(directory);
        }
      });
      shared.tail = closePromise.catch(() => {});
      return closePromise;
    },
  };
}
