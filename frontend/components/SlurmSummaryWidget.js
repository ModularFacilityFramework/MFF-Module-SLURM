// Compact Dashboard tab widget (registerDashboardTab) - read-only summary,
// no restart controls, keeps the Dashboard tab bar lightweight and
// non-destructive. Full controls live on the standalone page (SlurmPage,
// via registerMenuPage).
import React, { useEffect, useState } from 'react';
import styles from '../styles/Slurm.module.css';

function SlurmSummaryWidget({ coreApi }) {
  const { apiGet } = coreApi;
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiGet('/slurm/stats')
      .then(res => setStats(res.data))
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setLoading(false));
  }, [apiGet]);

  if (loading) return <div className={styles.container}><p className={styles.loading}>Loading...</p></div>;
  if (error) return <div className={styles.container}><p className={styles.error}>{error}</p></div>;

  const degraded = stats.nodes.down > 0 || stats.partitions.some(p => p.state !== 'UP');

  return (
    <div className={styles.container}>
      {degraded && <p className={styles.degraded}>SLURM cluster degraded - see SLURM Monitor page.</p>}
      <div className={styles.statsRow}>
        <div className={styles.statTile}><strong>{stats.nodes.total}</strong><span>nodes</span></div>
        <div className={styles.statTile}><strong>{stats.nodes.down}</strong><span>down/drained</span></div>
        <div className={styles.statTile}><strong>{stats.queue.running}</strong><span>jobs running</span></div>
        <div className={styles.statTile}><strong>{stats.queue.pending}</strong><span>jobs pending</span></div>
      </div>
    </div>
  );
}

export default SlurmSummaryWidget;
