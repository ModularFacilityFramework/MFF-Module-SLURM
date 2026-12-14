// What project members have been given in project owners' workspaces, and
// keeping it in step with who is in the project. Every folder given is
// recorded (slurm_project_folder) before the permissions are set, so it can be
// taken back. Triggers: a submit, a notice from the science module, and a
// periodic recheck (for changes science does not see: group moves,
// deactivated accounts, a notice that failed). Core decides who may do what.
const folderAccess = require('./slurmFolderAccess');
const { RunAsRefused } = require('./slurmRunAs');

const RECHECK_MS = 10 * 60 * 1000;

// one permission change at a time: a removal must not cross a grant
let queue = Promise.resolve();
function serial(fn) {
  const result = queue.then(fn);
  queue = result.catch(() => {});
  return result;
}

async function query(pool, sql, params) {
  const conn = await pool.getConnection();
  try {
    return await conn.query(sql, params);
  } finally {
    conn.release();
  }
}

const COLUMNS = `project_id AS projectId, user_id AS userId, folder, uid, workspace, member_root AS memberRoot, access`;
const ofUser = async (pool, userId) => (await query(pool, `SELECT ${COLUMNS} FROM slurm_project_folder WHERE user_id = ?`, [userId]))
  .map(r => ({ ...r, userId: Number(r.userId), uid: Number(r.uid) }));

// 'write', 'read' or 'none' as core sees it now; null when core cannot say.
async function levelOf(coreApi, userId, projectId) {
  if (typeof coreApi.getProjectWorkspace !== 'function') return null;
  const writing = await coreApi.getProjectWorkspace(userId, projectId);
  if (writing && writing.active) return writing.can_write === true ? 'write' : 'read';
  if (!writing || writing.reason !== 'no_access') return null;
  const reading = await coreApi.getProjectWorkspace(userId, projectId, { forReading: true });
  if (reading && reading.active) return 'read';
  return reading && reading.reason === 'no_access' ? 'none' : null;
}

// Before a member's job: record what they are about to be given, then give it.
function grantMember({ coreApi, pool, checked, projectId, userId, uid }) {
  return serial(async () => {
    // looked at again here: a removal may have run since the folder was checked
    if (await levelOf(coreApi, userId, projectId) !== 'write') {
      throw new RunAsRefused('project_not_allowed', 'You cannot write in this project, so you cannot run a job in it.');
    }
    if (uid === process.getuid()) return;
    let writable;
    try {
      writable = (await ofUser(pool, userId)).filter(r => r.access === 'write').map(r => r.folder);
      for (const folder of [checked.dir, ...checked.also]) {
        await query(pool,
          `INSERT INTO slurm_project_folder (project_id, user_id, folder, uid, workspace, member_root, access)
           VALUES (?, ?, ?, ?, ?, ?, 'write')
           ON DUPLICATE KEY UPDATE uid = VALUES(uid), workspace = VALUES(workspace), member_root = VALUES(member_root), access = 'write'`,
          [String(projectId), userId, folder, uid, checked.workspace, checked.root]);
      }
    } catch (err) {
      console.error(`[slurm] could not record project access for user ${userId}: ${err.message}`);
      throw new RunAsRefused('project_record_failed',
        'Access to the project folder could not be recorded, so it was not given. Try again, or ask an administrator.', 503);
    }
    await folderAccess.grant({ ...checked, uid, writable });
  });
}

// Puts everything one user was given for one project at `level`. A row is
// marked only once its permissions are set, so a failure is tried again.
async function apply(pool, userId, projectId, level) {
  const rows = await ofUser(pool, userId);
  const mine = rows.filter(r => r.projectId === String(projectId));
  const roots = new Map();
  for (const r of mine) {
    const key = `${r.uid}\n${r.memberRoot}`;
    if (!roots.has(key)) roots.set(key, { uid: r.uid, workspace: r.workspace, root: r.memberRoot, folders: [] });
    roots.get(key).folders.push(r.folder);
  }
  for (const entry of roots.values()) {
    const stillUsed = rows
      .filter(r => r.projectId !== String(projectId) && r.access !== 'none' && r.workspace === entry.workspace)
      .map(r => r.memberRoot);
    await folderAccess.change({ ...entry, level, stillUsed });
    await query(pool, 'UPDATE slurm_project_folder SET access = ? WHERE project_id = ? AND user_id = ? AND member_root = ?',
      [level, String(projectId), userId, entry.root]);
  }
  if (roots.size) console.log(`[slurm] project ${projectId}: user ${userId} now has '${level}' on ${mine.length} folder(s) in project owners' storage`);
  return mine.length;
}

const failed = (userId, projectId) => err => {
  console.error(`[slurm] WARNING: project ${projectId}: could not update the folder access of user ${userId} (${err.message}). It will be tried again.`);
};

// A notice that somebody's access to a project changed. It only says whom to
// look at: what they may do is asked of core. When core cannot say, access is
// only ever taken away on the notice's word, never given. Resolves
// { folders, access }; throws when it has to be sent again.
function recheck(coreApi, pool, { projectId, userId, access }) {
  return serial(async () => {
    const level = await levelOf(coreApi, userId, projectId) || (access === 'none' ? 'none' : null);
    if (!level) throw new Error('core cannot say what this person may do in the project');
    return { folders: await apply(pool, userId, projectId, level), access: level };
  });
}

// Everything recorded, against what core says now.
async function sweep(coreApi, pool) {
  const rows = await query(pool, 'SELECT DISTINCT project_id AS projectId, user_id AS userId, access FROM slurm_project_folder', []);
  const seen = new Set();
  for (const row of rows) {
    const userId = Number(row.userId);
    const key = `${row.projectId}\n${userId}`;
    if (seen.has(key)) continue;
    await serial(async () => {
      const level = await levelOf(coreApi, userId, row.projectId);
      if (level && rows.some(r => r.projectId === row.projectId && Number(r.userId) === userId && r.access !== level)) {
        seen.add(key);
        await apply(pool, userId, row.projectId, level);
      }
    }).catch(failed(userId, row.projectId));
  }
}

// Runs the recheck now, in the background: one at a time, and once more if it
// is asked for while running.
let running = null;
let again = false;
function recheckSoon(coreApi, pool) {
  if (typeof coreApi.getProjectWorkspace !== 'function') return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await sweep(coreApi, pool);
    } while (again);
  })().catch(err => console.error(`[slurm] the project access recheck failed: ${err.message}`))
    .finally(() => { running = null; });
  return running;
}

// Also run at every job submit (routes/slurmApiRoutes.js).
function startRecheck(coreApi, pool) {
  if (typeof coreApi.getProjectWorkspace !== 'function') return null;
  const timer = setInterval(() => recheckSoon(coreApi, pool), RECHECK_MS);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { grantMember, recheck, sweep, recheckSoon, startRecheck, levelOf, RECHECK_MS };
