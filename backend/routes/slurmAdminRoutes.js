// Admin-only management routes: Slurm users/accounts (sacctmgr), runtime
// partition/node changes (scontrol update), and the persistent config editor
// (slurm.conf / gres.conf). Mounted by backend/index.js next to
// slurmRoutes.js. Each route needs the page it belongs to (core's Access page).
//
// Every write follows the same shape: the request names WHAT to change;
// `dryRun: true` returns the exact commands and before-state without running
// anything; without dryRun the same plan is executed and
// the attempt - success or failure - is written to slurm_admin_audit.
const express = require('express');
const slurmConfig = require('../config/slurmConfig');
const accounting = require('../services/slurmAccounting');
const holds = require('../services/slurmHolds');
const runtime = require('../services/slurmRuntime');
const slurmCli = require('../services/slurmCli');
const configApply = require('../services/slurmConfigApply');
const { normaliseText } = require('../services/slurmConfigParser');
const { logAdmin, listAudit } = require('../services/slurmAudit');
const allocations = require('../services/slurmAllocations');
const people = require('../services/slurmPeople');
const pageGate = require('../services/slurmPages');
const dailyReport = require('../services/slurmDailyReport');

module.exports = function buildRouter(coreApi) {
  const router = express.Router();
  const page = pageGate(coreApi);
  const guard = key => [coreApi.authenticateToken, ...page(key)];

  function fail(res, err, label) {
    if (err && err.statusCode) {
      return res.status(err.statusCode).json({ error: err.name === 'ValidationError' ? 'Invalid request' : label, message: err.message, ...(err.errors ? { errors: err.errors } : {}) });
    }
    return res.status(502).json({ error: label, message: err.message });
  }

  async function runChange(req, res, category, build, label) {
    let plan;
    try {
      plan = await build(req.body || {}, { pool: coreApi.pool, actor: req.user });
    } catch (err) {
      return fail(res, err, label);
    }
    const shown = accounting.publicPlan(plan);
    if (req.body && req.body.dryRun) return res.json({ dryRun: true, plan: shown });
    try {
      const result = await accounting.executePlan(plan);
      await logAdmin(coreApi.pool, {
        category, action: plan.action, target: plan.target, commands: shown.commands,
        before: { before: plan.before, changes: plan.changes || [] },
        success: result.success,
        detail: result.results.map(r => `${r.success ? 'ok' : 'FAILED'}: ${r.detail}`).join('\n'),
        user: req.user
      });
      return res.status(result.success ? 200 : 502).json({ success: result.success, plan: shown, results: result.results });
    } catch (err) {
      await logAdmin(coreApi.pool, { category, action: plan.action, target: plan.target, commands: shown.commands, before: plan.before, success: false, detail: err.message, user: req.user });
      return fail(res, err, label);
    }
  }

  // An account that a Finance group is mapped to gets its GPU count from the
  // group's grants (the Allocations tab); it is not typed here.
  const financeOwned = async (req, accounts) => allocations.managedAccounts({
    pool: coreApi.pool, callModuleAsUser: coreApi.callModuleAsUser, userId: req.user.id, accounts
  });

  // No member may have more GPUs than the group has in Finance. Answers true
  // (and sends the refusal) when `asked` is above the figure for `account`.
  // When Finance gives no figure, or cannot be asked, nothing is refused.
  async function aboveGroup(req, res, account, asked) {
    if (asked === null || asked === undefined || typeof account !== 'string') return false;
    try {
      const overview = await accounting.listAccountsOverview();
      const owned = await financeOwned(req, overview.accounts);
      const cap = allocations.memberCap(account, owned.quota || {}, overview.accounts);
      if (cap === null || asked <= cap) return false;
      res.status(409).json({
        success: false, error: 'More than the group has',
        message: `${account} has ${cap} GPU${cap === 1 ? '' : 's'} from the Finance grants, so one person's limit cannot be more than ${cap}. You asked for ${asked}.`
      });
      return true;
    } catch (err) {
      console.error(`[slurm] could not check a member's GPU limit against the group's: ${err.message}`);
      return false;
    }
  }

  // ------------------------------------------------------------- users --

  // GET /api/slurm/admin/users - every Slurm user with accounts, limits,
  // QOS, admin level, blocked flag, cross-checked against MFF users.
  router.get('/admin/users', ...guard('users'), async (req, res) => {
    try {
      const overview = await accounting.listUsersOverview();
      let mffUsers = null;
      let mffError = null;
      try {
        mffUsers = (await coreApi.listUsers()).map(u => ({
          id: u.id,
          username: u.username,
          email: u.email || '',
          firstName: u.first_name || '',
          lastName: u.last_name || '',
          name: people.fullName(u.first_name, u.last_name),
          label: people.personLabel(u.username, u.first_name, u.last_name),
          status: u.status,
          roles: u.roles || []
        }));
      } catch (err) {
        mffError = err.message;
      }
      const sortKey = u => ({ first: u.firstName, last: u.lastName, username: u.username });
      const slurmNames = new Set(overview.slurmUsers.map(u => u.name.toLowerCase()));
      const mffByName = new Map((mffUsers || []).map(u => [String(u.username).toLowerCase(), u]));
      const slurmUsers = overview.slurmUsers
        .map(u => {
          const mff = mffUsers ? (mffByName.get(u.name.toLowerCase()) || null) : undefined;
          return { ...u, mff, label: mff ? mff.label : u.name };
        })
        .sort((a, b) => people.compareByName(
          { first: a.mff ? a.mff.firstName : '', last: a.mff ? a.mff.lastName : '', username: a.name },
          { first: b.mff ? b.mff.firstName : '', last: b.mff ? b.mff.lastName : '', username: b.name }
        ));
      // the most GPUs one member may have in each account Finance gives GPUs to
      const memberCaps = {};
      try {
        const accountList = await accounting.listAccountsOverview();
        const owned = await financeOwned(req, accountList.accounts);
        for (const a of accountList.accounts) {
          const cap = allocations.memberCap(a.name, owned.quota || {}, accountList.accounts);
          if (cap !== null) memberCaps[a.name] = cap;
        }
      } catch (err) {
        console.error(`[slurm] could not read what Finance gives each group: ${err.message}`);
      }
      res.json({
        slurmUsers,
        accounts: overview.accounts,
        qos: overview.qos,
        memberCaps,
        mffAvailable: !!mffUsers,
        mffError,
        mffWithoutSlurm: (mffUsers || []).filter(u => !slurmNames.has(String(u.username).toLowerCase()))
          .sort((a, b) => people.compareByName(sortKey(a), sortKey(b))),
        slurmWithoutMff: mffUsers ? overview.slurmUsers.filter(u => !mffByName.has(u.name.toLowerCase())).map(u => u.name).sort((a, b) => people.compareByName({ username: a }, { username: b })) : [],
        withoutAssociation: overview.slurmUsers.filter(u => u.accounts.length === 0).map(u => u.name)
      });
    } catch (err) {
      fail(res, err, 'Failed to query Slurm users');
    }
  });

  router.post('/admin/users/add-to-account', ...guard('users'), async (req, res) => {
    const b = req.body || {};
    const asked = b.gpuQuota === undefined || b.gpuQuota === null || b.gpuQuota === '' ? null : Number(b.gpuQuota);
    if (Number.isFinite(asked) && await aboveGroup(req, res, b.account, asked)) return;
    return runChange(req, res, 'user', accounting.planAddUserToAccount, 'Failed to add user to account');
  });
  router.post('/admin/users/default-account', ...guard('users'), (req, res) =>
    runChange(req, res, 'user', accounting.planSetDefaultAccount, 'Failed to change default account'));
  router.post('/admin/users/limits', ...guard('users'), async (req, res) => {
    const b = req.body || {};
    let asked = null;
    try { asked = b.limits && typeof b.limits.grpTres === 'string' ? allocations.currentGpuLimit(b.limits.grpTres.trim()) : null; } catch (err) { /* the plan names the problem */ }
    if (await aboveGroup(req, res, b.account, asked)) return;
    return runChange(req, res, 'user', accounting.planSetUserLimits, 'Failed to change user limits');
  });
  router.post('/admin/users/block', ...guard('users'), (req, res) =>
    runChange(req, res, 'user', accounting.planBlockUser, 'Failed to block user'));
  router.post('/admin/users/unblock', ...guard('users'), (req, res) =>
    runChange(req, res, 'user', accounting.planUnblockUser, 'Failed to unblock user'));

  // ---------------------------------------------------------- accounts --

  router.get('/admin/accounts', ...guard('accounts'), async (req, res) => {
    try {
      const overview = await accounting.listAccountsOverview();
      const owned = await financeOwned(req, overview.accounts).catch(() => ({ map: {}, financeError: 'could not be read' }));
      res.json({ ...overview, financeGroups: owned.map, financeError: owned.financeError });
    } catch (err) {
      fail(res, err, 'Failed to query Slurm accounts');
    }
  });
  router.post('/admin/accounts', ...guard('accounts'), (req, res) =>
    runChange(req, res, 'account', accounting.planCreateAccount, 'Failed to create account'));
  router.post('/admin/accounts/limits', ...guard('accounts'), async (req, res) => {
    // The GPU count of an account whose group has grants in Finance is set by
    // the sync, not typed: a changed gres/gpu in Group TRES is refused. Other
    // entries of Group TRES, and every other limit, stay editable.
    try {
      const body = req.body || {};
      if (body.limits && typeof body.limits.grpTres === 'string') {
        const overview = await accounting.listAccountsOverview();
        const account = overview.accounts.find(a => a.name === body.account);
        const owned = account ? (await financeOwned(req, overview.accounts)).map[account.name] : null;
        if (owned && owned.length) {
          const asked = allocations.currentGpuLimit(body.limits.grpTres.trim());
          const now = allocations.currentGpuLimit(account.grpTres);
          if (asked !== now) {
            return res.status(409).json({
              success: false, error: 'GPUs come from Finance',
              message: `The GPUs of account '${account.name}' come from the grants of ${owned.length === 1 ? 'group' : 'groups'} ${owned.join(', ')} in Finance, so the gres/gpu number is not typed here. Change the grant in Finance; the Allocations tab then applies it. Your other limits can still be saved without touching gres/gpu.`
            });
          }
        }
      }
    } catch (err) {
      // finance or the mappings could not be read: the change goes on as before
      console.error(`[slurm] could not check whether Finance owns the GPUs of the account: ${err.message}`);
    }
    return runChange(req, res, 'account', accounting.planSetAccountLimits, 'Failed to change account limits');
  });

  // ----------------------------------------------------------- runtime --

  router.get('/admin/runtime', ...guard('runtime'), async (req, res) => {
    try {
      const [partitions, nodes] = await Promise.all([runtime.listPartitionsEditable(), slurmCli.getNodes()]);
      // the list of accepted nodes is an extra: without it the tab still works
      const accepted = await dailyReport.acceptedNodes(coreApi.pool, nodes).catch(err => {
        console.error(`[slurm] cannot read the accepted nodes: ${err.message}`);
        return new Set();
      });
      res.json({
        partitions,
        partitionStates: runtime.PARTITION_STATES,
        nodes: nodes.map(n => ({
          name: n.name, state: n.state, reason: n.stateReason, partitions: n.partitions,
          heldBy: n.state.includes('DRAIN') ? holds.holders(n.stateReason) : [],
          outOfService: !!dailyReport.nodeFault(n.state), accepted: accepted.has(n.name)
        }))
      });
    } catch (err) {
      fail(res, err, 'Failed to query partitions and nodes');
    }
  });
  router.post('/admin/partitions/update', ...guard('runtime'), (req, res) =>
    runChange(req, res, 'runtime', runtime.planPartitionUpdate, 'Failed to update partition'));
  router.post('/admin/nodes/drain', ...guard('runtime'), (req, res) =>
    runChange(req, res, 'runtime', runtime.planNodeDrain, 'Failed to drain node'));
  router.post('/admin/nodes/resume', ...guard('runtime'), (req, res) =>
    runChange(req, res, 'runtime', runtime.planNodeResume, 'Failed to resume node'));
  // Accept a node as it is, so that the daily report leaves it out, or undo
  // that. Nothing changes on the cluster.
  router.post('/admin/nodes/accept', ...guard('runtime'), async (req, res) => {
    try {
      const { node, accepted } = req.body || {};
      const found = (await slurmCli.getNodes()).find(n => n.name === node);
      if (!found) return res.status(404).json({ error: 'Unknown node', message: `No node '${node}'` });
      if (accepted === true && !dailyReport.nodeFault(found.state)) {
        return res.status(400).json({ error: 'Invalid request', message: `${found.name} is not out of service` });
      }
      if (accepted === true) await dailyReport.accept(coreApi.pool, found, req.user.username);
      else await dailyReport.unaccept(coreApi.pool, found.name);
      const summary = accepted === true
        ? `${found.name} is left out of the daily report while it stays as it is`
        : `${found.name} is in the daily report again`;
      await logAdmin(coreApi.pool, {
        category: 'runtime', action: accepted === true ? 'node_accept' : 'node_unaccept', target: found.name,
        commands: [], before: { state: found.state, reason: found.stateReason }, success: true, detail: summary, user: req.user
      });
      res.json({ success: true, plan: { summary } });
    } catch (err) {
      fail(res, err, 'Failed to change what the daily report leaves out');
    }
  });

  // ------------------------------------------------------- allocations --
  // GPU allocations from the finance module -> Slurm account GPU quotas
  // (backend/services/slurmAllocations.js).

  async function rememberActor(user) {
    const s = await allocations.loadSettings(coreApi.pool);
    if (s.actorUserId !== user.id) await allocations.saveSettings(coreApi.pool, { ...s, actorUserId: user.id }, user);
  }

  router.get('/admin/allocations', ...guard('allocations'), async (req, res) => {
    try {
      const today = allocations.ymd();
      const [settings, runs, mappings, overview] = await Promise.all([
        allocations.loadSettings(coreApi.pool), allocations.listRuns(coreApi.pool, 10),
        allocations.loadMappings(coreApi.pool), accounting.listAccountsOverview()
      ]);
      let fetched = { lines: [], problems: [], unassigned: [], financeTotals: {}, financeDate: null };
      let financeError = null;
      try {
        fetched = await allocations.fetchAllocations(coreApi.callModuleAsUser, req.user.id, today);
      } catch (err) {
        financeError = err.message;
      }
      const view = allocations.computeView({ ...fetched, mappings, accounts: overview.accounts, today });
      res.json({ date: today, settings, runs, financeError, financePath: slurmConfig.allocationsPath, accountNames: overview.accounts.map(a => a.name), ...view });
    } catch (err) {
      fail(res, err, 'Failed to read the GPU allocations');
    }
  });

  router.post('/admin/allocations/mapping', ...guard('allocations'), async (req, res) => {
    try {
      const b = req.body || {};
      const saved = await allocations.saveMapping(coreApi.pool, { groupId: b.groupId, groupName: b.groupName, account: b.account || null, ignored: b.ignored === true }, req.user);
      await logAdmin(coreApi.pool, {
        category: 'allocation', action: 'allocation_mapping', target: `${b.groupName || b.groupId}`,
        commands: [], before: null, success: true,
        detail: saved.ignored ? 'group ignored' : saved.account ? `group ${saved.groupId} -> Slurm account ${saved.account}` : 'explicit mapping removed (automatic by name again)',
        user: req.user
      });
      res.json({ success: true, ...saved });
    } catch (err) {
      fail(res, err, 'Failed to save the group mapping');
    }
  });

  router.post('/admin/allocations/settings', ...guard('allocations'), async (req, res) => {
    try {
      const b = req.body || {};
      const saved = await allocations.saveSettings(coreApi.pool, { autoEnabled: b.autoEnabled === true, syncHour: b.syncHour === undefined ? 1 : b.syncHour, actorUserId: req.user.id }, req.user);
      await logAdmin(coreApi.pool, {
        category: 'allocation', action: 'allocation_settings', target: 'daily sync',
        commands: [], before: null, success: true,
        detail: `daily sync ${saved.autoEnabled ? `ON at ${String(saved.syncHour).padStart(2, '0')}:00 server time` : 'OFF'}; acts as ${req.user.username}`,
        user: req.user
      });
      res.json({ success: true, settings: saved });
    } catch (err) {
      fail(res, err, 'Failed to save the allocation settings');
    }
  });

  // dryRun:true = what would change, nothing written.
  router.post('/admin/allocations/sync', ...guard('allocations'), async (req, res) => {
    try {
      const dryRun = !!(req.body && req.body.dryRun);
      if (!dryRun) await rememberActor(req.user);
      const result = await allocations.runSync({ pool: coreApi.pool, callModuleAsUser: coreApi.callModuleAsUser, trigger: 'manual', actor: req.user, dryRun });
      delete result.view;
      res.status(result.status === 'error' ? 502 : 200).json(result);
    } catch (err) {
      fail(res, err, 'Failed to sync the GPU allocations');
    }
  });

  // ------------------------------------------------------------- audit --

  router.get('/admin/audit', ...guard('audit'), async (req, res) => {
    try {
      const [rows, label] = await Promise.all([listAudit(coreApi.pool, { limit: req.query.limit, category: req.query.category }), people.labeller(coreApi)]);
      res.json(rows.map(r => ({ ...r, usernameLabel: label(r.username, r.userId) })));
    } catch (err) {
      fail(res, err, 'Failed to read the audit log');
    }
  });

  // ------------------------------------------------------------ config --

  router.get('/config/files', ...guard('config'), async (req, res) => {
    try {
      res.json({ configured: true, ...(await configApply.listFiles()) });
    } catch (err) {
      if (err.statusCode === 503) return res.json({ configured: false, message: err.message });
      fail(res, err, 'Failed to read the config files');
    }
  });

  router.post('/config/preview', ...guard('config'), async (req, res) => {
    try {
      const { file, content } = req.body || {};
      res.json(await configApply.previewChange({ file, content }));
    } catch (err) {
      fail(res, err, 'Failed to preview the config change');
    }
  });

  async function runApply(req, res, { file, content, baseSha, mode, expectedNewSha, parentChangeId }) {
    try {
      if ((req.body || {}).confirm !== true) {
        return res.status(400).json({ error: 'Invalid request', message: 'confirm: true is required' });
      }
      const normalised = normaliseText(content || '');
      if (expectedNewSha && expectedNewSha !== configApply.sha(normalised)) {
        return res.status(409).json({ error: 'Content changed', message: 'The content differs from what was previewed - preview it again.' });
      }
      const result = await configApply.applyChange({ file, content, baseSha, mode, user: req.user, pool: coreApi.pool, parentChangeId });
      await logAdmin(coreApi.pool, {
        category: 'config', action: 'config_apply', target: file,
        commands: result.steps.map(s => `${s.ok ? 'ok' : 'FAILED'} ${s.step}: ${s.detail}`),
        before: { changeId: result.changeId, action: result.action },
        success: result.status === 'applied', detail: result.detail, user: req.user
      });
      return res.status(result.status === 'applied' ? 200 : 502).json(result);
    } catch (err) {
      await logAdmin(coreApi.pool, { category: 'config', action: 'config_apply', target: String(file), commands: [], before: null, success: false, detail: err.message, user: req.user });
      return fail(res, err, 'Failed to apply the config change');
    }
  }

  router.post('/config/apply', ...guard('config'), (req, res) => {
    const { file, content, baseSha, mode, expectedNewSha } = req.body || {};
    return runApply(req, res, { file, content, baseSha, mode: mode || 'auto', expectedNewSha });
  });

  router.get('/config/changes', ...guard('config'), async (req, res) => {
    try {
      const [rows, label] = await Promise.all([configApply.listChanges(coreApi.pool, req.query.limit), people.labeller(coreApi)]);
      res.json(rows.map(r => ({ ...r, usernameLabel: label(r.username, r.userId) })));
    } catch (err) {
      fail(res, err, 'Failed to read config history');
    }
  });

  router.get('/config/changes/:id', ...guard('config'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid request', message: 'id must be a positive integer' });
      const change = await configApply.getChange(coreApi.pool, id);
      if (!change) return res.status(404).json({ error: 'Unknown change', message: `No config change #${id}` });
      res.json(change);
    } catch (err) {
      fail(res, err, 'Failed to read the config change');
    }
  });

  // Restores the file as it was BEFORE change :id, as a new change with the
  // same backup / validation / health-check / auto-rollback protection.
  router.post('/config/changes/:id/rollback', ...guard('config'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid request', message: 'id must be a positive integer' });
      const change = await configApply.getChange(coreApi.pool, id);
      if (!change) return res.status(404).json({ error: 'Unknown change', message: `No config change #${id}` });
      if (!change.beforeContent) return res.status(400).json({ error: 'Invalid request', message: 'that change has no previous content to restore (the file did not exist before it)' });
      return runApply(req, res, { file: change.fileName, content: change.beforeContent, mode: (req.body || {}).mode || 'auto', parentChangeId: id });
    } catch (err) {
      fail(res, err, 'Failed to roll back the config change');
    }
  });

  return router;
};
