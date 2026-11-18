import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('Android namespace entry forwards only supported tunnel settings across env -i', async t => {
  const dir=await mkdtemp(join(tmpdir(),'modgaze-android-entry-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const sub of ['proc','sys','dev','tmp']) await mkdir(join(dir,sub));
  // Copy the actual entry; replace only host paths and privileged commands.
  // No mount, unshare, chroot, service or network operation is performed.
  const marker=join(dir,'entry');
  await writeFile(marker,'#!/bin/sh\nenv\n',{mode:0o700});
  const busy=join(dir,'busybox'); await writeFile(busy,'#!/bin/sh\n[ "$1" = mount ]\n',{mode:0o700});
  const chroot=join(dir,'chroot'); await writeFile(chroot,'#!/bin/sh\nshift; exec "$@"\n',{mode:0o700});
  const source=await readFile(new URL('../scripts/android-service.sh',import.meta.url),'utf8');
  const script=source.replace('BASE=/data/adb/modgaze','BASE='+dir).replace(/^ROOTFS=.*$/m,'ROOTFS='+dir)
    .replace(/^BB=.*$/m,'BB='+busy).replace('exec /system/bin/chroot', 'exec '+chroot)
    .replace('/bin/bash "$PROJECT/scripts/boot-start.sh"','/bin/sh '+marker);
  const path=join(dir,'test.sh'); await writeFile(path,script);
  for(const [overrides,protocol,bypass] of [[{},'auto','off'],[{TUNNEL_PROTOCOL:'quic',TUNNEL_ANDROID_BYPASS:'auto'},'quic','auto']]) {
    const result=spawnSync('/bin/sh',[path,'--namespace'],{encoding:'utf8',env:{...overrides,ANDROID_UNRELATED:'must-not-survive'}});
    assert.equal(result.status,0,result.stderr); const vars=Object.fromEntries(result.stdout.trim().split('\n').map(line=>line.split('=')));
    assert.equal(vars.TUNNEL_PROTOCOL,protocol);assert.equal(vars.TUNNEL_ANDROID_BYPASS,bypass);assert.equal(vars.ANDROID_UNRELATED,undefined);
  }
});
