// SLURM's part of core's daily report (coreApi.registerDailyReport): the jobs
// that finished and failed on the day, what is running and waiting, and the
// nodes out of service. A cancelled or preempted job is neither finished nor
// failed: somebody or something stopped it. A node an administrator has accepted as it is
// (slurm_report_accepted) is not reported until its state or reason changes.
const slurmCli = require('./slurmCli');
const holds = require('./slurmHolds');
const { readRecords, readLive, FAILED } = require('./slurmJobStates');

const PAGE = '/dashboard?tab=slurm';
const DAYS = 7;
// this many failures of one kind are reported by name, as a problem
const MANY = 5;
// reasons Slurm gives when it takes a node out by itself
const AUTOMATIC = /kill task failed|prolog|epilog|batch job complete failure|duplicate jobid|health check|^NHC|not responding|unexpectedly rebooted|^low |count (reported )?(too )?low|lower than configured|invalid|^gres\//i;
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

// Ended badly on each day of the window. `alive`: the task ids the controller
// still holds, which accounting may show as ended while they are being requeued.
function perDay(records, alive, first, to) {
  const days = [];
  for (let d = first; d < to; d = addDays(d, 1)) days.push(ymd(d));
  const byDay = new Map(days.map(day => [day, { finished: 0, failed: [] }]));
  for (const job of records) {
    if (!job.endedAt || alive.has(job.id)) continue;
    const ended = new Date(job.endedAt * 1000);
    if (ended < first || ended >= to) continue;
    const tally = byDay.get(ymd(ended));
    if (!tally) continue;
    if (job.state === 'COMPLETED') tally.finished++;
    else if (FAILED.includes(job.state)) tally.failed.push(job);
  }
  return { days, byDay };
}

// What a job's name says it is: 'cryoSPARC jobs of P93', 'relion jobs'.
function kindOf(name) {
  const project = /^(.+?)_P(\d+)_J\d+$/.exec(name);
  if (project) return `${project[1] === 'cryosparc' ? 'cryoSPARC' : project[1]} jobs of P${project[2]}`;
  return `${String(name).replace(/(?:[-_.]J?\d+)+$/i, '') || 'unnamed'} jobs`.slice(0, 80);
}

// The kinds with many failures, the largest first.
function groups(failed) {
  const found = new Map();
  for (const job of failed) found.set(kindOf(job.name), (found.get(kindOf(job.name)) || 0) + 1);
  return [...found].filter(([, n]) => n >= MANY).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// ------------------------------------------------------------------ report --

// A drain somebody chose, as against one Slurm made after an error.
const onPurpose = node => holds.holders(node.stateReason).length > 0 || !AUTOMATIC.test(String(node.stateReason || ''));

function describe(node) {
  const by = holds.holders(node.stateReason);
  const why = by.length ? holds.why(node.stateReason) : node.stateReason;
  return `Node ${node.name} is ${nodeFault(node.state)}${by.length ? ` (held by ${by.join(', ')})` : ''}: ${dayFirst(why || 'no reason given')}`.slice(0, 200);
}

function nodesPart(nodes, out, accepted) {
  const down = out.filter(n => nodeFault(n.state) === 'down').length;
  const drained = out.length - down;
  const up = nodes.length - out.length - accepted;
  const left = accepted ? `${accepted} left out on purpose` : '';
  if (!out.length && !accepted) return nodes.length === 1 ? 'the node is up' : `all ${nodes.length} nodes are up`;
  if (!out.length) return `${up} of ${nodes.length} nodes are up (${left})`;
  return `${up} of ${nodes.length} nodes are up (${[down && `${down} down`, drained && `${drained} drained`, left].filter(Boolean).join(', ')})`;
}

async function build({ day, from, to }, { pool, now = new Date() }) {
  const first = addDays(from, 1 - DAYS);
  const live = now - to <= LIVE_FOR_MS;
  const [history, cluster, queue] = await Promise.allSettled([
    readRecords(['-S', stamp(first), '-E', stamp(to)]),
    slurmCli.getNodes(),
    readLive()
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

  const alive = queue.status === 'fulfilled' ? queue.value : [];
  const jobs = history.status === 'fulfilled' ? perDay(history.value, new Set(alive.map(j => j.id)), first, to) : null;
  const today = jobs && jobs.byDay.get(day);
  const waiting = live && queue.status === 'fulfilled'
    ? { running: alive.filter(j => j.state === 'RUNNING').length, pending: alive.filter(j => j.state === 'PENDING').length }
    : null;

  // one sentence: the day's jobs, what is left, the nodes
  let said = 'the job history could not be read';
  if (today && !today.finished && !today.failed.length) said = 'no job finished or failed';
  else if (today) said = `${count(today.finished, 'job')} finished and ${today.failed.length} failed`;
  if (waiting) said += `, ${waiting.running} running and ${waiting.pending} waiting`;
  else if (queue.status === 'rejected') said += ', the job queue could not be read';
  said += `; ${cluster.status === 'fulfilled' ? nodesPart(nodes, out, accepted.size) : 'the nodes could not be read'}.`;

  const link = { label: 'SLURM Monitor', path: PAGE };
  const many = today ? groups(today.failed) : [];
  const needs = out.map(n => ({ text: describe(n), link }));
  if (needs.length > 7) needs.splice(6, needs.length - 6, { text: `${needs.length - 6} more nodes are out of service.`, link });
  needs.push(...many.slice(0, 3).map(([kind, n]) => ({ text: `${n} ${kind} failed.`, link })));

  const figures = [];
  const figure = (label, n) => figures.push({ label, value: String(n) });
  if (today) { figure('Finished', today.finished); figure('Failed', today.failed.length); }
  if (waiting) { figure('Running', waiting.running); figure('Waiting', waiting.pending); }

  const unread = [history, cluster, queue].some(r => r.status === 'rejected');
  let light = 'ok';
  if (many.length || out.some(n => nodeFault(n.state) === 'down' || !onPurpose(n))) light = 'problem';
  else if (out.length || unread || (today && today.failed.some(j => NODE_FAULTS.has(j.state)))) light = 'watch';

  return {
    light,
    sentence: (said[0].toUpperCase() + said.slice(1)).slice(0, 300),
    needs,
    figures,
    links: [link],
    ...(jobs ? {
      graph: {
        type: 'bars',
        title: 'Jobs per day',
        labels: jobs.days,
        series: [
          { name: 'Finished', values: jobs.days.map(d => jobs.byDay.get(d).finished), bad: false },
          { name: 'Failed', values: jobs.days.map(d => jobs.byDay.get(d).failed.length), bad: true }
        ]
      }
    } : {})
  };
}

module.exports = { build, nodeFault, acceptedNodes, accept, unaccept };
