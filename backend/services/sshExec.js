// Shared SSH execFile wrapper - used by slurmRestart.js (restart commands)
// and slurmLogs.js (reading a log file). Host/command are always argv
// items, never concatenated into a shell string, so there is no
// command-injection surface even when the value ultimately comes from an
// HTTP request (callers are still responsible for validating that value
// against a known-good list before it reaches here - see
// slurmRestart.js's node-name check).
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

function sshExec(host, command, { timeout = 30000, maxBuffer } = {}) {
  return new Promise((resolve) => {
    execFile(
      'ssh',
      [
        '-i', config.sshKeyPath,
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=10',
        `${config.sshUser}@${host}`,
        '--',
        command
      ],
      { timeout, ...(maxBuffer ? { maxBuffer } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ host, success: false, detail: (stderr || err.message).trim() });
        } else {
          resolve({ host, success: true, detail: stdout.trim() });
        }
      }
    );
  });
}

module.exports = { sshExec };
