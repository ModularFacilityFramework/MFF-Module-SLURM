// Third tab (SlurmPage.js) - usage over time, per partition: node-occupancy
// % and average job counts, rolled up by day/month/year from
// slurm_partition_snapshot (backend GET /slurm/stats/usage). Fetches its
// own data independently of the shared Monitor-tab state, since it's a
// different query granularity entirely.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { usePageState } from '../usePageState';
import { useTable, Th } from '../sortableTable';
import { numberOrEmpty } from '../tableValues';
import { dayFirstText } from '../dateText';
import { HelpIcon } from '../help';

const GRANULARITIES = ['day', 'month', 'year'];

// '2026-11' -> Nov 2026
function formatMonth(dates, period) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(period));
  return m && dates.MONTHS_SHORT[Number(m[2]) - 1] ? `${dates.MONTHS_SHORT[Number(m[2]) - 1]} ${m[1]}` : String(period);
}

function formatPeriod(dates, period, granularity) {
  if (granularity === 'day') return dates.formatDate(period);
  if (granularity === 'month') return formatMonth(dates, period);
  return String(period);
}

function formatPct(value) {
  return value === null || value === undefined ? '–' : `${Number(value).toFixed(1)}%`;
}

function formatAvg(value) {
  return value === null || value === undefined ? '–' : Number(value).toFixed(1);
}

// One partition's usage table; each keeps its own sort.
function UsageTable({ coreApi, partition, granularity, rows }) {
  const table = useTable(coreApi, rows, {
    // days and months sort as dates (a month by its first day), a year as a number
    period: granularity === 'year'
      ? { value: r => numberOrEmpty(r.period), type: 'number' }
      : { value: r => (granularity === 'month' ? `${r.period}-01` : r.period), type: 'date' },
    occupancy: { value: r => numberOrEmpty(r.occupancy_pct), type: 'number' },
    running: { value: r => numberOrEmpty(r.avg_jobs_running), type: 'number' },
    pending: { value: r => numberOrEmpty(r.avg_jobs_pending), type: 'number' }
  }, `stats.usage.${partition}`);
  return (
    <div className={styles.tableWrapper}>
      <table className={styles.table}>
        <thead>
          <tr>
            <Th coreApi={coreApi} table={table} column="period">Period</Th>
            <Th coreApi={coreApi} table={table} column="occupancy" tip={{ tab: 'stats', tipKey: 'occupancy', anchor: 'stats-columns' }}>Node occupancy</Th>
            <Th coreApi={coreApi} table={table} column="running" tip={{ tab: 'stats', tipKey: 'avg_running', anchor: 'stats-columns' }}>Avg jobs running</Th>
            <Th coreApi={coreApi} table={table} column="pending" tip={{ tab: 'stats', tipKey: 'avg_pending', anchor: 'stats-columns' }}>Avg jobs pending</Th>
          </tr>
        </thead>
        <tbody>
          {table.rows.map(r => (
            <tr key={r.period}>
              <td>{formatPeriod(coreApi.dates, r.period, granularity)}</td>
              <td>{formatPct(r.occupancy_pct)}</td>
              <td>{formatAvg(r.avg_jobs_running)}</td>
              <td>{formatAvg(r.avg_jobs_pending)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatsTab({ coreApi }) {
  const [granularity, setGranularity] = usePageState('stats.granularity', 'day', v => GRANULARITIES.includes(v));
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    setLoading(true);
    coreApi.apiGet(`/slurm/stats/usage?granularity=${granularity}`)
      .then(res => { setRows(res.data.rows); setError(''); })
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setLoading(false));
  }, [coreApi, granularity]);

  useEffect(() => { refresh(); }, [refresh]);

  const partitionNames = [...new Set(rows.map(r => r.partition_name))];

  return (
    <div>
      <div className={styles.tabHeader}>
        <h4>Stats <HelpIcon coreApi={coreApi} page="stats" label="Stats" /></h4>
        <button className={`${styles.btn} ${styles.btnGray} ${styles.btnStandalone}`} onClick={refresh} disabled={loading}>
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>

      <div className={styles.subTabBar}>
        {GRANULARITIES.map(g => (
          <button
            key={g}
            className={`${styles.subTab} ${granularity === g ? styles.subTabActive : ''}`}
            onClick={() => setGranularity(g)}
          >
            {g}
          </button>
        ))}
      </div>

      <div className={styles.subTabPanel}>
        {error && <p className={styles.errorBanner}>{error}</p>}
        {!error && rows.length === 0 && (
          <p className={styles.empty}>No usage history yet - check back once the poller has run a few times.</p>
        )}

        {partitionNames.map(name => (
          <div key={name} className={styles.section}>
            <h4>{name}</h4>
            <UsageTable coreApi={coreApi} partition={name} granularity={granularity} rows={rows.filter(r => r.partition_name === name)} />
          </div>
        ))}
      </div>
    </div>
  );
}

export default StatsTab;
