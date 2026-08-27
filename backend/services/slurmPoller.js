// Periodically snapshots node/partition/job-queue state into this module's
// own DB tables (slurm_*_snapshot), so the history endpoint can chart trends
// instead of only ever showing "right now". Started once from
// backend/index.js's register() call.
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');

async function poll(pool) {
  const conn = await pool.getConnection();
  try {
    const [nodes, partitions, queue] = await Promise.all([
      slurmCli.getNodes(),
      slurmCli.getPartitions(),
      slurmCli.getJobQueueSummary()
    ]);

    for (const n of nodes) {
      await conn.query(
        `INSERT INTO slurm_node_snapshot
         (node_name, state, state_reason, partitions, cpus_total, cpus_alloc, mem_total_mb, mem_alloc_mb)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [n.name, n.state, n.stateReason, n.partitions.join(','), n.cpusTotal, n.cpusAlloc, n.memTotalMb, n.memAllocMb]
      );
    }

    for (const p of partitions) {
      const jobs = queue.byPartition[p.name] || { running: 0, pending: 0 };
      await conn.query(
        `INSERT INTO slurm_partition_snapshot
         (partition_name, state, total_nodes, nodes_idle, nodes_alloc, nodes_down, nodes_other, total_cpus, cpus_allocated, jobs_running, jobs_pending)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [p.name, p.state, p.totalNodes, p.nodesIdle, p.nodesAlloc, p.nodesDown, p.nodesOther, p.totalCpus, p.cpusAllocated, jobs.running, jobs.pending]
      );
    }

    await conn.query(
      `INSERT INTO slurm_job_queue_snapshot (jobs_running, jobs_pending, jobs_other) VALUES (?, ?, ?)`,
      [queue.running, queue.pending, queue.other]
    );
  } finally {
    conn.release();
  }
}

function startPolling(pool) {
  const run = () => {
    poll(pool).catch(err => {
      // A single failed poll (Slurm temporarily unreachable, etc.) must
      // never kill the interval or crash the module - just skip this tick.
      console.error(`[slurm] poll failed: ${err.message}`);
    });
  };
  run();
  setInterval(run, config.pollIntervalMs);
}

module.exports = { startPolling };
