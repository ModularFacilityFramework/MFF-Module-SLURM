// Plain modal wrapper for the small edit forms (limits, add user, ...).
// `busy` disables the buttons while a request runs; `error` shows the
// server's message inside the dialog so the admin can fix it and retry.
import React from 'react';
import styles from '../../styles/Slurm.module.css';

function FormModal({ title, children, submitLabel = 'Review change', busyLabel, busy, error, onSubmit, onCancel, submitDisabled }) {
  return (
    <div className={styles.modalOverlay} role="dialog" aria-modal="true">
      <div className={styles.modal}>
        <h4>{title}</h4>
        {children}
        {error && <p className={styles.errorBanner}>{error}</p>}
        <div className={styles.modalButtons}>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} onClick={onCancel} disabled={busy}>Cancel</button>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnBlue}`} onClick={onSubmit} disabled={submitDisabled || busy}>
            {busy ? (busyLabel || 'Working...') : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export default FormModal;
