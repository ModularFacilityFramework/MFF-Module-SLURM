// The one and only module UI - a tab shell around 4 tabs, registered both
// as the Dashboard tab and the sidebar page (frontend/index.js) so both
// show identical content. Only ever touches core through the coreApi prop
// passed down from frontend/index.js's register() call - never a direct
// import of anything under an mff-core checkout. See docs/coreApi.md for
// the contract.
//
// `embedded` (true for the Dashboard-tab registration) switches the outer
// container: Dashboard's own content wrapper already applies padding:
// 20px, so a component rendering there must not add its own on top of it,
// per the Module UI Guide - the sidebar page has no such wrapper and needs
// its own.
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

function SlurmPage({ coreApi, embedded }) {
  const containerClass = embedded ? styles.widgetContainer : styles.pageContainer;
  const { apiGet, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { hasRole } = useRoles(userData);
  // 'developer' outranks 'administrator' in this system and implies every
  // admin capability - checking 'administrator' alone hid every admin
  // control from developer-only users, who are actually the top of the
  // hierarchy, not below it.
  const isAdmin = hasRole('administrator') || hasRole('developer');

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

  if (loading && !stats) return <div className={containerClass}><p className={styles.loading}>Loading...</p></div>;
  if (error) return <div className={containerClass}><p className={styles.errorBanner}>{error}</p></div>;

  return (
    <div className={containerClass}>
      <h3>SLURM</h3>

      <div className={styles.topTabBar}>
        {TABS.map(tab => (
          <button
            key={tab.key}
            className={`${styles.topTab} ${activeTab === tab.key ? styles.topTabActive : ''}`}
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
