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
// Same fallback pattern as ./database.js: a real install's .env always
// wins if present; dev/.env.dev (gitignored, throwaway) is read only when
// it's the only one there, i.e. running under the dev harness (dev/server.js).
const devEnvPath = path.join(__dirname, '..', '..', 'dev', '.env.dev');
const usingRealEnv = fs.existsSync(envPath);
const isDevHarness = !usingRealEnv && fs.existsSync(devEnvPath);
const env = usingRealEnv
  ? dotenv.parse(fs.readFileSync(envPath))
  : (isDevHarness ? dotenv.parse(fs.readFileSync(devEnvPath)) : {});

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
  // Under the dev harness, with no real Slurm cluster on disk, default to
  // the small stand-in script at dev/mockSlurmCli/sacctmgr (covers just
  // `show user --json`) instead of a real 'sacctmgr' that would just
  // ENOENT - lets backend/services/slurmUsers.js's real code, and
  // therefore requireSlurmAccess (backend/routes/slurmApiRoutes.js), be
  // exercised in the harness. A real install (or an explicit override in
  // dev/.env.dev) always takes precedence.
  sacctmgrBin: env.SLURM_BIN_SACCTMGR || (isDevHarness ? path.join(__dirname, '..', '..', 'dev', 'mockSlurmCli', 'sacctmgr') : 'sacctmgr'),
  sacctBin: env.SLURM_BIN_SACCT || 'sacct',
  sbatchBin: env.SLURM_BIN_SBATCH || 'sbatch'
};
