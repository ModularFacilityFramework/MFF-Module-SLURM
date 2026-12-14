// Which callers and which job folders POST /external/jobs accepts:
//  - only a call core marks as coming from one of the modules below
//    (req.delegatedFrom, a signature the browser or a user cannot make);
//  - only a folder inside THAT module's own base in the submitting user's
//    core workspace, judged on real paths (symlinks resolved);
//  - or, for a job in a project (projectId), the submitter's own folder for
//    that project inside the same base in the project OWNER's workspace, if
//    core says the submitter may write in the project.
// Fixed here on purpose, not configurable. A new caller or a changed folder
// layout is a code change.
const fs = require('fs/promises');
const path = require('path');
const { SCRIPT_FILENAME, STDOUT_FILENAME, STDERR_FILENAME } = require('./slurmJobs');

// module id -> its folder directly under the user's workspace
const CALLER_BASES = Object.freeze({
  abcfold: 'module-ABCFold',               // module-ABCFold/J<n>
  alphapulldown: 'module-AlphaPulldown',   // module-AlphaPulldown/P<n>/msa/run-<id>
  bindcraft2: 'module-BindCraft2'          // module-BindCraft2/... (its own layout)
});

// module id -> folders outside the job folder that its job also writes to,
// worked out from where the job folder is (relative to the caller's base)
const ALSO_WRITES = Object.freeze({
  // P<n>/msa/run-<id> also fills P<n>/features; a project member's
  // project-<id>/u<user>/msa/run-<id> fills project-<id>/u<user>/features
  alphapulldown: relative => {
    const found = /^(P\d+|project-[^/]+\/u\d+)\/msa\/run-[^/]+$/.exec(relative);
    return found ? [path.join(found[1], 'features')] : [];
  }
});

// module id -> where a member's job of one project sits under the caller's base
// in the owner's workspace. The owner's workspace holds all their projects and
// private work, so the path must name this project and this submitter.
const PROJECT_FOLDERS = Object.freeze({
  abcfold: (project, user) => new RegExp(`^project-${project}-U${user}-J\\d+$`),
  alphapulldown: (project, user) => new RegExp(`^project-${project}/u${user}/.+$`),
  bindcraft2: (project, user) => new RegExp(`^project-${project}/u${user}/.+$`)
});
// how many of those names make up the member's own folder for the project
const MEMBER_DEPTH = Object.freeze({ abcfold: 1, alphapulldown: 2, bindcraft2: 2 });

// the characters a project id may have: it becomes part of a folder name
const isProjectId = value => (typeof value === 'number'
  ? Number.isSafeInteger(value) && value > 0
  : typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value));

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

// workDir checked against one workspace. `allowed` further limits where under
// the caller's base it may be (a project member's folder, then also returned as
// root). Returns null when it is not in there.
async function checkIn(workspacePath, realWorkspace, caller, workDir, allowed) {
  // the base's own name is not resolved: if it is a link, what is behind it
  // is outside
  const base = path.join(realWorkspace, CALLER_BASES[caller]);
  const dir = path.isAbsolute(workDir) && !workDir.includes('\0') ? await real(workDir) : null;
  if (!dir || !dir.startsWith(base + path.sep) || !(await fs.stat(dir)).isDirectory()) return null;
  const relative = path.relative(base, dir);
  if (allowed && !allowed.test(relative)) return null;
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
  const spelled = real => path.join(workspacePath, path.relative(realWorkspace, real));
  const also = [];
  for (const extra of (ALSO_WRITES[caller] || (() => []))(relative)) {
    const other = path.join(base, extra);
    const found = await entry(other);
    if (found && found.isDirectory()) also.push(spelled(other));
  }
  const found = { workspace: workspacePath, dir: spelled(dir), also };
  if (allowed) found.root = spelled(path.join(base, ...relative.split(path.sep).slice(0, MEMBER_DEPTH[caller])));
  return found;
}

// The project owner's workspace, for a submitter who may write in the project.
async function ownerWorkspace(coreApi, req, projectId) {
  if (typeof coreApi.getProjectWorkspace !== 'function') {
    throw new Refused('no_workspace', 'This core cannot tell whose storage a project uses, so no project job folder can be checked. Update mff-core.', 503);
  }
  const project = await coreApi.getProjectWorkspace(req.user, projectId);
  if (project && project.active && project.path && project.can_write === true) return project.path;
  const why = (project && project.reason) || null;
  if (why === 'no_access' || (project && project.active)) {
    throw new Refused('project_not_allowed', 'You cannot write in this project, so you cannot run a job in it.');
  }
  if (why === 'unavailable' || why === 'not_configured') {
    throw new Refused('project_unavailable', `The project's storage cannot be looked up just now (${why}). Try again, or ask an administrator.`, 503);
  }
  throw new Refused('no_workspace', `The project owner has no usable storage${why ? ` (${why})` : ''}. Ask the project owner or an administrator.`);
}

// Checks workDir for this caller and user. Returns { workspace, dir, also }:
// also is the other folders the job writes to (those that exist), and dir is
// the folder to give sbatch, core's own spelling of the workspace (which the
// compute nodes know) followed by the checked, link-free names below it, so
// nothing under the workspace can be re-pointed through a link after the check.
// With a projectId the folder may instead be the submitter's own folder for
// that project in the project owner's workspace; workspace is then the owner's.
async function checkWorkDir(coreApi, req, caller, workDir, projectId) {
  if (typeof coreApi.getUserWorkspacePath !== 'function') {
    throw new Refused('no_workspace', 'This core cannot tell where user workspaces are, so no job folder can be checked. Update mff-core.', 503);
  }
  const inProject = projectId !== undefined && projectId !== null;
  const workspace = await coreApi.getUserWorkspacePath(req.user);
  const realWorkspace = workspace && workspace.active && workspace.path ? await real(workspace.path) : null;
  if (realWorkspace) {
    const own = await checkIn(workspace.path, realWorkspace, caller, workDir);
    if (own) return own;
  } else if (!inProject) {
    throw new Refused('no_workspace', `The submitting user has no usable workspace${workspace && workspace.reason ? ` (${workspace.reason})` : ''}.`);
  }
  if (inProject) {
    const owners = await ownerWorkspace(coreApi, req, projectId);
    const realOwners = await real(owners);
    const found = realOwners
      ? await checkIn(owners, realOwners, caller, workDir, PROJECT_FOLDERS[caller](projectId, Number(req.user.id)))
      : null;
    if (found) return found;
  }
  // one answer for "not there" and "outside": it must not tell what exists
  throw new Refused('workdir_not_allowed',
    `workDir must be an existing folder inside '${CALLER_BASES[caller]}' in the submitting user's own workspace (after resolving symlinks)${inProject ? ', or their own folder for this project there in the project owner\'s workspace' : ''}. Jobs from ${caller} are accepted from nowhere else.`);
}

// Continuing somebody else's run (administrators and developers): whose it is
// comes only from the record of an earlier job sent from the same folder, or,
// for a new batch or run folder, from a folder beside it. The caller cannot
// name a user. Returns { user: { id, username }, runAs, workspace } when that
// is somebody else than `userId`, else null.
async function previousRun(pool, caller, workDir, userId) {
  if (!path.isAbsolute(workDir) || workDir.includes('\0')) return null;
  const spelled = path.normalize(workDir).replace(/\/+$/, '');
  const marker = `${path.sep}${CALLER_BASES[caller]}${path.sep}`;
  const at = spelled.indexOf(marker);
  const dir = at > 0 ? await real(spelled) : null;
  if (!dir) return null;
  const workspace = spelled.slice(0, at);
  const parent = path.dirname(spelled);
  const conn = await pool.getConnection();
  let rows;
  try {
    rows = await conn.query(
      `SELECT submitted_by_user_id AS userId, submitted_by_username AS username, work_dir AS workDir, run_as AS runAs
       FROM slurm_submitted_job WHERE kind IS NULL AND work_dir LIKE ? ORDER BY job_id DESC LIMIT 500`,
      [`${parent.replace(/[\\%_]/g, '\\$&')}/%`]);
  } finally {
    conn.release();
  }
  // Folders beside one another belong to one person, except directly in the
  // module's base, where only the very same folder counts.
  const besides = parent !== path.join(workspace, CALLER_BASES[caller]);
  let sibling = null;
  let found = null;
  for (const row of rows) {
    const earlier = await real(String(row.workDir));
    if (earlier === dir) {
      found = row;
      break;
    }
    if (!sibling && besides && earlier && path.dirname(earlier) === path.dirname(dir)) sibling = row;
  }
  found = found || sibling;
  if (!found || Number(found.userId) === Number(userId) || !found.runAs) return null;
  return { user: { id: Number(found.userId), username: found.username }, runAs: found.runAs, workspace };
}

// The same checks as for one's own folder, on the run previousRun() found. A
// member's project folder in an owner's workspace needs its projectId.
async function checkPreviousDir(caller, workDir, previous, projectId) {
  const top = await real(previous.workspace);
  const dir = top && await real(workDir);
  const relative = dir ? path.relative(path.join(top, CALLER_BASES[caller]), dir) : '';
  const inProject = relative.startsWith('project-');
  const allowed = inProject && projectId !== undefined && projectId !== null
    ? PROJECT_FOLDERS[caller](projectId, previous.user.id) : undefined;
  const checked = dir && (!inProject || allowed) ? await checkIn(previous.workspace, top, caller, workDir, allowed) : null;
  if (!checked) {
    throw new Refused('workdir_not_allowed',
      `This is not a run folder of ${previous.user.username} that can be continued${inProject && !allowed ? ' (a project folder needs its projectId)' : ''}.`);
  }
  return checked;
}

module.exports = { previousRun, checkPreviousDir, CALLER_BASES, Refused, callerOf, checkWorkDir, isProjectId };
