// Fourth tab (SlurmPage.js) - per-partition drill-down: Slurm-configured
// limits (beyond what the Monitor tab's compact table shows), a 24h
// occupancy sparkline, and the full node list for every partition.
import React from 'react';
import NodeTable from '../NodeTable';
import Sparkline from '../Sparkline';
import styles from '../../styles/Slurm.module.css';

function occupancySeries(partitionHistory, partitionName) {
  return partitionHistory
    .filter(h => h.partition_name === partitionName)
    .map(h => {
      const total = (h.nodes_idle || 0) + (h.nodes_alloc || 0) + (h.nodes_down || 0) + (h.nodes_other || 0);
      return total > 0 ? (h.nodes_alloc / total) * 100 : 0;
    });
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
              {' · '}Total CPUs: {p.totalCpus}
              {' · '}Max wall time: {p.limits.maxWallTimeMinutes ?? 'unlimited'} min
              {' · '}Max nodes/job: {p.limits.maxNodesPerJob ?? 'unlimited'}
              {' · '}Oversubscribe: {p.limits.oversubscribe ? 'yes' : 'no'}
              {' · '}Priority tier: {p.limits.priorityTier ?? '–'}
            </p>

            <NodeTable nodes={memberNodes} coreApi={coreApi} isAdmin={isAdmin} onChanged={refresh} />
          </div>
        );
      })}
    </div>
  );
}

export default PartitionsTab;
