// How many jobs stand, in one read. Core hands jobStates() to the other
// modules' daily report parts (coreApi.registerJobStates), which run with
// nobody signed in. It answers for job ids only: no user names, job names or
// paths.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const slurmJobs = require('./slurmJobs');

const MAX_IDS = 1000;
const FAILED = ['FAILED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL', 'BOOT_FAIL', 'DEADLINE'];

// One row per allocation, as accounting has it. `args` picks which jobs.
function readRecords(args) {
  const all = ['-a', '-X', '-n', '-P', ...args, '-o', 'JobID,JobIDRaw,State,Start,End,Reason,Restarts,JobName'];
  return new Promise((resolve, reject) => {
    execFile(config.sacctBin, all, { maxBuffer: 64 * 1024 * 1024, timeout: 15000, env: { ...process.env, SLURM_TIME_FORMAT: '%s' } }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`sacct failed: ${stderr || err.message}`));
      const time = v => (/^\d+$/.test(v) && Number(v) > 0 ? Number(v) : null);
      resolve(String(stdout).split('\n').filter(Boolean).map(line => {
        // the job's name is last: it may hold the separator
        const [id = '', raw = '', state = '', start = '', end = '', reason = '', restarts = '', ...name] = line.split('|');
        return {
          id, raw,
          // 'CANCELLED by 1000' is CANCELLED
          state: state.split(' ')[0],
          startedAt: time(start),
          endedAt: time(end),
          reason: reason && reason !== 'None' ? reason : null,
          restarts: Number(restarts) || 0,
          name: name.join('|')
        };
      }));
    });
  });
}

// What the controller still holds as running or waiting, one entry per job or
// array task.
async function readLive() {
  const data = await slurmCli.runJson(config.squeueBin, ['--json']);
  if (!Array.isArray(data.jobs)) throw new Error("unexpected 'squeue --json' shape - no 'jobs' array");
  const number = v => (v && typeof v === 'object' ? (v.set === false ? null : v.number) : v ?? null);
  const live = [];
  for (const job of data.jobs) {
    const state = slurmJobs.aliveState(job);
    if (!state) continue;
    const arrayId = number(job.array_job_id) || null;
    const task = arrayId ? number(job.array_task_id) : null;
    live.push({
      id: !arrayId ? String(job.job_id) : task === null ? `${arrayId}_[]` : `${arrayId}_${task}`,
      raw: String(job.job_id),
      arrayId,
      state,
      // for a waiting job the controller's start time is only a forecast
      startedAt: state === 'RUNNING' ? number(job.start_time) || null : null,
      endedAt: null,
      reason: job.state_reason && job.state_reason !== 'None' ? job.state_reason : null,
      restarts: job.restart_cnt ?? 0
    });
  }
  return live;
}

// Several tasks of one array as one answer: it runs while any task runs, has
// failed when one failed and none is left.
const rank = state => {
  if (state === 'RUNNING') return 0;
  if (!slurmJobs.isTerminalState(state)) return 1;
  if (FAILED.includes(state)) return 2;
  return state === 'COMPLETED' ? 4 : 3;
};

function combine(jobId, rows) {
  const first = [...rows].sort((a, b) => rank(a.state) - rank(b.state))[0];
  const starts = rows.map(r => r.startedAt).filter(Boolean);
  const ongoing = rank(first.state) < 2;
  const ends = rows.map(r => r.endedAt).filter(Boolean);
  return {
    jobId,
    state: first.state,
    startedAt: starts.length ? Math.min(...starts) : null,
    endedAt: !ongoing && ends.length ? Math.max(...ends) : null,
    reason: first.reason,
    // put back after a preemption or a node failure, or preempted: not a failure
    requeued: rows.some(r => r.state === 'PREEMPTED' || (!slurmJobs.isTerminalState(r.state) && (r.restarts > 0 || r.state === 'REQUEUED')))
  };
}

async function jobStates(jobIds) {
  if (!Array.isArray(jobIds) || jobIds.length > MAX_IDS || !jobIds.every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error(`jobIds must be a list of at most ${MAX_IDS} job numbers`);
  }
  const ids = [...new Set(jobIds)];
  if (!ids.length) return [];
  // both, or no answer: accounting alone can call a requeued job failed
  const [records, live] = await Promise.all([readRecords(['-j', ids.join(',')]), readLive()]);
  const rows = [];
  for (const jobId of ids) {
    const own = r => r.id === String(jobId) || r.id.startsWith(`${jobId}_`) || r.id.startsWith(`${jobId}+`);
    let recorded = records.filter(own);
    // the number of one array task
    if (!recorded.length) recorded = records.filter(r => r.raw === String(jobId));
    const alive = live.filter(j => j.arrayId === jobId || j.raw === String(jobId));
    const byTask = new Map(recorded.map(r => [r.id, r]));
    // what the controller holds wins over an ended record of the same task
    for (const j of alive) byTask.set(j.id, { ...j, restarts: Math.max(j.restarts, byTask.get(j.id)?.restarts || 0) });
    if (byTask.size) rows.push(combine(jobId, [...byTask.values()]));
  }
  return rows;
}

module.exports = { jobStates, readRecords, readLive, FAILED, MAX_IDS };
