// How many GPUs one user is allowed (GET /external/my-gpu-limit).
//
// Slurm's GrpTRES gres/gpu on a user's association covers all that user's
// running jobs together; on an account it covers all its members' running
// jobs together, sub-accounts included. So the user's own limit and every
// account limit above it apply at once, and the lowest is what one job can be
// given. Two further caps are counted so the answer is never higher than what
// Slurm would accept: MaxTRES per job on the association (the nearest level
// that sets it; the Users tab can set it) and the GPU limits of the QOS a job
// gets when it names none. Where Slurm would let one of these override
// another, taking the lowest answers too low, never too high.
//
// Not counted: GPUs already in use, per-node limits and partition QOS (a
// job's partition is not known here). The limits count 'gres/gpu', all GPU
// models together; the AI card is not a GPU.
//
// Anything that cannot be read for certain is an error: never a guessed
// number, and never "no limit" because something was missing.
const accounting = require('./slurmAccounting');

const lowest = values => {
  const set = values.filter(v => v !== null);
  return set.length ? Math.min(...set) : null;
};

function count(value, where) {
  if (!/^\d+$/.test(String(value))) throw new Error(`unreadable gres/gpu limit '${value}' on ${where}`);
  return Number(value);
}

// 'cpu=64,gres/gpu=4' -> 4; null when there is no gres/gpu entry
function gpuIn(tres, where) {
  const found = String(tres || '').split(',').find(part => part.startsWith('gres/gpu='));
  return found === undefined ? null : count(found.slice('gres/gpu='.length), where);
}

const label = a => (a.user ? `user '${a.user}' in account '${a.account}'` : `account '${a.account}'`);

const accountRow = (assocs, name) => assocs.find(a => !a.user && !a.partition && a.account === name);

// The account's own association and those of its parents, nearest first.
function accountChain(assocs, account) {
  const chain = [];
  const seen = new Set();
  let name = account;
  while (name && !seen.has(name)) {
    seen.add(name);
    const row = accountRow(assocs, name);
    if (!row) throw new Error(`no association for account '${name}'`);
    chain.push(row);
    name = row.parentAccount;
  }
  return chain;
}

// The QOS a job gets when it names none.
function usualQos(rows) {
  const own = rows.find(r => r.defaultQos);
  if (own) return own.defaultQos;
  if (rows[0].qos.length === 1) return rows[0].qos[0];
  return rows[0].qos.length ? 'normal' : null;
}

// The GPU limits of one user in one account, from the associations alone: the
// user's own GrpTRES, the lowest account GrpTRES above it (and which account
// sets it), and MaxTRES per job (the nearest level that sets it).
function associationLimits(rows, chain) {
  const userLimit = lowest(rows.map(r => gpuIn(r.grpTres, label(r))));
  let accountLimit = null;
  let accountLimitFrom = null;
  for (const row of chain) {
    const limit = gpuIn(row.grpTres, label(row));
    if (limit !== null && (accountLimit === null || limit < accountLimit)) {
      accountLimit = limit;
      accountLimitFrom = row.account;
    }
  }
  const maxPerJobLimit = lowest(rows.map(r => {
    for (const level of [r, ...chain]) {
      const limit = gpuIn(level.maxTres, label(level));
      if (limit !== null) return limit;
    }
    return null;
  }));
  return { userLimit, accountLimit, accountLimitFrom, maxPerJobLimit };
}

function computeGpuLimit({ username, users, assocs, qos }) {
  const lower = String(username).toLowerCase();
  const slurmUser = users.find(u => u.name.toLowerCase() === lower);
  if (!slurmUser) throw new Error(`'${username}' is not a Slurm user`);
  const own = assocs.filter(a => a.user.toLowerCase() === lower);
  // a job that names no account runs in the default one
  let account = slurmUser.defaultAccount;
  if (!own.some(a => a.account === account)) {
    const accounts = new Set(own.map(a => a.account));
    if (accounts.size !== 1) throw new Error(`cannot tell which account '${username}' uses by default`);
    [account] = accounts;
  }
  // the one without a partition first; with per-partition rows too, the lowest
  // of them all is taken
  const rows = own.filter(a => a.account === account).sort((a, b) => a.partition.localeCompare(b.partition));
  const chain = accountChain(assocs, account);
  for (const row of [...rows, ...chain]) {
    if (!row.limitsRead) throw new Error(`the limits of ${label(row)} could not be read`);
  }

  const { userLimit, accountLimit, accountLimitFrom, maxPerJobLimit } = associationLimits(rows, chain);

  const qosName = usualQos(rows);
  let qosLimit = null;
  if (qosName) {
    const found = qos.find(q => q.name === qosName);
    if (!found || !found.gpuLimits) throw new Error(`the limits of QOS '${qosName}' could not be read`);
    qosLimit = lowest(found.gpuLimits.map(v => count(v, `QOS '${qosName}'`)));
  }

  const gpuLimit = lowest([userLimit, accountLimit, maxPerJobLimit, qosLimit]);
  let limitedBy = null;
  if (gpuLimit !== null) {
    if (userLimit === gpuLimit && accountLimit === gpuLimit) limitedBy = 'both';
    else if (userLimit === gpuLimit) limitedBy = 'user';
    else if (accountLimit === gpuLimit) limitedBy = 'account';
    else if (maxPerJobLimit === gpuLimit) limitedBy = 'maxPerJob';
    else limitedBy = 'qos';
  }
  return {
    slurmUser: slurmUser.name, account, gpuLimit, limitedBy,
    userLimit, accountLimit, accountLimitFrom, maxPerJobLimit, qos: qosName, qosLimit
  };
}


// What the submission rule needs: for every Slurm user and each account the
// user is in, the most GPUs one job may ask for, and whose limit that is -
// 'user' (the user's own GrpTRES), 'account' (a group's GrpTRES; `from` is
// that account) or 'maxPerJob' (MaxTRES). A user or account whose limits
// cannot be read for certain is left out: the rule lets such a job through.
function submitLimits({ users, assocs }) {
  const out = [];
  for (const slurmUser of users) {
    const own = assocs.filter(a => a.user.toLowerCase() === slurmUser.name.toLowerCase());
    const accounts = {};
    // a limit on a partition's own association covers that partition only, and
    // the partition is not known to the rule: never refuse on it
    for (const account of new Set(own.map(a => a.account))) {
      try {
        const rows = own.filter(a => a.account === account && !a.partition);
        if (!rows.length) continue;
        const chain = accountChain(assocs, account);
        if ([...rows, ...chain].some(r => !r.limitsRead)) continue;
        const l = associationLimits(rows, chain);
        const found = [
          ['user', l.userLimit, account], ['account', l.accountLimit, l.accountLimitFrom], ['maxPerJob', l.maxPerJobLimit, account]
        ].filter(([, value]) => value !== null).sort((a, b) => a[1] - b[1])[0];
        if (found) accounts[account] = { limit: found[1], by: found[0], from: found[2] };
      } catch (err) { /* unreadable: no limit written, the job goes through */ }
    }
    if (Object.keys(accounts).length) out.push({ name: slurmUser.name, defaultAccount: slurmUser.defaultAccount || '', accounts });
  }
  return out;
}

async function getGpuLimit(username) {
  const [users, assocs, qos] = await Promise.all([accounting.getUsers(), accounting.getAssociations(), accounting.getQos()]);
  return computeGpuLimit({ username, users, assocs, qos });
}

module.exports = { getGpuLimit, submitLimits };
