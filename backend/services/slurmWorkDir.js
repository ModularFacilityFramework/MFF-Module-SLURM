// Which callers and which job folders POST /external/jobs accepts:
//  - only a call core marks as coming from one of the modules below
//    (req.delegatedFrom, a signature the browser or a user cannot make);
//  - only a folder inside THAT module's own base in the submitting user's
//    core workspace, judged on real paths (symlinks resolved).
// Fixed here on purpose, not configurable. A new caller or a changed folder
// layout is a code change.
const fs = require('fs/promises');
const path = require('path');
const { SCRIPT_FILENAME, STDOUT_FILENAME, STDERR_FILENAME } = require('./slurmJobs');

// module id -> its folder directly under the user's workspace
const CALLER_BASES = Object.freeze({
  abcfold: 'module-ABCFold',               // module-ABCFold/J<n>
  alphapulldown: 'module-AlphaPulldown'    // module-AlphaPulldown/P<n>/msa/run-<id>
});

// module id -> folders outside the job folder that its job also writes to,
// worked out from where the job folder is (relative to the caller's base)
const ALSO_WRITES = Object.freeze({
  // P<n>/msa/run-<id> also fills the project's P<n>/features
  alphapulldown: relative => {
    const found = /^(P\d+)\/msa\/run-[^/]+$/.exec(relative);
    return found ? [path.join(found[1], 'features')] : [];
  }
});

class Refused extends Error {
  constructor(reason, message, status = 403) {
    super(message);
    this.reason = reason;
    this.status = status;
  }
}

// The calling module's id, or a refusal. A direct call has no delegatedFrom.
function callerOf(req) {
  const from = req.delegatedFrom;
  const background = req.user && req.user.backgroundBy;
  const known = typeof from === 'string' && Object.prototype.hasOwnProperty.call(CALLER_BASES, from);
  if (!known || (background && background !== from)) {
    throw new Refused('caller_not_allowed',
      `Jobs can only be submitted by these modules, through core: ${Object.keys(CALLER_BASES).join(', ')}. This request came ${from ? `from module '${from}'` : 'directly, not through one of them'}${background && background !== from ? ` (background call by '${background}')` : ''}.`);
  }
  return from;
}

const real = async p => {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
};
const entry = async p => {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
};

// Checks workDir for this caller and user. Returns { workspace, dir, also }:
// also is the other folders the job writes to (those that exist), and dir is
// the folder to give sbatch, core's own spelling of the workspace (which the
// compute nodes know) followed by the checked, link-free names below it, so
// nothing under the workspace can be re-pointed through a link after the check.
async function checkWorkDir(coreApi, req, caller, workDir) {
  if (typeof coreApi.getUserWorkspacePath !== 'function') {
    throw new Refused('no_workspace', 'This core cannot tell where user workspaces are, so no job folder can be checked. Update mff-core.', 503);
  }
  const workspace = await coreApi.getUserWorkspacePath(req.user);
  const realWorkspace = workspace && workspace.active && workspace.path ? await real(workspace.path) : null;
  if (!realWorkspace) {
    throw new Refused('no_workspace', `The submitting user has no usable workspace${workspace && workspace.reason ? ` (${workspace.reason})` : ''}.`);
  }
  const baseName = CALLER_BASES[caller];
  // the base's own name is not resolved: if it is a link, what is behind it
  // is outside
  const base = path.join(realWorkspace, baseName);
  const dir = path.isAbsolute(workDir) && !workDir.includes('\0') ? await real(workDir) : null;
  if (!dir || !dir.startsWith(base + path.sep) || !(await fs.stat(dir)).isDirectory()) {
    // one answer for "not there" and "outside": it must not tell what exists
    throw new Refused('workdir_not_allowed',
      `workDir must be an existing folder inside '${baseName}' in the submitting user's own workspace (after resolving symlinks). Jobs from ${caller} are accepted from nowhere else.`);
  }
  const script = await entry(path.join(dir, SCRIPT_FILENAME));
  if (!script || !script.isFile()) {
    throw new Refused('bad_script', `workDir must hold ${SCRIPT_FILENAME} as an ordinary file (not a link).`, 400);
  }
  // sbatch writes the job's output through whatever is there already
  for (const name of [STDOUT_FILENAME, STDERR_FILENAME]) {
    const found = await entry(path.join(dir, name));
    if (found && !found.isFile()) {
      throw new Refused('bad_output_file', `${name} in workDir is a link or not an ordinary file. Remove it first.`, 400);
    }
  }
  const spelled = real => path.join(workspace.path, path.relative(realWorkspace, real));
  const also = [];
  for (const relative of (ALSO_WRITES[caller] || (() => []))(path.relative(base, dir))) {
    const other = path.join(base, relative);
    const found = await entry(other);
    if (found && found.isDirectory()) also.push(spelled(other));
  }
  return { workspace: workspace.path, dir: spelled(dir), also };
}

module.exports = { CALLER_BASES, Refused, callerOf, checkWorkDir };
