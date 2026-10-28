// This module's own settings - part of the exact same config mechanism as
// backend/config/database.js's DB credentials, no distinction between
// them: every key here is declared in module.manifest.json's "config"
// array and comes back from the same coreApi.getModuleConfig() object as
// DB_HOST/DB_USER/DB_PASSWORD/DB_NAME - see docs/MFF-Core_module-manifest.md's
// "config" field and docs/MFF-Core_env-policy.md. Never a locally-read
// .env file for these.
//
// Exported as a single mutable object (not a factory) so every existing
// `const config = require('../config/slurmConfig')` call site keeps
// working unchanged - init(moduleConfig) below, called once from
// backend/index.js's register(coreApi) with the one already-fetched
// getModuleConfig() result (shared with backend/config/database.js's
// createPool(), never fetched a second time), populates it in place
// before anything else reads from it.
const config = {
  sshUser: 'slurm',
  sshKeyPath: null,
  controllerHost: null,
  pollIntervalMs: 300000,
  restartNodeCmd: 'sudo systemctl restart slurmd',
  restartMasterCmd: 'sudo systemctl restart slurmctld',
  squeueBin: 'squeue',
  scontrolBin: 'scontrol',
  ctldLogPath: '/var/log/slurm/slurmctld.log',
  logTailLines: 10000,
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
  adminUser: 'root',
  sacctmgrBin: 'sacctmgr',
  sacctBin: 'sacct',
  sbatchBin: 'sbatch',
  scancelBin: 'scancel'
};

function init(moduleConfig) {
  if (moduleConfig.SLURM_SSH_USER) config.sshUser = moduleConfig.SLURM_SSH_USER;
  if (moduleConfig.SLURM_SSH_KEY_PATH) config.sshKeyPath = moduleConfig.SLURM_SSH_KEY_PATH;
  if (moduleConfig.SLURM_CONTROLLER_HOST) config.controllerHost = moduleConfig.SLURM_CONTROLLER_HOST;
  if (moduleConfig.SLURM_POLL_INTERVAL_MS) config.pollIntervalMs = Number(moduleConfig.SLURM_POLL_INTERVAL_MS);
  if (moduleConfig.SLURM_RESTART_NODE_CMD) config.restartNodeCmd = moduleConfig.SLURM_RESTART_NODE_CMD;
  if (moduleConfig.SLURM_RESTART_MASTER_CMD) config.restartMasterCmd = moduleConfig.SLURM_RESTART_MASTER_CMD;
  if (moduleConfig.SLURM_BIN_SQUEUE) config.squeueBin = moduleConfig.SLURM_BIN_SQUEUE;
  if (moduleConfig.SLURM_BIN_SCONTROL) config.scontrolBin = moduleConfig.SLURM_BIN_SCONTROL;
  if (moduleConfig.SLURM_CTLD_LOG_PATH) config.ctldLogPath = moduleConfig.SLURM_CTLD_LOG_PATH;
  if (moduleConfig.SLURM_LOG_TAIL_LINES) config.logTailLines = Number(moduleConfig.SLURM_LOG_TAIL_LINES);
  // '' is a deliberate, meaningful override (no sudo hop) - only fall back
  // to the 'root' default when the key is genuinely absent, not just falsy.
  if (moduleConfig.SLURM_ADMIN_USER !== undefined) {
    config.adminUser = moduleConfig.SLURM_ADMIN_USER === '' ? null : moduleConfig.SLURM_ADMIN_USER;
  }
  if (moduleConfig.SLURM_BIN_SACCTMGR) config.sacctmgrBin = moduleConfig.SLURM_BIN_SACCTMGR;
  if (moduleConfig.SLURM_BIN_SACCT) config.sacctBin = moduleConfig.SLURM_BIN_SACCT;
  if (moduleConfig.SLURM_BIN_SBATCH) config.sbatchBin = moduleConfig.SLURM_BIN_SBATCH;
  if (moduleConfig.SLURM_BIN_SCANCEL) config.scancelBin = moduleConfig.SLURM_BIN_SCANCEL;
}

module.exports = config;
module.exports.init = init;
