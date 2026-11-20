// Plain modal wrapper for the small edit forms (limits, add to account,
// ...). The form's own submit does NOT change anything - it only asks the
// backend for a dry-run plan, which ConfirmChange then shows.
import React from 'react';
import styles from '../../styles/Slurm.module.css';

function FormModal({ title, children, submitLabel = 'Review change', onSubmit, onCancel, submitDisabled }) {
  return (
    <div className={styles.modalOverlay} role="dialog" aria-modal="true">
      <div className={styles.modal}>
        <h4>{title}</h4>
        {children}
        <div className={styles.modalButtons}>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} onClick={onCancel}>Cancel</button>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnBlue}`} onClick={onSubmit} disabled={submitDisabled}>
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export default FormModal;
