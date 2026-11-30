// Confirm dialog for every Slurm admin write. It always shows the exact
// change before it happens: the plain-language summary, each field's old
// and new value, the literal commands that will run, and any warnings.
// The plan comes from the same endpoint's dryRun mode, so what is shown is
// what runs.
import React from 'react';
import styles from '../../styles/Slurm.module.css';
import { useTable, Th } from '../sortableTable';
import { dayFirstText } from '../dates';

export function errorText(err) {
  const data = err && err.response && err.response.data;
  return dayFirstText((data && (data.message || data.error)) || (err && err.message) || 'Unknown error');
}

function ConfirmChange({ coreApi, title, plan, busy, results, error, onConfirm, onClose }) {
  const table = useTable(coreApi, plan.changes || [], {
    setting: c => c.field,
    now: c => String(c.from),
    next: c => String(c.to)
  }, 'confirm.changes');
  const done = !!results;
  const allOk = done && results.every(r => r.success);
  return (
    <div className={styles.modalOverlay} role="dialog" aria-modal="true">
      <div className={styles.modal}>
        <h4>{title || 'Confirm change'}</h4>
        <p><strong>{dayFirstText(plan.summary)}</strong></p>

        {plan.warnings && plan.warnings.map(w => <p key={w} className={styles.warningBanner}>{w}</p>)}

        {plan.changes && plan.changes.length > 0 && (
          <table className={styles.table}>
            <thead><tr>
              <Th coreApi={coreApi} table={table} column="setting">Setting</Th>
              <Th coreApi={coreApi} table={table} column="now">Now</Th>
              <Th coreApi={coreApi} table={table} column="next">Will become</Th>
            </tr></thead>
            <tbody>
              {table.rows.map(c => (
                <tr key={c.field}><td>{c.field}</td><td>{String(c.from) || '(none)'}</td><td>{String(c.to) || '(none)'}</td></tr>
              ))}
            </tbody>
          </table>
        )}

        <p className={styles.metaText}>Exact command{plan.commands.length > 1 ? 's' : ''} that will run:</p>
        <div className={styles.codeBlock}>{plan.commands.join('\n')}</div>

        {error && <p className={styles.errorBanner}>{error}</p>}

        {done && (
          <div>
            {results.map((r, i) => (
              <p key={i} className={r.success ? styles.resultOk : styles.resultFail}>
                {r.success ? 'OK' : 'FAILED'}: {dayFirstText(r.detail || r.command)}
              </p>
            ))}
            <p className={allOk ? styles.resultOk : styles.resultFail}>{allOk ? 'Done. Recorded in the Audit tab.' : 'The change did not complete - see above.'}</p>
          </div>
        )}

        <div className={styles.modalButtons}>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} onClick={onClose} disabled={busy}>
            {done ? 'Close' : 'Cancel'}
          </button>
          {!done && (
            <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnRed}`} onClick={onConfirm} disabled={busy}>
              {busy ? 'Applying...' : 'Apply this change'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default ConfirmChange;
