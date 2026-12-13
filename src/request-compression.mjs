import { promisify } from 'node:util';
import zlib from 'node:zlib';

// Keep the default path available on Node versions without Zstandard support.
const zstdCompress = zlib.zstdCompress && promisify(zlib.zstdCompress);

const defaultLevel = 3;

export function normalizeZstdRequest(value, previous) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'enabled' && key !== 'level')) {
    throw new Error('Invalid zstdRequest: expected enabled and level');
  }
  const { enabled = previous?.enabled, level = previous?.level ?? defaultLevel } = value;
  if (typeof enabled !== 'boolean') throw new Error('Invalid zstdRequest.enabled: expected boolean');
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new Error('Invalid zstdRequest.level: expected an integer from 1 to 22');
  }
  if (enabled && !zstdCompress) throw new Error('zstdRequest requires Node.js with Zstandard support');
  return { enabled, level };
}

function isHttpsOrigin(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value;
}

export function getUpstreamFallbacks({ upstreamFallbacks, zstdRequestFallbacks }) {
  return upstreamFallbacks ?? zstdRequestFallbacks;
}

export function validateUpstreamSettings({ zstdRequestOrigins: origins = [], zstdRequestFallbacks, upstreamFallbacks }) {
  if (!Array.isArray(origins) || !origins.every(isHttpsOrigin)) {
    throw new Error('zstdRequestOrigins must contain exact HTTPS origins');
  }
  if (origins.length && !zstdCompress) throw new Error('zstdRequestOrigins requires Node.js with Zstandard support');
  // Keep the original allowlist requirement for older configurations.
  const legacy = zstdRequestFallbacks !== undefined;
  if (legacy && upstreamFallbacks !== undefined) throw new Error('Invalid combination of upstreamFallbacks and zstdRequestFallbacks');
  const fallbacks = legacy ? zstdRequestFallbacks : upstreamFallbacks;
  if (fallbacks === undefined) return;
  const allowed = legacy ? value => origins.includes(value) : isHttpsOrigin;
  if (!fallbacks || typeof fallbacks !== 'object' || Array.isArray(fallbacks) ||
      Object.entries(fallbacks).some(([source, destination]) =>
        !allowed(source) || !allowed(destination) || Object.hasOwn(fallbacks, destination))) {
    throw new Error('Invalid ' + (legacy ? 'zstdRequestFallbacks' : 'upstreamFallbacks') + ': expected distinct HTTPS origins without chains');
  }
}

const unavailable = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

export function unavailableStatus(status) {
  return unavailable.has(status);
}

export function fallbackURL(target, fallbacks) {
  const origin = fallbacks?.[target.origin];
  if (!origin || target.username || target.password) return null;
  const result = new URL(origin);
  result.pathname = target.pathname;
  result.search = target.search;
  return result;
}

// Admin requests have replayable JSON buffers or no body. Do not retry
// caller cancellation, HTTP redirects, or failures reading an accepted reply.
export async function fetchWithFallback(fetchImpl, target, init, fallbacks) {
  const backup = fallbackURL(target, fallbacks);
  if (!backup) return fetchImpl(target, init);
  try {
    const response = await fetchImpl(target, init);
    if (!unavailableStatus(response.status)) return response;
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (error?.name === 'AbortError' || !(error?.message === 'fetch failed' ||
        /^(?:EAI_AGAIN|ENOTFOUND|ECONN\w+|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_\w+)$/.test(code))) {
      throw error;
    }
  }
  init.signal?.throwIfAborted();
  return fetchImpl(backup, init);
}

// Re-evaluate the selected route on pool retries, even for the same origin.
// A backup for that route reuses the already encoded bytes.
export async function encodeUpstreamBody(body, headers, route, group, legacyOrigins) {
  if (!body?.length) return body;
  const setting = route.zstdRequest ?? group.zstdRequest;
  const enabled = setting?.enabled ?? legacyOrigins?.includes(new URL(route.baseURL).origin);
  if (!enabled) return body;
  const encoded = await zstdCompress(body, {
    // Let Zstd size its workspace for this JSON, especially at high levels.
    pledgedSrcSize: Buffer.byteLength(body),
    params: { [zlib.constants.ZSTD_c_compressionLevel]: setting?.level ?? defaultLevel },
  });
  headers['content-encoding'] = 'zstd';
  return encoded;
}
