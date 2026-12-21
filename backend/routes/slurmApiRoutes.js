// External, other-module-facing API surface - bridged through a future
// coreApi.slurm.* wrapper core builds on its own side (modules never call
// each other directly, same pattern as coreApi.listRoles()). Deliberately
// separate from slurmRoutes.js, which is this module's own UI-facing
// surface: different access model (see requireSlurmAccess below) and a
// different, externally-committed contract - see the "External API for
// other modules" section in docs/MFF-Module-SLURM_slurm-config.md.
const express = require('express');
const slurmCli = require('../services/slurmCli');
const slurmJobs = require('../services/slurmJobs');
const submitted = require('../services/slurmSubmitted');
const workDirs = require('../services/slurmWorkDir');
const runAs = require('../services/slurmRunAs');
const folderAccess = require('../services/slurmFolderAccess');
const projectAccess = require('../services/slurmProjectAccess');
const serviceJobs = require('../services/slurmServiceJobs');
const gpuLimits = require('../services/slurmGpuLimit');
const readonly = require('../services/slurmReadonly');
const { getSlurmAccess } = require('../services/slurmUsers');

module.exports = function buildRouter(coreApi) {
  const router = express.Router();

  // Gates every route below on actual Slurm registration, not an mff-core
  // role - a person can be a valid app user without ever having been
  // provisioned a real cluster account, and vice versa. Distinct 403 from
  // the mff-core role check above so callers (and ABCFold's UI) can tell
  // "you're not a Slurm user" apart from "you're not allowed to see this
  // specific job".
  //
  // The 403 names the MFF user name that was actually checked, both in
  // `message` (so callers like ABCFold can show it unchanged) and as a
  // separate `username` field, plus a machine-readable `reason`:
  // not_slurm_user | no_association | blocked (blocked only for POST /jobs).
  function requireSlurmAccess(options = {}) {
    return async (req, res, next) => {
      try {
        const access = await getSlurmAccess(req.user && req.user.username, options);
        if (!access.ok) {
          return res.status(403).json({
            error: 'No Slurm access',
            reason: access.reason,
            username: access.username,
            message: access.message
          });
        }
        next();
      } catch (err) {
        res.status(502).json({
          error: 'Failed to verify Slurm access',
          username: String((req.user && req.user.username) || ''),
          message: `Could not check Slurm access for MFF user '${(req.user && req.user.username) || ''}': ${err.message}`
        });
      }
    };
  }
  const slurmAccess = requireSlurmAccess();
  const slurmAccessForSubmit = requireSlurmAccess({ forSubmit: true });

  // GET /api/slurm/external/resource-profile?gpuCount=N - the admin-
  // configured partition/gres/cpus/mem/time policy for a job requesting N
  // GPUs (Job Profiles tab manages these rows). null if no profile has
  // been configured for that exact count.
  router.get('/resource-profile', coreApi.authenticateToken, slurmAccess, async (req, res) => {
    const gpuCount = Number(req.query.gpuCount);
    if (!Number.isInteger(gpuCount) || gpuCount < 0) {
      return res.status(400).json({ error: 'gpuCount query param must be a non-negative integer' });
    }
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query(
        'SELECT gpu_count AS gpuCount, partition_name AS `partition`, gres, cpus_per_task AS cpusPerTask, mem, time FROM slurm_resource_profile WHERE gpu_count = ?',
        [gpuCount]
      );
      res.json(rows[0] || null);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch resource profile', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/slurm/external/my-gpu-limit - how many GPUs the CALLING user is
  // allowed, and which limit sets that number (services/slurmGpuLimit.js).
  // Only ever the caller's own: nothing in the request can name another user.
  router.get('/my-gpu-limit', coreApi.authenticateToken, slurmAccess, async (req, res) => {
    try {
      const limit = await gpuLimits.getGpuLimit(req.user.username);
      res.json({ ...limit, generatedAt: new Date().toISOString() });
    } catch (err) {
      console.error(`[slurm] could not read the GPU limit of '${req.user.username}': ${err.message}`);
      res.status(502).json({ error: 'Failed to read the GPU limit', message: 'The GPU limit could not be read from Slurm (see the backend log).' });
    }
  });

  // GET /api/slurm/external/gpu-capacity - how many GPUs the cluster has, for
  // the finance module's "allocated vs real" total. Not gated on being a
  // Slurm user (finance staff need not be): any of the finance staff roles
  // will do. The route is in the manifest's publicRoutes, so core's
  // module-level access gate for slurm does NOT apply: a module must be able
  // to use another module even when the user has no grant on it (and finance
  // cannot list slurm in `requires`, that would be circular). Because core
  // then lets the request through untouched, the handler authenticates the
  // bearer token itself (authenticateToken -> 401 without a valid login) and
  // checks the role, so it is never anonymous.
  router.get('/gpu-capacity', coreApi.authenticateToken,
    coreApi.checkRole(coreApi.staffRoles), async (req, res) => {
      try {
        const cap = await slurmCli.getGpuCapacity();
        res.json({
          totalGpus: cap.totalGpus,
          availableGpus: cap.availableGpus,
          basis: 'every node defined in Slurm (availableGpus: only nodes that are not down, drained or not responding)',
          nodes: cap.nodes,
          nodesWithGpus: cap.nodesWithGpus,
          generatedAt: new Date().toISOString()
        });
      } catch (err) {
        res.status(502).json({ success: false, error: 'Failed to read the GPU capacity', message: err.message });
      }
    });

  // GET /api/slurm/external/gpu-partitions - which partitions have GPUs,
  // their model, and per-node count (see slurmCli.getGpuPartitions()).
  router.get('/gpu-partitions', coreApi.authenticateToken, slurmAccess, async (req, res) => {
    try {
      res.json(await slurmCli.getGpuPartitions(coreApi.pool));
    } catch (err) {
      res.status(502).json({ error: 'Failed to query GPU partitions', message: err.message });
    }
  });

  // The submit route does not rely on anyone else having parsed its body:
  // express.json() does nothing if it is already parsed. Express 5 leaves
  // req.body undefined when no parser ran, so nothing below may assume it.
  const parseJson = express.json();
  const jsonBody = (req, res, next) => parseJson(req, res, err => {
    if (!err) return next();
    refuseSubmit(req, res, 'bad_body', `The request body could not be read as JSON (${err.message}).`, err.status || 400);
  });

  // The cancel route reads an optional { "pendingOnly": true }. A body that
  // cannot be read is refused, never taken as "no option": that could cancel a
  // running job the caller meant to leave alone.
  const cancelBody = (req, res, next) => parseJson(req, res, err => {
    if (!err) return next();
    res.status(err.status || 400).json({ error: 'Failed to cancel job', reason: 'bad_body', message: `The request body could not be read as JSON (${err.message}). Nothing was cancelled.` });
  });

  // A request without a usable body is the caller's (or the bridge's) fault:
  // say what is wrong and what arrived. Nothing has been submitted.
  function refuseSubmit(req, res, reason, problem, status = 400) {
    const received = `Content-Type: ${req.headers['content-type'] || 'none'}, Content-Length: ${req.headers['content-length'] || 'none'}`;
    console.error(`[slurm] job submission refused (${reason}) for '${(req.user && req.user.username) || ''}'${req.delegatedFrom ? ` via ${req.delegatedFrom}` : ''}: ${problem} Received ${received}.`);
    res.status(status).json({
      error: 'Failed to submit job',
      reason,
      message: `${problem} Send JSON { "workDir": "...", "jobName": "..." (optional), "projectId": 12 (optional) } with Content-Type: application/json (with core's callModule: opts.body). Received ${received}. Nothing was submitted.`
    });
  }

  function checkSubmitBody(req, res, next) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) {
      return refuseSubmit(req, res, 'no_body', 'The request has no JSON body.');
    }
    if (typeof body.workDir !== 'string' || !body.workDir.trim()) {
      return refuseSubmit(req, res, 'bad_work_dir', 'workDir is required: the path of an already-prepared job directory containing submit.sh.');
    }
    if (body.kind !== undefined && body.kind !== null && !serviceJobs.isKind(body.kind)) {
      return refuseSubmit(req, res, 'bad_kind', `Unknown kind of job. Leave kind out, or use: ${Object.keys(serviceJobs.KINDS).join(', ')}.`);
    }
    // checked before sbatch: a bad value must not break the record afterwards
    if (body.jobName !== undefined && body.jobName !== null && typeof body.jobName !== 'string') {
      return refuseSubmit(req, res, 'bad_job_name', 'jobName must be text when given.');
    }
    if (body.projectId !== undefined && body.projectId !== null && !workDirs.isProjectId(body.projectId)) {
      return refuseSubmit(req, res, 'bad_project_id', 'projectId must be the id of a project (a positive whole number, or letters, digits, - and _) when given.');
    }
    next();
  }

  // Refusals about who is calling or which folder (services/slurmWorkDir.js)
  // and about the account the job would run as (services/slurmRunAs.js).
  function refusePolicy(req, res, err) {
    if (!(err instanceof workDirs.Refused) && !(err instanceof runAs.RunAsRefused)) {
      console.error(`[slurm] could not check a job submission: ${err.message}`);
      return res.status(502).json({ error: 'Failed to submit job', message: 'The job folder could not be checked (see the backend log). Nothing was submitted.' });
    }
    console.error(`[slurm] job submission refused (${err.reason}) for '${(req.user && req.user.username) || ''}'${req.delegatedFrom ? ` via ${req.delegatedFrom}` : ''}: ${err.message}${req.body && typeof req.body.workDir === 'string' ? ` workDir: ${JSON.stringify(req.body.workDir.slice(0, 600))}` : ''}`);
    res.status(err.status).json({ error: 'Failed to submit job', reason: err.reason, message: `${err.message} Nothing was submitted.` });
  }

  // first of all: only the named modules, through core, may submit
  const namedCaller = (req, res, next) => {
    try {
      req.submitCaller = workDirs.callerOf(req);
    } catch (err) {
      return refusePolicy(req, res, err);
    }
    next();
  };

  // POST /api/slurm/external/jobs - submit a job on the calling user's
  // behalf. Body: { workDir, jobName?, projectId? }. workDir is an already-prepared
  // directory, holding a submit.sh script (slurmJobs.js's SCRIPT_FILENAME)
  // and the job's input files. Only the modules named in slurmWorkDir.js may
  // call it, each only with a folder inside its own base in the submitting
  // user's workspace, or, with projectId, the submitter's folder for that
  // project in the project owner's workspace. The job runs as the submitting user's own server account
  // (slurmRunAs.js), which is given access to that folder
  // (slurmFolderAccess.js). This module never creates a file there and never
  // reads a file's content.
  // A service job is the facility's, not the sender's: the sender need not be
  // a Slurm user. Asked for by another module than its own, it is treated as
  // an ordinary request here and refused further down.
  // An administrator or developer may continue somebody else's run: it is then
  // that person's job, so it is their Slurm access that counts.
  const submitGate = async (req, res, next) => {
    if (serviceJobs.isService(req.body && req.body.kind, req.submitCaller)) return next();
    if (!coreApi.isAdministrator(req.user) || !req.body || typeof req.body.workDir !== 'string') return slurmAccessForSubmit(req, res, next);
    try {
      req.previousRun = await workDirs.previousRun(coreApi.pool, req.submitCaller, req.body.workDir, req.user.id);
      if (req.previousRun) {
        const access = await getSlurmAccess(req.previousRun.user.username, { forSubmit: true });
        if (!access.ok) return res.status(403).json({ error: 'No Slurm access', reason: access.reason, username: access.username, message: access.message });
        return next();
      }
    } catch (err) {
      console.error(`[slurm] could not check whose run is being continued: ${err.message}`);
      return res.status(502).json({ error: 'Failed to submit job', message: 'Whose run this is could not be checked (see the backend log). Nothing was submitted.' });
    }
    return slurmAccessForSubmit(req, res, next);
  };

  router.post('/jobs', coreApi.authenticateToken, namedCaller, jsonBody, submitGate, checkSubmitBody, async (req, res) => {
    const { workDir, jobName, kind, projectId } = req.body;
    // every submit also rechecks the project folders given so far (after the
    // answer: it never holds up the job)
    res.once('finish', () => projectAccess.recheckSoon(coreApi, coreApi.pool));
    if (kind) return submitService(req, res, kind);
    let checked;
    let account;
    // whose job this is: the caller's, or the person whose run is continued
    const previous = req.previousRun;
    const owner = previous ? previous.user : req.user;
    try {
      checked = previous
        ? await workDirs.checkPreviousDir(req.submitCaller, workDir, previous, projectId)
        : await workDirs.checkWorkDir(coreApi, req, req.submitCaller, workDir, projectId);
      // first that this account may run jobs at all, only then touch the folder
      account = await runAs.prepare(previous ? { username: previous.runAs } : req.user);
      // a project member in the owner's storage: recorded, so it can be taken back
      if (checked.root) await projectAccess.grantMember({ coreApi, pool: coreApi.pool, checked, projectId, userId: owner.id, uid: account.uid });
      else await folderAccess.grant({ ...checked, uid: account.uid });
    } catch (err) {
      return refusePolicy(req, res, err);
    }
    let result;
    try {
      result = await slurmJobs.submitJob({ workDir: checked.dir, jobName, account });
    } catch (err) {
      // no answer in time: the job may be queued, so never "nothing was
      // submitted", and a status a caller does not retry by itself
      if (err.reason === 'slurm_timeout') {
        console.error(`[slurm] job submission for '${req.user.username}' had no answer: ${err.message}`);
        return res.status(409).json({ error: 'Failed to submit job', reason: err.reason, message: err.message });
      }
      if (err instanceof runAs.RunAsRefused && err.reason !== 'sbatch_failed') return refusePolicy(req, res, err);
      return res.status(400).json({ error: 'Failed to submit job', message: `sbatch failed: ${err.message}` });
    }
    if (previous) {
      console.log(`[slurm] job ${result.jobId}: '${req.user.username}' continued a run of '${owner.username}' from ${JSON.stringify(workDir)}`);
    }
    return answerQueued(res, result.jobId, {
      jobId: result.jobId, userId: owner.id, username: owner.username, jobName: result.jobName, workDir, runAs: account.name
    });
  });

  async function submitService(req, res, kind) {
    if (!serviceJobs.isService(kind, req.submitCaller)) {
      return refusePolicy(req, res, new workDirs.Refused('caller_not_allowed',
        `Jobs of kind '${kind}' can only be submitted by module '${serviceJobs.KINDS[kind]}', through core.`));
    }
    const { workDir, jobName } = req.body;
    let result;
    try {
      result = await serviceJobs.submit({ workDir: await serviceJobs.checkPrecomputeDir(workDir), jobName });
    } catch (err) {
      if (err.reason === 'slurm_timeout') {
        console.error(`[slurm] service job submission for '${req.user.username}' had no answer: ${err.message}`);
        return res.status(409).json({ error: 'Failed to submit job', reason: err.reason, message: err.message });
      }
      if (err instanceof workDirs.Refused) return refusePolicy(req, res, err);
      console.error(`[slurm] service job submission for '${req.user.username}' failed: ${err.message}`);
      return res.status(400).json({ error: 'Failed to submit job', message: `sbatch failed: ${err.message}` });
    }
    console.log(`[slurm] service job ${result.jobId} (${kind}) submitted for '${req.user.username}' from ${JSON.stringify(workDir)}`);
    return answerQueued(res, result.jobId, {
      jobId: result.jobId, userId: req.user.id, username: req.user.username, jobName: result.jobName, workDir, runAs: null, kind
    });
  }

  // From here the job is queued: whatever happens to the record, the answer is
  // its id, never an error that would make the caller submit it again.
  async function answerQueued(res, jobId, row) {
    if (await submitted.record(coreApi.pool, row)) return res.json({ jobId });
    return res.json({
      jobId,
      recorded: false,
      warning: `Job ${jobId} is queued - do not submit it again. The Slurm module could not save its record yet and keeps trying.`
    });
  }

  // POST /api/slurm/external/project-access - the science module says that
  // somebody's access to a project changed (a share, a new owner, a deleted
  // project), one person per call: { projectId, userId, access }. What the
  // person was given in project owners' folders is set to what core says they
  // may do now (slurmProjectAccess.js). Anything but 200: send it again.
  const fromScience = (req, res, next) => {
    const background = req.user && req.user.backgroundBy;
    if (req.delegatedFrom !== 'science' || (background && background !== 'science')) {
      return res.status(403).json({ success: false, reason: 'caller_not_allowed', message: 'Only the science module, through core, may report project access changes.' });
    }
    next();
  };
  router.post('/project-access', coreApi.authenticateToken, fromScience, jsonBody, async (req, res) => {
    const { projectId, userId, access } = req.body || {};
    if (!workDirs.isProjectId(projectId) || !Number.isSafeInteger(userId) || userId <= 0 || !['write', 'read', 'none'].includes(access)) {
      return res.status(400).json({ success: false, reason: 'bad_body', message: 'Send { projectId, userId, access } with access write, read or none.' });
    }
    try {
      res.json({ success: true, ...await projectAccess.recheck(coreApi, coreApi.pool, { projectId, userId, access }) });
    } catch (err) {
      console.error(`[slurm] WARNING: project ${projectId}: could not update the folder access of user ${userId} (${err.message}).`);
      res.status(503).json({ success: false, reason: 'not_updated', message: 'The folder access could not be updated just now (see the backend log). Send it again.' });
    }
  });

  // Shared ownership check for every /jobs/:jobId* route below - a job's
  // original submitter or an mff-core admin, distinct from
  // requireSlurmAccess above (that one asks "are you a Slurm user at all",
  // this one asks "is this your job"). Throws an Error carrying
  // statusCode/publicError for the route handler to turn into a response,
  // rather than duplicating the same 404/403 shape three times.
  async function recordedJob(jobId) {
    // a record still waiting to be written comes first, and needs no database
    const waiting = submitted.unrecordedRow(jobId);
    if (waiting !== undefined) return { submittedByUserId: waiting.userId, runAs: waiting.runAs, kind: waiting.kind };
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query(
        'SELECT submitted_by_user_id AS submittedByUserId, run_as AS runAs, kind FROM slurm_submitted_job WHERE job_id = ?',
        [jobId]
      );
      return rows[0];
    } finally {
      conn.release();
    }
  }

  async function loadOwnedJob(jobId, req) {
    const submittedJob = await recordedJob(jobId);
    if (!submittedJob) {
      const err = new Error(`No job submitted through this API with id ${jobId}`);
      err.statusCode = 404;
      err.publicError = 'Unknown job';
      throw err;
    }
    const isAdmin = coreApi.isAdministrator(req.user);
    // a service job belongs to its module, which decides who among its users may
    // see or cancel it; otherwise only an administrator may
    const allowed = submittedJob.kind
      ? serviceJobs.isService(submittedJob.kind, req.delegatedFrom)
      : submittedJob.submittedByUserId === req.user.id;
    if (!allowed && !isAdmin) {
      const err = new Error('You may only access jobs you submitted.');
      err.statusCode = 403;
      err.publicError = 'Not your job';
      throw err;
    }
    return submittedJob;
  }

  function parseJobId(req, res) {
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) {
      res.status(400).json({ error: 'jobId must be a positive integer' });
      return null;
    }
    return jobId;
  }

  // A job is followed by user id: its sender still reaches it after their user
  // name changed, though the new name may not be a Slurm user.
  const sentUnderAnotherName = (job, user) => !job.kind && !!job.runAs && job.submittedByUserId === user.id &&
    job.runAs.toLowerCase() !== String(user.username).toLowerCase();

  // Else as on submission: a Slurm user, except that its own module's callers
  // need not be one for a service job, and an administrator or developer need
  // not be one to follow or cancel anybody's job (it runs, and is cancelled, as
  // the account it was submitted as).
  const jobGate = async (req, res, next) => {
    if (coreApi.isAdministrator(req.user)) return next();
    const jobId = Number(req.params.jobId);
    if (Number.isInteger(jobId) && jobId > 0) {
      try {
        const job = await recordedJob(jobId);
        if (job && (serviceJobs.isService(job.kind, req.delegatedFrom) || sentUnderAnotherName(job, req.user))) return next();
      } catch (err) {
        return res.status(502).json({ error: 'Failed to check the job', message: 'The record of the job could not be read (see the backend log).' });
      }
    }
    return slurmAccess(req, res, next);
  };

  // GET /api/slurm/external/jobs/:jobId - status of a previously-submitted job.
  router.get('/jobs/:jobId', coreApi.authenticateToken, jobGate, async (req, res) => {
    const jobId = parseJobId(req, res);
    if (jobId === null) return;
    try {
      await loadOwnedJob(jobId, req);
      res.json(await slurmJobs.getJobStatus(jobId));
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.publicError, message: err.message });
      res.status(502).json({ error: 'Failed to fetch job status', message: err.message });
    }
  });

  // POST /api/slurm/external/jobs/:jobId/cancel - scancel a previously-
  // submitted job. Same access checks, in the same order, as the status
  // route above. 409 (and no scancel) if the job already reached a
  // terminal state. With { "pendingOnly": true } (body, or ?pendingOnly=true)
  // the job is cancelled only while it is still pending (scancel
  // --state=PENDING) and the answer is always 200 { cancelled, started,
  // jobId, state }: cancelled true, or started true when it had already
  // started or finished (then nothing was cancelled).
  router.post('/jobs/:jobId/cancel', coreApi.authenticateToken, jobGate, cancelBody, async (req, res) => {
    const jobId = parseJobId(req, res);
    if (jobId === null) return;
    try {
      const job = await loadOwnedJob(jobId, req);
      // cancelled as the account it runs as (also when an administrator
      // cancels it)
      const account = job.runAs ? { name: job.runAs } : null;
      const flag = v => v === true || v === 'true' || v === '1';
      const pendingOnly = flag(req.body && req.body.pendingOnly) || flag(req.query && req.query.pendingOnly);
      const result = await slurmJobs.cancelJob(jobId, account, { pendingOnly });
      if (pendingOnly) {
        const { cancelled, started, state } = result.alreadyFinished
          ? { cancelled: false, started: true, state: result.state } : result;
        return res.json({ jobId, cancelled, started, state });
      }
      if (result.alreadyFinished) {
        return res.status(409).json({ error: 'Job already finished', state: result.state });
      }
      res.json({ jobId: result.jobId, state: result.state });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.publicError, message: err.message });
      if (err instanceof runAs.RunAsRefused) {
        return res.status(err.status).json({ error: 'Failed to cancel job', reason: err.reason, message: err.message });
      }
      res.status(502).json({ error: 'Failed to cancel job', message: err.message });
    }
  });

  // ---- Read-only views (queue, one job's state, cluster state) ----
  // Made for the local AI's tools. Who sees what is decided in
  // services/slurmReadonly.js. Staff (developer, administrator,
  // facility_manager, facility_staff) need no Slurm account; everyone else
  // must be a Slurm user with an association. A Slurm failure is logged
  // here and answered with a fixed text: command errors can carry host
  // names and paths.
  function slurmUnavailable(res, what, err) {
    console.error(`[slurm] ${what} failed: ${err.message}`);
    res.status(502).json({ error: 'Slurm unavailable', message: `Could not read ${what} from Slurm.` });
  }

  async function slurmUserOrStaff(req, res, next) {
    if (coreApi.isStaff(req.user)) return next();
    try {
      const access = await getSlurmAccess(req.user && req.user.username);
      if (!access.ok) {
        return res.status(403).json({ error: 'No Slurm access', reason: access.reason, username: access.username, message: access.message });
      }
      next();
    } catch (err) {
      slurmUnavailable(res, 'your Slurm access', err);
    }
  }

  // GET /api/slurm/external/queue[?scope=own|all] - the caller's own jobs
  // (default) plus anonymous cluster totals; scope=all is staff only.
  router.get('/queue', coreApi.authenticateToken, slurmUserOrStaff, async (req, res) => {
    const scope = req.query.scope === undefined ? 'own' : req.query.scope;
    if (scope !== 'own' && scope !== 'all') {
      return res.status(400).json({ error: "scope must be 'own' or 'all'" });
    }
    const staff = coreApi.isStaff(req.user);
    if (scope === 'all' && !staff) {
      return res.status(403).json({ error: 'Not allowed', reason: 'staff_only', message: 'Only facility staff, administrators and developers can see other people\'s jobs.' });
    }
    try {
      res.json(await readonly.getQueue({ username: req.user.username, userId: req.user.id, staff, scope, pool: coreApi.pool }));
    } catch (err) {
      slurmUnavailable(res, 'the queue', err);
    }
  });

  // ?scope=own on job-state and cluster-state asks for the ordinary user's
  // view whatever the caller's role (the local AI's Standard level). Left
  // out, the role decides. Anything else is refused, so that a mistyped
  // value can never give the wider view. Returns null after answering 400.
  function ownScopeAsked(req, res) {
    const { scope } = req.query;
    if (scope === undefined) return false;
    if (scope === 'own') return true;
    res.status(400).json({ error: "scope must be 'own', or left out" });
    return null;
  }

  // GET /api/slurm/external/job-state/:jobId[?scope=own] (123 or 123_4) - any
  // job for staff without scope=own, otherwise only the caller's own. "No
  // such job" and "not yours" are the same 404.
  router.get('/job-state/:jobId', coreApi.authenticateToken, slurmUserOrStaff, async (req, res) => {
    const { jobId } = req.params;
    if (!readonly.JOB_ID_RE.test(jobId)) {
      return res.status(400).json({ error: 'jobId must be a job number, or number_task for an array task' });
    }
    const ownOnly = ownScopeAsked(req, res);
    if (ownOnly === null) return;
    try {
      const job = await readonly.getJobState(jobId, {
        username: req.user.username, userId: req.user.id, staff: coreApi.isStaff(req.user), ownOnly, pool: coreApi.pool
      });
      if (!job) return res.status(404).json({ error: 'Unknown job', message: `There is no job ${jobId} that you can see.` });
      res.json(job);
    } catch (err) {
      slurmUnavailable(res, 'the job', err);
    }
  });

  // GET /api/slurm/external/cluster-state[?scope=own] - per partition; staff
  // also get each node, unless they asked for scope=own.
  router.get('/cluster-state', coreApi.authenticateToken, slurmUserOrStaff, async (req, res) => {
    const ownOnly = ownScopeAsked(req, res);
    if (ownOnly === null) return;
    try {
      res.json(await readonly.getClusterState({ staff: coreApi.isStaff(req.user) && !ownOnly }));
    } catch (err) {
      slurmUnavailable(res, 'the cluster state', err);
    }
  });

  // No file-listing/download routes here on purpose: this module never
  // reads or serves files out of a job's working directory. Whoever
  // provisions workDir owns serving its contents back to a caller.

  return router;
};
