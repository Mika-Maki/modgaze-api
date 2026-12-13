import { isIP } from 'node:net';

export function canonicalIP(value) {
  if (typeof value !== 'string' || value.includes('%')) return null;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  const ip = new URL('http://[' + value + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ip);
  if (!mapped) return ip;
  return mapped.slice(1).flatMap(part => {
    const word = parseInt(part, 16);
    return [word >> 8, word & 255];
  }).join('.');
}

export function trustedProxyAddresses(config) {
  if (config === undefined) return new Set();
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some(key => key !== 'header' && key !== 'addresses') ||
      config.header !== 'cf-connecting-ip' || !Array.isArray(config.addresses) ||
      !config.addresses.length || config.addresses.some(ip => !canonicalIP(ip))) {
    throw new Error('Invalid adminTrustedProxy: expected cf-connecting-ip and explicit IP addresses');
  }
  return new Set(config.addresses.map(canonicalIP));
}

export function adminClient(req, publicRequest, trusted) {
  const peer = canonicalIP(req.socket.remoteAddress) ?? 'unknown';
  const ip = publicRequest && trusted.has(peer) && canonicalIP(req.headers['cf-connecting-ip']);
  return ip ? { peer, ip, source: 'cloudflare' } : { peer, ip: peer, source: 'socket' };
}
