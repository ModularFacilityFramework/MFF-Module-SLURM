// Slurm accounting (slurmdbd) users, accounts, associations and QOS: reads
// via `sacctmgr show ... --json`, writes via `sacctmgr -i ...` as the
// configured admin identity (slurmExec.runAdmin).
//
// Every write is built as a PLAN first - the exact list of commands that
// would run, plus the "before" state they would change - so the same code
// path serves the dry run and the real execution, and the
// audit log can store precisely what ran. Nothing here ever deletes a user
// or account: "block" sets MaxSubmitJobs=0 on the user's associations and
// remembers the previous values so "unblock" can restore them.
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const { runAdmin, runFile, displayCommand } = require('./slurmExec');
const V = require('./slurmValidate');

const CACHE_TTL_MS = 5000;
const cache = new Map();

function cached(key, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;
  const promise = loader().catch(err => { cache.delete(key); throw err; });
  cache.set(key, { at: Date.now(), promise });
  return promise;
}

// What runs when Slurm's accounting has just been changed (or is about to be
// read afresh): the submission rule's limits file follows it.
const changeListeners = [];
function onChange(listener) {
  changeListeners.push(listener);
}

function invalidateCache() {
  cache.clear();
  for (const listener of changeListeners) {
    try { listener(); } catch (err) { console.error(`[slurm] change listener failed: ${err.message}`); }
  }
}

// { set, infinite, number } -> number | null (null = no limit configured)
function num(wrapped) {
  if (!wrapped || wrapped.infinite || !wrapped.set) return null;
  return wrapped.number;
}

// [{type:'gres', name:'gpu', count:4}, {type:'cpu', count:64}] -> 'gres/gpu=4,cpu=64'
function tresToString(list) {
  if (!Array.isArray(list)) return '';
  return list
    .filter(t => t && t.type && t.count !== undefined && t.count !== null)
    .map(t => `${t.type}${t.name ? `/${t.name}` : ''}=${t.count}`)
    .join(',');
}

function normaliseAssociation(a) {
  const max = a.max || {};
  return {
    user: a.user || '',
    account: a.account || '',
    partition: a.partition || '',
    parentAccount: a.parent_account || '',
    isDefault: !!a.is_default,
    qos: Array.isArray(a.qos) ? a.qos : [],
    defaultQos: (a.default && a.default.qos) || '',
    grpTres: tresToString(max.tres && max.tres.total),
    maxTres: tresToString(max.tres && max.tres.per && max.tres.per.job),
    maxJobs: num(max.jobs && max.jobs.per && max.jobs.per.count),
    maxSubmitJobs: num(max.jobs && max.jobs.per && max.jobs.per.submitted),
    grpJobs: num(max.jobs && max.jobs.active),
    grpSubmitJobs: num(max.jobs && max.jobs.total),
    // false when Slurm's answer lacks the limit lists: '' above would then
    // not mean "no limit"
    limitsRead: !!(max.tres && Array.isArray(max.tres.total) && max.tres.per && Array.isArray(max.tres.per.job))
  };
}

function getUsers() {
  return cached('users', async () => {
    const data = await slurmCli.runJson(config.sacctmgrBin, ['show', 'user', '--json']);
    if (!Array.isArray(data.users)) throw new Error(`unexpected 'sacctmgr show user --json' shape - no 'users' array`);
    return data.users.map(u => ({
      name: String(u.name || ''),
      defaultAccount: (u.default && u.default.account) || '',
      adminLevel: Array.isArray(u.administrator_level) ? u.administrator_level.join(',') : String(u.administrator_level || 'None')
    })).filter(u => u.name);
  });
}

function getAssociations() {
  return cached('assocs', async () => {
    const data = await slurmCli.runJson(config.sacctmgrBin, ['show', 'assoc', '--json']);
    if (!Array.isArray(data.associations)) throw new Error(`unexpected 'sacctmgr show assoc --json' shape - no 'associations' array`);
    return data.associations.map(normaliseAssociation);
  });
}

function getAccounts() {
  return cached('accounts', async () => {
    const data = await slurmCli.runJson(config.sacctmgrBin, ['show', 'account', '--json']);
    if (!Array.isArray(data.accounts)) throw new Error(`unexpected 'sacctmgr show account --json' shape - no 'accounts' array`);
    return data.accounts.map(a => ({
      name: String(a.name || ''),
      description: a.description || '',
      organization: a.organization || ''
    })).filter(a => a.name);
  });
}

// The gres/gpu counts of a QOS's GrpTRES, MaxTRES per job, per user and per
// account; null when Slurm's answer lacks those lists.
function qosGpuLimits(q) {
  const tres = q.limits && q.limits.max && q.limits.max.tres;
  const lists = tres && tres.per ? [tres.total, tres.per.job, tres.per.user, tres.per.account] : [];
  if (lists.length === 0 || !lists.every(Array.isArray)) return null;
  return lists.flat().filter(t => t && t.type === 'gres' && t.name === 'gpu').map(t => t.count);
}

function getQos() {
  return cached('qos', async () => {
    const data = await slurmCli.runJson(config.sacctmgrBin, ['show', 'qos', '--json']);
    if (!Array.isArray(data.qos)) throw new Error(`unexpected 'sacctmgr show qos --json' shape - no 'qos' array`);
    return data.qos.map(q => ({
      name: String(q.name || ''),
      description: q.description || '',
      priority: num(q.priority),
      gpuLimits: qosGpuLimits(q)
    })).filter(q => q.name);
  });
}

// A user is "blocked" when every one of their associations refuses new
// submissions (MaxSubmitJobs=0) - exactly what blockUser() sets.
function isBlocked(userAssocs) {
  return userAssocs.length > 0 && userAssocs.every(a => a.maxSubmitJobs === 0);
}

// What the access gate (slurmApiRoutes.js requireSlurmAccess) needs to know
// about one MFF username, decided against Slurm's own accounting database.
async function getSlurmAccess(username, { forSubmit = false } = {}) {
  const shown = String(username || '').trim();
  const lower = shown.toLowerCase();
  const base = { username: shown };
  if (!lower || !V.NAME_RE.test(lower)) {
    return { ...base, ok: false, reason: 'not_slurm_user', message: `MFF user '${shown}' is not a Slurm user.` };
  }
  const [users, assocs] = await Promise.all([getUsers(), getAssociations()]);
  const slurmUser = users.find(u => u.name.toLowerCase() === lower);
  if (!slurmUser) {
    return { ...base, ok: false, reason: 'not_slurm_user', message: `MFF user '${shown}' is not a Slurm user.` };
  }
  const own = assocs.filter(a => a.user.toLowerCase() === lower);
  if (own.length === 0) {
    return { ...base, ok: false, reason: 'no_association', message: `MFF user '${shown}' is a Slurm user but has no association with any Slurm account.` };
  }
  if (forSubmit && isBlocked(own)) {
    return { ...base, ok: false, reason: 'blocked', message: `MFF user '${shown}' is blocked in Slurm (job submission is disabled for this user).` };
  }
  return { ...base, ok: true, slurmUser: slurmUser.name };
}

// Everything the Users tab shows about Slurm users, joined in one pass.
async function listUsersOverview() {
  const [users, assocs, accounts, qos] = await Promise.all([getUsers(), getAssociations(), getAccounts(), getQos()]);
  const byUser = new Map();
  for (const a of assocs) {
    if (!a.user) continue;
    const key = a.user.toLowerCase();
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(a);
  }
  const slurmUsers = users.map(u => {
    const own = byUser.get(u.name.toLowerCase()) || [];
    return {
      name: u.name,
      defaultAccount: u.defaultAccount,
      adminLevel: u.adminLevel,
      blocked: isBlocked(own),
      accounts: own.map(a => ({
        account: a.account,
        partition: a.partition,
        isDefault: a.isDefault,
        qos: a.qos,
        defaultQos: a.defaultQos,
        grpTres: a.grpTres,
        maxTres: a.maxTres,
        maxJobs: a.maxJobs,
        maxSubmitJobs: a.maxSubmitJobs,
        grpJobs: a.grpJobs,
        grpSubmitJobs: a.grpSubmitJobs
      }))
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { slurmUsers, accounts: accounts.map(a => a.name).sort(), qos: qos.map(q => q.name).sort() };
}

async function listAccountsOverview() {
  const [accounts, assocs, qos] = await Promise.all([getAccounts(), getAssociations(), getQos()]);
  const list = accounts.map(acc => {
    const own = assocs.find(a => !a.user && a.account === acc.name && !a.partition);
    return {
      name: acc.name,
      description: acc.description,
      organization: acc.organization,
      parentAccount: own ? own.parentAccount : '',
      users: assocs.filter(a => a.user && a.account === acc.name).map(a => a.user).filter((u, i, arr) => arr.indexOf(u) === i).length,
      qos: own ? own.qos : [],
      defaultQos: own ? own.defaultQos : '',
      grpTres: own ? own.grpTres : '',
      maxTres: own ? own.maxTres : '',
      maxJobs: own ? own.maxJobs : null,
      maxSubmitJobs: own ? own.maxSubmitJobs : null,
      grpJobs: own ? own.grpJobs : null,
      grpSubmitJobs: own ? own.grpSubmitJobs : null
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { accounts: list, qos };
}

// ---------------------------------------------------------------- plans --

function cmd(...args) {
  return { bin: config.sacctmgrBin, args: ['-i', ...args] };
}

const TRES_FIELDS = { grpTres: 'GrpTRES', maxTres: 'MaxTRES' };
const INT_FIELDS = { maxJobs: 'MaxJobs', maxSubmitJobs: 'MaxSubmitJobs', grpJobs: 'GrpJobs', grpSubmitJobs: 'GrpSubmitJobs' };

// Turns a requested `limits` object into sacctmgr `set` tokens, comparing
// each requested value with what the association has now so only real
// changes are sent. For TRES fields the request is the COMPLETE desired
// value ('' = clear all): any entry the association has now that the
// request leaves out is explicitly cleared with =-1, because sacctmgr only
// ever merges TRES entries.
function buildLimitTokens(limits, current) {
  const tokens = [];
  const changes = [];
  const lim = limits || {};
  for (const [field, key] of Object.entries(TRES_FIELDS)) {
    if (lim[field] === undefined) continue;
    const want = lim[field] === '' || lim[field] === null ? new Map() : V.parseTres(lim[field], field);
    const have = current[field] ? V.parseTres(current[field], field) : new Map();
    const entries = [];
    for (const [k, v] of want) {
      if (!have.has(k) || V.tresNumber(k, have.get(k)) !== V.tresNumber(k, v)) entries.push(`${k}=${v}`);
    }
    for (const k of have.keys()) {
      if (!want.has(k)) entries.push(`${k}=-1`);
    }
    if (entries.length) {
      tokens.push(`${key}=${entries.join(',')}`);
      changes.push({ field, from: current[field] || '', to: lim[field] || '' });
    }
  }
  for (const [field, key] of Object.entries(INT_FIELDS)) {
    if (lim[field] === undefined) continue;
    const value = V.intLimit(lim[field], field);
    const haveValue = current[field] === null || current[field] === undefined ? '-1' : String(current[field]);
    if (value !== haveValue) {
      tokens.push(`${key}=${value}`);
      changes.push({ field, from: haveValue === '-1' ? 'unlimited' : haveValue, to: value === '-1' ? 'unlimited' : value });
    }
  }
  return { tokens, changes };
}

function qosTokens({ qos, defaultQos }, known, current) {
  const tokens = [];
  const changes = [];
  if (qos !== undefined) {
    if (!Array.isArray(qos) || qos.length === 0) throw new V.ValidationError('qos must be a non-empty list of QOS names');
    const names = qos.map(q => V.name(q, 'QOS name'));
    for (const q of names) {
      if (!known.some(k => k.name === q)) throw new V.ValidationError(`unknown QOS '${q}'`);
    }
    const sorted = [...new Set(names)].sort();
    if (sorted.join(',') !== [...(current.qos || [])].sort().join(',')) {
      tokens.push(`QOS=${sorted.join(',')}`);
      changes.push({ field: 'qos', from: (current.qos || []).join(','), to: sorted.join(',') });
    }
  }
  if (defaultQos !== undefined && defaultQos !== '') {
    const q = V.name(defaultQos, 'default QOS');
    if (!known.some(k => k.name === q)) throw new V.ValidationError(`unknown QOS '${q}'`);
    if (q !== current.defaultQos) {
      tokens.push(`DefaultQOS=${q}`);
      changes.push({ field: 'defaultQos', from: current.defaultQos || '', to: q });
    }
  }
  return { tokens, changes };
}

function findUserAssoc(assocs, user, account) {
  return assocs.find(a => a.user.toLowerCase() === user.toLowerCase() && a.account === account && !a.partition);
}

// Slurm runs a user's jobs as that Unix user, so a Slurm user with no Unix
// account is always a mistake (typically a mistyped name) - sacctmgr itself
// only warns about it ("There is no uid for user"), which -i would skip
// silently. Checked on this host, which resolves users the same way the
// cluster does (local files / the directory service).
async function requireUnixAccount(name) {
  const res = await runFile(config.getentBin, ['passwd', name], { timeout: 10000 });
  if (!res.success) {
    throw new V.ValidationError(`'${name}' has no Unix account on this host (getent passwd finds nothing) - check the spelling; Slurm runs jobs as a real Unix user`);
  }
}

// gpuQuota (optional, whole number >= 0) is the user's GrpTRES gres/gpu limit
// in that account, set in the same sacctmgr command that creates the
// association.
function gpuQuotaValue(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (typeof value === 'boolean' || !Number.isInteger(n) || n < 0 || n > 100000) {
    throw new V.ValidationError('GPU quota must be a whole number of GPUs (0 or more)');
  }
  return n;
}

async function planAddUserToAccount({ user, account, makeDefault, gpuQuota }, { planOnly } = {}) {
  const u = V.name(user, 'user').toLowerCase();
  const acct = V.name(account, 'account');
  const [assocs, accounts, users] = await Promise.all([getAssociations(), getAccounts(), getUsers()]);
  if (!accounts.some(a => a.name === acct)) throw new V.ValidationError(`unknown account '${acct}'`);
  const existingUser = users.find(x => x.name.toLowerCase() === u);
  const existing = findUserAssoc(assocs, u, acct);
  // the Linux account is looked up under the name as written: it has its case
  if (!existingUser && !planOnly) await requireUnixAccount(String(user).trim());
  const quota = gpuQuotaValue(gpuQuota);
  if (existing && !makeDefault && quota === null) throw new V.ValidationError(`'${u}' already belongs to account '${acct}'`);
  const commands = [];
  if (!existing) commands.push(cmd('add', 'user', u, `Account=${acct}`, ...(quota !== null ? [`GrpTRES=gres/gpu=${quota}`] : [])));
  else if (quota !== null) commands.push(cmd('modify', 'user', 'where', `name=${u}`, `account=${acct}`, 'set', `GrpTRES=gres/gpu=${quota}`));
  // A brand-new Slurm user gets their first account as default
  // automatically; for an existing user it only changes on request.
  if (makeDefault) commands.push(cmd('modify', 'user', 'where', `name=${u}`, 'set', `DefaultAccount=${acct}`));
  const gpus = quota === null ? '' : ` with a quota of ${quota} GPU${quota === 1 ? '' : 's'}`;
  const parts = [];
  if (!existing) parts.push(`${existingUser ? 'Add Slurm user' : 'Create Slurm user'} '${u}' in account '${acct}'${gpus}`);
  else if (quota !== null) parts.push(`Set the GPU quota of '${u}' in account '${acct}' to ${quota}`);
  if (makeDefault) parts.push(`make '${acct}' their default account`);
  return {
    action: 'user_add_to_account',
    target: `${u} -> ${acct}`,
    summary: parts.join(' and '),
    before: { userExists: !!existingUser, defaultAccount: existingUser ? existingUser.defaultAccount : null, accounts: assocs.filter(a => a.user.toLowerCase() === u && !a.partition).map(a => a.account) },
    commands
  };
}

async function planSetDefaultAccount({ user, account }) {
  const u = V.name(user, 'user');
  const acct = V.name(account, 'account');
  const [assocs, users] = await Promise.all([getAssociations(), getUsers()]);
  const slurmUser = users.find(x => x.name.toLowerCase() === u.toLowerCase());
  if (!slurmUser) throw new V.ValidationError(`'${u}' is not a Slurm user`);
  if (!findUserAssoc(assocs, slurmUser.name, acct)) throw new V.ValidationError(`'${slurmUser.name}' has no association with account '${acct}' - add them to it first`);
  if (slurmUser.defaultAccount === acct) throw new V.ValidationError(`'${acct}' is already ${slurmUser.name}'s default account`);
  return {
    action: 'user_default_account',
    target: slurmUser.name,
    summary: `Change default account of '${slurmUser.name}' from '${slurmUser.defaultAccount}' to '${acct}'`,
    before: { defaultAccount: slurmUser.defaultAccount },
    commands: [cmd('modify', 'user', 'where', `name=${slurmUser.name}`, 'set', `DefaultAccount=${acct}`)]
  };
}

async function planSetUserLimits({ user, account, limits, qos, defaultQos }) {
  const u = V.name(user, 'user');
  const acct = V.name(account, 'account');
  const [assocs, users, knownQos] = await Promise.all([getAssociations(), getUsers(), getQos()]);
  const slurmUser = users.find(x => x.name.toLowerCase() === u.toLowerCase());
  if (!slurmUser) throw new V.ValidationError(`'${u}' is not a Slurm user`);
  const current = findUserAssoc(assocs, slurmUser.name, acct);
  if (!current) throw new V.ValidationError(`'${slurmUser.name}' has no association with account '${acct}'`);
  const a = buildLimitTokens(limits, current);
  const b = qosTokens({ qos, defaultQos }, knownQos, current);
  const tokens = [...a.tokens, ...b.tokens];
  if (!tokens.length) throw new V.ValidationError('nothing to change - every requested value already matches');
  return {
    action: 'user_limits',
    target: `${slurmUser.name} @ ${acct}`,
    summary: `Change limits/QOS of '${slurmUser.name}' in account '${acct}'`,
    changes: [...a.changes, ...b.changes],
    before: { grpTres: current.grpTres, maxTres: current.maxTres, maxJobs: current.maxJobs, maxSubmitJobs: current.maxSubmitJobs, grpJobs: current.grpJobs, grpSubmitJobs: current.grpSubmitJobs, qos: current.qos, defaultQos: current.defaultQos },
    commands: [cmd('modify', 'user', 'where', `name=${slurmUser.name}`, `account=${acct}`, 'set', ...tokens)]
  };
}

async function planCreateAccount({ name, description, organization, parent }) {
  const n = V.name(name, 'account name');
  const par = parent ? V.name(parent, 'parent account') : 'root';
  const accounts = await getAccounts();
  if (accounts.some(a => a.name === n)) throw new V.ValidationError(`account '${n}' already exists`);
  if (par !== 'root' && !accounts.some(a => a.name === par)) throw new V.ValidationError(`unknown parent account '${par}'`);
  const desc = V.word(description || n, 'description');
  const org = V.word(organization || n, 'organization');
  return {
    action: 'account_create',
    target: n,
    summary: `Create account '${n}' under '${par}'`,
    before: {},
    commands: [cmd('add', 'account', n, `Description=${desc}`, `Organization=${org}`, `Parent=${par}`)]
  };
}

async function planSetAccountLimits({ account, limits, qos, defaultQos }) {
  const acct = V.name(account, 'account');
  const [assocs, knownQos] = await Promise.all([getAssociations(), getQos()]);
  const current = assocs.find(a => !a.user && a.account === acct && !a.partition);
  if (!current) throw new V.ValidationError(`unknown account '${acct}'`);
  const a = buildLimitTokens(limits, current);
  const b = qosTokens({ qos, defaultQos }, knownQos, current);
  const tokens = [...a.tokens, ...b.tokens];
  if (!tokens.length) throw new V.ValidationError('nothing to change - every requested value already matches');
  return {
    action: 'account_limits',
    target: acct,
    summary: `Change limits/QOS of account '${acct}'`,
    changes: [...a.changes, ...b.changes],
    before: { grpTres: current.grpTres, maxTres: current.maxTres, maxJobs: current.maxJobs, maxSubmitJobs: current.maxSubmitJobs, grpJobs: current.grpJobs, grpSubmitJobs: current.grpSubmitJobs, qos: current.qos, defaultQos: current.defaultQos },
    commands: [cmd('modify', 'account', 'where', `name=${acct}`, 'set', ...tokens)]
  };
}

function assocFilter(a) {
  return ['modify', 'user', 'where', `name=${a.user}`, `account=${a.account}`, ...(a.partition ? [`partition=${a.partition}`] : [])];
}

async function planBlockUser({ user }, { pool, actor }) {
  const u = V.name(user, 'user');
  const [assocs, users] = await Promise.all([getAssociations(), getUsers()]);
  const slurmUser = users.find(x => x.name.toLowerCase() === u.toLowerCase());
  if (!slurmUser) throw new V.ValidationError(`'${u}' is not a Slurm user`);
  const own = assocs.filter(a => a.user.toLowerCase() === slurmUser.name.toLowerCase());
  if (!own.length) throw new V.ValidationError(`'${slurmUser.name}' has no associations to block`);
  if (isBlocked(own)) throw new V.ValidationError(`'${slurmUser.name}' is already blocked`);
  const previous = own.map(a => ({ account: a.account, partition: a.partition, maxSubmitJobs: a.maxSubmitJobs }));
  return {
    action: 'user_block',
    target: slurmUser.name,
    summary: `Block '${slurmUser.name}': set MaxSubmitJobs=0 on ${own.length} association(s) (running jobs are not touched, nothing is deleted)`,
    before: { associations: previous },
    commands: own.map(a => cmd(...assocFilter({ ...a, user: slurmUser.name }), 'set', 'MaxSubmitJobs=0')),
    afterSuccess: async () => {
      const conn = await pool.getConnection();
      try {
        await conn.query(
          `INSERT INTO slurm_user_block (username, previous_state, blocked_by_user_id, blocked_by_username)
           VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE previous_state = VALUES(previous_state)`,
          [slurmUser.name, JSON.stringify(previous), actor ? actor.id : 0, actor ? actor.username : '']
        );
      } finally {
        conn.release();
      }
    }
  };
}

async function planUnblockUser({ user }, { pool }) {
  const u = V.name(user, 'user');
  const [assocs, users] = await Promise.all([getAssociations(), getUsers()]);
  const slurmUser = users.find(x => x.name.toLowerCase() === u.toLowerCase());
  if (!slurmUser) throw new V.ValidationError(`'${u}' is not a Slurm user`);
  const own = assocs.filter(a => a.user.toLowerCase() === slurmUser.name.toLowerCase());
  if (!isBlocked(own)) throw new V.ValidationError(`'${slurmUser.name}' is not blocked`);
  const conn = await pool.getConnection();
  let stored = null;
  try {
    const rows = await conn.query('SELECT previous_state AS previousState FROM slurm_user_block WHERE username = ?', [slurmUser.name]);
    if (rows[0]) stored = JSON.parse(rows[0].previousState);
  } finally {
    conn.release();
  }
  const restore = a => {
    const prev = stored && stored.find(p => p.account === a.account && (p.partition || '') === a.partition);
    // Blocked outside this app (no stored record), or this association is
    // new since the block: back to "no limit".
    const value = prev && prev.maxSubmitJobs !== null && prev.maxSubmitJobs !== undefined ? String(prev.maxSubmitJobs) : '-1';
    return value;
  };
  return {
    action: 'user_unblock',
    target: slurmUser.name,
    summary: `Unblock '${slurmUser.name}': restore MaxSubmitJobs on ${own.length} association(s)${stored ? '' : ' (no stored previous values - set to unlimited)'}`,
    before: { associations: own.map(a => ({ account: a.account, partition: a.partition, maxSubmitJobs: a.maxSubmitJobs })) },
    commands: own.map(a => cmd(...assocFilter({ ...a, user: slurmUser.name }), 'set', `MaxSubmitJobs=${restore(a)}`)),
    afterSuccess: async () => {
      const c = await pool.getConnection();
      try {
        await c.query('DELETE FROM slurm_user_block WHERE username = ?', [slurmUser.name]);
      } finally {
        c.release();
      }
    }
  };
}

// Runs a plan's commands in order, stopping at the first failure. A
// non-zero exit is a failure; sacctmgr prints its own reason to stderr.
async function executePlan(plan) {
  const results = [];
  let success = true;
  for (const c of plan.commands) {
    const res = await runAdmin(c.bin, c.args);
    results.push({ command: displayCommand(c.bin, c.args), success: res.success, detail: res.detail });
    if (!res.success) { success = false; break; }
  }
  invalidateCache();
  if (success && plan.afterSuccess) {
    try {
      await plan.afterSuccess();
    } catch (err) {
      results.push({ command: '(record keeping)', success: false, detail: `change applied in Slurm, but saving the record failed: ${err.message}` });
    }
  }
  return { success, results };
}

function publicPlan(plan) {
  return {
    action: plan.action,
    target: plan.target,
    summary: plan.summary,
    changes: plan.changes || [],
    before: plan.before,
    warnings: plan.warnings || [],
    commands: plan.commands.map(c => displayCommand(c.bin, c.args))
  };
}

module.exports = {
  getUsers, getAssociations, getAccounts, getQos, invalidateCache, onChange,
  getSlurmAccess, listUsersOverview, listAccountsOverview, isBlocked,
  planAddUserToAccount, planSetDefaultAccount, planSetUserLimits, planCreateAccount,
  planSetAccountLimits, planBlockUser, planUnblockUser, executePlan, publicPlan
};
