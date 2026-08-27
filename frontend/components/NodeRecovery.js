import React, { useState } from 'react';
import { isProblemState } from './NodeTable';
import styles from '../styles/Slurm.module.css';

// Staged, status-checked recovery for one down/drained/unknown node -
// deliberately not "fire every fix and hope": each stage only appears once
// the previous one ran and the node is still unhealthy afterwards.
//   1. Recover  - scontrol resume (safe, no confirm - see backend/services/
//      slurmRestart.js's recoverNode). Backend re-checks the node's state
//      itself and reports whether it actually cleared the problem. Green,
//      per the guide's "positive/non-destructive action" convention.
//   2. Restart node - SSH-restarts slurmd on just this node (existing
//      restart endpoint) - only offered if stage 1 didn't fix it. Red
//      (destructive), like every restart action in this module.
//   3. Restart controller - SSH-restarts slurmctld cluster-wide (existing
//      restart endpoint) - only offered if stage 2 also didn't fix it, with
//      its own confirm since it's no longer scoped to this one node. Red.
function NodeRecovery({ coreApi, node, onChanged }) {
  const { apiPost } = coreApi;
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState({ resume: false, restartNode: false });
  const [lastResult, setLastResult] = useState(null);
  const [error, setError] = useState('');

  const stillProblem = isProblemState(node.state);

  async function run(stageKey, action) {
    setBusy(true);
    setError('');
    try {
      const result = await action();
      setLastResult(result);
      setTried(t => ({ ...t, [stageKey]: true }));
      onChanged && onChanged();
    } catch (err) {
      setError(err.response?.data?.message || err.message);
    } finally {
      setBusy(false);
    }
  }

  const recover = () => run('resume', async () => {
    const res = await apiPost(`/slurm/nodes/${node.name}/recover`);
    return { kind: 'resume', ...res.data };
  });

  const restartNode = () => {
    if (!window.confirm(`Restart slurmd on node '${node.name}'?`)) return;
    return run('restartNode', async () => {
      const res = await apiPost(`/slurm/restart/node/${node.name}`);
      return { kind: 'restart', ...res.data };
    });
  };

  const restartMaster = () => {
    if (!window.confirm(`Restart slurmctld on the controller? This affects the WHOLE cluster, not just '${node.name}'.`)) return;
    return run('restartMaster', async () => {
      const res = await apiPost('/slurm/restart/master');
      return { kind: 'restart', ...res.data };
    });
  };

  return (
    <div>
      <div className={styles.actionRow}>
        {stillProblem && (
          <button className={`${styles.btn} ${styles.btnGreen}`} disabled={busy} onClick={recover}>
            {busy ? '…' : 'Recover'}
          </button>
        )}
        {stillProblem && tried.resume && (
          <button className={`${styles.btn} ${styles.btnRed}`} disabled={busy} onClick={restartNode}>
            {busy ? '…' : 'Restart node'}
          </button>
        )}
        {stillProblem && tried.restartNode && (
          <button className={`${styles.btn} ${styles.btnRed}`} disabled={busy} onClick={restartMaster}>
            {busy ? '…' : 'Restart controller'}
          </button>
        )}
      </div>

      {lastResult && lastResult.kind === 'resume' && (
        <div className={`${styles.resultLine} ${lastResult.recovered ? styles.resultOk : styles.resultFail}`}>
          {lastResult.before.state} → {lastResult.after.state}
          {lastResult.recovered ? ' (recovered)' : ' (still down)'}
          {!lastResult.commandSuccess && lastResult.commandDetail ? ` - ${lastResult.commandDetail}` : ''}
        </div>
      )}
      {lastResult && lastResult.kind === 'restart' && (
        <div className={`${styles.resultLine} ${lastResult.success ? styles.resultOk : styles.resultFail}`}>
          {lastResult.success ? 'Restart command OK' : `Restart failed: ${lastResult.detail}`}
        </div>
      )}
      {error && <div className={styles.errorBanner}>{error}</div>}
    </div>
  );
}

export default NodeRecovery;
