// One place for "SSH is not set up" - used by Restart node/controller,
// Recover, the controller-log download and the Config tab, so every one of
// them says the same actionable thing instead of a bare variable name.
//
// The settings can only be set in the single App_backend/.env (namespaced
// MODULE_SLURM_<KEY>); there is no settings page in the app for them
// (docs/MFF-Core_env-policy.md), and the backend has to be restarted after
// editing it.
const fs = require('fs');
const config = require('../config/slurmConfig');

const HOW = 'It can only be set in App_backend/.env (there is no settings page for it): add '
  + 'MODULE_SLURM_SLURM_SSH_KEY_PATH=<private key file of the backend user>, '
  + 'MODULE_SLURM_SLURM_SSH_USER=<login user on the controller and nodes> and '
  + 'MODULE_SLURM_SLURM_CONTROLLER_HOST=<controller host name>, then restart the backend. '
  + "That key's public half must be in the user's authorized_keys on the controller and on every node. "
  + 'Steps: docs/MFF-Module-SLURM_slurm-config.md';

function defaultReadable(file) {
  try { fs.accessSync(file, fs.constants.R_OK); return true; } catch (e) { return false; }
}

// null when SSH can be used, else { code, message }.
function sshProblem({ needController = false, checkFile = false, readable = defaultReadable } = {}) {
  if (!config.sshKeyPath) {
    return { code: 'no_key', message: `SSH is not set up for the Slurm module: SLURM_SSH_KEY_PATH is not set. ${HOW}` };
  }
  if (checkFile && !readable(config.sshKeyPath)) {
    return { code: 'key_unreadable', message: `SSH key '${config.sshKeyPath}' (SLURM_SSH_KEY_PATH) does not exist or the backend's OS user cannot read it. Fix the path or its permissions (chmod 600, owned by the backend user), then restart the backend.` };
  }
  if (needController && !config.controllerHost) {
    return { code: 'no_controller', message: `SSH needs SLURM_CONTROLLER_HOST, which is not set. Add MODULE_SLURM_SLURM_CONTROLLER_HOST=<controller host name> to App_backend/.env and restart the backend. Steps: docs/MFF-Module-SLURM_slurm-config.md` };
  }
  return null;
}

module.exports = { sshProblem };
