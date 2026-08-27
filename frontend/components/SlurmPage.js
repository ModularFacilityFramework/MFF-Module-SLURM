// Full standalone page (registerMenuPage) - a thin tab shell around 4 tabs.
// Only ever touches core through the coreApi prop passed down from
// frontend/index.js's register() call - never a direct import of anything
// under an mff-core checkout. See docs/coreApi.md for the contract.
import React, { useCallback, useEffect, useState } from 'react';
import MonitorTab from './tabs/MonitorTab';
import LogsTab from './tabs/LogsTab';
import StatsTab from './tabs/StatsTab';
import PartitionsTab from './tabs/PartitionsTab';
import styles from '../styles/Slurm.module.css';

const TABS = [
  { key: 'monitor', label: 'Monitor' },
  { key: 'logs', label: 'Logs' },
  { key: 'stats', label: 'Stats' },
  { key: 'partitions', label: 'Partitions' }
];

function SlurmPage({ coreApi }) {
  const { apiGet, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { hasRole } = useRoles(userData);
  const isAdmin = hasRole('administrator');

  const [activeTab, setActiveTab] = useState('monitor');
  const [nodes, setNodes] = useState([]);
  const [partitions, setPartitions] = useState([]);
  const [stats, setStats] = useState(null);
  const [queueHistory, setQueueHistory] = useState([]);
  const [partitionHistory, setPartitionHistory] = useState([]);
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
        setPartitionHistory(historyRes.data.partitions);
        setError('');
      })
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setLoading(false));
  }, [apiGet]);

  useEffect(() => { refresh(); }, [refresh]);

  if (loading && !stats) return <div className={styles.container}><p className={styles.loading}>Loading...</p></div>;
  if (error) return <div className={styles.container}><p className={styles.error}>{error}</p></div>;

  return (
    <div className={styles.container}>
      <h3>SLURM</h3>

      <div className={styles.tabBar}>
        {TABS.map(tab => (
          <button
            key={tab.key}
            className={`${styles.tabButton} ${activeTab === tab.key ? styles.tabButtonActive : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'monitor' && (
        <MonitorTab
          coreApi={coreApi}
          isAdmin={isAdmin}
          nodes={nodes}
          partitions={partitions}
          stats={stats}
          queueHistory={queueHistory}
          loading={loading}
          refresh={refresh}
        />
      )}
      {activeTab === 'logs' && <LogsTab coreApi={coreApi} isAdmin={isAdmin} />}
      {activeTab === 'stats' && <StatsTab coreApi={coreApi} />}
      {activeTab === 'partitions' && (
        <PartitionsTab
          coreApi={coreApi}
          isAdmin={isAdmin}
          partitions={partitions}
          nodes={nodes}
          partitionHistory={partitionHistory}
          loading={loading}
          refresh={refresh}
        />
      )}
    </div>
  );
}

export default SlurmPage;
