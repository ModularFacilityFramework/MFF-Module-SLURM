const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// Same file/parsing pattern as ./database.js: this module's root .env,
// written by mff-core's install/update flow for MODULE_DB_* - dotenv.parse
// (never dotenv.config) so these never collide with or shadow core's own
// process.env. The SLURM_* keys below aren't written by core's provisioner;
// an admin adds them to the same file by hand after install (see
// docs/MFF-Module-SLURM_slurm-config.md). Their absence must never crash the module - only
// the restart routes need them, and those fail with a clear message instead.
const envPath = path.join(__dirname, '..', '..', '.env');
const env = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath)) : {};

module.exports = {
  sshUser: env.SLURM_SSH_USER || 'slurm',
  sshKeyPath: env.SLURM_SSH_KEY_PATH || null,
  controllerHost: env.SLURM_CONTROLLER_HOST || null,
  pollIntervalMs: Number(env.SLURM_POLL_INTERVAL_MS) || 300000,
  restartNodeCmd: env.SLURM_RESTART_NODE_CMD || 'sudo systemctl restart slurmd',
  restartMasterCmd: env.SLURM_RESTART_MASTER_CMD || 'sudo systemctl restart slurmctld',
  squeueBin: env.SLURM_BIN_SQUEUE || 'squeue',
  scontrolBin: env.SLURM_BIN_SCONTROL || 'scontrol',
  ctldLogPath: env.SLURM_CTLD_LOG_PATH || '/var/log/slurm/slurmctld.log',
  logTailLines: Number(env.SLURM_LOG_TAIL_LINES) || 10000,
  // The OS/Slurm identity `scontrol update` (node resume) runs as - a
  // Slurm write, not a read, so it needs Slurm operator/admin privilege
  // (see docs/MFF-Module-SLURM_slurm-config.md). Defaults to 'root': Slurm always trusts
  // uid 0 as privileged, with no sacctmgr registration needed, unlike any
  // other user - the standard way to run an ad hoc privileged Slurm
  // command. resumeNode() runs it locally via `sudo -u <adminUser>`.
  // Override to a dedicated non-root Slurm operator account instead if
  // preferred; set to an empty string to run as the backend's own OS user
  // with no sudo hop at all (only correct if that user is itself a
  // registered Slurm operator already).
  adminUser: env.SLURM_ADMIN_USER === '' ? null : (env.SLURM_ADMIN_USER || 'root'),
  sacctmgrBin: env.SLURM_BIN_SACCTMGR || 'sacctmgr',
  sacctBin: env.SLURM_BIN_SACCT || 'sacct',
  sbatchBin: env.SLURM_BIN_SBATCH || 'sbatch'
};
