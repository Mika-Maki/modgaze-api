import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import { logText } from './request-trace.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRawConfig, validateStartupConfig } from './config.mjs';
import { createRouter } from './router.mjs';
import { openLogStore } from './log-store.mjs';
import { resolvedCredentials, secretRedactor } from './secrets.mjs';
import { createMetrics } from './metrics.mjs';
import { createAdmin } from './admin.mjs';
import { createTLSListener } from './tls.mjs';
import { ConfigStore } from './admin-store.mjs';
import { createMRExpiryCleaner } from './key-expiry-cleaner.mjs';
import { createTokenUsageStore } from './token-usage.mjs';
import { openResponseLedger } from './response-ledger.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runDir = resolve(root, 'run');
const args = process.argv.slice(2);
let configPath = process.env.MODGAZE_CONFIG ?? process.env.MODELROUTER_CONFIG ?? 'config/local.json';
let check = false;
const adminEnv = process.env.MODGAZE_ADMIN ?? process.env.MODELROUTER_ADMIN;
let adminEnabled = adminEnv !== '0';
let adminPortArg;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--check') check = true;
  else if (args[i] === '--config' && args[i + 1]) configPath = args[++i];
  else if (args[i] === '--admin-port' && args[i + 1]) adminPortArg = Number(args[++i]);
  else if (args[i] === '--no-admin') adminEnabled = false;
  else {
    console.error('Usage: node src/server.mjs [--config path] [--check] [--admin-port 8788] [--no-admin]');
    process.exit(2);
  }
}

try {
  const path = resolve(configPath);
  const raw = await readRawConfig(path);
  // Preserve command-line/environment precedence during later admin saves.
  // An absent override must keep following the candidate configuration.
  const adminPortEnv = process.env.MODGAZE_ADMIN_PORT ?? process.env.MODELROUTER_ADMIN_PORT;
  const startupOptions = { adminEnabled, adminPort: adminPortArg ?? (adminPortEnv ? Number(adminPortEnv) : undefined) };
  const { resolved, compiled, adminPort, adminHost, tls, adminTLS } = await validateStartupConfig(raw, path, startupOptions);
  if (!zlib.zstdCompressSync || !zlib.zstdDecompressSync) {
    throw Object.assign(new Error('Zstandard unavailable'), { code: 'LOG_STARTUP' });
  }
  if (check) {
    console.log(JSON.stringify({ valid: true, groups: compiled.groups.length, models: compiled.groups.reduce((n, g) => n + g.models.length, 0), adminPort: adminEnabled ? adminPort : null, httpsPort: tls?.port ?? null, adminHttpsPort: adminTLS?.port ?? null }));
  } else {
    const metrics = createMetrics();
    let redact = secretRedactor(resolvedCredentials(resolved));
    const logStore = await openLogStore({ directory: resolve(runDir, 'logs'), legacy: { runDir, redact } })
      .catch(() => { throw Object.assign(new Error('Log startup failed'), { code: 'LOG_STARTUP' }); });
    const responseScope = await openResponseLedger({ directory: resolve(runDir, 'response-scope') });
    const tokenUsageStore = createTokenUsageStore({ directory: resolve(runDir, 'token-usage') });
    const server = createRouter(resolved, { logStore, responseScope, tokenUsageStore, onRequest: metrics.record });
    const secureServer = tls ? createTLSListener(server, tls) : null;
    async function reload(next) {
      const result = server.reload(next);
      redact = secretRedactor(resolvedCredentials(next));
      if (secureServer) { secureServer.requestTimeout = server.requestTimeout; secureServer.headersTimeout = server.headersTimeout; }
      return { groups: result.groups, models: result.models };
    }

    const store = new ConfigStore({ configPath: path, backupDir: resolve(runDir, 'backups'), reload });
    store.startupOptions = startupOptions;
    const expiryCleaner = createMRExpiryCleaner(store, {
      onRemoved(removed) {
        for (const { group, keyId } of removed) logStore.record({
          kind: 'admin', requestId: randomUUID(), time: Date.now(), action: 'key.expire', ok: true,
          target: logText(group + '/virtual/' + keyId, redact),
        });
      },
      onError: () => console.error(JSON.stringify({ event: 'mr_expiry_cleanup_error' })),
    });
    await expiryCleaner.run().catch(() => console.error(JSON.stringify({ event: 'mr_expiry_cleanup_error' })));
    let admin = null;
    let secureAdmin = null;
    let stopping = false;
    let finishingShutdown = false;
    let shutdownTimer;
    async function finishShutdown() {
      if (finishingShutdown) return;
      finishingShutdown = true;
      clearTimeout(shutdownTimer);
      try {
        // A log failure must not skip draining ownership and usage data.
        const closed = await Promise.allSettled([
          logStore.close(), responseScope.close(), tokenUsageStore.close(),
        ]);
        if (closed.some(result => result.status === 'rejected')) throw new Error('Storage close failed');
        process.exit(0);
      }
      catch { console.error(JSON.stringify({ event: 'storage_shutdown_error' })); process.exit(1); }
    }
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      const listeners = [server, secureServer, admin, secureAdmin].filter(Boolean);
      Promise.all([expiryCleaner.close(), ...listeners.map(s => new Promise(resolveClose => s.close(resolveClose)))]).then(finishShutdown);
      for (const listener of listeners) listener.closeIdleConnections();
      shutdownTimer = setTimeout(async () => {
        for (const listener of listeners) listener.closeAllConnections();
        // close events submit any partial usage before the ledger is drained.
        await new Promise(resolveTurn => setImmediate(resolveTurn));
        await finishShutdown();
      }, 10000);
      shutdownTimer.unref();
    };

    server.on('error', error => { console.error(JSON.stringify({ event: 'listen_error', code: error.code ?? 'UNKNOWN', host: compiled.host, port: compiled.port })); process.exitCode = 1; });
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(compiled.port, compiled.host, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
    console.log(JSON.stringify({ event: 'listening', host: compiled.host, port: server.address().port, groups: compiled.groups.length }));

    if (secureServer) {
      try {
        await new Promise((resolveListen, rejectListen) => {
          secureServer.once('error', rejectListen);
          secureServer.listen(tls.port, tls.host, () => { secureServer.off('error', rejectListen); resolveListen(); });
        });
        secureServer.on('error', error => console.error(JSON.stringify({ event: 'https_error', code: error.code ?? 'UNKNOWN' })));
        console.log(JSON.stringify({ event: 'https_listening', host: tls.host, port: secureServer.address().port }));
      } catch {
        server.closeAllConnections(); server.close();
        secureServer.closeAllConnections(); secureServer.close();
        throw new Error('HTTPS startup failed');
      }
    }

    if (adminEnabled) {
      if (adminPort === compiled.port) {
        console.error(JSON.stringify({ event: 'admin_error', code: 'PORT_CONFLICT', message: 'Admin port equals router port' }));
      } else {
        try {
          admin = await createAdmin({
            configPath: path,
            store,
            runDir,
            projectRoot: root,
            adminPort,
            tlsAllowedHosts: raw.adminHttps?.allowedHosts ?? [],
            allowedHosts: raw.adminAllowedHosts ?? [],
            publicOrigin: raw.adminPublicOrigin,
            trustedProxy: raw.adminTrustedProxy,
            logStore, logRedactor: redact,
            routerPort: () => server.address()?.port ?? compiled.port,
            reload,
            metrics,
            tokenUsageStore,
          });
          await new Promise((resolveListen, rejectListen) => {
            admin.once('error', rejectListen);
            admin.listen(adminPort, adminHost, () => {
              admin.off('error', rejectListen);
              resolveListen();
            });
          });
          console.log(JSON.stringify({ event: 'admin_listening', host: adminHost, port: admin.address().port }));
          if (adminTLS) {
            secureAdmin = createTLSListener(admin, adminTLS);
            await new Promise((resolveListen, rejectListen) => {
              secureAdmin.once('error', rejectListen);
              secureAdmin.listen(adminTLS.port, adminTLS.host, () => { secureAdmin.off('error', rejectListen); resolveListen(); });
            });
            secureAdmin.on('error', error => console.error(JSON.stringify({ event: 'admin_https_error', code: error.code ?? 'UNKNOWN' })));
            console.log(JSON.stringify({ event: 'admin_https_listening', host: adminTLS.host, port: secureAdmin.address().port }));
          }
        } catch (error) {
          console.error(JSON.stringify({ event: 'admin_error', code: error.code ?? 'UNKNOWN' }));
          try { admin?.closeAllConnections(); admin?.close(); } catch {}
          try { secureAdmin?.closeAllConnections(); secureAdmin?.close(); } catch {}
          admin = null; secureAdmin = null;
          if (adminTLS) {
            server.closeAllConnections(); server.close();
            secureServer?.closeAllConnections(); secureServer?.close();
            throw new Error('Admin HTTPS startup failed');
          }
        }
      }
    }

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
} catch (error) {
  // JSON parser messages can include secret source snippets; never print them.
  const code = typeof error?.code === 'string' ? error.code : null;
  const port = Number.isSafeInteger(error?.port) ? error.port : null;
  const message = error instanceof SyntaxError ? 'Invalid configuration JSON'
    : code === 'LOG_STARTUP' ? 'Cannot open local log store. Check run/logs permissions, disk space and Node.js Zstandard support'
    : code === 'ENOENT' ? 'Config missing; run npm run import first'
      : code === 'EADDRINUSE' ? 'Port already in use; another instance may be running (npm run service:status, stop it with npm run service:stop)'
        : code === 'EACCES' ? 'Permission denied listening on the configured port'
          : code === 'EADDRNOTAVAIL' ? 'Configured host is not available on this machine'
            : 'Invalid or unreadable configuration; check schema and secret references';
  const record = { event: 'startup_error', message };
  if (code) record.code = code;
  if (port !== null) record.port = port;
  console.error(JSON.stringify(record));
  process.exitCode = 1;
}
