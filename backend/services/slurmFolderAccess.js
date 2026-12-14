// The user's account and one job folder, with POSIX ACLs. The folder belongs
// to the backend's account, which therefore may set them.
//
// The user may already be able to write in the folder (a second submission),
// and could swap an entry for a link while we work. So nothing is changed by
// name: each entry is opened without following a link, checked on the open
// handle (really inside the folder, ours, not a hard link to something else),
// and setfacl is given that handle.
//
// A project member works in the project OWNER's workspace. There `root` is the
// member's own folder for the project: everything above it only lets them
// through, and what lies beside their path is closed to their account, so
// nothing readable by others on the server is opened up to them by the passage.
const { execFile } = require('child_process');
const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const config = require('../config/slurmConfig');
const { RunAsRefused } = require('./slurmRunAs');

const MAX_ENTRIES = 20000;
const BATCH = 50; // open handles at a time
const OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const PERMS = { write: 'rwX', read: 'r-X', none: '---' };

const run = (bin, args) => new Promise((resolve, reject) => {
  execFile(bin, args, { maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
    (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout))));
});
const setfacl = (spec, targets) => run(config.setfaclBin, ['-m', spec, '--', ...targets]);
const target = handle => `/proc/${process.pid}/fd/${handle.fd}`;

// The entries `uid` already has on the targets: [read, write, execute] each, or
// null where it has none.
async function userEntries(targets, uid) {
  const out = await run(config.getfaclBin, ['-n', '-p', '--', ...targets]);
  const found = new Map();
  for (const block of out.split(/\n\s*\n/)) {
    const name = /^# file: (.*)$/m.exec(block);
    const entry = new RegExp(`^user:${uid}:([r-])([w-])([x-])`, 'm').exec(block);
    if (name) found.set(name[1], entry ? [entry[1], entry[2], entry[3]] : null);
  }
  return targets.map(t => found.get(t) || null);
}

// Passage through a folder above the job folder: adds execute and never takes
// away what the user already has there (a project member's own rights).
async function letThrough(handle, uid) {
  const [had] = await userEntries([target(handle)], uid);
  const [r, w] = had || ['-', '-'];
  await setfacl(`u:${uid}:${r}${w}x`, [target(handle)]);
}

// Opens `p`; returns the handle only if it is what we may change, else null.
async function openOwn(p, root, self) {
  let handle;
  try {
    handle = await fs.open(p, OPEN);
  } catch (err) {
    // a link, gone, or not readable by us (then the user's own work): leave it
    if (['ELOOP', 'ENOENT', 'EACCES', 'EPERM', 'ENXIO', 'ENOTDIR'].includes(err.code)) return null;
    throw err;
  }
  const info = await handle.stat();
  const where = await fs.readlink(`/proc/self/fd/${handle.fd}`);
  const inside = where === root || where.startsWith(root + path.sep);
  const plain = info.isDirectory() || (info.isFile() && info.nlink === 1);
  if (inside && plain && info.uid === self) return { handle, directory: info.isDirectory() };
  await handle.close();
  return null;
}

// The real path of `folder`, if it is there and reached through no link below
// the workspace; else null.
async function unlinked(workspace, folder) {
  try {
    const top = await fs.realpath(workspace);
    const real = await fs.realpath(folder);
    return real === path.join(top, path.relative(workspace, folder)) && real.startsWith(top + path.sep) ? real : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Sets `level` for `uid` on a folder and everything the backend owns in it
// (not what is under `skip`). New entries get the same from the folders'
// default ACL, and stay usable by the backend.
async function setTree(root, uid, level, { limit = Infinity, skip = [] } = {}) {
  const self = process.getuid();
  const perms = PERMS[level];
  const specs = { dirs: `u:${uid}:${perms},d:u:${uid}:${perms},d:u:${self}:rwX`, files: `u:${uid}:${perms}` };
  const held = { dirs: [], files: [] };
  const flush = async (kind, atLeast) => {
    if (held[kind].length === 0 || held[kind].length < atLeast) return;
    const batch = held[kind].splice(0);
    try {
      await setfacl(specs[kind], batch.map(target));
    } finally {
      await Promise.all(batch.map(h => h.close()));
    }
  };
  let count = 0;
  try {
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift();
      if (skip.includes(current)) continue;
      const found = await openOwn(current, root, self);
      if (current === root && (!found || !found.directory)) {
        if (found) await found.handle.close();
        throw new Error(`${root} does not belong to the MFF backend account`);
      }
      if (!found) continue;
      if (++count > limit) {
        await found.handle.close();
        throw new Error(`the job's folders hold more than ${limit} files and folders`);
      }
      if (found.directory) {
        held.dirs.push(found.handle);
        // list it through the handle, not by its name
        for (const name of await fs.readdir(target(found.handle))) queue.push(path.join(current, name));
      } else {
        held.files.push(found.handle);
      }
      // taking access away starts at the top, at once: that alone shuts the rest
      await flush('dirs', current === root && level === 'none' ? 1 : BATCH);
      await flush('files', BATCH);
    }
    await flush('dirs', 1);
    await flush('files', 1);
  } finally {
    await Promise.all([...held.dirs, ...held.files].map(h => h.close().catch(() => {})));
  }
}

// Closes to `uid` whatever in `folder` it has no entry on yet, so that passing
// through the folder shows it nothing else, whatever the modes there are now.
async function closeBeside(folder, top, next, uid, self) {
  const names = (await fs.readdir(folder)).filter(n => n !== next);
  for (let i = 0; i < names.length; i += BATCH) {
    const open = [];
    try {
      for (const name of names.slice(i, i + BATCH)) {
        const p = path.join(folder, name);
        const info = await fs.lstat(p).catch(err => { if (err.code === 'ENOENT') return null; throw err; });
        if (!info || info.isSymbolicLink()) continue;
        const found = await openOwn(p, top, self);
        if (found) {
          open.push(found);
        } else if (info.uid !== uid && (info.mode & 0o077)) {
          throw new Error(`${p} is readable by others and does not belong to the MFF backend account, so it cannot be closed`);
        }
      }
      if (open.length === 0) continue;
      const had = await userEntries(open.map(o => target(o.handle)), uid);
      const bare = open.filter((o, n) => !had[n]);
      const dirs = bare.filter(o => o.directory).map(o => target(o.handle));
      const files = bare.filter(o => !o.directory).map(o => target(o.handle));
      if (dirs.length) await setfacl(`u:${uid}:---,d:u:${uid}:---,d:u:${self}:rwX`, dirs);
      if (files.length) await setfacl(`u:${uid}:---`, files);
    } finally {
      await Promise.all(open.map(o => o.handle.close().catch(() => {})));
    }
  }
}

// The folders from the workspace down to the parent of `real`.
function above(top, real) {
  const parts = path.relative(top, real).split(path.sep);
  return parts.map((next, i) => ({ folder: path.join(top, ...parts.slice(0, i)), next }));
}

// Lets `uid` through to `real`. With `close`, what lies beside the path is shut
// to it first, and so is anything made there later.
async function openPassage(top, real, uid, { close = false } = {}) {
  const self = process.getuid();
  for (const { folder, next } of above(top, real)) {
    const found = await openOwn(folder, top, self);
    if (!found) continue;
    try {
      if (close) {
        await closeBeside(folder, top, next, uid, self);
        await setfacl(`d:u:${uid}:---,d:u:${self}:rwX`, [target(found.handle)]);
      }
      await letThrough(found.handle, uid);
    } finally {
      await found.handle.close();
    }
  }
}

// Gives `uid` read and write on each folder (the job folder, and any other the
// job writes to) and passage through the folders between the workspace and it.
// With `root` (a project member in the owner's workspace) it also gives read
// on the rest of the member's own folder, leaving what is in `writable` as it is.
async function grant({ workspace, dir, also = [], uid, root = null, writable = [] }) {
  if (uid === process.getuid()) return;
  try {
    const top = await fs.realpath(workspace);
    const folders = [];
    for (const folder of [dir, ...also]) folders.push(await fs.realpath(folder));
    if (root) {
      const own = await fs.realpath(root);
      await openPassage(top, own, uid, { close: true });
      if (!folders.includes(own)) {
        const keep = [...folders];
        for (const folder of writable) {
          const real = await unlinked(workspace, folder);
          if (real) keep.push(real);
        }
        await setTree(own, uid, 'read', { skip: keep });
      }
    }
    for (const real of folders) {
      await openPassage(top, real, uid);
      await setTree(real, uid, 'write', { limit: MAX_ENTRIES });
    }
  } catch (err) {
    console.error(`[slurm] could not give uid ${uid} access to ${JSON.stringify(dir)}: ${err.message}`);
    throw new RunAsRefused('workdir_permissions',
      'Your server account could not be given access to the job folder (the server\'s file system must support POSIX ACLs). Ask an administrator.', 503);
  }
}

// Sets what a project member may do with what they were given in one workspace.
// root: their folder for the project; folders: the job folders in it;
// level 'write', 'read' or 'none'. stillUsed: their folders for other projects
// in this workspace, whose passage must stay open.
async function change({ workspace, root, folders = [], uid, level, stillUsed = [] }) {
  if (uid === process.getuid()) return;
  let top;
  try {
    top = await fs.realpath(workspace);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const own = await unlinked(workspace, root);
  if (!own) return; // gone: nothing of it is left to reach
  const jobs = [];
  for (const folder of folders) {
    const real = await unlinked(workspace, folder);
    if (real) jobs.push(real);
  }
  if (level === 'none') {
    await setTree(own, uid, 'none');
    const self = process.getuid();
    for (const { folder } of above(top, own)) {
      const needed = stillUsed.some(other => path.join(top, path.relative(workspace, other)).startsWith(folder + path.sep));
      if (needed) continue;
      const found = await openOwn(folder, top, self);
      if (!found) continue;
      try {
        await setfacl(`u:${uid}:---`, [target(found.handle)]);
      } finally {
        await found.handle.close();
      }
    }
    return;
  }
  await openPassage(top, own, uid, { close: true });
  if (level === 'read') return setTree(own, uid, 'read');
  if (!jobs.includes(own)) await setTree(own, uid, 'read', { skip: jobs });
  for (const real of jobs) {
    await openPassage(top, real, uid);
    await setTree(real, uid, 'write');
  }
}

module.exports = { grant, change, MAX_ENTRIES };
