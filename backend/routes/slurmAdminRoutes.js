// Admin-only management routes: Slurm users/accounts (sacctmgr), runtime
// partition/node changes (scontrol update), and the persistent config editor
// (slurm.conf / gres.conf). Mounted by backend/index.js next to
// slurmRoutes.js. Every route requires an mff-core administrator.
//
// Every write follows the same shape: the request names WHAT to change;
// `dryRun: true` returns the exact commands and before-state (the UI's
// confirm dialog shows this); without dryRun the same plan is executed and
// the attempt - success or failure - is written to slurm_admin_audit.
const express = require('express');
const accounting = require('../services/slurmAccounting');
const runtime = require('../services/slurmRuntime');
const slurmCli = require('../services/slurmCli');
const configApply = require('../services/slurmConfigApply');
const { normaliseText } = require('../services/slurmConfigParser');
const { logAdmin, listAudit } = require('../services/slurmAudit');

module.exports = function buildRouter(coreApi) {
  const router = express.Router();
  const admin = coreApi.checkRole(['administrator']);
  const guard = [coreApi.authenticateToken, admin];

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

  // ------------------------------------------------------------- users --

  // GET /api/slurm/admin/users - every Slurm user with accounts, limits,
  // QOS, admin level, blocked flag, cross-checked against MFF users.
  router.get('/admin/users', ...guard, async (req, res) => {
    try {
      const overview = await accounting.listUsersOverview();
      let mffUsers = null;
      let mffError = null;
      try {
        mffUsers = (await coreApi.listUsers()).map(u => ({
          id: u.id,
          username: u.username,
          email: u.email || '',
          name: [u.first_name, u.last_name].filter(Boolean).join(' '),
          status: u.status,
          roles: u.roles || []
        }));
      } catch (err) {
        mffError = err.message;
      }
      const slurmNames = new Set(overview.slurmUsers.map(u => u.name.toLowerCase()));
      const mffByName = new Map((mffUsers || []).map(u => [String(u.username).toLowerCase(), u]));
      const slurmUsers = overview.slurmUsers.map(u => ({ ...u, mff: mffUsers ? (mffByName.get(u.name.toLowerCase()) || null) : undefined }));
      res.json({
        slurmUsers,
        accounts: overview.accounts,
        qos: overview.qos,
        mffAvailable: !!mffUsers,
        mffError,
        mffWithoutSlurm: (mffUsers || []).filter(u => !slurmNames.has(String(u.username).toLowerCase())),
        slurmWithoutMff: mffUsers ? overview.slurmUsers.filter(u => !mffByName.has(u.name.toLowerCase())).map(u => u.name) : [],
        withoutAssociation: overview.slurmUsers.filter(u => u.accounts.length === 0).map(u => u.name)
      });
    } catch (err) {
      fail(res, err, 'Failed to query Slurm users');
    }
  });

  router.post('/admin/users/add-to-account', ...guard, (req, res) =>
    runChange(req, res, 'user', accounting.planAddUserToAccount, 'Failed to add user to account'));
  router.post('/admin/users/default-account', ...guard, (req, res) =>
    runChange(req, res, 'user', accounting.planSetDefaultAccount, 'Failed to change default account'));
  router.post('/admin/users/limits', ...guard, (req, res) =>
    runChange(req, res, 'user', accounting.planSetUserLimits, 'Failed to change user limits'));
  router.post('/admin/users/block', ...guard, (req, res) =>
    runChange(req, res, 'user', accounting.planBlockUser, 'Failed to block user'));
  router.post('/admin/users/unblock', ...guard, (req, res) =>
    runChange(req, res, 'user', accounting.planUnblockUser, 'Failed to unblock user'));

  // ---------------------------------------------------------- accounts --

  router.get('/admin/accounts', ...guard, async (req, res) => {
    try {
      res.json(await accounting.listAccountsOverview());
    } catch (err) {
      fail(res, err, 'Failed to query Slurm accounts');
    }
  });
  router.post('/admin/accounts', ...guard, (req, res) =>
    runChange(req, res, 'account', accounting.planCreateAccount, 'Failed to create account'));
  router.post('/admin/accounts/limits', ...guard, (req, res) =>
    runChange(req, res, 'account', accounting.planSetAccountLimits, 'Failed to change account limits'));

  // ----------------------------------------------------------- runtime --

  router.get('/admin/runtime', ...guard, async (req, res) => {
    try {
      const [partitions, nodes] = await Promise.all([runtime.listPartitionsEditable(), slurmCli.getNodes()]);
      res.json({
        partitions,
        partitionStates: runtime.PARTITION_STATES,
        nodes: nodes.map(n => ({ name: n.name, state: n.state, reason: n.stateReason, partitions: n.partitions }))
      });
    } catch (err) {
      fail(res, err, 'Failed to query partitions and nodes');
    }
  });
  router.post('/admin/partitions/update', ...guard, (req, res) =>
    runChange(req, res, 'runtime', runtime.planPartitionUpdate, 'Failed to update partition'));
  router.post('/admin/nodes/drain', ...guard, (req, res) =>
    runChange(req, res, 'runtime', runtime.planNodeDrain, 'Failed to drain node'));
  router.post('/admin/nodes/resume', ...guard, (req, res) =>
    runChange(req, res, 'runtime', runtime.planNodeResume, 'Failed to resume node'));

  // ------------------------------------------------------------- audit --

  router.get('/admin/audit', ...guard, async (req, res) => {
    try {
      res.json(await listAudit(coreApi.pool, { limit: req.query.limit, category: req.query.category }));
    } catch (err) {
      fail(res, err, 'Failed to read the audit log');
    }
  });

  // ------------------------------------------------------------ config --

  router.get('/config/files', ...guard, async (req, res) => {
    try {
      res.json({ configured: true, ...(await configApply.listFiles()) });
    } catch (err) {
      if (err.statusCode === 503) return res.json({ configured: false, message: err.message });
      fail(res, err, 'Failed to read the config files');
    }
  });

  router.post('/config/preview', ...guard, async (req, res) => {
    try {
      res.json(await configApply.previewChange({ file: req.body.file, content: req.body.content }));
    } catch (err) {
      fail(res, err, 'Failed to preview the config change');
    }
  });

  async function runApply(req, res, { file, content, baseSha, mode, expectedNewSha, parentChangeId }) {
    try {
      if (req.body.confirm !== true) {
        return res.status(400).json({ error: 'Invalid request', message: 'confirm: true is required - show the diff and ask first' });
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

  router.post('/config/apply', ...guard, (req, res) => runApply(req, res, {
    file: req.body.file, content: req.body.content, baseSha: req.body.baseSha,
    mode: req.body.mode || 'auto', expectedNewSha: req.body.expectedNewSha
  }));

  router.get('/config/changes', ...guard, async (req, res) => {
    try {
      res.json(await configApply.listChanges(coreApi.pool, req.query.limit));
    } catch (err) {
      fail(res, err, 'Failed to read config history');
    }
  });

  router.get('/config/changes/:id', ...guard, async (req, res) => {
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
  router.post('/config/changes/:id/rollback', ...guard, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid request', message: 'id must be a positive integer' });
      const change = await configApply.getChange(coreApi.pool, id);
      if (!change) return res.status(404).json({ error: 'Unknown change', message: `No config change #${id}` });
      if (!change.beforeContent) return res.status(400).json({ error: 'Invalid request', message: 'that change has no previous content to restore (the file did not exist before it)' });
      return runApply(req, res, { file: change.fileName, content: change.beforeContent, mode: req.body.mode || 'auto', parentChangeId: id });
    } catch (err) {
      fail(res, err, 'Failed to roll back the config change');
    }
  });

  return router;
};
