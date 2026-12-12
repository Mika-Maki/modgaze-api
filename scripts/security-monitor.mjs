#!/usr/bin/env node
// Read-only local checks for the API/admin origins exposed by a reverse proxy.
// No credentials, login attempts, upstream generation, background tasks or writes.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export async function checkExposure(config, { timeoutMs = 4000 } = {}) {
  const checks = [], alerts = [];
  const addAlert = (id, severity, detail) => alerts.push({ id, severity, detail });
  const port = config.adminPort ?? 8788;
  // Probe a numeric local origin only; configured public origins select Host.
  const localHost = host => host === '::' || host === '::1' ? '::1' : '127.0.0.1';
  const adminHost = localHost(config.adminHost);
  const apiHost = localHost(config.host);
  const probe = (name, host, port, path, headers, expected, expectedLocation) => new Promise(resolveProbe => {
    let done = false, timer;
    const finish = value => {
      if (done) return;
      done = true; clearTimeout(timer);
      checks.push({ name, ...value });
      if (!value.ok) addAlert(name, 'high', value.error ?? `Expected HTTP ${expected}; received ${value.status}`);
      resolveProbe();
    };
    const req = http.request({ hostname: host, port, path, method: 'GET', headers, agent: false }, res => {
      // Bodies can contain future sensitive fields; discard without storing them.
      res.resume();
      finish({ status: res.statusCode, expected,
        ok: res.statusCode === expected && !res.headers['set-cookie'] &&
          (expectedLocation === undefined || res.headers.location === expectedLocation) });
      res.destroy();
    });
    req.on('error', error => finish({ ok: false, error: error.code ?? 'REQUEST_FAILED' }));
    timer = setTimeout(() => req.destroy(Object.assign(new Error('Timeout'), { code: 'TIMEOUT' })), timeoutMs);
    req.end();
  });
  for (const [label, value] of [['api-http',config.host ?? '127.0.0.1'],['admin-http',config.adminHost ?? '127.0.0.1'],['api-tls',config.https?.host],['admin-tls',config.adminHttps?.host]]) {
    if (value === '0.0.0.0' || value === '::') addAlert('wildcard-' + label, 'medium', 'Listener binds all interfaces: ' + value);
  }
  const limits = config.rateLimits?.api ?? {};
  if (!(limits.maxConcurrent > 0) && !(limits.perKeyMaxConcurrent > 0)) {
    addAlert('api-concurrency-unbounded', 'medium', 'Global and per-key API concurrency limits are unlimited; review group limits.');
  }
  if (config.audit?.enabled && config.audit?.fields?.systemPrompt) {
    addAlert('audit-prompt-retention', 'info', 'System prompts are included in local audit logs.');
  }
  // Sequential, low-volume probes. No login request consumes the password budget.
  await probe('api-health', apiHost, config.port ?? 8787, '/healthz', {}, 200);
  await probe('api-anonymous-denied', apiHost, config.port ?? 8787, '/v1/models', {}, 401);
  await probe('admin-anonymous-denied', adminHost, port, '/api/state', {}, 401);
  await probe('admin-host-denied', adminHost, port, '/api/auth/status', { host:'audit.invalid' }, 403);
  await probe('admin-origin-denied', adminHost, port, '/api/auth/status', { origin:'https://audit.invalid' }, 403);
  if (config.adminPublicOrigin) {
    const origin = new URL(config.adminPublicOrigin);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Invalid adminPublicOrigin');
    const headers = { host: origin.host };
    await probe('proxy-http-denied', adminHost, port, '/api/auth/status', { ...headers, 'x-forwarded-proto':'http' }, 403);
    await probe('proxy-missing-scheme-denied', adminHost, port, '/api/auth/status', headers, 403);
    await probe('proxy-https-available', adminHost, port, '/api/auth/status', { ...headers, 'x-forwarded-proto':'https' }, 200);
    await probe('proxy-https-anonymous-denied', adminHost, port, '/api/state', { ...headers, 'x-forwarded-proto':'https' }, 401);
    await probe('proxy-http-document-upgrade', adminHost, port, '/', { ...headers, 'x-forwarded-proto':'http' }, 308, origin.origin + '/');
  }
  return { version:1, checkedAt:new Date().toISOString(), scope:'local-origin-and-simulated-proxy',
    ok:checks.every(check=>check.ok) && !alerts.some(alert=>['high','medium'].includes(alert.severity)), checks, alerts };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === '--config')) {
    console.error('Usage: node scripts/security-monitor.mjs [--config path]'); process.exitCode=2; return;
  }
  try {
    const path = args[1] ? resolve(args[1]) : resolve(root,'config/local.json');
    const config = JSON.parse(await readFile(path,'utf8'));
    const result = await checkExposure(config);
    console.log(JSON.stringify(result,null,2));
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    console.error(JSON.stringify({error:'MONITOR_FAILED',detail:'Check configuration readability, validity, and local listener availability.'}));
    process.exitCode = 2;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
