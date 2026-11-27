// Fourth tab (SlurmPage.js) - per-partition drill-down: Slurm-configured
// limits (beyond what the Monitor tab's compact table shows), a 24h
// occupancy sparkline, and the full node list for every partition.
import React from 'react';
import NodeTable from '../NodeTable';
import Sparkline from '../Sparkline';
import styles from '../../styles/Slurm.module.css';

// CPUs actually allocated to jobs submitted *to this partition*, as a % of
// its total CPUs - not node-level busy/idle state, which is identical for
// any partitions sharing the same node pool regardless of which one is
// actually doing the work (see slurmCli.js's getPartitions()).
function occupancySeries(partitionHistory, partitionName) {
  return partitionHistory
    .filter(h => h.partition_name === partitionName)
    .map(h => (h.total_cpus ? ((h.cpus_allocated || 0) / h.total_cpus) * 100 : 0));
}

function PartitionsTab({ coreApi, isAdmin, partitions, nodes, partitionHistory, loading, refresh }) {
  return (
    <div>
      <div className={styles.tabHeader}>
        <h4>Partitions</h4>
        <button className={`${styles.btn} ${styles.btnGray} ${styles.btnStandalone}`} onClick={refresh} disabled={loading}>
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      {partitions.length === 0 && <p className={styles.empty}>No partitions reported by Slurm.</p>}

      {partitions.map(p => {
        const memberNodes = nodes.filter(n => n.partitions.includes(p.name));
        return (
          <div key={p.name} className={`${styles.panel} ${styles.section}`}>
            <div className={styles.tabHeader}>
              <div>
                <strong>{p.name}</strong>{' '}
                <span className={`${styles.chip} ${p.state === 'UP' ? styles.chipGreen : styles.chipRed}`}>{p.state}</span>
              </div>
              <Sparkline values={occupancySeries(partitionHistory, p.name)} />
            </div>

            <p className={styles.metaText}>
              Nodes: {p.nodesIdle} idle / {p.nodesAlloc} alloc / {p.nodesDown} down / {p.nodesOther} other (of {p.totalNodes})
              {' · '}CPUs in use (this partition): {p.cpusAllocated} / {p.totalCpus} ({p.cpuOccupancyPct}%)
              {' · '}Max wall time: {p.limits.maxWallTimeMinutes ?? 'unlimited'} min
              {' · '}Max nodes/job: {p.limits.maxNodesPerJob ?? 'unlimited'}
              {' · '}Oversubscribe: {p.limits.oversubscribe ? 'yes' : 'no'}
              {' · '}Priority tier: {p.limits.priorityTier ?? '–'}
            </p>

            <NodeTable tableId="partitions.nodes" nodes={memberNodes} coreApi={coreApi} isAdmin={isAdmin} onChanged={refresh} />
          </div>
        );
      })}
    </div>
  );
}

export default PartitionsTab;
