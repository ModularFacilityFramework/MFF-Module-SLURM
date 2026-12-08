// Runs an admin change on click and reports the outcome: `notice` (a banner
// element to render) shows what was done, with any warnings; the backend
// writes every attempt to the audit log. run() resolves true on success so a
// form can close itself, and on failure leaves `error` set for the form (or
// the tab) to display.
import React, { useCallback, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { errorText } from './errorText';
import useHoldReload from '../useHoldReload';
import { dayFirstText } from '../dates';

export default function useDirectAction(coreApi, onDone) {
  const { apiPost } = coreApi;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  useHoldReload(coreApi, busy, 'A Slurm change is running');

  const run = useCallback(async (url, body) => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await apiPost(url, body);
      const plan = res.data.plan || {};
      setResult({ text: plan.summary || 'Done', warnings: plan.warnings || [] });
      if (onDone) onDone();
      return true;
    } catch (err) {
      const data = err.response && err.response.data;
      const detail = data && data.results ? data.results.filter(r => !r.success).map(r => dayFirstText(r.detail)).join('; ') : '';
      setError(detail && !(data.message || data.error) ? detail : errorText(err));
      if (data && data.results && onDone) onDone();
      return false;
    } finally {
      setBusy(false);
    }
  }, [apiPost, onDone]);

  const notice = result ? (
    <div role="status">
      <p className={styles.resultOk}>
        {dayFirstText(result.text)}. Done - recorded in the Audit tab.{' '}
        <button className={`${styles.btn} ${styles.btnGray}`} onClick={() => setResult(null)}>OK</button>
      </p>
      {result.warnings.map(w => <p key={w} className={styles.warningBanner}>{dayFirstText(w)}</p>)}
    </div>
  ) : null;

  const clearError = useCallback(() => setError(''), []);

  return { run, busy, error, clearError, notice };
}
