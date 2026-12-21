// Job submission hand-off for other modules (e.g. ABCFold) via the
// external API (backend/routes/slurmApiRoutes.js). workDir is an
// already-prepared directory holding SCRIPT_FILENAME and the job's input
// files. The job is submitted (and cancelled) as the submitting user's own
// server account, through slurmRunAs.js; the script runs with that account's
// rights, never the backend's.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');
const runAs = require('./slurmRunAs');
const slurmCli = require('./slurmCli');

const SCRIPT_FILENAME = 'submit.sh';
const STDOUT_FILENAME = 'slurm.out';
const STDERR_FILENAME = 'slurm.err';

// account: what slurmRunAs.prepare() answered. The launcher fixes the script
// and output names (the same as above), so whoever owns workDir always knows
// where to find them.
async function submitJob({ workDir, jobName, account }) {
  if (!workDir || typeof workDir !== 'string') {
    throw new Error(`workDir is required - an already-prepared directory containing ${SCRIPT_FILENAME}`);
  }
  const reply = await runAs.launch(account.name, { action: 'submit', workDir });
  return { jobId: reply.jobId, jobName: jobName || null };
}

async function getJobStatus(jobId) {
  if (!Number.isInteger(jobId) || jobId <= 0) {
    throw new Error(`invalid jobId: ${jobId}`);
  }
  const data = await new Promise((resolve, reject) => {
    execFile(config.sacctBin, ['-j', String(jobId), '--json'], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`'${config.sacctBin} -j ${jobId} --json' failed: ${stderr || err.message}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(new Error(`'${config.sacctBin} -j ${jobId} --json' returned unexpected output: ${parseErr.message}`));
      }
    });
  });
  const job = Array.isArray(data.jobs) ? data.jobs[0] : null;
  if (!job) {
    throw new Error(`unknown job id: ${jobId}`);
  }
  const status = {
    jobId,
    state: Array.isArray(job.state?.current) ? job.state.current.join('+') : 'UNKNOWN',
    reason: job.state?.reason || null,
    exitCode: job.exit_code?.return_code?.number ?? null,
    submittedAt: job.time?.submission ?? null,
    startedAt: job.time?.start ?? null,
    endedAt: job.time?.end ?? null,
    restarts: job.restart_cnt ?? 0
  };
  if (!isTerminalState(status.state)) return status;
  const alive = await stillAlive(jobId, status.state);
  return alive ? { ...status, ...alive } : { ...status, ...endDetails(job) };
}

// Slurm's { set, infinite, number } (or a plain number) as a number, else null.
function number(v) {
  if (typeof v === 'number') return v;
  return v && v.set && !v.infinite && typeof v.number === 'number' ? v.number : null;
}

// State words of a sacct record: job.state is { current: [...] }, a step's
// state is a list (or a bare word in older Slurm).
function stateWords(state) {
  const list = state && !Array.isArray(state) && typeof state === 'object' ? state.current : state;
  return [].concat(list || []).map(String);
}

// What a finished job adds to the plain answer, all optional: why it ended
// (signal, exit status, derived exit code), how long it ran, where, who
// cancelled it, and the state of each step (a step can be OUT_OF_MEMORY while
// the job itself is FAILED). A field Slurm did not record is null.
function endDetails(job) {
  const exit = job.exit_code || {};
  const derived = job.derived_exit_code || {};
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const words = [...new Set(steps.flatMap(st => stateWords(st.state)))];
  return {
    exitSignal: number(exit.signal && exit.signal.id),
    exitStatus: exit.status ? [].concat(exit.status).map(String) : null,
    derivedExitCode: number(derived.return_code),
    elapsedSeconds: number(job.time && job.time.elapsed),
    nodes: typeof job.nodes === 'string' && job.nodes ? job.nodes : null,
    cancelledBy: typeof job.kill_request_user === 'string' && job.kill_request_user ? job.kill_request_user : null,
    stepStates: words
  };
}

// The state of a job the controller holds that has not ended for good, or
// null. `job` is one of scontrol's or squeue's.
function aliveState(job) {
  const states = [].concat(job.job_state || []);
  const has = list => list.some(s => states.includes(s));
  const state = ['RUNNING', 'SUSPENDED', 'CONFIGURING', 'PENDING'].find(s => states.includes(s));
  if (state) return state;
  if (has(['REQUEUED', 'REQUEUE_HOLD', 'REQUEUE_FED', 'SPECIAL_EXIT'])) return 'PENDING';
  // being cleared off its node, with the requeue still to come
  return job.requeue && states.includes('COMPLETING') && has(['PREEMPTED', 'NODE_FAIL']) ? 'COMPLETING' : null;
}

// Accounting alone can call a requeued job finished: from a preemption (or a
// node failure) until the new run is recorded, its latest record is the ended
// one. So a finished answer is checked with the controller, which keeps the
// job. Resolves what to answer instead, or null when it really has ended.
async function stillAlive(jobId, recorded) {
  let data;
  try {
    data = await slurmCli.runJson(config.scontrolBin, ['show', 'job', String(jobId), '--json']);
    if (!Array.isArray(data.jobs)) throw new Error("'scontrol show job --json' returned no 'jobs' array");
  } catch (err) {
    // after these two a job may be requeued: better no answer than "finished"
    if (/PREEMPTED|NODE_FAIL/.test(recorded) && !/Invalid job id/i.test(err.message)) {
      throw new Error(`the controller could not be asked whether job ${jobId} was requeued: ${err.message}`);
    }
    return null;
  }
  const job = data.jobs.find(j => j.job_id === jobId); // none: long ended
  if (!job) return null;
  const state = aliveState(job);
  if (!state) return null;
  return {
    state,
    reason: job.state_reason || null,
    exitCode: null,
    // for a waiting job the controller's start time is only a forecast
    startedAt: state === 'RUNNING' ? job.start_time?.number ?? null : null,
    endedAt: null,
    restarts: job.restart_cnt ?? 0
  };
}

// Terminal Slurm job states - once a job is in any of these, scancel has
// nothing left to do. Matched against each '+'-joined component of
// getJobStatus().state.
const TERMINAL_STATES = new Set([
  'COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'NODE_FAIL', 'OUT_OF_MEMORY',
  'PREEMPTED', 'BOOT_FAIL', 'DEADLINE', 'REVOKED'
]);

function isTerminalState(state) {
  return String(state).split('+').some(s => TERMINAL_STATES.has(s));
}

// Cancels one job. Refuses (returns { alreadyFinished: true, state }) when
// the job is already in a terminal state, so scancel never runs against a
// finished job. `account` is the account the job was submitted as; without one
// (a job queued by an earlier version, which ran as the backend) scancel runs
// directly. jobId is validated as a positive integer, never a shell string.
async function cancelJob(jobId, account, { pendingOnly = false } = {}) {
  const status = await getJobStatus(jobId);
  if (isTerminalState(status.state)) {
    return { alreadyFinished: true, state: status.state };
  }
  if (pendingOnly) return cancelPending(jobId, account, status);
  if (account) {
    await runAs.launch(account.name, { action: 'cancel', jobId });
  } else {
    await scancelDirect(jobId, []);
  }
  return { alreadyFinished: false, jobId, state: 'CANCELLED' };
}

function scancelDirect(jobId, options) {
  return new Promise((resolve, reject) => {
    execFile(config.scancelBin, [...options, String(jobId)], (err, stdout, stderr) => {
      if (err) return reject(new Error(`scancel failed: ${(stderr || err.message).trim()}`));
      resolve();
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Cancels the job only while it is still pending: `scancel --state=PENDING`
// leaves a job that has started alone. Then asks Slurm what became of it, so
// the answer is "cancelled" or "had already started" (with its state), never a
// guess. Accounting can lag a moment behind the cancel, so a job still shown
// pending is asked again a few times.
async function cancelPending(jobId, account, before) {
  if (!/PENDING/.test(before.state)) return { cancelled: false, started: true, jobId, state: before.state };
  if (account) {
    await runAs.launch(account.name, { action: 'cancel_pending', jobId });
  } else {
    await scancelDirect(jobId, ['--state=PENDING']);
  }
  let after = await getJobStatus(jobId);
  for (let i = 0; i < PENDING_RECHECKS && /PENDING/.test(after.state); i++) {
    await sleep(PENDING_RECHECK_MS);
    after = await getJobStatus(jobId);
  }
  const cancelled = String(after.state).split('+').includes('CANCELLED');
  return { cancelled, started: !cancelled && !/PENDING/.test(after.state), jobId, state: after.state };
}
const PENDING_RECHECKS = 4;
const PENDING_RECHECK_MS = 500;

module.exports = { submitJob, getJobStatus, stillAlive, aliveState, cancelJob, isTerminalState, SCRIPT_FILENAME, STDOUT_FILENAME, STDERR_FILENAME };
