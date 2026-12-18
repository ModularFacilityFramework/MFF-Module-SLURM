// Fourth tab (SlurmPage.js) - per-partition drill-down: Slurm-configured
// limits (beyond what the Monitor tab's compact table shows), a 24h
// occupancy sparkline, and the full node list for every partition.
import React from 'react';
import NodeTable from '../NodeTable';
import styles from '../../styles/Slurm.module.css';
import { HelpIcon, HelpTip } from '../help';

// CPUs actually allocated to jobs submitted *to this partition*, as a % of
// its total CPUs - not node-level busy/idle state, which is identical for
// any partitions sharing the same node pool regardless of which one is
// actually doing the work (see slurmCli.js's getPartitions()).
function occupancySeries(partitionHistory, partitionName) {
  return partitionHistory
    .filter(h => h.partition_name === partitionName)
    .map(h => [Date.parse(h.captured_at), h.total_cpus ? ((h.cpus_allocated || 0) / h.total_cpus) * 100 : 0]);
}

function PartitionsTab({ coreApi, canChangeNodes, partitions, nodes, partitionHistory, loading, refresh }) {
  return (
    <div>
      <div className={styles.tabHeader}>
        <h4>Partitions <HelpIcon coreApi={coreApi} page="partitions" label="Partitions" /></h4>
        <button className="mff-btn" onClick={refresh} disabled={loading}>
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      {partitions.length === 0 && <p className="mff-empty">No partitions reported by Slurm.</p>}

      {partitions.map(p => {
        const memberNodes = nodes.filter(n => n.partitions.includes(p.name));
        return (
          <div key={p.name} className={`mff-box ${styles.section}`}>
            <div className={styles.tabHeader}>
              <div>
                <strong>{p.name}</strong>{' '}
                <span className={`mff-chip ${p.state === 'UP' ? 'mff-chip-ok' : 'mff-chip-danger'}`}>{p.state}</span>
              </div>
              <coreApi.Sparkline points={occupancySeries(partitionHistory, p.name)} min={0} max={100} unit="%" width={120} height={32} label={`${p.name} CPU occupancy, last 24 hours`} />
            </div>

            <p className="mff-meta">
              Nodes: {p.nodesIdle} idle / {p.nodesAlloc} alloc / {p.nodesDown} down / {p.nodesOther} other (of {p.totalNodes})
              {' · '}CPUs in use (this partition): {p.cpusAllocated} / {p.totalCpus} ({p.cpuOccupancyPct}%)
              {' · '}<HelpTip coreApi={coreApi} tab="partitions" tipKey="max_wall_time" anchor="partitions-panel">Max wall time</HelpTip>: {p.limits.maxWallTimeMinutes ?? 'unlimited'} min
              {' · '}<HelpTip coreApi={coreApi} tab="partitions" tipKey="max_nodes" anchor="partitions-panel">Max nodes/job</HelpTip>: {p.limits.maxNodesPerJob ?? 'unlimited'}
              {' · '}<HelpTip coreApi={coreApi} tab="partitions" tipKey="oversubscribe" anchor="partitions-panel">Oversubscribe</HelpTip>: {p.limits.oversubscribe ? 'yes' : 'no'}
              {' · '}<HelpTip coreApi={coreApi} tab="partitions" tipKey="priority_tier" anchor="partitions-panel">Priority tier</HelpTip>: {p.limits.priorityTier ?? '–'}
            </p>

            <NodeTable tableId="partitions.nodes" nodes={memberNodes} coreApi={coreApi} canChangeNodes={canChangeNodes} onChanged={refresh} />
          </div>
        );
      })}
    </div>
  );
}

export default PartitionsTab;
