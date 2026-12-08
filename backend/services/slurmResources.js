// Core's "Resources" column and node draining (coreApi.registerResourceProvider,
// core >= 0.1.335). Core calls these in-process, having decided itself who may.
// Every change is recorded in the Audit tab. Nothing here deletes a Slurm user
// or account, and a state that cannot be read is 'unknown', never a guess.
const os = require('os');
const config = require('../config/slurmConfig');
const accounting = require('./slurmAccounting');
const allocations = require('./slurmAllocations');
const slurmCli = require('./slurmCli');
const runAs = require('./slurmRunAs');
const holds = require('./slurmHolds');
const V = require('./slurmValidate');
const { logAdmin } = require('./slurmAudit');

const LOOKUPS_AT_ONCE = 10;
const GPU_QUOTA = 1; // of a new membership: what the Users tab's form offers

const actorOf = actor => ({ id: (actor && actor.id) || 0, username: (actor && actor.username) || 'core' });
const accountsOf = own => [...new Set(own.map(a => a.account))].sort();

async function readSlurm() {
  const [users, assocs] = await Promise.all([accounting.getUsers(), accounting.getAssociations()]);
  // a cluster always has at least root: an empty list is a failed read
  if (!users.length) throw new Error('Slurm listed no user at all');
  return { users, assocs };
}

function find({ users, assocs }, username) {
  const lower = String(username || '').toLowerCase();
  return {
    known: users.find(u => u.name.toLowerCase() === lower),
    own: assocs.filter(a => a.user.toLowerCase() === lower)
  };
}

// one person, read afresh, for a change
async function person(user) {
  const name = V.name(user && user.username, 'user');
  accounting.invalidateCache();
  return { name, ...find(await readSlurm(), name) };
}

// the accounts the cluster and MFF themselves run as
function refuseServiceAccount(name) {
  const service = ['root', 'slurm', config.adminUser, config.sshUser, os.userInfo().username];
  if (service.some(s => s && s.toLowerCase() === name.toLowerCase())) {
    throw new V.ValidationError(`'${name}' is an account the cluster or MFF itself runs as: it is not blocked from here`);
  }
}

module.exports = function resourceProvider({ pool, coreApi }) {
  async function run(category, plan, actor) {
    const shown = accounting.publicPlan(plan);
    const result = await accounting.executePlan(plan);
    const detail = result.results.map(r => `${r.success ? 'ok' : 'FAILED'}: ${r.detail}`).join('\n');
    await logAdmin(pool, { category, action: plan.action, target: plan.target, commands: shown.commands, before: plan.before, success: result.success, detail, user: actorOf(actor) });
    if (!result.success) throw new Error(result.results.filter(r => !r.success).map(r => r.detail).join('; '));
    return shown.commands;
  }

  // ------------------------------------------------------------- people --

  async function stateOf(user, slurm) {
    const { known, own } = find(slurm, user.username);
    const entry = state => ({ state, accounts: accountsOf(own), defaultAccount: (known && known.defaultAccount) || null });
    if (accounting.isBlocked(own)) return entry('blocked');
    if (!await runAs.lookupAccount(user.username)) return entry('no_linux_account');
    if (!known) return entry('not_added');
    return entry(own.length ? 'ready' : 'no_association');
  }

  async function status(users) {
    const unknown = err => {
      console.error(`[slurm] cannot tell a user's state: ${err.message}`);
      return { state: 'unknown', accounts: [], defaultAccount: null };
    };
    const out = {};
    let slurm;
    try {
      slurm = await readSlurm();
    } catch (err) {
      const answer = unknown(err);
      for (const u of users) out[u.id] = answer;
      return out;
    }
    for (let i = 0; i < users.length; i += LOOKUPS_AT_ONCE) {
      await Promise.all(users.slice(i, i + LOOKUPS_AT_ONCE).map(async u => {
        out[u.id] = await stateOf(u, slurm).catch(unknown);
      }));
    }
    return out;
  }

  async function choices() {
    const accounts = (await accounting.getAccounts()).map(a => a.name).filter(n => n !== 'root').sort();
    // a group's account: chosen on the Allocations tab, else the same name
    const groupAccount = {};
    const byLower = new Map(accounts.map(a => [a.toLowerCase(), a]));
    const groups = typeof coreApi.listGroups === 'function' ? await coreApi.listGroups() : [];
    for (const g of groups) {
      const same = !g.archived_at && byLower.get(String(g.group_name).toLowerCase());
      if (same) groupAccount[g.id] = same;
    }
    for (const m of await allocations.loadMappings(pool)) {
      delete groupAccount[m.groupId];
      if (!m.ignored && accounts.includes(m.account)) groupAccount[m.groupId] = m.account;
    }
    return { accounts, groupAccount };
  }

  async function add(user, { account, makeDefault } = {}, { actor, dryRun } = {}) {
    const p = await person(user);
    // a new membership would let a blocked person submit again
    if (accounting.isBlocked(p.own)) throw new V.ValidationError(`'${p.name}' is blocked in Slurm: enable them first`);
    const acct = V.name(account, 'account');
    const member = p.own.some(a => a.account === acct && !a.partition);
    if (member && (!makeDefault || p.known.defaultAccount === acct)) return { commands: [] };
    const plan = await accounting.planAddUserToAccount(
      { user: p.name, account: acct, makeDefault: !!makeDefault, gpuQuota: member ? undefined : GPU_QUOTA },
      // a preview may come before the Linux account has been made
      { planOnly: !!dryRun }
    );
    if (dryRun) return { commands: accounting.publicPlan(plan).commands };
    return { commands: await run('user', plan, actor) };
  }

  // No new jobs and no queued ones; running jobs too when asked.
  async function disable(user, { actor, dryRun, cancelRunning } = {}) {
    const p = await person(user);
    refuseServiceAccount(p.name);
    // without a Slurm user there is nothing to block and no job
    if (!p.known) return { commands: [] };
    const block = p.own.length && !accounting.isBlocked(p.own)
      ? await accounting.planBlockUser({ user: p.name }, { pool, actor: actorOf(actor) })
      : null;
    // jobs run as the Linux account of exactly this name; without one scancel
    // refuses the name
    const linux = await runAs.lookupAccount(p.name);
    const cancel = linux ? {
      action: 'user_cancel_jobs',
      target: linux.name,
      before: { cancelRunning: !!cancelRunning },
      commands: [{ bin: config.scancelBin, args: [`--user=${linux.name}`, ...(cancelRunning ? [] : ['--state=PENDING'])] }]
    } : null;
    const plans = [block, cancel].filter(Boolean);
    if (dryRun) return { commands: plans.flatMap(plan => accounting.publicPlan(plan).commands) };
    const commands = [];
    for (const plan of plans) commands.push(...await run('user', plan, actor));
    return { commands };
  }

  async function enable(user, { actor, dryRun } = {}) {
    const p = await person(user);
    if (!accounting.isBlocked(p.own)) return { commands: [] };
    const plan = await accounting.planUnblockUser({ user: p.name }, { pool });
    if (dryRun) return { commands: accounting.publicPlan(plan).commands };
    return { commands: await run('user', plan, actor) };
  }

  // -------------------------------------------------------------- nodes --

  // whatever the capitals, and with a domain on one side only
  // ("gpu1.example.org" is the node "gpu1") when just one node fits
  async function findNode(name) {
    const want = String(name || '').toLowerCase();
    const nodes = await slurmCli.getNodes();
    const exact = nodes.find(n => n.name.toLowerCase() === want);
    if (exact) return exact;
    const short = s => s.split('.')[0];
    const fits = nodes.filter(n => {
      const have = n.name.toLowerCase();
      return want.includes('.') !== have.includes('.') && short(have) === short(want);
    });
    return fits.length === 1 ? fits[0] : null;
  }

  async function requireNode(name) {
    const node = await findNode(name);
    if (!node) throw new V.ValidationError(`'${name}' is not a compute node`);
    return node;
  }

  const heldBy = node => (node.state.includes('DRAIN') ? holds.holders(node.stateReason) : []);

  async function nodeState(name) {
    const node = await findNode(name);
    if (!node) return null;
    const drain = node.state.includes('DRAIN');
    const busy = node.cpusAlloc > 0 || /ALLOCATED|MIXED|COMPLETING/.test(node.state);
    return {
      name: node.name, state: node.state, reason: node.stateReason, drain, drained: drain && !busy, busy, heldBy: heldBy(node),
      responding: !node.state.includes('NOT_RESPONDING'),
      // after a reboot: slurmd is back once this is later than the boot
      slurmdStartedAt: node.slurmdStartTime ? new Date(node.slurmdStartTime * 1000).toISOString() : null
    };
  }

  // two owners at once must not overwrite each other's mark
  let queue = Promise.resolve();
  const oneAtATime = fn => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  const unchanged = note => ({ commands: [], changed: false, note });

  async function update(node, owner, action, tokens) {
    const commands = await run('runtime', {
      action,
      target: node.name,
      before: { state: node.state, reason: node.stateReason },
      commands: [{ bin: config.scontrolBin, args: ['update', `NodeName=${node.name}`, ...tokens] }]
    }, { username: owner });
    return { commands, changed: true };
  }

  const drain = (name, owner, why) => oneAtATime(async () => {
    const who = holds.owner(owner);
    const node = await requireNode(name);
    const held = heldBy(node);
    // somebody else's drain, or a node that is down, is left as it is
    if (!held.length && /DRAIN|DOWN/.test(node.state)) {
      return unchanged(`${node.name} is already out of service (${node.state}) for another reason, which is left as it is`);
    }
    // core reads changed:false as "not your drain", so a repeat is not that
    if (held.includes(who)) return { commands: [], changed: true, note: `${node.name} is already drained for ${who}` };
    return update(node, who, 'node_drain', ['State=DRAIN', `Reason=${holds.mark([...held, who], why)}`]);
  });

  const resume = (name, owner) => oneAtATime(async () => {
    const who = holds.owner(owner);
    const node = await requireNode(name);
    const held = heldBy(node);
    if (!held.includes(who)) return unchanged(`${node.name} has no drain made by ${who}`);
    const rest = held.filter(o => o !== who);
    // others still hold it: only this owner's claim goes
    if (rest.length) return update(node, who, 'node_release', ['State=DRAIN', `Reason=${holds.mark(rest, holds.why(node.stateReason))}`]);
    // returning a silent node would drop the claim and leave it down unowned
    if (node.state.includes('NOT_RESPONDING')) {
      throw new V.ValidationError(`${node.name} is not answering SLURM yet (is slurmd running there?): it stays drained, try again once it is back`);
    }
    return update(node, who, 'node_resume', ['State=RESUME']);
  });

  return { key: 'slurm', label: 'SLURM', status, choices, add, disable, enable, nodeState, drain, resume };
};
