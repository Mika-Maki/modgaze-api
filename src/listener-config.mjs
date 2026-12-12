import { trustedProxyAddresses } from './admin-client.mjs';

// Listener validation is shared by startup and management preflight. It does
// not bind sockets: occupied ports and DNS availability remain runtime checks.
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateListenHost(host, label) {
  if (typeof host !== "string" || !host || host.length > 255 || /[\s\0/\\]/.test(host)) throw new Error("Invalid " + label + " host");
  return host;
}

export function validateAllowedHosts(value, label = "admin allowedHosts") {
  if (!Array.isArray(value) || value.some(host => typeof host !== "string" || !host || /[^a-z0-9.:[\]-]/i.test(host))) throw new Error("Invalid " + label);
}

export function validatePublicOrigin(value) {
  if (value === undefined) return null;
  try {
    const url = new URL(value);
    if (typeof value !== "string" || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (value !== url.origin && value !== url.origin + "/")) throw new Error();
    return url;
  } catch { throw new Error("Invalid adminPublicOrigin: expected an HTTPS origin"); }
}

export function validateTLSConfig(config) {
  if (config === undefined || config === false || config?.enabled === false) return null;
  if (!isObject(config)) throw new Error("Invalid HTTPS configuration");
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") throw new Error("Invalid HTTPS enabled flag");
  const host = validateListenHost(config.host ?? "127.0.0.1", "HTTPS listener");
  const port = config.port ?? 8443;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid HTTPS listener");
  if (typeof config.keyFile !== "string" || !config.keyFile || config.keyFile.includes("\0") || typeof config.certFile !== "string" || !config.certFile || config.certFile.includes("\0")) throw new Error("HTTPS requires keyFile and certFile");
  return { host, port };
}

export function validateListenerConfig(raw, { adminEnabled = true, adminPort: overridePort } = {}) {
  validateListenHost(raw.host ?? "127.0.0.1", "router");
  const adminHost = validateListenHost(raw.adminHost ?? "127.0.0.1", "admin");
  const tls = validateTLSConfig(raw.https);
  let adminPort = null, adminTLS = null;
  if (adminEnabled) {
    adminPort = overridePort ?? raw.adminPort ?? 8788;
    if (!Number.isSafeInteger(adminPort) || adminPort < 1 || adminPort > 65535) throw new Error("Invalid admin port");
    validateAllowedHosts(raw.adminAllowedHosts ?? []);
    validateAllowedHosts(raw.adminHttps?.allowedHosts ?? [], "TLS allowedHosts");
    validatePublicOrigin(raw.adminPublicOrigin);
    trustedProxyAddresses(raw.adminTrustedProxy);
    adminTLS = validateTLSConfig(raw.adminHttps);
  }
  const ports = [raw.port ?? 8787, adminPort, tls?.port, adminTLS?.port].filter(port => port != null && port !== 0);
  if (new Set(ports).size !== ports.length) throw new Error("Invalid listener port conflict");
  return { adminHost, adminPort, tls, adminTLS };
}
