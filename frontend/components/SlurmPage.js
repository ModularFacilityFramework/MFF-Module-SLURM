// The one and only module UI - a tab shell, registered as a single Dashboard
// tab with sidebarEntry: true (frontend/index.js) - the sidebar button and the
// Dashboard tab are the same registration, so this always renders inside
// Dashboard's own content wrapper (which already applies padding: 20px -
// this component must never add its own on top of that, per
// docs/MFF-Core_module-ui-guide.md). Only ever touches core through the
// coreApi prop passed down from frontend/index.js's register() call -
// never a direct import of anything under an mff-core checkout. See
// docs/MFF-Core_module-core-api.md for the contract.
//
// Which tabs a user sees is core's decision (its Access page): each tab is one
// of the manifest's "pages", and the routes behind it ask core the same.
import React, { useCallback, useEffect, useState } from 'react';
import MonitorTab from './tabs/MonitorTab';
import LogsTab from './tabs/LogsTab';
import StatsTab from './tabs/StatsTab';
import PartitionsTab from './tabs/PartitionsTab';
import JobProfilesTab from './JobProfilesTab';
import UsersTab from './tabs/UsersTab';
import AccountsTab from './tabs/AccountsTab';
import AllocationsTab from './tabs/AllocationsTab';
import RuntimeTab from './tabs/RuntimeTab';
import ConfigTab from './tabs/ConfigTab';
import AuditTab from './tabs/AuditTab';
import { usePageState } from './usePageState';
import styles from '../styles/Slurm.module.css';
import { dayFirstText } from './dateText';
import { HelpIcon } from './help';
import manifest from '../../module.manifest.json';

// `page` is the key in the manifest where it differs from the tab's own.
const TABS = [
  { key: 'monitor', label: 'Monitor' },
  { key: 'logs', label: 'Logs' },
  { key: 'stats', label: 'Stats' },
  { key: 'partitions', label: 'Partitions' },
  { key: 'users', label: 'Users' },
  { key: 'accounts', label: 'Accounts' },
  { key: 'allocations', label: 'Allocations' },
  { key: 'runtime', label: 'Runtime' },
  { key: 'config', label: 'Config' },
  { key: 'audit', label: 'Audit' },
  { key: 'job-profiles', label: 'Job Profiles', page: 'job_profiles' }
];

function SlurmPage({ coreApi }) {
  const { apiGet, useModuleAccess } = coreApi;
  const access = useModuleAccess(manifest.id);
  const pages = access.pages || [];
  const visibleTabs = TABS.filter(tab => pages.includes(tab.page || tab.key));
  // Read or write is core's too (core >= 0.1.328; an older core has no
  // canWrite, and a page is then both).
  const mayWrite = key => pages.includes(key) && (access.canWrite ? access.canWrite(key) : true);
  // the Recover and restart buttons on the node tables belong to Runtime
  const canChangeNodes = mayWrite('runtime');
  // the cluster's state is loaded only for someone who has a tab that shows it
  const needsCluster = pages.includes('monitor') || pages.includes('partitions');

  const [activeTab, setActiveTab] = usePageState('tab', 'monitor', v => typeof v === 'string');
  const [nodes, setNodes] = useState([]);
  const [partitions, setPartitions] = useState([]);
  const [stats, setStats] = useState(null);
  const [queueHistory, setQueueHistory] = useState([]);
  const [partitionHistory, setPartitionHistory] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    if (!needsCluster) return;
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
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setLoading(false));
  }, [apiGet, needsCluster]);

  useEffect(() => { refresh(); }, [refresh]);

  const currentTabKey = visibleTabs.some(t => t.key === activeTab) ? activeTab : visibleTabs[0]?.key;
  const showsCluster = currentTabKey === 'monitor' || currentTabKey === 'partitions';

  if (access.loading || (showsCluster && !stats && !error)) {
    return <div className={styles.widgetContainer}><p className={styles.loading}>Loading...</p></div>;
  }

  return (
    <div className={styles.widgetContainer}>
      {visibleTabs.length === 0 ? (
        <p className={styles.empty}>You don't have access to any tab in this module. <HelpIcon coreApi={coreApi} page="faq" anchor="faq-tabs" label="this message" /></p>
      ) : (
        <>
          <div className={styles.topTabBar}>
            {visibleTabs.map(tab => (
              <button
                key={tab.key}
                className={`${styles.topTab} ${currentTabKey === tab.key ? styles.topTabActive : ''}`}
                onClick={() => setActiveTab(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {showsCluster && error && (
            <p className={styles.errorBanner}>{error} <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-problems" label="this message" /></p>
          )}
          {currentTabKey === 'monitor' && !error && (
            <MonitorTab
              coreApi={coreApi}
              canChangeNodes={canChangeNodes}
              nodes={nodes}
              partitions={partitions}
              stats={stats}
              queueHistory={queueHistory}
              loading={loading}
              refresh={refresh}
            />
          )}
          {currentTabKey === 'logs' && <LogsTab coreApi={coreApi} />}
          {currentTabKey === 'stats' && <StatsTab coreApi={coreApi} />}
          {currentTabKey === 'partitions' && !error && (
            <PartitionsTab
              coreApi={coreApi}
              canChangeNodes={canChangeNodes}
              partitions={partitions}
              nodes={nodes}
              partitionHistory={partitionHistory}
              loading={loading}
              refresh={refresh}
            />
          )}
          {currentTabKey === 'users' && <UsersTab coreApi={coreApi} canWrite={mayWrite('users')} />}
          {currentTabKey === 'accounts' && <AccountsTab coreApi={coreApi} canWrite={mayWrite('accounts')} />}
          {currentTabKey === 'allocations' && <AllocationsTab coreApi={coreApi} canWrite={mayWrite('allocations')} />}
          {currentTabKey === 'runtime' && <RuntimeTab coreApi={coreApi} canWrite={mayWrite('runtime')} />}
          {currentTabKey === 'config' && <ConfigTab coreApi={coreApi} canWrite={mayWrite('config')} />}
          {currentTabKey === 'audit' && <AuditTab coreApi={coreApi} />}
          {currentTabKey === 'job-profiles' && <JobProfilesTab coreApi={coreApi} canWrite={mayWrite('job_profiles')} />}
        </>
      )}
    </div>
  );
}

export default SlurmPage;
