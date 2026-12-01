// propose(url, body): POSTs with dryRun to get the exact plan, shows the
// confirm dialog, and only on confirmation POSTs the same body for real.
// onDone() runs after a real change (success or failure) so the caller can
// refresh whatever it lists.
import React, { useCallback, useState } from 'react';
import ConfirmChange, { errorText } from './ConfirmChange';
import useHoldReload from '../useHoldReload';

export default function useChangeFlow(coreApi, onDone) {
  const { apiPost } = coreApi;
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState('');
  const [topError, setTopError] = useState('');
  // The review dialog and its results are not page state, and what was typed
  // into the form behind it is already forgotten.
  useHoldReload(coreApi, pending, 'A Slurm change is open for review');

  const propose = useCallback((url, body, title) => {
    setTopError('');
    setError('');
    setResults(null);
    return apiPost(url, { ...body, dryRun: true })
      .then(res => setPending({ url, body, title, plan: res.data.plan }))
      .catch(err => setTopError(errorText(err)));
  }, [apiPost]);

  function confirm() {
    setBusy(true);
    setError('');
    apiPost(pending.url, pending.body)
      .then(res => setResults(res.data.results || [{ success: true, detail: 'done' }]))
      .catch(err => {
        const data = err.response && err.response.data;
        if (data && data.results) setResults(data.results);
        else setError(errorText(err));
      })
      .finally(() => { setBusy(false); if (onDone) onDone(); });
  }

  function close() {
    setPending(null);
    setResults(null);
    setError('');
  }

  const dialog = pending ? (
    <ConfirmChange
      coreApi={coreApi}
      title={pending.title}
      plan={pending.plan}
      busy={busy}
      results={results}
      error={error}
      onConfirm={confirm}
      onClose={close}
    />
  ) : null;

  return { propose, dialog, error: topError, clearError: () => setTopError('') };
}
