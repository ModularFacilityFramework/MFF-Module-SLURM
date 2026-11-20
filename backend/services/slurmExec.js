// Local process execution for Slurm *write* commands (sacctmgr, scontrol
// update/reconfigure). Always execFile with an argv array - never a shell
// string - and always as the configured admin identity (SLURM_ADMIN_USER,
// via `sudo -n -u <user>`; '' = run as the backend's own OS user), the same
// pattern slurmCli.resumeNode() already uses. Callers validate every
// argument first (slurmValidate.js); this file never builds a command from
// anything but an argv array it is handed.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

function runFile(cmd, args, { input, timeout = 30000, env } = {}) {
  return new Promise(resolve => {
    const child = execFile(
      cmd,
      args,
      { timeout, maxBuffer: 16 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (err, stdout, stderr) => {
        const out = stdout || '';
        const errText = stderr || '';
        if (err) {
          const timedOut = err.killed && err.signal;
          resolve({
            success: false,
            stdout: out,
            stderr: errText,
            detail: (timedOut ? `timed out after ${timeout} ms` : (errText || out || err.message)).trim()
          });
        } else {
          resolve({ success: true, stdout: out, stderr: errText, detail: (out || errText).trim() });
        }
      }
    );
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// [command, argv] for running `bin args...` as the admin identity.
function adminInvocation(bin, args) {
  return config.adminUser
    ? ['sudo', ['-n', '-u', config.adminUser, bin, ...args]]
    : [bin, args];
}

function runAdmin(bin, args, opts = {}) {
  const [cmd, cmdArgs] = adminInvocation(bin, args);
  return runFile(cmd, cmdArgs, opts);
}

// Human-readable form of the exact command that runAdmin() will run - shown
// in confirm dialogs and stored in the audit log. Display only, never run.
function displayCommand(bin, args) {
  const quote = a => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
  const parts = config.adminUser ? ['sudo', '-n', '-u', config.adminUser, bin, ...args] : [bin, ...args];
  return parts.map(quote).join(' ');
}

module.exports = { runFile, runAdmin, adminInvocation, displayCommand };
