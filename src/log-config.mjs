import { canonicalIP } from './admin-client.mjs';

export function normalizeLogConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).some(key => !['requestIp', 'ipSource', 'trustedProxies'].includes(key))) {
    throw new Error('Invalid logging configuration');
  }
  const settings = { requestIp: true, ipSource: 'cloudflare', trustedProxies: ['127.0.0.1', '::1'], ...input };
  if (typeof settings.requestIp !== 'boolean') throw new Error('Invalid logging.requestIp');
  if (!['socket', 'cloudflare', 'x-forwarded-for'].includes(settings.ipSource)) throw new Error('Invalid logging.ipSource');
  if (!Array.isArray(settings.trustedProxies)) throw new Error('Invalid logging.trustedProxies');
  settings.trustedProxies = Array.from(settings.trustedProxies, value => {
    const ip = canonicalIP(value);
    if (!ip) throw new Error('Invalid logging.trustedProxies');
    return ip;
  });
  return settings;
}

// Upgrade the old IP preferences without carrying prompt capture or ring sizes
// into the journal. Config files are only rewritten when the user saves them.
export function logConfigFrom(config) {
  if (config.logging !== undefined) return normalizeLogConfig(config.logging);
  const old = config.audit;
  return normalizeLogConfig({
    ...(old?.fields?.requestIp !== undefined && { requestIp: old.fields.requestIp }),
    ...(old?.ipSource !== undefined && { ipSource: old.ipSource }),
    ...(old?.trustedProxies !== undefined && { trustedProxies: old.trustedProxies }),
  });
}

export function logClient(req, settings) {
  if (!settings.requestIp) return {};
  const socket = canonicalIP(req.socket?.remoteAddress);
  const direct = { requestIp: socket, ipSource: socket ? 'socket' : null };
  if (!socket || settings.ipSource === 'socket' || !settings.trustedProxies.includes(socket)) return direct;
  const name = settings.ipSource === 'cloudflare' ? 'cf-connecting-ip' : 'x-forwarded-for';
  const header = req.headers?.[name];
  if (typeof header !== 'string') return direct;
  const chain = header.split(',').map(value => canonicalIP(value.trim()));
  if (chain.some(ip => !ip) || (settings.ipSource === 'cloudflare' && chain.length !== 1)) return direct;
  const requestIp = chain.findLast(ip => !settings.trustedProxies.includes(ip)) ?? chain[0];
  return { requestIp, ipSource: settings.ipSource };
}
