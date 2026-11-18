import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identity, current } from '../scripts/boot-state.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'modgaze-boot-'));
  await mkdir(join(root, 'run'), { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const mock = (args, { start = '100', boot = 'boot-test', group = 123 } = {}) => async path => {
  if (path.endsWith('boot_id')) return boot;
  if (path.endsWith('/stat')) return '123 (name with ) brackets) ' + ['S','1',group,...Array(16).fill('0'), start].join(' ');
  return args.join('\0');
};
test('service identity requires this deployment, boot, start time and process group', async t => {
  const root = await fixture(t), kind = 'cloudflared';
  const args = ['/bin/sh','-c','while :; do "$@"; sleep 5; done','modgaze-tunnel:' + root,'cloudflared','tunnel','--metrics','127.0.0.1:23456'];
  const path = join(root,'run',kind+'-tunnelup.pid');
  const live = await identity(kind,123,root,mock(args));
  assert.equal(live.metrics,'127.0.0.1:23456');
  await writeFile(path,JSON.stringify(live));
  assert.deepEqual(await current(kind,root,mock(args)),live);
  for (const opts of [{start:'200'},{boot:'different'},{group:200}]) assert.equal(await current(kind,root,mock(args,opts)), null);
  args[3] += '-other'; assert.equal(await current(kind,root,mock(args)),null);
});
test('refuse a live legacy PID, unsafe paths and inspection errors; ignore absent processes', async t => {
  const root = await fixture(t), kind = 'modgaze';
  const path = join(root,'run',kind+'-tunnelup.pid');
  const args = ['node',join(root,'src/server.mjs')];
  await writeFile(path,'123');
  await assert.rejects(current(kind,root,mock(args)),/legacy PID/);
  const failure = code => async () => { throw Object.assign(new Error(code),{code}); };
  assert.equal(await current(kind,root,failure('ENOENT')),null);
  await assert.rejects(current(kind,root,failure('EACCES')),{ code:'EACCES' });
  await rm(path); const target = join(root,'target'); await writeFile(target,'do not change'); await symlink(target,path);
  await assert.rejects(current(kind,root,mock(args)));
});
