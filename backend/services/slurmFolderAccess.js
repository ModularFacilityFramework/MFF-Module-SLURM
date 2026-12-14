// Lets the user's own account work in one job folder, with POSIX ACLs. The
// folder belongs to the backend's account, which therefore may set them.
//
// The user may already be able to write in the folder (a second submission),
// and could swap an entry for a link while we work. So nothing is changed by
// name: each entry is opened without following a link, checked on the open
// handle (really inside the job folder, ours, not a hard link to something
// else), and setfacl is given that handle.
const { execFile } = require('child_process');
const fs = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const config = require('../config/slurmConfig');
const { RunAsRefused } = require('./slurmRunAs');

const MAX_ENTRIES = 20000;
const BATCH = 50; // open handles at a time
const OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const setfacl = (spec, targets) => new Promise((resolve, reject) => {
  execFile(config.setfaclBin, ['-m', spec, '--', ...targets], (err, stdout, stderr) =>
    (err ? reject(new Error(String(stderr || err.message).trim())) : resolve()));
});

// The entry `uid` already has on the target, as [read, write, execute].
const userEntry = (target, uid) => new Promise((resolve, reject) => {
  execFile(config.getfaclBin, ['-n', '-c', '--', target], (err, stdout, stderr) => {
    if (err) return reject(new Error(String(stderr || err.message).trim()));
    const found = new RegExp(`^user:${uid}:([r-])([w-])([x-])`, 'm').exec(String(stdout));
    resolve(found ? [found[1], found[2], found[3]] : ['-', '-', '-']);
  });
});

// Passage through a folder above the job folder: adds execute and never takes
// away what the user already has there (a project member's own rights).
async function letThrough(target, uid) {
  const [r, w] = await userEntry(target, uid);
  await setfacl(`u:${uid}:${r}${w}x`, [target]);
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

// Gives `uid` read and write on each folder (the job folder, and any other the
// job writes to) and everything the backend owns in it, and passage through
// the folders between the workspace and it. New files get the same, for the
// user and for the backend, from the folders' default ACL.
async function grant({ workspace, dir, also = [], uid }) {
  const self = process.getuid();
  if (uid === self) return;
  const held = { dirs: [], files: [], through: [] };
  const target = handle => `/proc/${process.pid}/fd/${handle.fd}`;
  const flush = async (list, spec, atLeast) => {
    if (list.length === 0 || list.length < atLeast) return;
    const batch = list.splice(0);
    try {
      await setfacl(spec, batch.map(target));
    } finally {
      await Promise.all(batch.map(h => h.close()));
    }
  };
  const specs = {
    dirs: `u:${uid}:rwX,d:u:${uid}:rwX,d:u:${self}:rwX`,
    files: `u:${uid}:rwX`
  };
  let count = 0;
  const openUp = async folder => {
    const root = await fs.realpath(folder);
    const top = await fs.realpath(workspace);
    // the workspace and the folders between it and this one
    let above = top;
    for (const part of ['', ...path.relative(top, root).split(path.sep).slice(0, -1)]) {
      above = path.join(above, part);
      const found = await openOwn(above, top, self);
      if (!found) continue;
      held.through.push(found.handle);
      await letThrough(target(found.handle), uid);
    }
    await Promise.all(held.through.splice(0).map(h => h.close()));

    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift();
      const found = await openOwn(current, root, self);
      if (current === root && (!found || !found.directory)) {
        throw new Error(`${folder} does not belong to the MFF backend account`);
      }
      if (!found) continue;
      if (++count > MAX_ENTRIES) {
        await found.handle.close();
        throw new Error(`the job's folders hold more than ${MAX_ENTRIES} files and folders`);
      }
      if (found.directory) {
        held.dirs.push(found.handle);
        // list it through the handle, not by its name
        for (const name of await fs.readdir(target(found.handle))) queue.push(path.join(current, name));
      } else {
        held.files.push(found.handle);
      }
      await flush(held.dirs, specs.dirs, BATCH);
      await flush(held.files, specs.files, BATCH);
    }
    await flush(held.dirs, specs.dirs, 1);
    await flush(held.files, specs.files, 1);
  };
  try {
    for (const folder of [dir, ...also]) await openUp(folder);
  } catch (err) {
    console.error(`[slurm] could not give uid ${uid} access to ${JSON.stringify(dir)}: ${err.message}`);
    throw new RunAsRefused('workdir_permissions',
      'Your server account could not be given access to the job folder (the server\'s file system must support POSIX ACLs). Ask an administrator.', 503);
  } finally {
    await Promise.all([...held.dirs, ...held.files, ...held.through].map(h => h.close().catch(() => {})));
  }
}

module.exports = { grant, MAX_ENTRIES };
