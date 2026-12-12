import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, chown, copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mr-preparation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  for (const name of ['private-files.mjs', 'import-preparation.mjs']) {
    await copyFile(new URL('../scripts/' + name, import.meta.url), join(root, 'scripts', name));
  }
  const { writePrivate } = await import(pathToFileURL(join(root, 'scripts/import-preparation.mjs')));
  return { root, writePrivate };
}
const mode = async path => (await stat(path)).mode & 0o7777;

test('preparation CLI reports the backup of the previous default configuration', async t => {
  const { root } = await fixture(t);
  const source = join(root, 'input.md');
  const tick = '`';
  const wrap = s => tick + s + tick;
  const providers = (section, id) => ['### ' + section + ' Providers', '#### ' + id,
    '- baseurl: ' + wrap('https://example.invalid/v1'), '- apikey: ' + wrap('synthetic-import-key'),
    '- 协议: ' + wrap('openai-completions')].join('\n');
  const models = (section, entries) => ['### ' + section + ' Models', tick.repeat(3) + 'json',
    JSON.stringify(entries), tick.repeat(3)].join('\n');
  await writeFile(source, [providers('2.1', 'dsh'), models('2.3', { dsh: { models: [{ id: 'm' }] } }),
    providers('3.1', 'astr'), models('3.4', [{ provider_source_id: 'astr', model: 'm' }])].join('\n'));
  const command = [join(root, 'scripts/import-preparation.mjs'), '--source', source];
  const created = JSON.parse((await run(process.execPath, command)).stdout);
  assert.equal(created.groups, 1);
  assert.equal(created.backup, undefined);
  const output = join(root, 'config/local.json');
  await writeFile(output, '{ "old": true }\n');
  const result = await run(process.execPath, [...command, '--force']);
  const { backup } = JSON.parse(result.stdout);
  assert.equal(await readFile(join(root, 'run/backups', backup), 'utf8'), '{ "old": true }\n');
  assert.equal(JSON.parse(await readFile(output)).groups.length, 1);
  assert.ok(!(result.stdout + result.stderr).includes('synthetic-import-key'));
});

test('preparation preserves an existing sticky directory and creates new directories privately', async t => {
  const { root, writePrivate } = await fixture(t);
  const shared = join(root, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o1777);
  const direct = join(shared, 'output.json');
  assert.equal(await writePrivate(direct, 'first'), null);
  const nested = join(shared, 'new', 'private');
  await writePrivate(join(nested, 'other.json'), 'other', true);
  assert.equal(await mode(shared), 0o1777);
  assert.equal(await mode(direct), 0o600);
  assert.equal(await mode(join(shared, 'new')), 0o700);
  assert.equal(await mode(nested), 0o700);
  await assert.rejects(writePrivate(direct, 'second'), { code: 'output-exists-use-force' });
  assert.equal(await readFile(direct, 'utf8'), 'first');
  await assert.rejects(stat(join(root, 'run')), { code: 'ENOENT' });
});

test('forced preparation preserves exact original bytes and replaces the target inode', async t => {
  const { root, writePrivate } = await fixture(t);
  const output = join(root, 'local.json');
  const bytes = Buffer.from([0xff, 0, 0xfe, 10]);
  await writeFile(output, bytes, { mode: 0o640 });
  const old = await stat(output);
  const backup = await writePrivate(output, 'new content', true);
  assert.match(backup, /^backup-.*-preparation-[a-f0-9-]{36}\.json$/);
  const backupPath = join(root, 'run/backups', backup);
  assert.deepEqual(await readFile(backupPath), bytes);
  assert.equal(await mode(backupPath), 0o600);
  assert.equal(await mode(join(root, 'run/backups')), 0o700);
  assert.notEqual((await stat(output)).ino, old.ino);
  assert.equal(await mode(output), 0o600);
  assert.equal(await readFile(output, 'utf8'), 'new content');
  const next = await writePrivate(output, 'third', true);
  assert.notEqual(backup, next);
  assert.equal(await readFile(join(root, 'run/backups', next), 'utf8'), 'new content');
});

test('failed preparation backup preserves the configuration and cleans staged files', async t => {
  const { root, writePrivate } = await fixture(t);
  const output = join(root, 'local.json');
  await writeFile(output, 'old');
  const old = await stat(output);
  await mkdir(join(root, 'run'));
  await writeFile(join(root, 'run/backups'), 'busy');
  await assert.rejects(writePrivate(output, 'new', true));
  assert.equal((await stat(output)).ino, old.ino);
  assert.equal(await readFile(output, 'utf8'), 'old');
  assert.deepEqual((await readdir(root)).sort(), ['local.json', 'run', 'scripts']);
});

for (const kind of ['symlink', 'hardlink', 'foreign']) {
  test('preparation rejects ' + kind + ' output before backup', async t => {
    if (kind === 'foreign' && process.geteuid() !== 0) return t.skip('requires foreign ownership');
    const { root, writePrivate } = await fixture(t);
    const output = join(root, 'output.json');
    const other = kind === 'foreign' ? output : join(root, 'other');
    await writeFile(other, 'sentinel');
    await chmod(other, 0o644);
    if (kind === 'symlink') await symlink(other, output);
    if (kind === 'hardlink') await link(other, output);
    if (kind === 'foreign') await chown(other, 65534, 65534);
    await assert.rejects(writePrivate(output, 'new', true));
    assert.equal(await mode(other), 0o644);
    assert.equal(await readFile(other, 'utf8'), 'sentinel');
    await assert.rejects(stat(join(root, 'run')), { code: 'ENOENT' });
  });
}
