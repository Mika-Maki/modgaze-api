import { constants } from 'node:fs';
import { mkdir, open, unlink, lstat, link, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';

const uid = () => process.geteuid();
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const at = (directory, name) => '/proc/self/fd/' + directory.fd + '/' + name;
const unsafe = path => new Error('Unsafe deployment path (type, owner or links): ' + path);

// Linux deployment tools already rely on /proc and process groups. Walk each
// component through a held directory fd, never through a user-supplied symlink.
// Existing shared ancestors (/tmp, /run, /var/log) are NEVER chmodded.
async function directory(path, { create = false, privateLeaf = false, trusted = false } = {}) {
  const absolute = resolve(path);
  let handle = await open('/', directoryFlags);
  try {
    const parts = absolute.split('/').filter(Boolean);
    if (privateLeaf && parts.length === 0) throw unsafe(path);
    for (let i = 0; i < parts.length; i++) {
      const child = at(handle, parts[i]);
      let made = false;
      let next;
      try { next = await open(child, directoryFlags); }
      catch (error) {
        if (error.code !== 'ENOENT' || !create) throw error;
        try { await mkdir(child, { mode: 0o700 }); made = true; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        next = await open(child, directoryFlags);
      }
      await handle.close();
      handle = next;
      if (trusted || made || (privateLeaf && i === parts.length - 1)) {
        const info = await handle.stat();
        // A sticky shared directory protects our entries (for example /tmp).
        if (trusted && ((info.uid !== uid() && info.uid !== 0) ||
            ((info.mode & 0o022) && !(info.mode & 0o1000)))) throw unsafe(path);
        if (made || (privateLeaf && i === parts.length - 1)) {
          if (!info.isDirectory() || info.uid !== uid()) throw unsafe(path);
          await handle.chmod(0o700);
        }
      }
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

function checkPrivateFile(info, path) {
  if (!info.isFile() || Number(info.uid) !== uid() || Number(info.nlink) !== 1) throw unsafe(path);
}

// Keep the directory and original inode open throughout a read/backup/replace.
// The caller can stage several outputs before publishing any of them.
export async function withPrivateFileTarget(path, action) {
  const parent = await directory(dirname(resolve(path)), { create: true, trusted: true });
  const target = at(parent, basename(path));
  let original;
  let temporary;
  try {
    try { original = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const snapshot = await original?.stat({ bigint: true });
    if (snapshot) checkPrivateFile(snapshot, path);

    async function stage(bytes) {
      if (temporary) throw new Error('Already staged');
      const name = at(parent, '.private-' + randomUUID() + '.tmp');
      const handle = await open(name, 'wx', 0o600);
      temporary = name;
      try {
        await handle.chmod(0o600);
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
      return async function publish() {
        if (original) {
          const current = await lstat(target, { bigint: true });
          if (current.dev !== snapshot.dev || current.ino !== snapshot.ino ||
              current.ctimeNs !== snapshot.ctimeNs || current.nlink !== 1n) throw unsafe(path);
          await rename(temporary, target);
          temporary = undefined;
        } else {
          // A concurrent creator wins without having its file overwritten.
          await link(temporary, target);
          await unlink(temporary);
          temporary = undefined;
        }
        await parent.sync();
      };
    }
    return await action({ original, stage });
  } finally {
    try {
      if (temporary) await unlink(temporary);
    } finally {
      try { await original?.close(); } finally { await parent.close(); }
    }
  }
}

export async function ensurePrivateDirectory(path) {
  const handle = await directory(path, { create: true, privateLeaf: true });
  await handle.close();
}

export async function openPrivateFile(path, { create = false, append = false, exclusive = false } = {}) {
  const parent = await directory(dirname(resolve(path)), { create });
  let handle;
  try {
    let flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    if (create) flags |= constants.O_CREAT;
    if (append) flags |= constants.O_APPEND;
    if (exclusive) flags |= constants.O_EXCL;
    handle = await open(at(parent, basename(path)), flags, 0o600);
    const info = await handle.stat();
    // Refuse hard links too: chmod/write must not affect a different pathname.
    checkPrivateFile(info, path);
    await handle.chmod(0o600);
    return handle;
  } catch (error) { await handle?.close(); throw error; }
  finally { await parent.close(); }
}

export async function readPrivateFile(path) {
  let handle;
  try {
    handle = await openPrivateFile(path);
    return await handle.readFile('utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { await handle?.close(); }
}

export async function writePrivateFile(path, text) {
  const handle = await openPrivateFile(path, { create: true });
  try { await handle.truncate(0); await handle.writeFile(text); }
  finally { await handle.close(); }
}

export async function removePrivateFile(path) {
  let parent;
  let handle;
  try {
    parent = await directory(dirname(resolve(path)));
    const target = at(parent, basename(path));
    handle = await openPrivateFile(path);
    const [held, current] = await Promise.all([handle.stat(), lstat(target)]);
    if (held.dev !== current.dev || held.ino !== current.ino || !current.isFile()) throw unsafe(path);
    await unlink(target);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  finally { await handle?.close(); await parent?.close(); }
}
