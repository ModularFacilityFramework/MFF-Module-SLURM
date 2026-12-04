// Admin-only. Who changed what through the Users / Accounts / Runtime /
// Config tabs: the exact commands, the state before, and the result.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { usePageState } from '../usePageState';
import { errorText } from '../admin/ConfirmChange';
import { useTable, Th } from '../sortableTable';
import { formatDateTime, dayFirstText } from '../dates';
import { HelpIcon } from '../help';

function AuditTab({ coreApi, isAdmin }) {
  const { apiGet } = coreApi;
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [category, setCategory] = usePageState('audit.category', '', v => ['', 'user', 'account', 'runtime', 'config'].includes(v));
  const [open, setOpen] = usePageState('audit.open', null, v => v === null || typeof v === 'number');

  const refresh = useCallback(() => {
    apiGet(`/slurm/admin/audit?limit=200${category ? `&category=${category}` : ''}`)
      .then(res => { setRows(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet, category]);
  useEffect(() => { refresh(); }, [refresh]);
  const table = useTable(coreApi, rows || [], {
    when: { value: r => r.createdAt, type: 'date' },
    who: r => r.usernameLabel || r.username,
    action: r => `${r.category} / ${r.action}`,
    target: r => r.target,
    result: r => (r.success ? 'ok' : 'failed')
  }, 'audit.log');

  if (!isAdmin) return <p className={styles.warningBanner}>Only administrator/developer users can read the audit log.</p>;
  if (error) return <p className={styles.errorBanner}>{error}</p>;
  if (!rows) return <p className={styles.loading}>Loading...</p>;

  return (
    <div className={styles.section}>
      <div className={styles.tabHeader}>
        <h4>Admin audit log <HelpIcon coreApi={coreApi} page="audit" label="Audit log" /></h4>
        <div>
          <select className={styles.input} value={category} onChange={e => setCategory(e.target.value)}>
            <option value="">All</option>
            {['user', 'account', 'runtime', 'config'].map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <button className={`${styles.btn} ${styles.btnGray}`} onClick={refresh}>Refresh</button>
        </div>
      </div>
      <div className={styles.tableWrapper}>
        <table className={styles.table}>
          <thead><tr>
            <Th coreApi={coreApi} table={table} column="when">When</Th>
            <Th coreApi={coreApi} table={table} column="who">Who</Th>
            <Th coreApi={coreApi} table={table} column="action">Action</Th>
            <Th coreApi={coreApi} table={table} column="target" tip={{ tab: 'audit', tipKey: 'target', anchor: 'audit-use' }}>Target</Th>
            <Th coreApi={coreApi} table={table} column="result">Result</Th>
            <th></th>
          </tr></thead>
          <tbody>
            {table.rows.map(r => (
              <React.Fragment key={r.id}>
                <tr>
                  <td>{formatDateTime(r.createdAt)}</td>
                  <td>{r.usernameLabel || r.username}</td>
                  <td>{r.category} / {r.action}</td>
                  <td>{r.target}</td>
                  <td><span className={`${styles.chip} ${r.success ? styles.chipGreen : styles.chipRed}`}>{r.success ? 'ok' : 'failed'}</span></td>
                  <td><button className={`${styles.btn} ${styles.btnGray}`} onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Hide' : 'Details'}</button></td>
                </tr>
                {open === r.id && (
                  <tr>
                    <td colSpan={6}>
                      <p className={styles.metaText}>Commands</p>
                      <div className={styles.codeBlock}>{dayFirstText((Array.isArray(r.commands) ? r.commands : [String(r.commands)]).join('\n'))}</div>
                      <p className={styles.metaText}>State before / changes</p>
                      <div className={styles.codeBlock}>{dayFirstText(JSON.stringify(r.beforeState, null, 2))}</div>
                      <p className={styles.metaText}>Result</p>
                      <div className={styles.codeBlock}>{dayFirstText(r.detail)}</div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
            {rows.length === 0 && <tr><td colSpan={6}>No admin changes recorded yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default AuditTab;
