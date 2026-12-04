// Jobs run as the submitting user's own account on the server (the account
// whose name is exactly their MFF user name), never as the backend's. The only
// way there is sudo and the root-owned launcher (launcher/slurm-launch), which
// refuses root, system and administrator accounts and any account that has not
// opted in. Nothing here ever falls back to running as the backend.
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const path = require('path');
const config = require('../config/slurmConfig');

const PROTOCOL = 1; // of launcher/slurm-launch
// the launcher itself gives sbatch/scancel 60 s; the account check has no
// Slurm call to wait for
const LAUNCH_TIMEOUT_MS = { check: 20000, submit: 75000, cancel: 75000 };
// keeps out '#0' (sudo reads it as uid 0), numbers and anything like an option
const ACCOUNT_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const INSTALL_HINT = 'An administrator must install the Slurm launcher on the server (see the Slurm module\'s install notes).';

class RunAsRefused extends Error {
  constructor(reason, message, status = 403) {
    super(message);
    this.reason = reason;
    this.status = status;
  }
}

// { name, uid } of the server account with exactly this name, else null
async function lookupAccount(username) {
  const name = String(username || '');
  if (!ACCOUNT_RE.test(name)) return null;
  const line = await new Promise((resolve, reject) => {
    execFile(config.getentBin, ['passwd', name], (err, stdout) => {
      if (!err) return resolve(String(stdout).split('\n')[0]);
      if (err.code === 2) return resolve(''); // getent: no such key
      reject(new Error(`getent passwd failed: ${err.message}`));
    });
  });
  const fields = line.split(':');
  const uid = Number(fields[2]);
  return fields[0] === name && Number.isInteger(uid) && uid > 0 ? { name, uid } : null;
}

// The code that links one MFF user to the account of the same name. A new user
// name gets a new code, so a renamed MFF user is linked to nothing.
async function linkCode(pool, userId, username) {
  const conn = await pool.getConnection();
  try {
    const read = async () => (await conn.query(
      'SELECT username, code FROM slurm_account_link WHERE user_id = ?', [userId]))[0];
    let row = await read();
    if (!row || row.username !== username) {
      const code = crypto.randomBytes(32).toString('hex');
      if (row) {
        await conn.query('UPDATE slurm_account_link SET username = ?, code = ? WHERE user_id = ?', [username, code, userId]);
      } else {
        await conn.query('INSERT IGNORE INTO slurm_account_link (user_id, username, code) VALUES (?, ?, ?)', [userId, username, code]);
      }
      row = await read();
    }
    if (!row || row.username !== username) throw new Error('could not store the account link code');
    return row.code;
  } finally {
    conn.release();
  }
}

// The code already stored for this user under this name, else null. Writes
// nothing: cancelling an older job must not change a renamed user's link.
async function storedCode(pool, userId, username) {
  const conn = await pool.getConnection();
  try {
    const row = (await conn.query('SELECT username, code FROM slurm_account_link WHERE user_id = ?', [userId]))[0];
    return row && row.username === username ? row.code : null;
  } finally {
    conn.release();
  }
}

const linkCommand = code =>
  `mkdir -p ~/.mff-slurm && chmod 700 ~/.mff-slurm && echo ${code} >> ~/.mff-slurm/allow && chmod 600 ~/.mff-slurm/allow`;

// sudo runs whatever is at that path as the user: refuse a copy that anyone
// but root could have changed.
async function checkInstalled() {
  for (const p of [path.dirname(config.launcherPath), config.launcherPath]) {
    let info;
    try {
      info = await fs.lstat(p);
    } catch {
      throw new RunAsRefused('launcher_unavailable', `Jobs cannot be run: ${p} is not there. ${INSTALL_HINT}`, 503);
    }
    if (info.isSymbolicLink() || info.uid !== config.launcherOwner || (info.mode & 0o022)) {
      throw new RunAsRefused('launcher_unavailable', `Jobs cannot be run: ${p} must be root-owned and writable by root only. ${INSTALL_HINT}`, 503);
    }
  }
}

// One request to the launcher, run as `username`. Resolves its reply when ok,
// throws RunAsRefused otherwise.
async function launch(username, request) {
  if (!ACCOUNT_RE.test(username)) {
    throw new RunAsRefused('no_unix_account', `'${username}' is not the name of an account on the server.`);
  }
  await checkInstalled();
  const { err, stdout, stderr } = await new Promise(resolve => {
    const child = execFile(
      config.sudoBin, ['-n', '-u', username, '--', config.launcherPath],
      { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: LAUNCH_TIMEOUT_MS[request.action] },
      (e, out, errOut) => resolve({ err: e, stdout: String(out || ''), stderr: String(errOut || '') })
    );
    child.stdin.on('error', () => {}); // sudo may refuse without reading
    child.stdin.end(JSON.stringify({ protocol: PROTOCOL, ...request }));
  });
  let reply = null;
  try {
    reply = JSON.parse(stdout.trim().split('\n').pop());
  } catch { /* sudo or the program said something else */ }
  if ((!reply || typeof reply !== 'object') && request.action !== 'check' && err && err.killed) {
    throw new RunAsRefused('slurm_timeout',
      'No answer from Slurm in time. The request may still have been taken: check the queue before sending it again.', 409);
  }
  if (!reply || typeof reply !== 'object') {
    console.error(`[slurm] the launcher could not be run as '${username}': ${stderr.trim() || (err && err.message) || 'no reply'}`);
    throw new RunAsRefused('launcher_unavailable',
      `Jobs cannot be run as the server account '${username}': the server's sudo rule does not allow it, or the launcher does not work. ${INSTALL_HINT}`, 503);
  }
  if (reply.protocol !== PROTOCOL || reply.reason === 'launcher_outdated') {
    throw new RunAsRefused('launcher_outdated', 'The installed Slurm launcher is not the one this module needs: an administrator must install the new copy.', 503);
  }
  if (reply.ok === true) return reply;
  const status = { account_not_linked: 403, account_not_allowed: 403, bad_script: 400, bad_output_file: 400, no_folder_access: 503, launcher_config: 503, launcher_error: 503, bad_request: 502, slurm_timeout: 409 }[reply.reason] || 400;
  throw new RunAsRefused(reply.reason || 'launcher_error', String(reply.message || 'The launcher refused.'), status);
}

// What the user is told to do when their account has not opted in. `command`
// is left out while somebody else is viewing as them.
function notLinked(name, code, user) {
  const command = user && user.viewAs ? null : linkCommand(code);
  const message = `Your jobs run as your own server account '${name}', which has not opted in yet. ` +
    (command
      ? `Sign in to the server as '${name}' and run this once, then submit again:\n\n${command}\n\n` +
        'Only run a command you see in your own MFF session, never one somebody sent you.'
      : 'The user must run the command that MFF shows them, once.');
  return { command, message };
}

// Everything needed to run something as the calling user, or a refusal.
async function prepare(pool, user) {
  const account = await lookupAccount(user.username);
  if (!account) {
    throw new RunAsRefused('no_unix_account', `There is no account named '${user.username}' on the server, so your jobs cannot be run. Ask an administrator.`);
  }
  const code = await linkCode(pool, user.id, account.name);
  try {
    await launch(account.name, { action: 'check', code });
  } catch (err) {
    if (err.reason !== 'account_not_linked') throw err;
    const refused = new RunAsRefused('account_not_linked', notLinked(account.name, code, user).message);
    refused.detail = err.message;
    throw refused;
  }
  return { ...account, code };
}

// For the "My account" view: the same checks, as a state instead of an error.
async function describe(pool, user) {
  const username = String(user.username || '');
  try {
    await prepare(pool, user);
    return { username, state: 'linked', message: `Your jobs run as your own server account '${username}'.`, command: null };
  } catch (err) {
    if (!(err instanceof RunAsRefused)) throw err;
    if (err.reason === 'account_not_linked') {
      const account = await lookupAccount(username);
      const text = notLinked(account.name, await linkCode(pool, user.id, account.name), user);
      // the launcher's own words when the file is there but unsafe
      return { username, state: 'not_linked', message: text.message, command: text.command, detail: err.detail };
    }
    const state = err.reason === 'no_unix_account' ? 'no_unix_account'
      : err.reason === 'account_not_allowed' ? 'not_allowed' : 'unavailable';
    return { username, state, message: err.message, command: null };
  }
}

module.exports = { PROTOCOL, ACCOUNT_RE, RunAsRefused, lookupAccount, linkCode, storedCode, linkCommand, launch, prepare, describe };
