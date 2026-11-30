import React, { useEffect, useRef, useState } from 'react';
import { isProblemState } from './NodeTable';
import { usePageState } from './usePageState';
import { dayFirstText } from './dates';
import styles from '../styles/Slurm.module.css';

// Node recovery for one down / drained / unknown / not-responding node.
//   Recover  - one click starts the backend's recovery run (see backend/
//      services/slurmRecover.js): it checks the node over SSH (munge,
//      config against the controller, slurmd), starts or restarts what is
//      down, resumes the node and waits for slurmctld to see it healthy. The
//      run is polled here so every step's result shows as it finishes, and
//      a run that fails ends with the real reason and the log excerpts.
//   Restart node / Restart controller - the blunt fallbacks, only offered
//      after a Recover that did not fix it (controller restart affects the
//      WHOLE cluster, so it keeps its own confirm).
const POLL_MS = 1500;
const RESTORE_MAX_AGE_MS = 60 * 60 * 1000;

const MARK = {
  ok: ['OK', styles.stepOk],
  fixed: ['FIXED', styles.stepFixed],
  warn: ['WARN', styles.stepWarn],
  failed: ['FAILED', styles.stepFailed],
  skipped: ['skipped', styles.stepMuted],
  info: ['info', styles.stepMuted],
  running: ['...', styles.stepMuted]
};

function NodeRecovery({ coreApi, node, onChanged }) {
  const { apiGet, apiPost } = coreApi;
  const [starting, setStarting] = useState(false);
  const [run, setRun] = useState(null);
  const [triedRecover, setTriedRecover] = useState(false);
  const [restartBusy, setRestartBusy] = useState(false);
  const [restartResult, setRestartResult] = useState(null);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  // The run in progress (or last finished) for this node is remembered, so
  // leaving the tab or reloading shows it again instead of starting blank.
  // The backend keeps the run; if it is gone (backend restarted) or finished
  // long ago, the saved id is dropped quietly.
  const [savedRunId, setSavedRunId, forgetRunId] = usePageState(`monitor.recover.${node.name}`, null, v => v === null || typeof v === 'string');

  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    if (!savedRunId) return;
    apiGet(`/slurm/nodes/${node.name}/recover/${savedRunId}`)
      .then(res => {
        if (!mounted.current) return;
        const r = res.data;
        const stale = r.status === 'done' && r.finishedAt && Date.now() - Date.parse(r.finishedAt) > RESTORE_MAX_AGE_MS;
        if (stale) { forgetRunId(); return; }
        setRun(r);
        setTriedRecover(true);
      })
      .catch(() => { if (mounted.current) forgetRunId(); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const running = !!run && run.status === 'running';
  const stillProblem = isProblemState(node.state);

  // Poll the run until it finishes.
  useEffect(() => {
    if (!running) return undefined;
    const timer = setTimeout(async () => {
      try {
        const res = await apiGet(`/slurm/nodes/${node.name}/recover/${run.runId}`);
        if (!mounted.current) return;
        setRun(res.data);
        if (res.data.status === 'done') onChanged && onChanged();
      } catch (err) {
        if (!mounted.current) return;
        setError(dayFirstText(err.response?.data?.message || err.message));
        setRun(r => (r ? { ...r, status: 'done', recovered: false } : r));
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [running, run, node.name, apiGet, onChanged]);

  async function recover() {
    setStarting(true);
    setError('');
    setRestartResult(null);
    try {
      const res = await apiPost(`/slurm/nodes/${node.name}/recover`);
      setRun(res.data);
      setSavedRunId(res.data.runId);
      setTriedRecover(true);
    } catch (err) {
      setError(dayFirstText(err.response?.data?.message || err.message));
    } finally {
      setStarting(false);
    }
  }

  async function restart(url, label) {
    if (!window.confirm(label)) return;
    setRestartBusy(true);
    setError('');
    try {
      const res = await apiPost(url);
      setRestartResult(res.data);
      onChanged && onChanged();
    } catch (err) {
      setError(dayFirstText(err.response?.data?.message || err.message));
    } finally {
      setRestartBusy(false);
    }
  }

  const busy = starting || running || restartBusy;

  return (
    <div>
      <div className={styles.actionRow}>
        {(stillProblem || running) && (
          <button className={`${styles.btn} ${styles.btnGreen}`} disabled={busy} onClick={recover}>
            {starting || running ? 'Recovering…' : 'Recover'}
          </button>
        )}
        {stillProblem && triedRecover && !running && (
          <button
            className={`${styles.btn} ${styles.btnRed}`}
            disabled={busy}
            onClick={() => restart(`/slurm/restart/node/${node.name}`, `Restart slurmd on node '${node.name}'?`)}
          >
            Restart node
          </button>
        )}
        {stillProblem && triedRecover && !running && run && run.status === 'done' && !run.recovered && (
          <button
            className={`${styles.btn} ${styles.btnRed}`}
            disabled={busy}
            onClick={() => restart('/slurm/restart/master', `Restart slurmctld on the controller? This affects the WHOLE cluster, not just '${node.name}'.`)}
          >
            Restart controller
          </button>
        )}
      </div>

      {run && run.setup && (
        <div className={styles.recoverSetup}>
          <strong>Setup needed before this can fully work:</strong>
          {`\n${dayFirstText(run.setup.message)}`}
        </div>
      )}
      {run && (
        <ul className={styles.recoverSteps}>
          {run.steps.map(step => {
            const [label, cls] = MARK[step.status] || MARK.info;
            return (
              <li key={step.id} className={styles.recoverStep}>
                <span className={`${styles.recoverStepTitle} ${cls}`}>[{label}]</span> {step.title}
                {step.detail && <div className={styles.recoverStepDetail}>{dayFirstText(step.detail)}</div>}
              </li>
            );
          })}
          {running && <li className={`${styles.recoverStep} ${styles.stepMuted}`}>working…</li>}
        </ul>
      )}
      {run && run.status === 'done' && run.recovered && (
        <div className={`${styles.resultLine} ${styles.resultOk}`}>
          {run.before.state} → {run.after ? run.after.state : '?'} (recovered)
        </div>
      )}
      {run && run.status === 'done' && !run.recovered && (
        <div className={styles.recoverReason}>
          Not recovered ({run.before.state} → {run.after ? run.after.state : '?'}).
          {run.failureReason ? `\nReason: ${dayFirstText(run.failureReason)}` : ''}
        </div>
      )}
      {run && run.proposal && !run.proposal.applied && run.proposal.content && (
        <details open>
          <summary>Proposed {run.proposal.file} for {run.proposal.node} (not applied)</summary>
          <pre className={styles.recoverLog}>{run.proposal.content}</pre>
          {run.proposal.slurmConf && (
            <div className={styles.recoverStepDetail}>
              {`Also change slurm.conf on the controller (Config tab) - the GPU count changed:\n${run.proposal.slurmConf.newLine ? `${run.proposal.slurmConf.oldLine}\n  ->\n${run.proposal.slurmConf.newLine}` : `${run.proposal.slurmConf.note}: Gres=${run.proposal.slurmConf.newGres}`}`}
            </div>
          )}
          {run.proposal.notes && run.proposal.notes.length > 0 && <div className={styles.recoverStepDetail}>{dayFirstText(run.proposal.notes.join('\n'))}</div>}
          {run.proposal.alternative && <div className={styles.recoverStepDetail}>{run.proposal.alternative}</div>}
        </details>
      )}
      {run && run.logs && (run.logs.slurmd || run.logs.controller) && (
        <details>
          <summary>Logs</summary>
          {run.logs.slurmd && <pre className={styles.recoverLog}>{dayFirstText(run.logs.slurmd)}</pre>}
          {run.logs.controller && <pre className={styles.recoverLog}>{dayFirstText(run.logs.controller)}</pre>}
        </details>
      )}

      {restartResult && (
        <div className={`${styles.resultLine} ${restartResult.success ? styles.resultOk : styles.resultFail}`}>
          {restartResult.success ? 'Restart command OK' : `Restart failed: ${dayFirstText(restartResult.detail)}`}
        </div>
      )}
      {error && <div className={styles.errorBanner}>{error}</div>}
    </div>
  );
}

export default NodeRecovery;
