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
  scancelBin: 'scancel',
  getentBin: 'getent',
  // Jobs run as the submitting user (slurmRunAs.js). Fixed here, not settings:
  // they must match the sudo rule, and sbatch is named by the root-owned
  // launcher itself. Only the tests change them.
  sudoBin: '/usr/bin/sudo',
  launcherPath: '/usr/local/libexec/mff-slurm/slurm-launch',
  launcherOwner: 0,
  setfaclBin: '/usr/bin/setfacl',
  // Service jobs (slurmServiceJobs.js) run under the backend's own account.
  // The shared library they may be started from is a setting; the programs are
  // fixed (the tests change them).
  alphapulldownLibraryDir: null,
  sbatchBin: '/usr/bin/sbatch',
  getfaclBin: '/usr/bin/getfacl',
  // Persistent config editor (Config tab). Files are read from and written
  // to the controller AND every compute node over SSH (SLURM_SSH_USER),
  // with the remote command templates below. {path} is only ever replaced
  // by confDir + one of the allowlisted file names - never request input.
  confDir: '/etc/slurm',
  confFiles: ['slurm.conf', 'gres.conf'],
  confReadCmd: 'cat {path}',
  confWriteCmd: 'sudo -n /usr/bin/install -m 0644 /dev/stdin {path}',
  // How long to wait for slurmctld and every previously-healthy node to
  // look healthy again after a config change, before auto-rollback.
  healthTimeoutMs: 180000,
  healthPollMs: 5000,
  // Node "Recover" (slurmRecover.js): remote commands, slurmd's own log and
  // port, and how long to wait for slurmctld to see the node healthy.
  restartMungeCmd: 'sudo -n systemctl restart munge',
  enableNodeCmd: 'sudo -n systemctl enable slurmd',
  slurmdCheckCmd: 'sudo -n slurmd -G 2>&1',
  slurmdLogPath: '/var/log/slurm/slurmd.log',
  slurmdPort: 6818,
  recoverTimeoutMs: 90000,
  recoverPollMs: 3000,
  // Where the finance module answers with its GPU allocation lines (path
  // under finance's own mount, called with coreApi.callModuleAsUser).
  allocationsPath: '/gpu-allocations'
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
  if (moduleConfig.SLURM_ALPHAPULLDOWN_LIBRARY_DIR) config.alphapulldownLibraryDir = moduleConfig.SLURM_ALPHAPULLDOWN_LIBRARY_DIR;
  if (moduleConfig.SLURM_BIN_SCANCEL) config.scancelBin = moduleConfig.SLURM_BIN_SCANCEL;
  if (moduleConfig.SLURM_BIN_GETENT) config.getentBin = moduleConfig.SLURM_BIN_GETENT;
  if (moduleConfig.SLURM_CONF_DIR) config.confDir = moduleConfig.SLURM_CONF_DIR;
  if (moduleConfig.SLURM_CONF_FILES) {
    config.confFiles = String(moduleConfig.SLURM_CONF_FILES).split(',').map(s => s.trim()).filter(Boolean);
  }
  if (moduleConfig.SLURM_CONF_READ_CMD) config.confReadCmd = moduleConfig.SLURM_CONF_READ_CMD;
  if (moduleConfig.SLURM_CONF_WRITE_CMD) config.confWriteCmd = moduleConfig.SLURM_CONF_WRITE_CMD;
  if (moduleConfig.SLURM_HEALTH_TIMEOUT_MS) config.healthTimeoutMs = Number(moduleConfig.SLURM_HEALTH_TIMEOUT_MS);
  if (moduleConfig.SLURM_RESTART_MUNGE_CMD) config.restartMungeCmd = moduleConfig.SLURM_RESTART_MUNGE_CMD;
  if (moduleConfig.SLURM_ENABLE_NODE_CMD) config.enableNodeCmd = moduleConfig.SLURM_ENABLE_NODE_CMD;
  if (moduleConfig.SLURM_SLURMD_CHECK_CMD) config.slurmdCheckCmd = moduleConfig.SLURM_SLURMD_CHECK_CMD;
  if (moduleConfig.SLURM_SLURMD_LOG_PATH) config.slurmdLogPath = moduleConfig.SLURM_SLURMD_LOG_PATH;
  if (moduleConfig.SLURM_SLURMD_PORT) config.slurmdPort = Number(moduleConfig.SLURM_SLURMD_PORT);
  if (moduleConfig.SLURM_ALLOC_FINANCE_PATH) config.allocationsPath = moduleConfig.SLURM_ALLOC_FINANCE_PATH;
  if (moduleConfig.SLURM_RECOVER_TIMEOUT_MS) config.recoverTimeoutMs = Number(moduleConfig.SLURM_RECOVER_TIMEOUT_MS);
}

module.exports = config;
module.exports.init = init;
