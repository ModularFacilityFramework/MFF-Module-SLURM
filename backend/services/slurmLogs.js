// Fetches the tail of slurmctld's log from the controller, for the Logs
// tab's one-click download. Read-only, but still goes through the same SSH
// path as restarts (sshExec.js) and so needs the same SLURM_SSH_KEY_PATH -
// this module never provisions that key, see docs/MFF-Module-SLURM-slurm-config.md.
const config = require('../config/slurmConfig');
const { sshExec } = require('./sshExec');

function requireSshConfig() {
  if (!config.sshKeyPath) {
    throw new Error('SLURM_SSH_KEY_PATH is not set - see docs/MFF-Module-SLURM-slurm-config.md');
  }
  if (!config.controllerHost) {
    throw new Error('SLURM_CONTROLLER_HOST is not set - see docs/MFF-Module-SLURM-slurm-config.md');
  }
}

async function fetchControllerLog() {
  requireSshConfig();
  // Bounded by logTailLines so this can never try to ship a multi-GB file
  // back over the API - maxBuffer raised to match, since a large tail can
  // exceed Node's default 1MB stdout buffer.
  const command = `tail -n ${config.logTailLines} ${config.ctldLogPath}`;
  const result = await sshExec(config.controllerHost, command, { timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  if (!result.success) {
    throw new Error(`Failed to fetch controller log: ${result.detail}`);
  }
  return result.detail;
}

module.exports = { fetchControllerLog };
