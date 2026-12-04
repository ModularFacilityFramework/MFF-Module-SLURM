// The one and only module UI - a tab shell around 4 tabs (plus the
// admin-only Users, Accounts, Allocations, Runtime, Config, Audit, Page Access and Job
// Profiles tabs), registered as a single Dashboard tab with
// sidebarEntry: true (frontend/index.js) - the sidebar button and the
// Dashboard tab are the same registration, so this always renders inside
// Dashboard's own content wrapper (which already applies padding: 20px -
// this component must never add its own on top of that, per
// docs/MFF-Core_module-ui-guide.md). Only ever touches core through the
// coreApi prop passed down from frontend/index.js's register() call -
// never a direct import of anything under an mff-core checkout. See
// docs/MFF-Core_module-core-api.md for the contract.
//
// Which of the 4 real tabs a non-admin user actually sees is controlled by
// slurm_page_access (backend/routes/pageAccessRoutes.js, edited via the
// Page Access tab below) - a tab with no roles granted yet is visible only
// to admin-tier users, deliberately closed by default until configured.
import React, { useCallback, useEffect, useState } from 'react';
import MonitorTab from './tabs/MonitorTab';
import LogsTab from './tabs/LogsTab';
import StatsTab from './tabs/StatsTab';
import PartitionsTab from './tabs/PartitionsTab';
import PageAccessTab from './PageAccessTab';
import JobProfilesTab from './JobProfilesTab';
import UsersTab from './tabs/UsersTab';
import AccountsTab from './tabs/AccountsTab';
import AllocationsTab from './tabs/AllocationsTab';
import RuntimeTab from './tabs/RuntimeTab';
import ConfigTab from './tabs/ConfigTab';
import AuditTab from './tabs/AuditTab';
import { usePageState } from './usePageState';
import styles from '../styles/Slurm.module.css';
import { dayFirstText } from './dates';
import { HelpIcon } from './help';

const TABS = [
  { key: 'monitor', label: 'Monitor' },
  { key: 'logs', label: 'Logs' },
  { key: 'stats', label: 'Stats' },
  { key: 'partitions', label: 'Partitions' }
];

function SlurmPage({ coreApi }) {
  const { apiGet, useAuth, useRoles } = coreApi;
  const { userData } = useAuth();
  const { hasRole, roles: userRoles } = useRoles(userData);
  // 'developer' outranks 'administrator' in this system and implies every
  // admin capability - checking 'administrator' alone hid every admin
  // control from developer-only users, who are actually the top of the
  // hierarchy, not below it.
  const isAdmin = hasRole('administrator') || hasRole('developer');

  const [activeTab, setActiveTab] = usePageState('tab', 'monitor', v => typeof v === 'string');
  const [nodes, setNodes] = useState([]);
  const [partitions, setPartitions] = useState([]);
  const [stats, setStats] = useState(null);
  const [queueHistory, setQueueHistory] = useState([]);
  const [partitionHistory, setPartitionHistory] = useState([]);
  const [pageAccess, setPageAccess] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    setLoading(true);
    Promise.all([
      apiGet('/slurm/nodes'),
      apiGet('/slurm/partitions'),
      apiGet('/slurm/stats'),
      apiGet('/slurm/stats/history?hours=24'),
      apiGet('/slurm/page-access')
    ])
      .then(([nodesRes, partitionsRes, statsRes, historyRes, pageAccessRes]) => {
        setNodes(nodesRes.data);
        setPartitions(partitionsRes.data);
        setStats(statsRes.data);
        setQueueHistory(historyRes.data.queue);
        setPartitionHistory(historyRes.data.partitions);
        setPageAccess(pageAccessRes.data.access);
        setError('');
      })
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setLoading(false));
  }, [apiGet]);

  useEffect(() => { refresh(); }, [refresh]);

  if (loading && !stats) return <div className={styles.widgetContainer}><p className={styles.loading}>Loading...</p></div>;
  if (error) return <div className={styles.widgetContainer}><p className={styles.errorBanner}>{error} <HelpIcon coreApi={coreApi} page="monitor" anchor="monitor-problems" label="this message" /></p></div>;

  const visibleTabs = TABS.filter(
    tab => isAdmin || (pageAccess?.[tab.key] || []).some(role => userRoles.includes(role))
  );
  // Admin-only tabs: never governed by Page Access (a role grant can't
  // hand out Slurm write power) - the backend routes behind them also
  // require the administrator role.
  if (isAdmin) {
    visibleTabs.push(
      { key: 'users', label: 'Users' },
      { key: 'accounts', label: 'Accounts' },
      { key: 'allocations', label: 'Allocations' },
      { key: 'runtime', label: 'Runtime' },
      { key: 'config', label: 'Config' },
      { key: 'audit', label: 'Audit' },
      { key: 'page-access', label: 'Page Access' },
      { key: 'job-profiles', label: 'Job Profiles' }
    );
  }

  const currentTabKey = visibleTabs.some(t => t.key === activeTab) ? activeTab : visibleTabs[0]?.key;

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

          {currentTabKey === 'monitor' && (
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
          {currentTabKey === 'logs' && <LogsTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'stats' && <StatsTab coreApi={coreApi} />}
          {currentTabKey === 'partitions' && (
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
          {currentTabKey === 'users' && <UsersTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'accounts' && <AccountsTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'allocations' && <AllocationsTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'runtime' && <RuntimeTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'config' && <ConfigTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'audit' && <AuditTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'page-access' && <PageAccessTab coreApi={coreApi} isAdmin={isAdmin} />}
          {currentTabKey === 'job-profiles' && <JobProfilesTab coreApi={coreApi} isAdmin={isAdmin} />}
        </>
      )}
    </div>
  );
}

export default SlurmPage;
