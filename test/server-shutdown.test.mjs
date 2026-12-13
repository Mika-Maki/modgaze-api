import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const failSync of ['', 'logs']) {
  test(`shutdown drains shared logs and both ledgers with ${failSync || 'successful'} log sync`, { timeout: 15000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'modgaze-shutdown-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const name of ['src', 'scripts', 'package.json']) {
      await cp(new URL('../' + name, import.meta.url), join(dir, name), { recursive: true });
    }
    // Instrument native resources in the isolated child; run the real entrypoint
    // and real stores without modifying their source or production state.
    await writeFile(join(dir, 'instrument.mjs'), `
import { open, readlink } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const nativeClose = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function (...args) {
  const file = this.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
  const result = nativeClose.apply(this, args);
  appendFileSync('closed.txt', basename(file) + '\\n');
  return result;
};
if (process.env.FAIL_LOG_SYNC) {
  const probe = await open('probe', 'w');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const nativeSync = prototype.sync;
  prototype.sync = async function (...args) {
    const path = await readlink('/proc/self/fd/' + this.fd);
    if (path.includes('/' + process.env.FAIL_LOG_SYNC + '/')) {
      throw Object.assign(new Error('fixture sync failure'), { code: 'ENOSPC' });
    }
    return nativeSync.apply(this, args);
  };
}
`);
    const upstream = createServer(async (req, res) => {
      for await (const chunk of req) { /* drain request */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-shutdown', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const reservedPort = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    await writeFile(join(dir, 'local.json'), JSON.stringify({ host: '127.0.0.1', port: 0,
      adminHost: '127.0.0.1', adminPort: reservedPort, accessLog: true,
      audit: { enabled: true, fields: { systemPrompt: true } },
      groups: [{ id: 'test', virtualApiKeys: ['fixture-key'], upstreamApiKey: 'fixture-upstream',
        routes: { chat: { baseURL: 'http://127.0.0.1:' + upstream.address().port + '/v1' } }, models: [{ id: 'test' }] }],
    }), { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', './instrument.mjs', 'src/server.mjs', '--config', 'local.json'], {
      cwd: dir, env: { PATH: process.env.PATH, FAIL_LOG_SYNC: failSync }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let stdout = '', stderr = '', apiPort, adminPort;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    const startupTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      for await (const line of lines) {
        const event = JSON.parse(line);
        if (event.event === 'listening') apiPort = event.port;
        if (event.event === 'admin_listening') { adminPort = event.port; break; }
      }
    } finally { clearTimeout(startupTimer); lines.close(); }
    assert.ok(apiPort && adminPort, stderr);
    const response = await fetch('http://127.0.0.1:' + apiPort + '/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer fixture-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', messages: [{ role: 'system', content: 'synthetic-audit-body' }, { role: 'user', content: 'test' }] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200, await response.text());
    const denied = await fetch('http://127.0.0.1:' + adminPort + '/api/state', { signal: AbortSignal.timeout(3000) });
    assert.equal(denied.status, 409, 'fixture admin password has not been configured');
    await denied.text();
    child.kill('SIGTERM');
    const [status, signal] = await exited;
    assert.equal(signal, null, stderr);
    assert.equal(status, failSync ? 1 : 0, stderr);
    const closed = (await readFile(join(dir, 'closed.txt'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    })).trim().split('\n');
    assert.ok(closed.includes('response-scope.sqlite'), 'response ownership ledger must close');
    assert.ok(closed.includes('usage.sqlite'), 'token usage ledger must close');
    assert.ok(closed.includes('logs.sqlite'), 'the shared log database must close');
    assert.doesNotMatch(stdout + stderr, /synthetic-audit-body|"event":"(?:request|audit)"/);
    const files = await readdir(join(dir, 'run'));
    assert.ok(!files.includes('request-audit') && !files.includes('admin-security'));
    const db = new DatabaseSync(join(dir, 'run/logs/logs.sqlite'), { readOnly: true });
    const entries = db.prepare('SELECT payload FROM logs ORDER BY seq').all()
      .map(row => JSON.parse(Buffer.from(row.payload).toString()));
    db.close();
    assert.doesNotMatch(JSON.stringify(entries), /synthetic-audit-body|fixture-key|fixture-upstream/);
    const call = entries.find(entry => entry.kind === 'request');
    assert.equal(call.requestId, response.headers.get('x-amerge-request-id'));
    assert.equal(call.billing.state, 'unpriced');
    assert.equal(call.billing.tokens.totalTokens, 2);
    assert.ok(entries.some(entry => entry.kind === 'security' && entry.status === 409));
    if (failSync) assert.match(stderr, /storage_shutdown_error/);
  });
}
