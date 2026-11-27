import https from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import { validateTLSConfig } from './listener-config.mjs';

export async function loadTLS(config, configPath) {
  const listener = validateTLSConfig(config);
  if (!listener) return null;
  const { host, port } = listener;
  const keyPath = resolve(dirname(configPath), config.keyFile);
  const certPath = resolve(dirname(configPath), config.certFile);
  const info = await stat(keyPath);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error('TLS private key must have mode 0600');
  const options = { key: await readFile(keyPath), cert: await readFile(certPath), minVersion: 'TLSv1.2' };
  createSecureContext(options); // Fail startup on invalid/mismatched credentials, never fall back silently.
  return { host, port, options };
}

export function createTLSListener(router, tls) {
  const listener = https.createServer(tls.options, (req, res) => router.emit('request', req, res));
  listener.requestTimeout = router.requestTimeout;
  listener.headersTimeout = router.headersTimeout;
  listener.keepAliveTimeout = router.keepAliveTimeout;
  return listener;
}
