// Read-only views behind GET /external/queue, /external/job-state/:jobId and
// /external/cluster-state (made for the local AI's tools, usable by any
// module). What a caller may see is decided HERE, from two inputs only:
// whether they are staff, and their Slurm user name (= MFF user name).
//
// The rule: server information stays with developers, administrators and
// facility staff. A normal user sees their own jobs, anonymous totals and
// per-partition figures - never another person's job, a host name (except
// the node(s) of their own running job), a node's state reason, or the AI
// card. Nobody gets working directories, scripts, command lines or
// environment: every field is picked by name below, nothing from Slurm's
// JSON is passed through.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const { isTerminalState, stillAlive } = require('./slurmJobs');
const submitted = require('./slurmSubmitted');

const STAFF_ROLES = ['developer', 'administrator', 'facility_manager', 'facility_staff'];

function isStaff(user) {
  return ((user && user.roles) || []).some(r => STAFF_ROLES.includes(r));
}

const sameUser = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

// Whose job it is. A job this module recorded belongs to the MFF user (by id)
// who sent it, also after their user name changed; it stays under the server
// account it was sent as. Anything else is matched by name, and a matching name
// is not enough for a recorded job: names can be given again. Returns
// (slurmUserName, ids) -> boolean for the caller. A database error is thrown,
// never ignored.
async function ownership(pool, allIds, { username, userId }) {
  const wanted = [...new Set(allIds.filter(Boolean))];
  const records = new Map();
  if (wanted.length > 0) {
    const conn = await pool.getConnection();
    try {
      const rows = await conn.query(
        `SELECT job_id AS jobId, submitted_by_user_id AS userId, run_as AS runAs FROM slurm_submitted_job WHERE job_id IN (${wanted.map(() => '?').join(',')})`,
        wanted
      );
      for (const r of rows) records.set(Number(r.jobId), r);
    } finally {
      conn.release();
    }
    // records still waiting to be written count too
    for (const id of wanted) {
      const waiting = submitted.unrecordedRow(id);
      if (waiting !== undefined) records.set(Number(id), waiting);
    }
  }
  return (slurmUser, ids) => {
    const found = ids.map(id => records.get(Number(id))).filter(Boolean);
    if (found.some(r => Number(r.userId) !== Number(userId))) return false;
    return sameUser(slurmUser, username) || found.some(r => sameUser(slurmUser, r.runAs));
  };
}

// Slurm's numbers come as { set, infinite, number } (or as plain numbers).
function num(v) {
  if (typeof v === 'number') return v;
  if (!v || v.infinite || !v.set) return null;
  return v.number;
}

// Epoch seconds; Slurm uses 0 for "not yet".
const time = v => num(v) || null;

const stateText = s => (Array.isArray(s) ? s.join('+') : String(s || 'UNKNOWN'));

// A pending reason can name nodes ("ReqNodeNotAvail,
// UnavailableNodes:..."), so a normal user only ever gets the leading code
// word. Staff get the text as it is.
function reasonFor(text, staff) {
  const s = String(text || '').trim();
  if (!s || s === 'None') return null;
  if (staff) return s;
  const code = s.match(/^[A-Za-z][A-Za-z0-9_]*(?=$|[\s,:;(])/);
  return code ? code[0] : null;
}

// 'cpu=4,mem=24000M,node=1,gres/gpu=1,gres/aicard=1' -> { cpu: '4', ... }
function parseTres(text) {
  const out = {};
  for (const part of String(text || '').split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function memToMb(text) {
  const m = String(text || '').match(/^(\d+(?:\.\d+)?)([KMGT])?$/);
  if (!m) return null;
  const factor = { K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 }[m[2] || 'M'];
  return Math.round(Number(m[1]) * factor);
}

// One squeue job. `showNodes`: whether this caller may see where it runs.
function jobView(job, { staff, own }) {
  const state = stateText(job.job_state);
  const pending = state.split('+').includes('PENDING');
  const running = state.split('+').includes('RUNNING');
  const alloc = parseTres(job.tres_alloc_str);
  const tres = Object.keys(alloc).length ? { ...parseTres(job.tres_req_str), ...alloc } : parseTres(job.tres_req_str);
  const arrayJobId = num(job.array_job_id) || null;
  const view = {
    jobId: job.job_id,
    arrayJobId,
    arrayTaskId: arrayJobId ? num(job.array_task_id) : null,
    arrayTasks: arrayJobId && job.array_task_string ? job.array_task_string : null,
    name: job.name || '',
    state,
    reason: reasonFor((staff && job.state_description) || job.state_reason, staff),
    partition: job.partition || '',
    // 'gres/gpu' only: the AI card is a GRES of its own and is not counted.
    gpus: Number(tres['gres/gpu']) || 0,
    cpus: tres.cpu !== undefined ? Number(tres.cpu) : num(job.cpus),
    memMb: memToMb(tres.mem),
    submittedAt: time(job.submit_time),
    // For a pending job squeue's start_time is only a forecast.
    startedAt: pending ? null : time(job.start_time),
    timeLimitMin: num(job.time_limit),
    nodes: (staff || (own && running)) && job.nodes ? job.nodes : null
  };
  if (staff) {
    view.user = job.user_name || null;
    view.account = job.account || null;
  }
  return view;
}

// scope 'own' (everyone) or 'all' (staff only - the route enforces that).
// Under 'own' even staff get the plain own-job view plus nothing about
// anyone else; user/account appear only with scope 'all'.
async function getQueue({ username, userId, staff, scope, pool }) {
  const data = await slurmCli.runJson(config.squeueBin, ['--json']);
  if (!Array.isArray(data.jobs)) throw new Error("unexpected 'squeue --json' shape - no 'jobs' array");
  const has = (job, s) => stateText(job.job_state).split('+').includes(s);
  const all = scope === 'all' && staff;
  const idsOf = j => [j.job_id, num(j.array_job_id)];
  let jobs;
  if (all) {
    jobs = data.jobs.map(j => jobView(j, { staff: true, own: false }));
  } else {
    const isOwn = await ownership(pool, data.jobs.flatMap(idsOf), { username, userId });
    jobs = data.jobs.filter(j => isOwn(j.user_name, idsOf(j))).map(j => jobView(j, { staff: false, own: true }));
  }
  return {
    scope: all ? 'all' : 'own',
    totals: {
      running: data.jobs.filter(j => has(j, 'RUNNING')).length,
      pending: data.jobs.filter(j => has(j, 'PENDING')).length
    },
    jobs,
    generatedAt: new Date().toISOString()
  };
}

const JOB_ID_RE = /^([1-9]\d{0,9})(?:_(\d{1,9}))?$/;

function sacctJobs(id) {
  return new Promise((resolve, reject) => {
    // -a: other users' jobs too; ownership is decided here, not by which OS
    // user the backend happens to run as.
    execFile(config.sacctBin, ['-a', '-j', id, '--json'], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`sacct failed: ${stderr || err.message}`));
      try {
        const data = JSON.parse(stdout);
        if (!Array.isArray(data.jobs)) throw new Error("no 'jobs' array");
        resolve(data.jobs);
      } catch (parseErr) {
        reject(new Error(`sacct returned unexpected output: ${parseErr.message}`));
      }
    });
  });
}

// One job's state, from Slurm's accounting (so jobs sent with sbatch on the
// command line are included). Returns null both when there is no such job
// and when it is not this caller's to see, so the two cannot be told apart.
// `ownOnly` (?scope=own) answers staff exactly like anybody else.
async function getJobState(id, { username, userId, staff, ownOnly, pool }) {
  const match = JOB_ID_RE.exec(id);
  if (!match) throw new Error(`invalid jobId: ${id}`);
  const [, base, task] = match;
  const jobs = await sacctJobs(id);
  // For an array id sacct returns every task: take exactly what was asked.
  const job = task === undefined
    ? jobs.find(j => j.job_id === Number(base))
    : jobs.find(j => j.array && j.array.job_id === Number(base) && num(j.array.task_id) === Number(task));
  if (!job) return null;
  const seesAll = staff && !ownOnly;
  if (!seesAll) {
    const ids = [job.job_id, job.array && job.array.job_id];
    const isOwn = await ownership(pool, ids, { username, userId });
    if (!isOwn(job.user, ids)) return null;
  }
  const recorded = stateText(job.state && job.state.current);
  // a requeued job is not finished, whatever accounting still says
  const alive = isTerminalState(recorded) ? await stillAlive(job.job_id, recorded) : null;
  const state = alive ? alive.state : recorded;
  const t = job.time || {};
  return {
    jobId: job.job_id,
    state,
    reason: reasonFor(alive ? alive.reason : job.state && job.state.reason, seesAll),
    // Slurm reports 0 before a job has ended; only a finished job has one.
    exitCode: isTerminalState(state) ? num(job.exit_code && job.exit_code.return_code) : null,
    submittedAt: time(t.submission),
    startedAt: time(alive ? alive.startedAt : t.start),
    endedAt: alive ? null : time(t.end)
  };
}

// 'gpu:a:2(IDX:0,2-3),gpu:b:0(IDX:N/A)' -> 2. The brackets hold commas, so
// they go before the list is split.
const gpusIn = gres => slurmCli.gpuCountFromGres(String(gres || '').replace(/\([^)]*\)/g, ''));

// Per partition for any Slurm user; per node for staff only. Partitions can
// share nodes, so the figures must not be added up across partitions.
async function getClusterState({ staff }) {
  const [nodeData, partitionData, defaults] = await Promise.all([
    slurmCli.runJson(config.scontrolBin, ['show', 'node', '--json']),
    slurmCli.runJson(config.scontrolBin, ['show', 'partition', '--json']),
    slurmCli.getDefaultPartitions()
  ]);
  if (!Array.isArray(nodeData.nodes) || !Array.isArray(partitionData.partitions)) {
    throw new Error('unexpected scontrol --json shape');
  }
  const nodes = nodeData.nodes.map(n => {
    const state = stateText(n.state);
    return {
      name: n.name,
      state,
      stateReason: n.reason || null,
      partitions: Array.isArray(n.partitions) ? n.partitions : [],
      gpusTotal: gpusIn(n.gres),
      gpusUsed: gpusIn(n.gres_used),
      cpusTotal: n.cpus || 0,
      cpusUsed: n.alloc_cpus || 0,
      up: !slurmCli.isProblemState(state) && !state.includes('NOT_RESPONDING')
    };
  });
  const sum = (list, f) => list.reduce((total, n) => total + f(n), 0);
  const partitions = partitionData.partitions.map(p => {
    const members = nodes.filter(n => n.partitions.includes(p.name));
    const up = members.filter(n => n.up);
    const configured = stateText(p.partition && p.partition.state);
    return {
      name: p.name,
      // where a job with no --partition goes; null: it could not be read
      isDefault: defaults ? defaults.has(p.name) : null,
      state: members.length > 0 && up.length === 0 ? 'DOWN' : configured,
      nodesUp: up.length,
      nodesDown: members.length - up.length,
      gpusTotal: sum(members, n => n.gpusTotal),
      gpusFree: sum(up, n => Math.max(0, n.gpusTotal - n.gpusUsed)),
      cpusTotal: sum(members, n => n.cpusTotal),
      cpusFree: sum(up, n => Math.max(0, n.cpusTotal - n.cpusUsed))
    };
  });
  const result = { partitions, generatedAt: new Date().toISOString() };
  if (staff) result.nodes = nodes.map(({ up, ...n }) => n);
  return result;
}

module.exports = { STAFF_ROLES, isStaff, getQueue, getJobState, getClusterState, JOB_ID_RE, reasonFor };
