import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPrivateFileTarget } from '../scripts/private-files.mjs';

for (const exists of [true, false]) {
  test('staged write preserves a concurrently ' + (exists ? 'replaced' : 'created') + ' target', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mr-staged-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const target = join(directory, 'output');
    if (exists) await writeFile(target, 'previous');
    await assert.rejects(withPrivateFileTarget(target, async ({ stage }) => {
      const publish = await stage('stale writer');
      const incoming = join(directory, 'new');
      await writeFile(incoming, 'concurrent writer');
      await rename(incoming, target);
      await publish();
    }));
    assert.equal(await readFile(target, 'utf8'), 'concurrent writer');
    assert.deepEqual(await readdir(directory), ['output']);
  });
}
