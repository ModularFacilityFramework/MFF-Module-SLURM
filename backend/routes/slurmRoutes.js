// This module's real routes. Everything needed from core comes through
// coreApi (passed into register() in ../index.js and down to here) - never
// a direct import of anything under an mff-core checkout. See
// docs/coreApi.md for the full contract.
const express = require('express');
const slurmCli = require('../services/slurmCli');
const slurmRestart = require('../services/slurmRestart');

async function logRestart(pool, { action, target, user, success, detail }) {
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
}

module.exports = function buildRouter(coreApi) {
  const router = express.Router();
  const admin = coreApi.checkRole(['administrator']);

  // GET /api/slurm/nodes - live node list, any authenticated user
  router.get('/nodes', coreApi.authenticateToken, async (req, res) => {
    try {
      res.json(await slurmCli.getNodes());
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm nodes', message: err.message });
    }
  });

  // GET /api/slurm/partitions - live partition list, any authenticated user
  router.get('/partitions', coreApi.authenticateToken, async (req, res) => {
    try {
      res.json(await slurmCli.getPartitions());
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm partitions', message: err.message });
    }
  });

  // GET /api/slurm/stats - live roll-up for "right now" dashboard use
  router.get('/stats', coreApi.authenticateToken, async (req, res) => {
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
          down: nodes.filter(n => n.state.includes('DOWN') || n.state.includes('DRAIN')).length
        },
        partitions: partitions.map(p => ({ name: p.name, state: p.state })),
        queue
      });
    } catch (err) {
      res.status(502).json({ error: 'Failed to query Slurm stats', message: err.message });
    }
  });

  // GET /api/slurm/stats/history?hours=24 - stored snapshots for trend charts
  router.get('/stats/history', coreApi.authenticateToken, async (req, res) => {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 720);
    const conn = await coreApi.pool.getConnection();
    try {
      const [nodeSnapshots, partitionSnapshots, queueSnapshots] = await Promise.all([
        conn.query(
          'SELECT node_name, state, captured_at FROM slurm_node_snapshot WHERE captured_at >= NOW() - INTERVAL ? HOUR ORDER BY captured_at',
          [hours]
        ),
        conn.query(
          'SELECT partition_name, state, nodes_idle, nodes_alloc, nodes_down, nodes_other, captured_at FROM slurm_partition_snapshot WHERE captured_at >= NOW() - INTERVAL ? HOUR ORDER BY captured_at',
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
