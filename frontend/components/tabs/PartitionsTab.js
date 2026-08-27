// Fourth tab (SlurmPage.js) - per-partition drill-down: Slurm-configured
// limits (beyond what the Monitor tab's compact table shows), a 24h
// occupancy sparkline, and an expandable full node list.
import React, { useState } from 'react';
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
  const [expanded, setExpanded] = useState(null);

  return (
    <div>
      <div className={styles.tabHeader}>
        <h4>Partitions</h4>
        <button className={styles.refreshButton} onClick={refresh} disabled={loading}>
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      {partitions.length === 0 && <p className={styles.empty}>No partitions reported by Slurm.</p>}

      {partitions.map(p => {
        const memberNodes = nodes.filter(n => n.partitions.includes(p.name));
        const isExpanded = expanded === p.name;
        return (
          <div key={p.name} className={styles.partitionCard}>
            <div className={styles.partitionCardHeader}>
              <div>
                <strong>{p.name}</strong>{' '}
                <span className={`${styles.badge} ${p.state === 'UP' ? styles.badgeUp : styles.badgeDown}`}>{p.state}</span>
              </div>
              <Sparkline values={occupancySeries(partitionHistory, p.name)} />
              <button
                className={styles.refreshButton}
                onClick={() => setExpanded(isExpanded ? null : p.name)}
              >
                {isExpanded ? 'Hide nodes' : `Show nodes (${memberNodes.length})`}
              </button>
            </div>

            <div className={styles.partitionCardBody}>
              <span>Nodes: {p.nodesIdle} idle / {p.nodesAlloc} alloc / {p.nodesDown} down / {p.nodesOther} other (of {p.totalNodes})</span>
              <span>Total CPUs: {p.totalCpus}</span>
              <span>Max wall time: {p.limits.maxWallTimeMinutes ?? 'unlimited'} min</span>
              <span>Max nodes/job: {p.limits.maxNodesPerJob ?? 'unlimited'}</span>
              <span>Oversubscribe: {p.limits.oversubscribe ? 'yes' : 'no'}</span>
              <span>Priority tier: {p.limits.priorityTier ?? '–'}</span>
            </div>

            {isExpanded && (
              <div className={styles.section}>
                <NodeTable nodes={memberNodes} coreApi={coreApi} isAdmin={isAdmin} onChanged={refresh} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default PartitionsTab;
