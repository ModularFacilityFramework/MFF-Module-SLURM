// SLURM's part of core's daily report (coreApi.registerDailyReport): the jobs
// that finished and failed on the day, what is running and waiting, and the
// nodes out of service. A node an administrator has accepted as it is
// (slurm_report_accepted) is not reported until its state or reason changes.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const holds = require('./slurmHolds');

const PAGE = '/dashboard?tab=slurm';
const DAYS = 14;
// A cancelled or preempted job is neither: somebody or something stopped it.
const FAILED = new Set(['FAILED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL', 'BOOT_FAIL', 'DEADLINE']);
const NODE_FAULTS = new Set(['NODE_FAIL', 'BOOT_FAIL']);
const DOWN_FLAGS = ['DOWN', 'FAIL', 'NOT_RESPONDING', 'UNKNOWN'];
// Running and waiting are read live: they belong to a day only just after it.
const LIVE_FOR_MS = 2 * 60 * 60 * 1000;

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// local time, as sacct takes it
const stamp = d => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const addDays = (date, n) => { const d = new Date(date); d.setDate(d.getDate() + n); return d; };
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Slurm's own text may hold year-first dates
const dayFirst = text => String(text).replace(/(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2})?)?/g,
  (m, y, mo, d, time) => `${d}/${mo}/${y}${time ? ` ${time}` : ''}`);

// 'down', 'drained' or null. Whole flags only: POWERED_DOWN is not DOWN.
function nodeFault(state) {
  const flags = String(state).split('+');
  if (flags.some(f => DOWN_FLAGS.includes(f))) return 'down';
  return flags.includes('DRAIN') ? 'drained' : null;
}

// ---------------------------------------------------------------- accepted --

const reasonKey = node => String(node.stateReason || '').slice(0, 500);

// The names of the given nodes accepted as they are now. An acceptance of a
// node that has since recovered, changed or gone is forgotten.
async function acceptedNodes(pool, nodes) {
  const conn = await pool.getConnection();
  try {
    const rows = await conn.query('SELECT node_name AS node, fault, reason FROM slurm_report_accepted');
    const byName = new Map(nodes.map(n => [n.name, n]));
    const still = new Set();
    for (const row of rows) {
      const node = byName.get(row.node);
      if (node && nodeFault(node.state) === row.fault && reasonKey(node) === row.reason) still.add(row.node);
      // no nodes at all is a failed reading, not every node gone
      else if (nodes.length) await conn.query('DELETE FROM slurm_report_accepted WHERE node_name = ?', [row.node]);
    }
    return still;
  } finally {
    conn.release();
  }
}

async function accept(pool, node, username) {
  const conn = await pool.getConnection();
  try {
    await conn.query(
      `INSERT INTO slurm_report_accepted (node_name, fault, reason, accepted_by) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE fault = VALUES(fault), reason = VALUES(reason), accepted_by = VALUES(accepted_by)`,
      [node.name, nodeFault(node.state), reasonKey(node), username]
    );
  } finally {
    conn.release();
  }
}

async function unaccept(pool, name) {
  const conn = await pool.getConnection();
  try {
    await conn.query('DELETE FROM slurm_report_accepted WHERE node_name = ?', [name]);
  } finally {
    conn.release();
  }
}

// -------------------------------------------------------------------- jobs --

// Every job (one row per allocation) seen between the two times: how it
// stands and when it ended.
function readJobs(from, to) {
  const args = ['-a', '-X', '-n', '-P', '-S', stamp(from), '-E', stamp(to), '-o', 'JobIDRaw,State,End'];
  return new Promise((resolve, reject) => {
    execFile(config.sacctBin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 40000, env: { ...process.env, SLURM_TIME_FORMAT: '%s' } }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`sacct failed: ${stderr || err.message}`));
      resolve(String(stdout).split('\n').filter(Boolean).map(line => {
        const [, state = '', end = ''] = line.split('|');
        // 'CANCELLED by 1000' is CANCELLED
        return { state: state.split(' ')[0], end: /^\d+$/.test(end) ? new Date(Number(end) * 1000) : null };
      }));
    });
  });
}

function perDay(jobs, first, to) {
  const days = [];
  for (let d = first; d < to; d = addDays(d, 1)) days.push(ymd(d));
  const byDay = new Map(days.map(day => [day, { finished: 0, failed: 0, nodeFault: 0 }]));
  for (const job of jobs) {
    if (!job.end || job.end < first || job.end >= to) continue;
    const tally = byDay.get(ymd(job.end));
    if (!tally) continue;
    if (job.state === 'COMPLETED') tally.finished++;
    else if (FAILED.has(job.state)) {
      tally.failed++;
      if (NODE_FAULTS.has(job.state)) tally.nodeFault++;
    }
  }
  return { days, byDay };
}

// ------------------------------------------------------------------ report --

function describe(node) {
  const by = holds.holders(node.stateReason);
  const why = by.length ? holds.why(node.stateReason) : node.stateReason;
  return `Node ${node.name} is ${nodeFault(node.state)}${by.length ? ` (held by ${by.join(', ')})` : ''}: ${dayFirst(why || 'no reason given')}`.slice(0, 200);
}

async function build({ day, from, to }, { pool, now = new Date() }) {
  const first = addDays(from, 1 - DAYS);
  const live = now - to <= LIVE_FOR_MS;
  const [history, cluster, queue] = await Promise.allSettled([
    readJobs(first, to),
    slurmCli.getNodes(),
    live ? slurmCli.getJobQueueSummary() : Promise.resolve(null)
  ]);
  // nothing readable: core says the module did not answer
  if (history.status === 'rejected' && cluster.status === 'rejected') throw history.reason;
  for (const r of [history, cluster, queue]) {
    if (r.status === 'rejected') console.error(`[slurm] daily report for ${day}: ${r.reason.message}`);
  }

  const nodes = cluster.status === 'fulfilled' ? cluster.value : [];
  const accepted = nodes.length ? await acceptedNodes(pool, nodes) : new Set();
  const out = nodes.filter(n => nodeFault(n.state) && !accepted.has(n.name))
    .sort((a, b) => nodeFault(a.state).localeCompare(nodeFault(b.state)) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const down = out.filter(n => nodeFault(n.state) === 'down').length;
  const drained = out.length - down;

  const jobs = history.status === 'fulfilled' ? perDay(history.value, first, to) : null;
  const today = jobs && jobs.byDay.get(day);
  const waiting = queue.status === 'fulfilled' ? queue.value : null;
  const unread = history.status === 'rejected' || cluster.status === 'rejected' || queue.status === 'rejected';

  if (!unread && !out.length && today && !today.finished && !today.failed && !(waiting && (waiting.running || waiting.pending))) return null;

  const parts = [];
  if (!today) parts.push('The job history could not be read.');
  else if (!today.finished && !today.failed) parts.push('No job finished or failed.');
  else {
    parts.push(`${count(today.finished, 'job')} finished and ${today.failed} failed${today.nodeFault ? ` (${today.nodeFault} because of a node)` : ''}.`);
  }
  if (waiting) parts.push(`${waiting.running} running and ${waiting.pending} waiting at the end of the day.`);
  else if (queue.status === 'rejected') parts.push('The job queue could not be read.');
  if (cluster.status === 'rejected') parts.push('The nodes could not be read.');
  else if (out.length) {
    const said = [down && `${count(down, 'node')} down`, drained && `${count(drained, 'node')} drained`].filter(Boolean).join(' and ');
    parts.push(`${said}.`);
  }

  const link = { label: 'SLURM Monitor', path: PAGE };
  const needs = out.map(n => ({ text: describe(n), link }));
  if (needs.length > 10) needs.splice(9, needs.length - 9, { text: `${needs.length - 9} more nodes are out of service.`, link });

  const figures = [];
  if (today) figures.push({ label: 'Finished', value: today.finished }, { label: 'Failed', value: today.failed });
  if (waiting) figures.push({ label: 'Running', value: waiting.running }, { label: 'Waiting', value: waiting.pending });

  let light = 'ok';
  if (down) light = 'problem';
  else if (drained || unread || (today && today.nodeFault)) light = 'watch';

  return {
    light,
    sentence: parts.join(' ').slice(0, 300),
    needs,
    figures,
    links: [link],
    ...(jobs ? {
      graph: {
        type: 'bars',
        title: `Jobs per day, last ${DAYS} days`,
        labels: jobs.days,
        series: [
          { name: 'Finished', values: jobs.days.map(d => jobs.byDay.get(d).finished), bad: false },
          { name: 'Failed', values: jobs.days.map(d => jobs.byDay.get(d).failed), bad: true }
        ]
      }
    } : {})
  };
}

module.exports = { build, nodeFault, acceptedNodes, accept, unaccept };
