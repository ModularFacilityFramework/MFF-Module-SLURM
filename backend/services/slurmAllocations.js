// GPU allocations -> Slurm access.
//
// The finance module records GPU allocations: lines of (core group, number of
// GPUs, start date, end date), many lines per group. This module reads them
// (coreApi.callModuleAsUser -> finance, see fetchAllocations) and makes each
// mapped group's Slurm account match: the account's GrpTRES gres/gpu limit is
// the TOTAL of the group's lines active today (start <= today <= end, both
// inclusive, end may be open). It runs daily (scheduler below), on demand
// from the Allocations tab, and every change is written to the Audit tab.
//
// Safety rules, all deliberate:
//  - Finance unreachable / refused / answering with something unexpected, or
//    no lines at all: NOTHING is changed (never "no data" -> "0 GPUs").
//  - A group is only touched through an explicit mapping, or when its name
//    equals a Slurm account name (case-insensitive, nothing fuzzy). A group
//    with no matching account is flagged and skipped, never guessed.
//  - A line with bad data (not a whole number >= 1, bad dates) blocks that
//    group's account for the run: under-granting silently is worse than
//    waiting for the data to be fixed.
//  - Only the gres/gpu entry of GrpTRES is written; other entries are kept.
//  - The daily run is off until an administrator switches it on (Allocations
//    tab), so the first run is always one somebody looked at.
const config = require('../config/slurmConfig');
const accounting = require('./slurmAccounting');
const V = require('./slurmValidate');
const { logAdmin } = require('./slurmAudit');

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_GPUS = 100000;

// ------------------------------------------------------------- dates ----

function ymd(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

function validDate(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function addDays(s, n) {
  const m = DATE_RE.exec(s);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// A valid yyyy-mm-dd day as a number, so lines order by the real date.
function dayTime(s) {
  const m = DATE_RE.exec(s);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : Infinity;
}

// ------------------------------------------------------------- lines ----

// Validates finance's answer. Returns { lines, problems, unassigned } where
// `lines` only holds usable lines and `problems` names every unusable one.
function parseLines(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.lines)) {
    throw new Error("unexpected answer from finance: no 'lines' array");
  }
  const lines = [];
  const problems = [];
  const unassigned = [];
  for (const raw of data.lines) {
    const id = raw && raw.id !== undefined ? raw.id : null;
    const why = [];
    const gpus = raw ? raw.gpus : undefined;
    if (typeof gpus !== 'number' || !Number.isInteger(gpus) || gpus < 1 || gpus > MAX_GPUS) why.push(`gpus must be a whole number from 1 to ${MAX_GPUS}`);
    if (!raw || !validDate(raw.startDate)) why.push('startDate is missing or not a real date');
    const endOk = raw && (raw.endDate === null || raw.endDate === undefined || validDate(raw.endDate));
    if (!endOk) why.push('endDate is not a real date or empty');
    if (!why.length && raw.endDate && raw.endDate < raw.startDate) why.push('endDate is before startDate');
    const groupId = raw && Number.isInteger(raw.groupId) && raw.groupId > 0 ? raw.groupId : null;
    const line = {
      id,
      groupId,
      // finance sends "Group #<id>" with groupNameKnown:false until core can
      // list groups: that is a placeholder, not a name to match or store.
      groupName: raw && typeof raw.groupName === 'string' && raw.groupNameKnown !== false ? raw.groupName : '',
      gpus: why.length ? null : gpus,
      startDate: raw ? raw.startDate : null,
      endDate: raw && raw.endDate ? raw.endDate : null,
      label: raw && typeof raw.label === 'string' ? raw.label.slice(0, 200) : '',
      datesAssumed: !!(raw && raw.datesAssumed === true)
    };
    if (groupId === null) { unassigned.push({ id, reason: 'no core group', gpus: raw ? raw.gpus : null }); continue; }
    if (why.length) { problems.push({ id, groupId, groupName: line.groupName, reason: why.join('; ') }); continue; }
    lines.push(line);
  }
  // finance also totals each group for the date it was asked about; kept to
  // cross-check our own arithmetic (see computeView).
  const financeTotals = {};
  if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      if (g && Number.isInteger(g.groupId) && g.groupId > 0 && Number.isInteger(g.activeGpus)) financeTotals[g.groupId] = g.activeGpus;
    }
  }
  const financeDate = typeof data.date === 'string' ? data.date : null;
  return { lines, problems, unassigned, financeTotals, financeDate };
}

function activeOn(line, day) {
  return line.startDate <= day && (line.endDate === null || day <= line.endDate);
}

function lineState(line, today) {
  if (activeOn(line, today)) return 'active';
  return line.startDate > today ? 'upcoming' : 'expired';
}

function quotaAt(lines, day) {
  return lines.filter(l => activeOn(l, day)).reduce((n, l) => n + l.gpus, 0);
}

// The next day after `today` on which this group's total changes.
function nextChange(lines, today) {
  const days = new Set();
  for (const l of lines) {
    if (l.startDate > today) days.add(l.startDate);
    if (l.endDate !== null) { const after = addDays(l.endDate, 1); if (after > today) days.add(after); }
  }
  const now = quotaAt(lines, today);
  for (const day of [...days].sort()) {
    const q = quotaAt(lines, day);
    if (q !== now) return { date: day, quota: q };
  }
  return null;
}

// ---------------------------------------------------------- slurm side ----

// gres/gpu (untyped) entry of an account's GrpTRES string, as a number or null.
function currentGpuLimit(grpTres) {
  if (!grpTres) return null;
  const map = V.parseTres(grpTres, 'GrpTRES');
  if (!map.has('gres/gpu')) return null;
  const n = Number(map.get('gres/gpu'));
  return n === -1 ? null : n;
}

// GrpTRES string with gres/gpu set to `quota` and every other entry kept.
function grpTresWithGpu(grpTres, quota) {
  const map = grpTres ? V.parseTres(grpTres, 'GrpTRES') : new Map();
  map.set('gres/gpu', String(quota));
  return [...map].map(([k, v]) => `${k}=${v}`).join(',');
}

// -------------------------------------------------------------- the view ----

// Pure: finance lines + stored mappings + Slurm accounts -> what every group
// maps to, what it gets today, and what each account would change to.
function computeView({ lines, problems = [], unassigned = [], mappings = [], accounts = [], today, financeTotals = {}, financeDate = null }) {
  const accountByLower = new Map();
  for (const a of accounts) accountByLower.set(a.name.toLowerCase(), a);
  const accountByName = new Map(accounts.map(a => [a.name, a]));
  const mapByGroup = new Map(mappings.map(m => [m.groupId, m]));

  const groupIds = new Set([...lines.map(l => l.groupId), ...problems.map(p => p.groupId), ...mappings.map(m => m.groupId)]);
  const names = new Map();
  // Finance's name (the group's current core name) wins; the name stored with
  // a mapping is only a fallback. A group whose name nobody knows (finance
  // sends null until core can list groups) is shown as "group <id>" and is
  // never matched to an account by name.
  for (const m of mappings) if (m.groupName) names.set(m.groupId, m.groupName);
  for (const l of lines) if (l.groupName) names.set(l.groupId, l.groupName);
  for (const p of problems) if (p.groupName && !names.has(p.groupId)) names.set(p.groupId, p.groupName);
  const badGroups = new Set(problems.map(p => p.groupId));

  const groups = [...groupIds].map(groupId => {
    const own = lines.filter(l => l.groupId === groupId);
    const nameKnown = names.has(groupId);
    const groupName = names.get(groupId) || `group ${groupId}`;
    const stored = mapByGroup.get(groupId) || null;
    let status;
    let account = null;
    let source = null;
    let suggestion = null;
    if (stored && stored.ignored) {
      status = 'ignored';
      source = 'manual';
    } else if (stored && stored.account) {
      source = 'manual';
      account = stored.account;
      status = accountByName.has(account) ? 'mapped' : 'account_missing';
    } else {
      const same = nameKnown ? accountByLower.get(groupName.toLowerCase()) : null;
      if (same) { account = same.name; source = 'name'; status = 'mapped'; suggestion = same.name; } else status = 'unmapped';
    }
    const quotaToday = quotaAt(own, today);
    const problemList = problems.filter(p => p.groupId === groupId);
    // Finance totals the same lines for the same day; a different figure
    // means the two sides read the data differently - do not apply it.
    if (financeDate === today && financeTotals[groupId] !== undefined && financeTotals[groupId] !== quotaToday && !badGroups.has(groupId)) {
      problemList.push({ id: '-', groupId, groupName, reason: `finance reports ${financeTotals[groupId]} GPUs active today for this group but its lines add up to ${quotaToday}` });
    }
    if (problemList.length && status === 'mapped') status = 'data_problem';
    const sorted = [...own].sort((a, b) => dayTime(a.startDate) - dayTime(b.startDate) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
    return {
      groupId,
      groupName,
      status,
      source,
      account,
      suggestion,
      nameKnown,
      quotaToday,
      nextChange: nextChange(own, today),
      problems: problemList,
      datesAssumed: own.some(l => l.datesAssumed),
      lines: sorted.map(l => ({ id: l.id, label: l.label, gpus: l.gpus, startDate: l.startDate, endDate: l.endDate, state: lineState(l, today), datesAssumed: l.datesAssumed }))
    };
  }).sort((a, b) => a.groupName.localeCompare(b.groupName));

  // One entry per Slurm account that at least one group maps to; groups
  // sharing an account add up.
  const byAccount = new Map();
  for (const g of groups) {
    if (!g.account || g.status === 'ignored' || g.status === 'account_missing') continue;
    if (!byAccount.has(g.account)) byAccount.set(g.account, { account: g.account, quota: 0, groupIds: [], blocked: null });
    const e = byAccount.get(g.account);
    e.quota += g.quotaToday;
    e.groupIds.push(g.groupId);
    if (g.status === 'data_problem') e.blocked = `unusable allocation line(s) for '${g.groupName}': ${g.problems.map(p => `${p.id === '-' ? '' : `#${p.id} `}${p.reason}`).join(' | ')}`;
  }
  const accountRows = [...byAccount.values()].map(e => {
    const slurm = accountByName.get(e.account);
    let current = null;
    let currentError = null;
    try { current = currentGpuLimit(slurm ? slurm.grpTres : ''); } catch (err) { currentError = err.message; }
    return { ...e, grpTres: slurm ? slurm.grpTres : '', currentGpu: current, currentError, change: !e.blocked && !currentError && current !== e.quota };
  }).sort((a, b) => a.account.localeCompare(b.account));
  for (const g of groups) {
    const row = g.account ? accountRows.find(r => r.account === g.account) : null;
    g.accountCurrentGpu = row ? row.currentGpu : null;
    g.accountQuota = row ? row.quota : null;
    g.inSync = row ? !row.change && !row.blocked : null;
  }
  return { date: today, groups, accounts: accountRows, problems, unassigned };
}

// ------------------------------------------------------- stored settings ----

async function withConn(pool, fn) {
  const conn = await pool.getConnection();
  try { return await fn(conn); } finally { conn.release(); }
}

async function loadMappings(pool) {
  return withConn(pool, async conn => {
    const rows = await conn.query('SELECT group_id AS groupId, group_name AS groupName, account, ignored FROM slurm_group_account');
    return rows.map(r => ({ groupId: Number(r.groupId), groupName: r.groupName, account: r.account || null, ignored: !!r.ignored }));
  });
}

async function saveMapping(pool, { groupId, groupName, account, ignored }, user) {
  if (!Number.isInteger(groupId) || groupId <= 0) throw new V.ValidationError('groupId must be a positive whole number');
  const name = String(groupName || '').slice(0, 255);
  let acct = null;
  if (account) {
    acct = V.name(account, 'account');
    const accounts = await accounting.getAccounts();
    if (!accounts.some(a => a.name === acct)) throw new V.ValidationError(`unknown Slurm account '${acct}'`);
  }
  await withConn(pool, async conn => {
    if (!acct && !ignored) {
      await conn.query('DELETE FROM slurm_group_account WHERE group_id = ?', [groupId]);
    } else {
      await conn.query(
        `INSERT INTO slurm_group_account (group_id, group_name, account, ignored, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE group_name = VALUES(group_name), account = VALUES(account), ignored = VALUES(ignored), updated_by = VALUES(updated_by)`,
        [groupId, name, ignored ? null : acct, !!ignored, user.username]
      );
    }
  });
  return { groupId, account: ignored ? null : acct, ignored: !!ignored };
}

async function loadSettings(pool) {
  return withConn(pool, async conn => {
    const rows = await conn.query('SELECT auto_enabled AS autoEnabled, sync_hour AS syncHour, actor_user_id AS actorUserId FROM slurm_allocation_settings WHERE id = 1');
    const r = rows[0];
    return r ? { autoEnabled: !!r.autoEnabled, syncHour: Number(r.syncHour), actorUserId: r.actorUserId === null || r.actorUserId === undefined ? null : Number(r.actorUserId) }
      : { autoEnabled: false, syncHour: 1, actorUserId: null };
  });
}

async function saveSettings(pool, { autoEnabled, syncHour, actorUserId }, user) {
  const hour = Number(syncHour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new V.ValidationError('syncHour must be a whole number from 0 to 23');
  await withConn(pool, conn => conn.query(
    `INSERT INTO slurm_allocation_settings (id, auto_enabled, sync_hour, actor_user_id, updated_by)
     VALUES (1, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE auto_enabled = VALUES(auto_enabled), sync_hour = VALUES(sync_hour), actor_user_id = VALUES(actor_user_id), updated_by = VALUES(updated_by)`,
    [!!autoEnabled, hour, actorUserId === undefined ? null : actorUserId, user.username]
  ));
  return { autoEnabled: !!autoEnabled, syncHour: hour, actorUserId: actorUserId === undefined ? null : actorUserId };
}

async function recordRun(pool, run) {
  try {
    await withConn(pool, conn => conn.query(
      `INSERT INTO slurm_allocation_run (trigger_type, run_date, status, summary, changed, errors, username)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [run.trigger, run.date, run.status, String(run.summary || '').slice(0, 60000), run.changed || 0, run.errors || 0, run.username]
    ));
  } catch (err) {
    console.error(`[slurm] failed to record allocation run: ${err.message}`);
  }
}

async function listRuns(pool, limit = 20) {
  return withConn(pool, async conn => {
    const rows = await conn.query(
      `SELECT id, trigger_type AS triggerType, run_date AS runDate, status, summary, changed, errors, username, created_at AS createdAt
       FROM slurm_allocation_run ORDER BY created_at DESC, id DESC LIMIT ?`, [Math.min(Math.max(Number(limit) || 20, 1), 100)]);
    return rows.map(r => ({ ...r, id: Number(r.id), changed: Number(r.changed), errors: Number(r.errors) }));
  });
}

// --------------------------------------------------------------- finance ----

// Asks the finance module for its allocation lines. `callModuleAsUser` is
// coreApi's: it never throws and returns {ok,status,data,error[,refused,reason]}.
async function fetchAllocations(callModuleAsUser, userId, date = ymd()) {
  if (!userId) throw new Error('nobody is set to act for the scheduled run - open the Allocations tab and press Sync now once');
  const res = await callModuleAsUser(userId, 'finance', 'GET', config.allocationsPath, { params: { date }, timeoutMs: 20000 });
  if (!res) throw new Error('core did not answer');
  if (res.refused) throw new Error(`core refused the call to finance (${res.reason}${res.error ? `: ${res.error}` : ''})`);
  if (!res.ok) throw new Error(`finance answered ${res.status || 'nothing'}: ${res.error || (res.data && res.data.message) || 'no detail'} - is the finance module installed, updated and allowed (requires/actsAsUsers)?`);
  return parseLines(res.data);
}

// ------------------------------------------------------------------ sync ----

// One pass: fetch, compute, and (unless dryRun) apply. Returns a result the
// UI shows as is: { status, message, date, changed:[...], unchanged, skipped:[...], errors:[...] }.
async function runSync({ pool, callModuleAsUser, trigger, actor, dryRun = false, today = ymd() }, deps = {}) {
  const d = { accounting, logAdmin, ...deps };
  const result = { status: 'ok', message: '', date: today, dryRun, changed: [], unchanged: [], members: [], skipped: [], errors: [] };
  const finish = async (status, message) => {
    result.status = status;
    result.message = message;
    if (!dryRun) {
      await recordRun(pool, {
        trigger, date: today, status, summary: message, changed: result.changed.length, errors: result.errors.length,
        username: actor.username
      });
    }
    return result;
  };

  let fetched;
  try {
    fetched = await fetchAllocations(callModuleAsUser, actor.id, today);
  } catch (err) {
    return finish('error', `Nothing was changed: ${err.message}`);
  }
  if (fetched.lines.length === 0 && fetched.problems.length === 0) {
    return finish('refused', 'Nothing was changed: finance returned no allocation lines at all. That is not treated as "everyone has 0 GPUs" - add the allocations in finance (or unmap the groups) first.');
  }

  let view;
  try {
    const [mappings, overview] = await Promise.all([loadMappings(pool), d.accounting.listAccountsOverview()]);
    view = computeView({ ...fetched, mappings, accounts: overview.accounts, today });
  } catch (err) {
    return finish('error', `Nothing was changed: could not read Slurm or the mappings: ${err.message}`);
  }
  result.view = view;
  for (const g of view.groups) {
    if (g.status === 'unmapped') result.skipped.push({ target: g.groupName, reason: 'no matching Slurm account - map it in the Allocations tab or ignore it' });
    else if (g.status === 'account_missing') result.skipped.push({ target: g.groupName, reason: `mapped to '${g.account}', which no longer exists in Slurm` });
  }
  for (const a of view.accounts) {
    if (a.blocked) { result.skipped.push({ target: a.account, reason: a.blocked }); continue; }
    if (a.currentError) { result.skipped.push({ target: a.account, reason: `cannot read its current GrpTRES: ${a.currentError}` }); continue; }
    if (!a.change) { result.unchanged.push({ account: a.account, quota: a.quota }); continue; }
    const entry = { account: a.account, from: a.currentGpu, to: a.quota, groups: a.groupIds };
    if (dryRun) { result.changed.push(entry); continue; }
    try {
      const plan = await d.accounting.planSetAccountLimits({ account: a.account, limits: { grpTres: grpTresWithGpu(a.grpTres, a.quota) } });
      const run = await d.accounting.executePlan(plan);
      const shown = d.accounting.publicPlan(plan);
      await d.logAdmin(pool, {
        category: 'allocation', action: 'allocation_apply', target: a.account, commands: shown.commands,
        before: { gpuBefore: a.currentGpu, gpuAfter: a.quota, grpTres: a.grpTres, date: today, trigger, groups: view.groups.filter(g => a.groupIds.includes(g.groupId)).map(g => ({ id: g.groupId, name: g.groupName, quota: g.quotaToday, lines: g.lines.filter(l => l.state === 'active').map(l => ({ id: l.id, gpus: l.gpus, start: l.startDate, end: l.endDate })) })) },
        success: run.success, detail: run.results.map(r => `${r.success ? 'ok' : 'FAILED'}: ${r.detail}`).join('\n'), user: actor
      });
      if (run.success) result.changed.push(entry);
      else result.errors.push({ account: a.account, detail: run.results.map(r => r.detail).join('; ') });
    } catch (err) {
      await d.logAdmin(pool, { category: 'allocation', action: 'allocation_apply', target: a.account, commands: [], before: entry, success: false, detail: err.message, user: actor });
      result.errors.push({ account: a.account, detail: err.message });
    }
  }
  await clampMembers({ view, result, pool, actor, dryRun, trigger, today, d });
  const verb = dryRun ? 'would change' : 'changed';
  const memberText = result.members.length ? `, ${result.members.length} member limit(s) ${dryRun ? 'would be lowered' : 'lowered'} to the group's` : '';
  const msg = `${result.changed.length} account(s) ${verb}, ${result.unchanged.length} already correct${memberText}, ${result.skipped.length} skipped${result.errors.length ? `, ${result.errors.length} FAILED` : ''}`;
  return finish(result.errors.length ? (result.changed.length ? 'partial' : 'error') : 'ok', msg);
}

// ------------------------------------------------- accounts finance owns ----

// The most GPUs one member of `account` may have: the lowest Finance figure of
// the account and of the accounts above it (a group's sub-accounts share the
// group's allocation), or null when Finance gives none of them a figure.
// `accounts` is the accounts overview ({ name, parentAccount }).
function memberCap(account, quota, accounts) {
  let cap = null;
  const parentOf = new Map(accounts.map(a => [a.name, a.parentAccount]));
  const seen = new Set();
  let name = account;
  while (name && name !== 'root' && !seen.has(name)) {
    seen.add(name);
    if (quota[name] !== undefined && (cap === null || quota[name] < cap)) cap = quota[name];
    name = parentOf.get(name) || '';
  }
  return cap;
}

// The Slurm accounts whose GPU limit comes from finance's grants: every account
// a group is mapped to (stored mapping, or the group and account share a name),
// as { account: [group names] }. The GPU count of such an account is not typed
// in this module. When finance cannot be asked, only the stored mappings count
// and `financeError` says so. Kept for 30 seconds, so a screen asking often
// asks finance once.
let managedCache = null;
function forgetManaged() { managedCache = null; }
async function managedAccounts({ pool, callModuleAsUser, userId, accounts }) {
  if (managedCache && Date.now() - managedCache.at < 30000 && managedCache.userId === userId) return managedCache.value;
  const today = ymd();
  let fetched = { lines: [], problems: [], unassigned: [], financeTotals: {}, financeDate: null };
  let financeError = null;
  try {
    fetched = await fetchAllocations(callModuleAsUser, userId, today);
  } catch (err) {
    financeError = err.message;
  }
  const view = computeView({ ...fetched, mappings: await loadMappings(pool), accounts, today });
  const map = {};
  for (const g of view.groups) {
    if (g.account && (g.status === 'mapped' || g.status === 'data_problem')) (map[g.account] = map[g.account] || []).push(g.groupName);
  }
  // What Finance gives each of those accounts today. Only when finance really
  // answered with grants, and the account's lines are readable: otherwise
  // "no figure" must never turn into "0 GPUs".
  const quota = {};
  if (!financeError && (fetched.lines.length || fetched.problems.length)) {
    for (const a of view.accounts) if (!a.blocked) quota[a.account] = a.quota;
  }
  const value = { map, quota, financeError };
  managedCache = { at: Date.now(), userId, value };
  return value;
}

// No member of a group may have more GPUs than the group: a member's own
// gres/gpu limit above the group's figure is lowered to it (after the group's
// own number was set). A member with no gres/gpu limit of their own is left
// alone: the group's limit already caps them. An account that could not be
// set, or whose figure is not known for certain, is left alone.
async function clampMembers({ view, result, pool, actor, dryRun, trigger, today, d }) {
  let assocs;
  try {
    assocs = await d.accounting.getAssociations();
  } catch (err) {
    result.errors.push({ account: '(members)', detail: `cannot read the members' limits: ${err.message}` });
    return;
  }
  for (const a of view.accounts) {
    if (a.blocked || a.currentError || result.errors.some(e => e.account === a.account)) continue;
    for (const row of assocs.filter(x => x.user && x.account === a.account && !x.partition)) {
      let own;
      try { own = currentGpuLimit(row.grpTres); } catch (err) { continue; }
      if (own === null || own <= a.quota) continue;
      const entry = { user: row.user, account: a.account, from: own, to: a.quota };
      if (dryRun) { result.members.push(entry); continue; }
      try {
        const plan = await d.accounting.planSetUserLimits({ user: row.user, account: a.account, limits: { grpTres: grpTresWithGpu(row.grpTres, a.quota) } });
        const run = await d.accounting.executePlan(plan);
        await d.logAdmin(pool, {
          category: 'allocation', action: 'allocation_member', target: `${row.user} @ ${a.account}`, commands: d.accounting.publicPlan(plan).commands,
          before: { gpuBefore: own, gpuAfter: a.quota, date: today, trigger }, success: run.success,
          detail: run.results.map(r => `${r.success ? 'ok' : 'FAILED'}: ${r.detail}`).join('\n'), user: actor
        });
        if (run.success) result.members.push(entry);
        else result.errors.push({ account: `${row.user} @ ${a.account}`, detail: run.results.map(r => r.detail).join('; ') });
      } catch (err) {
        result.errors.push({ account: `${row.user} @ ${a.account}`, detail: err.message });
      }
    }
  }
}

// ------------------------------------------------------------- scheduler ----

// Checks every CHECK_MS; runs the daily sync once per day, after
// `syncHour`, when an administrator switched it on. An errored run is retried
// after an hour; a run that finished (even refused) is not repeated that day.
const CHECK_MS = 10 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 60 * 1000;

async function schedulerTick({ pool, callModuleAsUser, now = new Date() }, deps = {}) {
  const run = deps.runSync || runSync;
  const settings = await loadSettings(pool);
  if (!settings.autoEnabled) return { ran: false, reason: 'auto sync is off' };
  if (now.getHours() < settings.syncHour) return { ran: false, reason: 'not yet the sync hour' };
  const today = ymd(now);
  const last = (await listRuns(pool, 5)).find(r => r.triggerType === 'auto');
  if (last && String(last.runDate).slice(0, 10) === today) {
    const age = now.getTime() - new Date(last.createdAt).getTime();
    if (last.status !== 'error' || age < RETRY_AFTER_MS) return { ran: false, reason: 'already ran today' };
  }
  const actor = { id: settings.actorUserId, username: 'allocation sync (daily)' };
  const result = await run({ pool, callModuleAsUser, trigger: 'auto', actor, today });
  return { ran: true, result };
}

function startScheduler(pool, coreApi) {
  const tick = () => schedulerTick({ pool, callModuleAsUser: coreApi.callModuleAsUser }).catch(err => {
    console.error(`[slurm] allocation sync tick failed: ${err.message}`);
  });
  const timer = setInterval(tick, CHECK_MS);
  if (timer.unref) timer.unref();
  setTimeout(tick, 30000).unref();
}

module.exports = {
  ymd, addDays, parseLines, computeView, quotaAt, nextChange, currentGpuLimit, grpTresWithGpu,
  loadMappings, saveMapping, loadSettings, saveSettings, listRuns, fetchAllocations, managedAccounts, memberCap, forgetManaged, runSync, schedulerTick, startScheduler
};
