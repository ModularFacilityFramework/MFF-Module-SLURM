// Runs an admin change immediately - no dry run, no review step - and
// reports the outcome: `notice` (a banner element to render) shows what was
// done or the exact error; the backend still writes every attempt to the
// audit log. run() resolves true on success so a form can close itself, and
// on failure leaves `error` set for the form to display.
import React, { useCallback, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { errorText } from './ConfirmChange';
import { dayFirstText } from '../dates';

export default function useDirectAction(coreApi, onDone) {
  const { apiPost } = coreApi;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const run = useCallback(async (url, body) => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await apiPost(url, body);
      setResult({ ok: true, text: (res.data.plan && res.data.plan.summary) || 'Done', details: res.data.results || [] });
      if (onDone) onDone();
      return true;
    } catch (err) {
      const data = err.response && err.response.data;
      const detail = data && data.results ? data.results.filter(r => !r.success).map(r => dayFirstText(r.detail)).join('; ') : '';
      setError(`${errorText(err)}${detail && !errorText(err).includes(detail) ? ` - ${detail}` : ''}`);
      if (data && data.results && onDone) onDone();
      return false;
    } finally {
      setBusy(false);
    }
  }, [apiPost, onDone]);

  const notice = result ? (
    <p className={result.ok ? styles.resultOk : styles.resultFail} role="status">
      {result.text}. Done - recorded in the Audit tab.{' '}
      <button className={`${styles.btn} ${styles.btnGray}`} onClick={() => setResult(null)}>OK</button>
    </p>
  ) : null;

  return { run, busy, error, clearError: () => setError(''), notice };
}
