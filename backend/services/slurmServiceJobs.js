// Service jobs: work the facility runs for everyone, submitted under the
// backend's own account instead of the sender's. One kind exists: AlphaPulldown
// "precompute", the features of a whole proteome.
//
// Such a job has the backend's rights, so what it is started from must be
// something only the backend can change: every folder on the way, the feature
// set it fills and the whole run folder. Who may ask for one is checked by the
// calling module (core cannot tell this module another module's page rights);
// this module accepts the kind only from that module, through core.
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const config = require('../config/slurmConfig');
const { Refused } = require('./slurmWorkDir');
const { RunAsRefused } = require('./slurmRunAs');
const { SCRIPT_FILENAME, STDOUT_FILENAME, STDERR_FILENAME } = require('./slurmJobs');

// kind -> the one module that may ask for it
const KINDS = Object.freeze({ precompute: 'alphapulldown' });
// features/<set>/runs/run-<n>-batch-<n> under the shared library
const RUN_RE = /^features\/(?!\.)[^/]+\/runs\/run-\d+-batch-\d+$/;
const MAX_ENTRIES = 100000;
const SBATCH_TIMEOUT_MS = 60000;

const isKind = kind => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);
const isService = (kind, delegatedFrom) => isKind(kind) && KINDS[kind] === delegatedFrom;

const notAllowed = () => new Refused('workdir_not_allowed',
  'workDir must be an existing run folder features/<set>/runs/run-<n>-batch-<n> in the shared library, given by its real path.');

function unsafe(where, why) {
  return new Refused('service_folder_unsafe',
    `A service job runs with the server's own rights, and '${where}' ${why}. It must belong to the MFF backend account and be writable by nobody else.`);
}

async function lstat(p) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Ours, not a link, and writable by nobody else. With an access ACL the group
// bits show its mask, so a named user's write permission shows here too.
function checkOwn(info, shown) {
  if (!info) throw unsafe(shown, 'is not there');
  if (info.isSymbolicLink()) throw unsafe(shown, 'is a link');
  if (!info.isDirectory() && !info.isFile()) throw unsafe(shown, 'is not an ordinary file or folder');
  if (info.uid !== process.getuid()) throw unsafe(shown, 'belongs to another account');
  if (info.mode & 0o022) throw unsafe(shown, 'can be written by other accounts');
  if (info.isFile() && info.nlink !== 1) throw unsafe(shown, 'is a hard link');
}

// Nobody may rename or replace anything on the way to the library: each folder
// is the backend's or root's, and writable by others only if sticky.
async function checkAbove(folder) {
  for (let current = path.dirname(folder); ; current = path.dirname(current)) {
    const info = await fs.lstat(current);
    const owned = info.uid === process.getuid() || info.uid === 0;
    if (!info.isDirectory() || !owned || ((info.mode & 0o022) && !(info.mode & 0o1000))) {
      throw unsafe(current, 'could be replaced by another account');
    }
    if (current === path.dirname(current)) return;
  }
}

// A default ACL would make files the job creates writable by somebody else.
async function checkDefaultAcls(folders) {
  // in batches: a set may hold more folders than one command line takes
  for (let i = 0; i < folders.length; i += 500) {
    const out = await new Promise((resolve, reject) => {
      execFile(config.getfaclBin, ['-c', '-p', '-n', '--', ...folders.slice(i, i + 500)], { maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => (err ? reject(new Error(`getfacl failed: ${stderr || err.message}`)) : resolve(String(stdout))));
    });
    if (out.split('\n').some(line => /^default:(user:[^:]+|group:[^:]*|other:):.w/.test(line))) {
      throw new Refused('service_folder_unsafe',
        'A folder of the feature set has a default ACL that would let other accounts write what the job creates. It must be removed.');
    }
  }
}

// The folder to give sbatch, or a refusal.
async function checkPrecomputeDir(workDir) {
  if (!config.alphapulldownLibraryDir) {
    throw new Refused('service_not_configured',
      'Service jobs are not set up: the Slurm module has no shared library folder (SLURM_ALPHAPULLDOWN_LIBRARY_DIR).', 503);
  }
  if (process.getuid() === 0) throw new Refused('service_not_configured', 'Service jobs are never run as root.', 503);
  const real = async p => {
    try {
      return await fs.realpath(p);
    } catch {
      return null;
    }
  };
  const library = await real(config.alphapulldownLibraryDir);
  if (!library) throw new Refused('service_not_configured', 'The shared library folder set for service jobs is not there.', 503);
  const dir = path.isAbsolute(workDir) && !workDir.includes('\0') ? await real(workDir) : null;
  const relative = dir ? path.relative(library, dir) : '';
  // given by its real path (or by the library's configured spelling): no links below it
  const spelled = [library, path.resolve(config.alphapulldownLibraryDir)].map(l => path.join(l, relative));
  if (!RUN_RE.test(relative) || !spelled.includes(path.resolve(workDir))) throw notAllowed();

  const shown = p => path.relative(library, p) || 'the library folder';
  await checkAbove(library);
  const [, setName] = relative.split('/');
  const set = path.join(library, 'features', setName);
  const folders = [library, path.join(library, 'features'), set, path.join(set, 'runs'), dir];
  for (const folder of folders) {
    const info = await lstat(folder);
    checkOwn(info, shown(folder));
    if (!info.isDirectory()) throw notAllowed();
  }
  let count = 0;
  const check = async p => {
    if (++count > MAX_ENTRIES) throw unsafe(shown(set), `holds more than ${MAX_ENTRIES} entries`);
    const info = await lstat(p);
    checkOwn(info, shown(p));
    return info;
  };
  // what is directly in the set (the job reads it and publishes into it)
  for (const name of await fs.readdir(set)) {
    const p = path.join(set, name);
    if ((await check(p)).isDirectory() && name !== 'runs') folders.push(p);
  }
  // and the whole run folder
  const queue = [dir];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const name of await fs.readdir(current)) {
      const p = path.join(current, name);
      if ((await check(p)).isDirectory()) {
        queue.push(p);
        folders.push(p);
      }
    }
  }
  await checkDefaultAcls(folders);

  const script = await lstat(path.join(dir, SCRIPT_FILENAME));
  if (!script || !script.isFile()) throw new Refused('bad_script', `workDir must hold ${SCRIPT_FILENAME} as an ordinary file.`, 400);
  for (const name of [STDOUT_FILENAME, STDERR_FILENAME]) {
    const found = await lstat(path.join(dir, name));
    if (found && !found.isFile()) throw new Refused('bad_output_file', `${name} in workDir is not an ordinary file.`, 400);
  }
  return path.join(path.resolve(config.alphapulldownLibraryDir), relative);
}

// sbatch under the backend's account, from a login shell with an environment
// built here: nothing of the backend process's own environment reaches the job.
async function submit({ workDir, jobName }) {
  const who = os.userInfo();
  const env = { HOME: who.homedir, USER: who.username, LOGNAME: who.username, SHELL: '/bin/bash', PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' };
  const { err, stdout, stderr } = await new Promise(resolve => {
    execFile('/bin/bash', ['-l', '-c', 'umask 022; exec "$0" "$@"', config.sbatchBin,
      '--chdir', workDir, `--output=${STDOUT_FILENAME}`, `--error=${STDERR_FILENAME}`, SCRIPT_FILENAME],
    { cwd: '/', env, timeout: SBATCH_TIMEOUT_MS },
    (e, out, errOut) => resolve({ err: e, stdout: String(out || ''), stderr: String(errOut || '') }));
  });
  if (err && err.killed) {
    throw new RunAsRefused('slurm_timeout',
      'Slurm gave no answer in time. The job may still have been queued: check the queue before sending it again.', 409);
  }
  if (err) throw new Error(stderr.trim() || err.message);
  const found = stdout.match(/^Submitted batch job (\d+)/m);
  if (!found) throw new Error(`could not parse job id from sbatch output: ${stdout.trim()}`);
  return { jobId: Number(found[1]), jobName: jobName || null };
}

module.exports = { KINDS, isKind, isService, checkPrecomputeDir, submit };
