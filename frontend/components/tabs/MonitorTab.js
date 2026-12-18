// First tab (SlurmPage.js) - the original single-page view: live stats,
// partitions/nodes tables (nodes table now carries per-row recovery
// actions), the 24h job-queue chart, and the admin-only restart panel.
import React from 'react';
import NodeTable from '../NodeTable';
import PartitionTable from '../PartitionTable';
import RestartControls from '../RestartControls';
import styles from '../../styles/Slurm.module.css';
import { HelpIcon, HelpTip } from '../help';

function MonitorTab({ coreApi, canChangeNodes, nodes, partitions, stats, queueHistory, loading, refresh }) {
  const degraded = stats && (stats.nodes.down > 0 || stats.partitions.some(p => p.state !== 'UP'));

  return (
    <div>
      <div className={styles.tabHeader}>
        <h4>Monitor <HelpIcon coreApi={coreApi} page="monitor" label="Monitor" /></h4>
        <button className="mff-btn" onClick={refresh} disabled={loading}>
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      {degraded && (
        <p className="mff-warning">
          Cluster is degraded: {stats.nodes.down} node(s) down/drained
          {stats.partitions.some(p => p.state !== 'UP') ? ', at least one partition is not UP' : ''}.
          {' '}<HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-counters" label="this warning" />
        </p>
      )}

      {stats && (
        <div className="mff-tiles">
          <div className="mff-tile"><strong>{stats.nodes.total}</strong><span>nodes total</span></div>
          <div className="mff-tile"><strong>{stats.nodes.idle}</strong><span><HelpTip coreApi={coreApi} tab="monitor" tipKey="idle" anchor="monitor-counters">idle</HelpTip></span></div>
          <div className="mff-tile"><strong>{stats.nodes.allocated}</strong><span><HelpTip coreApi={coreApi} tab="monitor" tipKey="allocated" anchor="monitor-counters">allocated</HelpTip></span></div>
          <div className="mff-tile"><strong>{stats.nodes.down}</strong><span><HelpTip coreApi={coreApi} tab="monitor" tipKey="down" anchor="monitor-counters">down/drained</HelpTip></span></div>
          <div className="mff-tile"><strong>{stats.queue.running}</strong><span>jobs running</span></div>
          <div className="mff-tile"><strong>{stats.queue.pending}</strong><span><HelpTip coreApi={coreApi} tab="monitor" tipKey="pending" anchor="monitor-counters">jobs pending</HelpTip></span></div>
        </div>
      )}

      <div className={styles.section}>
        <h4>Partitions <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-tables" label="Partitions" /></h4>
        <PartitionTable partitions={partitions} coreApi={coreApi} />
      </div>

      <div className={styles.section}>
        <h4>Nodes <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-tables" label="Nodes" /></h4>
        <NodeTable tableId="monitor.nodes" nodes={nodes} coreApi={coreApi} canChangeNodes={canChangeNodes} onChanged={refresh} />
      </div>

      <div className={styles.section}>
        <h4>Job queue - last 24h <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-queue" label="Job queue" /></h4>
        <coreApi.Plot
          label="Job queue history" height={200} zoom={false} legend
          empty="No history recorded yet - check back after the first poll interval."
          x={{ type: 'time' }} y={{ label: 'jobs', zero: true, whole: true }}
          series={[
            { name: 'running', kind: 'line', x: queueHistory.map(q => Date.parse(q.captured_at)), y: queueHistory.map(q => q.jobs_running || 0) },
            { name: 'pending', kind: 'line', x: queueHistory.map(q => Date.parse(q.captured_at)), y: queueHistory.map(q => q.jobs_pending || 0) }
          ]} />
      </div>

      {canChangeNodes && (
        <div className={styles.section}>
          <RestartControls coreApi={coreApi} nodes={nodes} onDone={refresh} />
        </div>
      )}
    </div>
  );
}

export default MonitorTab;
