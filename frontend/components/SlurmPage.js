// Full standalone page (registerMenuPage) - nodes, partitions, job queue,
// and admin-only restart controls. Only ever touches core through the
// coreApi prop passed down from frontend/index.js's register() call - never
// a direct import of anything under an mff-core checkout. See
// docs/coreApi.md for the contract.
import React, { useCallback, useEffect, useState } from 'react';
import NodeTable from './NodeTable';
import PartitionTable from './PartitionTable';
import RestartControls from './RestartControls';
import HistoryChart from './HistoryChart';
import styles from '../styles/Slurm.module.css';

function SlurmPage({ coreApi }) {
  const { apiGet, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { hasRole } = useRoles(userData);
  const isAdmin = hasRole('administrator');

  const [nodes, setNodes] = useState([]);
  const [partitions, setPartitions] = useState([]);
  const [stats, setStats] = useState(null);
  const [queueHistory, setQueueHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiGet('/slurm/nodes'),
      apiGet('/slurm/partitions'),
      apiGet('/slurm/stats'),
      apiGet('/slurm/stats/history?hours=24')
    ])
      .then(([nodesRes, partitionsRes, statsRes, historyRes]) => {
        setNodes(nodesRes.data);
        setPartitions(partitionsRes.data);
        setStats(statsRes.data);
        setQueueHistory(historyRes.data.queue);
        setError('');
      })
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setLoading(false));
  }, [apiGet]);

  useEffect(() => { refresh(); }, [refresh]);

  if (loading) return <div className={styles.container}><p className={styles.loading}>Loading...</p></div>;
  if (error) return <div className={styles.container}><p className={styles.error}>{error}</p></div>;

  const degraded = stats && (stats.nodes.down > 0 || stats.partitions.some(p => p.state !== 'UP'));

  return (
    <div className={styles.container}>
      <h3>SLURM Monitor</h3>

      {degraded && (
        <p className={styles.degraded}>
          Cluster is degraded: {stats.nodes.down} node(s) down/drained
          {stats.partitions.some(p => p.state !== 'UP') ? ', at least one partition is not UP' : ''}.
        </p>
      )}

      {stats && (
        <div className={styles.statsRow}>
          <div className={styles.statTile}><strong>{stats.nodes.total}</strong><span>nodes total</span></div>
          <div className={styles.statTile}><strong>{stats.nodes.idle}</strong><span>idle</span></div>
          <div className={styles.statTile}><strong>{stats.nodes.allocated}</strong><span>allocated</span></div>
          <div className={styles.statTile}><strong>{stats.nodes.down}</strong><span>down/drained</span></div>
          <div className={styles.statTile}><strong>{stats.queue.running}</strong><span>jobs running</span></div>
          <div className={styles.statTile}><strong>{stats.queue.pending}</strong><span>jobs pending</span></div>
        </div>
      )}

      <div className={styles.section}>
        <h4>Partitions</h4>
        <PartitionTable partitions={partitions} />
      </div>

      <div className={styles.section}>
        <h4>Nodes</h4>
        <NodeTable nodes={nodes} />
      </div>

      <div className={styles.section}>
        <h4>Job queue - last 24h</h4>
        <HistoryChart queueHistory={queueHistory} />
      </div>

      {isAdmin && (
        <div className={styles.section}>
          <RestartControls coreApi={coreApi} nodes={nodes} onDone={refresh} />
        </div>
      )}
    </div>
  );
}

export default SlurmPage;
