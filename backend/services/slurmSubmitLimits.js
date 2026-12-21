// The limits file read by the cluster's submission rule (deploy/job_submit_gpu_check.lua).
//
// slurmctld's job_submit.lua cannot ask sacctmgr, so this module keeps the
// GPU limits in a small Lua data file next to the rule, /etc/slurm/gpu_limits.lua:
// for every Slurm user (by user id) and each account of theirs, the most GPUs
// one job may ask for and whose limit that is. The rule refuses a job that
// asks for more, with a plain message, instead of letting it wait for ever.
//
// The file is written to the controller the same way the Config tab writes
// slurm.conf (SSH, `sudo -n install` on the exact path), whenever Slurm's
// accounting changes in MFF, when the backend starts, and every ten minutes
// (a change made by hand with sacctmgr). It is written only when it differs
// from what was written last. When the limits cannot be read, the old file
// stays; the rule lets a job through when anything about its user is missing.
const crypto = require('crypto');
const config = require('../config/slurmConfig');
const accounting = require('./slurmAccounting');
const { submitLimits } = require('./slurmGpuLimit');
const { runFile } = require('./slurmExec');
const { sshExec } = require('./sshExec');
const { sshProblem } = require('./sshSetup');

const FILE_NAME = 'gpu_limits.lua';
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const DIR_RE = /^\/[A-Za-z0-9_./-]{1,200}$/;
const EVERY_MS = 10 * 60 * 1000;
const SETTLE_MS = 2000;

const defaultDeps = {
  accounting,
  userId: async name => {
    const res = await runFile(config.getentBin, ['passwd', name], { timeout: 10000 });
    const uid = res.success ? Number(String(res.stdout).split(':')[2]) : NaN;
    return Number.isInteger(uid) && uid > 0 ? uid : null;
  },
  sshExec,
  now: () => new Date()
};

const luaString = text => `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// rows: [{ uid, name, defaultAccount, accounts: { account: { limit, by, from } } }]
function toLua(rows, generatedAt) {
  const lines = [
    '-- Written by the MFF Slurm module; do not edit by hand: the next change in MFF writes it again.',
    '-- For each user id: the most GPUs one job may ask for, per account, and whose limit it is.',
    '-- Read by job_submit.lua. A user or account missing here is let through.',
    `-- Written ${generatedAt.toISOString()}`,
    'return {',
    '  version = 1,',
    '  users = {'
  ];
  for (const r of [...rows].sort((a, b) => a.uid - b.uid)) {
    const accounts = Object.keys(r.accounts).sort().map(name => {
      const a = r.accounts[name];
      return `[${luaString(name)}] = { limit = ${a.limit}, by = ${luaString(a.by)}, from = ${luaString(a.from)} }`;
    });
    lines.push(`    [${r.uid}] = { name = ${luaString(r.name)}, default = ${luaString(r.defaultAccount)}, accounts = { ${accounts.join(', ')} } },`);
  }
  lines.push('  },', '}', '');
  return lines.join('\n');
}

// Everything but the time line, so an unchanged table is not written again.
const fingerprint = text => crypto.createHash('sha256').update(text.split('\n').filter(l => !l.startsWith('-- Written ')).join('\n')).digest('hex');

function remotePath() {
  if (!DIR_RE.test(config.confDir)) throw new Error('SLURM_CONF_DIR is not a plain absolute path');
  return `${config.confDir.replace(/\/+$/, '')}/${FILE_NAME}`;
}

let lastWritten = null;
let running = false;
let again = false;

// Reads the limits, and writes the file if they changed. Never throws:
// the result says what happened.
async function refresh(deps = defaultDeps) {
  if (running) { again = true; return { status: 'busy' }; }
  running = true;
  try {
    const problem = sshProblem({ needController: true });
    if (problem) return { status: 'not_set_up', detail: problem.message };
    let table;
    try {
      const [users, assocs] = await Promise.all([deps.accounting.getUsers(), deps.accounting.getAssociations()]);
      table = submitLimits({ users, assocs });
    } catch (err) {
      return { status: 'unreadable', detail: err.message };
    }
    const rows = [];
    for (const t of table) {
      if (!SAFE_NAME.test(t.name) || (t.defaultAccount && !SAFE_NAME.test(t.defaultAccount))) continue;
      const accounts = {};
      for (const [account, limit] of Object.entries(t.accounts)) {
        if (SAFE_NAME.test(account) && SAFE_NAME.test(limit.from)) accounts[account] = limit;
      }
      if (!Object.keys(accounts).length) continue;
      const uid = await deps.userId(t.name);
      if (uid !== null) rows.push({ uid, name: t.name, defaultAccount: t.defaultAccount, accounts });
    }
    const text = toLua(rows, deps.now());
    const print = fingerprint(text);
    if (print === lastWritten) return { status: 'unchanged', users: rows.length };
    const path = remotePath();
    const res = await deps.sshExec(config.controllerHost, config.confWriteCmd.split('{path}').join(path), { timeout: 30000, input: text });
    if (!res.success) return { status: 'not_written', detail: res.detail };
    lastWritten = print;
    return { status: 'written', users: rows.length };
  } finally {
    running = false;
    if (again) { again = false; setTimeout(() => refresh(deps).then(report), SETTLE_MS); }
  }
}

let lastReported = '';
function report(result) {
  if (!['not_set_up', 'unreadable', 'not_written'].includes(result.status)) { lastReported = ''; return; }
  const line = `[slurm] GPU limits file for the submission rule not written (${result.status}): ${result.detail}`;
  if (line !== lastReported) console.error(line);
  lastReported = line;
}

// Called once from backend/index.js.
function start() {
  let timer = null;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => refresh().then(report), SETTLE_MS);
  };
  accounting.onChange(soon);
  setTimeout(() => refresh().then(report), 30000);
  setInterval(() => refresh().then(report), EVERY_MS);
}

function reset() { lastWritten = null; running = false; again = false; lastReported = ''; }

module.exports = { start, refresh, toLua, fingerprint, reset, FILE_NAME };
