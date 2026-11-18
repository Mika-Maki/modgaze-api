import { readFile, readdir, readlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readPrivateFile, removePrivateFile } from './private-files.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bootFile = '/proc/sys/kernel/random/boot_id';
const gone = e => ['ENOENT', 'ESRCH'].includes(e.code);
const loop = 'while :; do "$@"; sleep 5; done';
const kinds = ['modgaze', 'cloudflared'];
function pathFor(root, kind) {
  if (!kinds.includes(kind)) throw new Error('Unknown service kind');
  return resolve(root, 'run', kind + '-tunnelup.pid');
}
function parseStat(pid, text) {
  const fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
  if (Number(text.split(' ')[0]) !== pid || !/^\d+$/.test(fields[19]) || ['Z','X'].includes(fields[0])) return null;
  return { parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
}
async function statOf(pid, read = readFile) {
  try { return parseStat(pid, await read('/proc/' + pid + '/stat','utf8')); }
  catch (e) { if (gone(e)) return null; throw e; }
}
function commandMatches(kind, args, root) {
  if (kind === 'modgaze') return basename(args[0]) === 'node' && args[1] === resolve(root, 'src/server.mjs');
  return args[0] === '/bin/sh' && args[1] === '-c' && args[2] === loop && args[3] === 'modgaze-tunnel:' + root && args[4] === 'cloudflared' && args[5] === 'tunnel';
}
export async function identity(kind, pid, root, read = readFile) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const stat = await statOf(pid, read);
    if (stat?.group !== pid) return null;
    const args = (await read('/proc/' + pid + '/cmdline', 'utf8')).split('\0');
    if (!commandMatches(kind, args, root)) return null;
    const boot = (await read(bootFile, 'utf8')).trim();
    if (!boot) throw new Error('Missing boot ID');
    const record = { kind, root, pid, start: stat.start, boot };
    if (kind === 'cloudflared') {
      const address = args[args.indexOf('--metrics') + 1];
      if (!/^127\.0\.0\.1:([1-9][0-9]{0,4})$/.test(address) || Number(address.split(':')[1]) > 65535) throw new Error('Unexpected connector metrics address');
      record.metrics = address;
    }
    return record;
  } catch (e) { if (gone(e)) return null; throw e; }
}
export async function current(kind, root = projectRoot, read = readFile) {
  const path = pathFor(root, kind);
  const text = await readPrivateFile(path);
  if (text === null) return null;
  let saved;
  try { saved = JSON.parse(text); } catch { throw new Error('Invalid service record: ' + path); }
  if (Number.isSafeInteger(saved) && saved > 1) {
    if (await statOf(saved, read)) throw new Error('Unverified legacy PID; inspect and stop the old instance manually: ' + path);
    return null;
  }
  if (!saved || !Number.isSafeInteger(saved.pid) || saved.pid <= 1 || !saved.boot || !saved.start) throw new Error('Invalid service identity: ' + path);
  const live = await identity(kind, saved.pid, root, read);
  return live && Object.keys(live).every(k => saved[k] === live[k]) ? live : null;
}
async function children(pid) {
  try {
    const raw = await readFile('/proc/' + pid + '/task/' + pid + '/children', 'utf8');
    return raw.trim().split(/\s+/).map(Number).filter(n => n > 1);
  } catch (e) { if (!gone(e)) throw e; }
  // Android kernels can omit CONFIG_PROC_CHILDREN. Filter by parent and group
  // before opening any file descriptors. Inaccessible foreign PIDs do not count.
  const result = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = await statOf(Number(name));
      if (st?.parent === pid && st.group === pid) result.push(Number(name));
    } catch (e) { if (!['EPERM','EACCES'].includes(e.code)) throw e; }
  }
  return result;
}
// Bind readiness to the socket inode, not just to a process name or port.
async function metricsOwner(record) {
  const {pid, metrics} = record;
  const addr = '0100007F:' + Number(metrics.split(':')[1]).toString(16).toUpperCase().padStart(4,'0');
  const rows = (await readFile('/proc/' + pid + '/net/tcp','utf8')).trim().split('\n').slice(1).map(s => s.trim().split(/\s+/));
  const sockets = rows.filter(r => r[1] === addr && r[3] === '0A');
  if (sockets.length !== 1) return false;
  for (const child of await children(pid)) {
    if ((await statOf(child))?.group !== pid) continue;
    const dir = '/proc/' + child + '/fd';
    try {
      for (const fd of await readdir(dir)) {
        try { if (await readlink(dir + '/' + fd) === 'socket:[' + sockets[0][9] + ']') return sockets[0][9]; }
        catch (e) { if (!gone(e)) throw e; }
      }
    } catch (e) { if (!gone(e)) throw e; }
  }
  return false;
}
async function stop(kind) {
  const path = pathFor(projectRoot,kind), live = await current(kind);
  if (live) {
    // Capture direct children too: the supervisor may exit before cloudflared.
    let ids; try { ids = await children(live.pid); } catch(e) { if (!gone(e)) throw e; ids=[]; }
    const tracked = [[live.pid,live.start]];
    for (const id of ids) { const st = await statOf(id); if (st?.group === live.pid) tracked.push([id,st.start]); }
    const verified = await current(kind);
    if (verified && verified.pid === live.pid && verified.start === live.start) {
      try { process.kill(-live.pid,'SIGTERM'); } catch(e) { if (!gone(e)) throw e; }
    }
    const end = Date.now() + 35000;
    while ((await Promise.all(tracked.map(async ([pid,start]) => (await statOf(pid))?.start === start))).some(Boolean)) {
      if (Date.now() >= end) throw new Error(kind + ': shutdown timed out');
      await delay(100);
    }
  }
  await removePrivateFile(path);
  console.log(kind + (live ? ': stopped' : ': not running (no signal sent)'));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action,kind] = process.argv.slice(2);
    if (action === 'stop') await stop(kind);
    else if (action === 'pid' || action === 'metrics') {
      const live = await current(kind);
      if (!live) process.exitCode = 3; // a stale/missing record is not an inspection error
      else if (action === 'pid') process.stdout.write(String(live.pid));
      else { const inode = await metricsOwner(live); if (inode) process.stdout.write(live.metrics + ' ' + inode); else process.exitCode = 3; }
    } else throw new Error('Expected stop, pid or metrics');
  } catch(e) { console.error(e.message); process.exitCode=1; }
}
