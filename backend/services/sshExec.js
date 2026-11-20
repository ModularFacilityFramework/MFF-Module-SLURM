// Shared SSH execFile wrapper - used by slurmRestart.js (restart commands),
// slurmLogs.js (reading a log file) and slurmConfigApply.js (reading and
// writing the Slurm config files). Host/command are always argv items,
// never concatenated into a shell string locally, so there is no
// command-injection surface even when the value ultimately comes from an
// HTTP request (callers are still responsible for validating that value
// against a known-good list before it reaches here - see
// slurmRestart.js's node-name check). `input`, when given, is piped to the
// remote command's stdin (used to stream a config file into `install`).
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

function sshExec(host, command, { timeout = 30000, maxBuffer, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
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
          resolve({ host, success: false, detail: (stderr || err.message).trim(), stdout: stdout || '' });
        } else {
          resolve({ host, success: true, detail: stdout.trim(), stdout });
        }
      }
    );
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

module.exports = { sshExec };
