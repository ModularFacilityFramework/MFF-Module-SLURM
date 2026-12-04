// This module's real routes. Everything needed from core comes through
// coreApi (passed into register() in ../index.js and down to here) - never
// a direct import of anything under an mff-core checkout. See
// docs/MFF-Core_module-core-api.md for the full contract.
const express = require('express');
const slurmCli = require('../services/slurmCli');
const slurmRestart = require('../services/slurmRestart');
const slurmLogs = require('../services/slurmLogs');
const slurmRecover = require('../services/slurmRecover');
const requireServerInfoAccess = require('../services/slurmServerInfo');
const runAs = require('../services/slurmRunAs');
const { logAdmin } = require('../services/slurmAudit');
const { ADMIN_ROLES } = require('../services/adminRoles');

// Download names carry the date day month year: 30-11-2026_14-05. Core's
// shared formatter writes it; an older core has none.
function fileStamp(dates, now = new Date()) {
  const two = n => String(n).padStart(2, '0');
  const text = dates && dates.formatDateTime
    ? dates.formatDateTime(now)
    : `${two(now.getDate())}/${two(now.getMonth() + 1)}/${now.getFullYear()} ${two(now.getHours())}:${two(now.getMinutes())}`;
  return text.replace(/\//g, '-').replace(' ', '_').replace(':', '-');
}

// Whitelisted, never interpolated from anything other than this table, so
// there's no SQL-injection surface even though granularity comes from a
// query param.
const USAGE_GRANULARITY = {
  day: { periodExpr: 'DATE(captured_at)', lookback: '90 DAY' },
  month: { periodExpr: "DATE_FORMAT(captured_at, '%Y-%m')", lookback: '24 MONTH' },
  year: { periodExpr: 'YEAR(captured_at)', lookback: '5 YEAR' }
};

// The audit write is important, but must never be allowed to turn the
// actual restart/recover action itself into a 500 - e.g. if the installed
// database predates a schema change (a new ENUM value, a new column) and
// this INSERT fails, the admin should still get their real result, not a
// crash caused by the logging side-channel. Swallow and log instead.
async function logRestart(pool, { action, target, user, success, detail }) {
  try {
    const conn = await pool.getConnection();
    try {
      await conn.query(
        `INSERT INTO slurm_restart_log
         (action, target, triggered_by_user_id, triggered_by_username, success, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [action, target, user.id, user.username, success, detail]
      );
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error(`[slurm] failed to write restart audit log: ${err.message}`);
  }
}

module.exports = function buildRouter(coreApi) {
  const router = express.Router();
  const admin = coreApi.checkRole(ADMIN_ROLES);
  // Server information: staff/developers or the user's own slurm grant, also
  // when the call comes through another module.
  const serverInfo = requireServerInfoAccess(coreApi);

  // The caller's own server account: may their jobs run as it, and if not,
  // what to do. Only ever about the caller.
  router.get('/my-account', coreApi.authenticateToken, async (req, res) => {
    try {
      res.json(await runAs.describe(coreApi.pool, req.user));
    } catch (err) {
      console.error(`[slurm] could not check the account of '${req.user.username}': ${err.message}`);
      res.status(502).json({ error: 'Failed to check your server account', message: 'The check failed (see the backend log).' });
    }
  });

  // GET /api/slurm/nodes - live node list
  router.get('/nodes', coreApi.authenticateToken, serverInfo, async (req, res) => {
    try {
      res.json(await slurmCli.getNodes());
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm nodes', message: err.message });
    }
  });

  // GET /api/slurm/partitions - live partition list
  router.get('/partitions', coreApi.authenticateToken, serverInfo, async (req, res) => {
    try {
      res.json(await slurmCli.getPartitions());
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm partitions', message: err.message });
    }
  });

  // GET /api/slurm/stats - live roll-up for "right now" dashboard use
  router.get('/stats', coreApi.authenticateToken, serverInfo, async (req, res) => {
    try {
      const [nodes, partitions, queue] = await Promise.all([
        slurmCli.getNodes(),
        slurmCli.getPartitions(),
        slurmCli.getJobQueueSummary()
      ]);
      res.json({
        nodes: {
          total: nodes.length,
          idle: nodes.filter(n => n.state === 'IDLE').length,
          allocated: nodes.filter(n => n.state.includes('ALLOC') || n.state.includes('MIXED')).length,
          down: nodes.filter(n => slurmCli.isProblemState(n.state)).length
        },
        partitions: partitions.map(p => ({ name: p.name, state: p.state })),
        queue
      });
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm stats', message: err.message });
    }
  });

  // GET /api/slurm/stats/history?hours=24 - stored snapshots for trend charts
  router.get('/stats/history', coreApi.authenticateToken, serverInfo, async (req, res) => {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 720);
    const conn = await coreApi.pool.getConnection();
    try {
      const [nodeSnapshots, partitionSnapshots, queueSnapshots] = await Promise.all([
        conn.query(
          'SELECT node_name, state, captured_at FROM slurm_node_snapshot WHERE captured_at >= NOW() - INTERVAL ? HOUR ORDER BY captured_at',
          [hours]
        ),
        conn.query(
          'SELECT partition_name, state, nodes_idle, nodes_alloc, nodes_down, nodes_other, total_cpus, cpus_allocated, captured_at FROM slurm_partition_snapshot WHERE captured_at >= NOW() - INTERVAL ? HOUR ORDER BY captured_at',
          [hours]
        ),
        conn.query(
          'SELECT jobs_running, jobs_pending, jobs_other, captured_at FROM slurm_job_queue_snapshot WHERE captured_at >= NOW() - INTERVAL ? HOUR ORDER BY captured_at',
          [hours]
        )
      ]);
      res.json({ nodes: nodeSnapshots, partitions: partitionSnapshots, queue: queueSnapshots });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch Slurm history', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/slurm/stats/usage?granularity=day|month|year - per-partition
  // CPU occupancy % (from jobs actually submitted to that partition, not
  // from node-level busy/idle state - see slurmCli.js's getPartitions()
  // comment on why those aren't the same thing when partitions share
  // nodes) and job counts, rolled up over time (Stats tab)
  router.get('/stats/usage', coreApi.authenticateToken, serverInfo, async (req, res) => {
    const granularity = USAGE_GRANULARITY[req.query.granularity] ? req.query.granularity : 'day';
    const { periodExpr, lookback } = USAGE_GRANULARITY[granularity];
    const conn = await coreApi.pool.getConnection();
    try {
      const rows = await conn.query(
        `SELECT partition_name, ${periodExpr} AS period,
                AVG(cpus_allocated / NULLIF(total_cpus, 0)) * 100 AS occupancy_pct,
                AVG(jobs_running) AS avg_jobs_running,
                AVG(jobs_pending) AS avg_jobs_pending
         FROM slurm_partition_snapshot
         WHERE captured_at >= NOW() - INTERVAL ${lookback}
         GROUP BY partition_name, period
         ORDER BY partition_name, period`
      );
      res.json({ granularity, rows });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch usage stats', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/slurm/logs/controller - download the tail of slurmctld's log
  router.get('/logs/controller', coreApi.authenticateToken, admin, async (req, res) => {
    try {
      const log = await slurmLogs.fetchControllerLog();
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Disposition', `attachment; filename="slurmctld-${fileStamp(coreApi.dates)}.log"`);
      res.send(log);
    } catch (err) {
      res.status(502).json({ error: 'Failed to fetch controller log', message: err.message });
    }
  });

  // POST /api/slurm/nodes/:nodeName/recover - starts the multi-step node
  // recovery (SSH checks of munge/config/slurmd, restart or start what is
  // down, resume, wait) in the background and returns the run at once; the
  // UI polls GET .../recover/:runId for each step's result. See
  // backend/services/slurmRecover.js. The finished run is written to the
  // Audit tab (slurm_admin_audit).
  router.post('/nodes/:nodeName/recover', coreApi.authenticateToken, admin, async (req, res) => {
    const { nodeName } = req.params;
    try {
      const { run, alreadyRunning } = await slurmRecover.startRecovery(nodeName, {
        user: req.user,
        onFinish: finished => logAdmin(coreApi.pool, {
          category: 'runtime', action: 'node_recover', target: finished.node,
          commands: finished.steps.map(s => `${s.status.toUpperCase()} ${s.title}: ${s.detail}`),
          before: { before: finished.before, configBackups: finished.configBackups },
          success: finished.recovered,
          detail: `${finished.before.state} -> ${finished.after ? finished.after.state : 'unknown'}${finished.recovered ? ' (recovered)' : `: ${finished.failureReason}`}`,
          user: finished.user || req.user
        })
      });
      res.status(202).json({ ...slurmRecover.snapshot(run), alreadyRunning });
    } catch (err) {
      res.status(400).json({ error: 'Failed to recover node', message: err.message });
    }
  });

  // GET /api/slurm/nodes/:nodeName/recover/:runId - the run so far
  router.get('/nodes/:nodeName/recover/:runId', coreApi.authenticateToken, admin, (req, res) => {
    const run = slurmRecover.getRun(req.params.nodeName, req.params.runId);
    if (!run) return res.status(404).json({ error: 'Unknown recovery run', message: 'No such recovery run (the backend may have restarted) - click Recover again' });
    res.json(slurmRecover.snapshot(run));
  });

  // POST /api/slurm/restart/node/:nodeName - restart slurmd on one node
  router.post('/restart/node/:nodeName', coreApi.authenticateToken, admin, async (req, res) => {
    const { nodeName } = req.params;
    try {
      const result = await slurmRestart.restartNode(nodeName);
      await logRestart(coreApi.pool, { action: 'node', target: nodeName, user: req.user, success: result.success, detail: result.detail });
      res.status(result.success ? 200 : 502).json(result);
    } catch (err) {
      await logRestart(coreApi.pool, { action: 'node', target: nodeName, user: req.user, success: false, detail: err.message });
      res.status(400).json({ error: 'Failed to restart node', message: err.message });
    }
  });

  // POST /api/slurm/restart/nodes - restart slurmd on every compute node
  router.post('/restart/nodes', coreApi.authenticateToken, admin, async (req, res) => {
    try {
      const results = await slurmRestart.restartAllNodes();
      await Promise.all(results.map(r => logRestart(coreApi.pool, {
        action: 'all_nodes', target: r.host, user: req.user, success: r.success, detail: r.detail
      })));
      res.json(results);
    } catch (err) {
      res.status(400).json({ error: 'Failed to restart nodes', message: err.message });
    }
  });

  // POST /api/slurm/restart/master - restart slurmctld on the controller
  router.post('/restart/master', coreApi.authenticateToken, admin, async (req, res) => {
    try {
      const result = await slurmRestart.restartMaster();
      await logRestart(coreApi.pool, { action: 'master', target: result.host, user: req.user, success: result.success, detail: result.detail });
      res.status(result.success ? 200 : 502).json(result);
    } catch (err) {
      await logRestart(coreApi.pool, { action: 'master', target: 'controller', user: req.user, success: false, detail: err.message });
      res.status(400).json({ error: 'Failed to restart master', message: err.message });
    }
  });

  // GET /api/slurm/gpu-models - admin-entered GPU memory sizes (Job
  // Profiles tab) - Slurm itself exposes no memory-per-model data anywhere.
  router.get('/gpu-models', coreApi.authenticateToken, admin, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      res.json(await conn.query('SELECT model, memory_gb AS memoryGb FROM slurm_gpu_model ORDER BY model'));
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch GPU models', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/slurm/gpu-models - upsert one {model, memoryGb} row
  router.post('/gpu-models', coreApi.authenticateToken, admin, async (req, res) => {
    const { model, memoryGb } = req.body || {};
    if (!model || typeof model !== 'string' || !Number.isFinite(Number(memoryGb))) {
      return res.status(400).json({ error: 'model (string) and memoryGb (number) are required' });
    }
    const conn = await coreApi.pool.getConnection();
    try {
      await conn.query(
        'INSERT INTO slurm_gpu_model (model, memory_gb) VALUES (?, ?) ON DUPLICATE KEY UPDATE memory_gb = VALUES(memory_gb)',
        [model, Number(memoryGb)]
      );
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Failed to save GPU model', message: err.message });
    } finally {
      conn.release();
    }
  });

  // DELETE /api/slurm/gpu-models/:model
  router.delete('/gpu-models/:model', coreApi.authenticateToken, admin, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      await conn.query('DELETE FROM slurm_gpu_model WHERE model = ?', [req.params.model]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete GPU model', message: err.message });
    } finally {
      conn.release();
    }
  });

  // GET /api/slurm/resource-profiles - admin-configured per-GPU-count
  // policy (partition/gres/cpus/mem/time), handed to other modules via the
  // external API's GET /external/resource-profile?gpuCount=N.
  router.get('/resource-profiles', coreApi.authenticateToken, admin, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      res.json(await conn.query(
        `SELECT gpu_count AS gpuCount, partition_name AS \`partition\`, gres, cpus_per_task AS cpusPerTask, mem, time
         FROM slurm_resource_profile ORDER BY gpu_count`
      ));
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch resource profiles', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/slurm/resource-profiles - upsert one profile row
  router.post('/resource-profiles', coreApi.authenticateToken, admin, async (req, res) => {
    const { gpuCount, partition, gres, cpusPerTask, mem, time } = req.body || {};
    if (!Number.isInteger(Number(gpuCount)) || !partition || !gres || !Number.isInteger(Number(cpusPerTask)) || !mem || !time) {
      return res.status(400).json({ error: 'gpuCount, partition, gres, cpusPerTask, mem, and time are all required' });
    }
    const conn = await coreApi.pool.getConnection();
    try {
      await conn.query(
        `INSERT INTO slurm_resource_profile (gpu_count, partition_name, gres, cpus_per_task, mem, time)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE partition_name = VALUES(partition_name), gres = VALUES(gres),
           cpus_per_task = VALUES(cpus_per_task), mem = VALUES(mem), time = VALUES(time)`,
        [Number(gpuCount), partition, gres, Number(cpusPerTask), mem, time]
      );
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Failed to save resource profile', message: err.message });
    } finally {
      conn.release();
    }
  });

  // DELETE /api/slurm/resource-profiles/:gpuCount
  router.delete('/resource-profiles/:gpuCount', coreApi.authenticateToken, admin, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      await conn.query('DELETE FROM slurm_resource_profile WHERE gpu_count = ?', [Number(req.params.gpuCount)]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete resource profile', message: err.message });
    } finally {
      conn.release();
    }
  });

  // POST /api/slurm/restart/all - restart every node then the controller
  router.post('/restart/all', coreApi.authenticateToken, admin, async (req, res) => {
    try {
      const { nodes, master } = await slurmRestart.restartAll();
      await Promise.all([
        ...nodes.map(r => logRestart(coreApi.pool, { action: 'all', target: r.host, user: req.user, success: r.success, detail: r.detail })),
        logRestart(coreApi.pool, { action: 'all', target: master.host, user: req.user, success: master.success, detail: master.detail })
      ]);
      res.json({ nodes, master });
    } catch (err) {
      res.status(400).json({ error: 'Failed to restart cluster', message: err.message });
    }
  });

  return router;
};
