// Admin-only. Edit slurm.conf / gres.conf from the app. The flow is always:
// edit -> "Review changes" (validation + diff + what it will take to apply,
// nothing touched yet) -> explicit confirmation -> the backend backs up the
// current files, writes them to the controller and every node, reconfigures
// or restarts the daemons, health-checks the cluster and rolls everything
// back automatically if it fails. Every attempt is kept in the history
// below, with the previous file content, and any past change can be undone.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { errorText } from '../admin/ConfirmChange';
import { formatDateTime, dayFirstText } from '../dates';
import { usePageState } from '../usePageState';
import { useTable, Th } from '../sortableTable';
import useHoldReload from '../useHoldReload';
import { HelpIcon, HelpTip } from '../help';

function DiffView({ diff }) {
  if (!diff || !diff.changed) return <p className={styles.metaText}>No differences.</p>;
  return (
    <div className={styles.diffView}>
      {diff.hunks.map((h, i) => (
        <div key={i}>
          {i > 0 && <div className={styles.diffSep}>...</div>}
          {h.lines.map((l, j) => (
            <div key={j} className={`${styles.diffLine} ${l.t === '+' ? styles.diffAdd : l.t === '-' ? styles.diffDel : ''}`}>
              {l.t}{l.text}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function StepList({ steps }) {
  return (
    <div className={styles.codeBlock}>
      {steps.map((s, i) => (
        <div key={i} className={s.ok ? styles.stepOk : styles.stepFail}>
          {s.ok ? 'ok    ' : 'FAILED'} {s.step}{s.detail ? ` - ${dayFirstText(s.detail)}` : ''}
        </div>
      ))}
    </div>
  );
}

const STATUS_CHIP = { applied: 'chipGreen', rolled_back: 'chipWarning', rollback_failed: 'chipRed', interrupted: 'chipRed', applying: 'chipBlue' };

function ConfigTab({ coreApi, isAdmin }) {
  const { apiGet, apiPost } = coreApi;
  const [files, setFiles] = useState(null);
  const [selected, setSelected] = usePageState('config.file', 'slurm.conf', v => typeof v === 'string');
  // An unsaved edit is kept per file together with the file's sha it was
  // started from, all in one saved object { 'slurm.conf': { base, content } }.
  // It is restored only while the file on the cluster is still that same
  // version (otherwise the saved edit is stale and dropped). Core keeps at
  // most 64 KB per key, so an edit that would not fit is simply not saved.
  const [drafts, setDrafts] = usePageState('config.drafts', {}, v => v && typeof v === 'object' && !Array.isArray(v));
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const startContent = f => {
    const draft = draftsRef.current[f.file];
    return draft && draft.base === f.sha && typeof draft.content === 'string' && draft.content !== f.content ? draft.content : f.content;
  };
  const keepDraft = (f, text) => {
    if (!f) return;
    const next = { ...draftsRef.current };
    if (text === f.content) delete next[f.file]; else next[f.file] = { base: f.sha, content: text };
    if (JSON.stringify(next).length > 60000) return;
    draftsRef.current = next;
    setDrafts(next);
  };
  const [content, setContent] = useState('');
  const [loadedSha, setLoadedSha] = useState('');
  const [preview, setPreview] = useState(null);
  const [history, setHistory] = useState([]);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [understood, setUnderstood] = useState(false);
  const [mode, setMode] = usePageState('config.mode', 'auto', v => typeof v === 'string');
  const [outcome, setOutcome] = useState(null);
  // an edit is normally kept in page state; one too large for it is not
  const opened = files && files.configured ? files.files.find(f => f.file === selected) : null;
  useHoldReload(coreApi, opened && content !== opened.content && !(drafts[selected] && drafts[selected].content === content),
    'An edit of a Slurm config file that is too large to be kept');

  const load = useCallback((keepSelection = true) => {
    return Promise.all([apiGet('/slurm/config/files'), apiGet('/slurm/config/changes?limit=30')])
      .then(([filesRes, historyRes]) => {
        setFiles(filesRes.data);
        setHistory(historyRes.data);
        if (filesRes.data.configured) {
          const name = keepSelection && filesRes.data.files.some(f => f.file === selected) ? selected : filesRes.data.files[0]?.file;
          const f = filesRes.data.files.find(x => x.file === name);
          if (f) { setSelected(name); setContent(startContent(f)); setLoadedSha(f.sha); }
        }
        setPreview(null);
        setError('');
      })
      .catch(err => setError(errorText(err)));
  }, [apiGet, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(true); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const historyTable = useTable(coreApi, history, {
    id: { value: h => h.id, type: 'number' },
    when: { value: h => h.createdAt, type: 'date' },
    who: h => h.usernameLabel || h.username,
    file: h => h.fileName,
    action: h => h.action,
    result: h => h.status
  }, 'config.history');

  if (!isAdmin) return <p className={styles.warningBanner}>Only administrator/developer users can edit the Slurm configuration.</p>;
  if (error && !files) return <p className={styles.errorBanner}>{error}</p>;
  if (!files) return <p className={styles.loading}>Loading...</p>;
  if (!files.configured) {
    return (
      <div className={styles.warningBanner}>
        The config editor needs SSH access to the controller and nodes: {files.message}
        <br />See docs/MFF-Module-SLURM_slurm-config.md ("Editing the Slurm configuration") for the one-time setup.
      </div>
    );
  }

  const current = files.files.find(f => f.file === selected);
  const dirty = current && content !== current.content;
  const latest = history[0];
  const needsAttention = latest && ['interrupted', 'rollback_failed', 'applying'].includes(latest.status);

  function pick(name) {
    const f = files.files.find(x => x.file === name);
    setSelected(name); setContent(startContent(f)); setLoadedSha(f.sha); setPreview(null); setOutcome(null); setError('');
  }

  function review() {
    setBusy(true); setError(''); setOutcome(null);
    apiPost('/slurm/config/preview', { file: selected, content })
      .then(res => setPreview(res.data))
      .catch(err => setError(errorText(err)))
      .finally(() => setBusy(false));
  }

  function apply(request) {
    setBusy(true); setError('');
    apiPost(request.url, request.body)
      .then(res => { setOutcome(res.data); if (res.data && res.data.status === 'applied') { const next = { ...draftsRef.current }; delete next[selected]; draftsRef.current = next; setDrafts(next); } })
      .catch(err => {
        const data = err.response && err.response.data;
        if (data && data.steps) setOutcome(data); else setError(errorText(err));
      })
      .finally(() => { setBusy(false); setConfirming(null); setUnderstood(false); load(true); });
  }

  function openDetail(id) {
    apiGet(`/slurm/config/changes/${id}`).then(res => setDetail(res.data)).catch(err => setError(errorText(err)));
  }

  return (
    <div>
      {error && <p className={styles.errorBanner}>{error}</p>}
      {needsAttention && (
        <p className={styles.errorBanner}>
          The most recent config change (#{latest.id}, {latest.fileName}) ended as "{latest.status}". {dayFirstText(latest.detail)} <HelpIcon coreApi={coreApi} page="config" anchor="config-problems" label="this message" />
        </p>
      )}

      {confirming && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true">
          <div className={styles.modal}>
            <h4>{confirming.title}</h4>
            {confirming.preview && (
              <>
                <p><strong>{confirming.preview.file}</strong> on the controller and every node ({confirming.preview.diff.added} line(s) added, {confirming.preview.diff.removed} removed).</p>
                <p>{confirming.preview.actionDescription}</p>
                <DiffView diff={confirming.preview.diff} />
              </>
            )}
            {confirming.note && <p>{confirming.note}</p>}
            <div className={styles.formGrid}>
              <label htmlFor="cfg-mode"><HelpTip coreApi={coreApi} tab="config" tipKey="apply_mode" anchor="config-change">How to apply</HelpTip></label>
              <select id="cfg-mode" className={styles.inputWide} value={mode} onChange={e => setMode(e.target.value)}>
                <option value="auto">Automatic (what the change needs)</option>
                <option value="restart">Always restart slurmctld and every slurmd</option>
              </select>
            </div>
            <p className={styles.warningBanner}>
              The previous file is backed up first. If a daemon fails to come back, or any node that was healthy is not healthy again
              within the time limit, the previous files are restored automatically and the daemons restarted again. Running jobs are not
              cancelled by a slurmd restart. This can take several minutes - keep this page open.
            </p>
            <label><input type="checkbox" checked={understood} onChange={e => setUnderstood(e.target.checked)} /> I have read the change above and want to apply it to the cluster.</label>
            <div className={styles.modalButtons}>
              <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} onClick={() => { setConfirming(null); setUnderstood(false); }} disabled={busy}>Cancel</button>
              <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnRed}`} disabled={!understood || busy}
                onClick={() => apply({ url: confirming.url, body: { ...confirming.body, mode, confirm: true } })}>
                {busy ? 'Applying... (do not close)' : 'Apply to the cluster'}
              </button>
            </div>
          </div>
        </div>
      )}

      {detail && (
        <div className={styles.modalOverlay} role="dialog" aria-modal="true">
          <div className={styles.modal}>
            <h4>Config change #{detail.id} - {detail.fileName}</h4>
            <p>{detail.usernameLabel || detail.username} - {formatDateTime(detail.createdAt)} - <strong>{detail.status}</strong> ({detail.action})</p>
            <p>{dayFirstText(detail.detail)}</p>
            <p className={styles.metaText}>Diff</p>
            <div className={styles.codeBlock}>{detail.diffText}</div>
            <p className={styles.metaText}>Steps</p>
            <StepList steps={detail.steps || []} />
            <div className={styles.modalButtons}>
              <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} onClick={() => setDetail(null)}>Close</button>
              {detail.beforeContent && (
                <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnRed}`}
                  onClick={() => {
                    setConfirming({
                      title: `Restore ${detail.fileName} as it was before change #${detail.id}`,
                      note: 'This applies the previous file content as a new change, with the same backup, validation, health check and automatic rollback.',
                      url: `/slurm/config/changes/${detail.id}/rollback`, body: {}
                    });
                    setDetail(null);
                  }}>
                  Restore the version before this change
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}>
          <h4>Slurm configuration <HelpIcon coreApi={coreApi} page="config" label="Slurm configuration" /></h4>
          <button className={`${styles.btn} ${styles.btnGray}`} onClick={() => load(true)}>Reload from controller</button>
        </div>
        <p className={styles.metaText}>
          Read from {files.controllerHost}:{files.confDir}. slurmdbd.conf is deliberately not editable here (it holds the accounting database password).
          Settings that run programs as root (Prolog, Epilog, HealthCheckProgram, ...) cannot be changed from the app.
        </p>
        <div className={styles.subTabBar}>
          {files.files.map(f => (
            <button key={f.file} className={`${styles.subTab} ${selected === f.file ? styles.subTabActive : ''}`} onClick={() => pick(f.file)}>
              {f.file}{f.exists ? '' : ' (not present)'}
            </button>
          ))}
        </div>
        {current && current.error && <p className={styles.errorBanner}>Could not read {current.file}: {current.error}</p>}
        <textarea className={styles.configEditor} spellCheck={false} value={content}
          onChange={e => { setContent(e.target.value); keepDraft(current, e.target.value); setPreview(null); setOutcome(null); }} />
        <div className={styles.actionRow}>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnBlue}`} disabled={!dirty || busy} onClick={review}>
            {busy && !confirming ? 'Checking...' : 'Review changes'}
          </button>
          <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnGray}`} disabled={!dirty} onClick={() => { setContent(current.content); keepDraft(current, current.content); setPreview(null); }}>Discard edits</button>
          {dirty && <span className={styles.mutedText}>unsaved edits - nothing has been sent to the cluster</span>}
        </div>
      </div>

      {preview && (
        <div className={styles.section}>
          <h4>Review: {preview.file}</h4>
          {preview.errors.map(e => <p key={e} className={styles.errorBanner}>{e}</p>)}
          {preview.warnings.map(w => <p key={w} className={styles.warningBanner}>{w}</p>)}
          <DiffView diff={preview.diff} />
          {preview.diff.changed && (
            <p><strong>To apply:</strong> {preview.actionDescription}{preview.reasons.length ? ` (${preview.reasons.join('; ')})` : ''}</p>
          )}
          <div className={styles.actionRow}>
            <button className={`${styles.btn} ${styles.btnStandalone} ${styles.btnRed}`} disabled={!preview.canApply || busy}
              onClick={() => setConfirming({
                title: `Apply ${preview.file}`, preview, url: '/slurm/config/apply',
                body: { file: preview.file, content, baseSha: loadedSha, expectedNewSha: preview.newSha }
              })}>
              Apply to the cluster...
            </button>
          </div>
        </div>
      )}

      {outcome && (
        <div className={styles.section}>
          <h4>Result</h4>
          <p className={outcome.status === 'applied' ? styles.resultOk : styles.resultFail}>{dayFirstText(outcome.detail)}</p>
          {outcome.skippedHosts && outcome.skippedHosts.length > 0 && (
            <p className={styles.warningBanner}>Skipped (down, unreachable): {outcome.skippedHosts.map(s => s.host).join(', ')} - they keep the old file until fixed by hand.</p>
          )}
          <StepList steps={outcome.steps || []} />
        </div>
      )}

      <div className={styles.section}>
        <h4>History <HelpIcon coreApi={coreApi} page="config" anchor="config-history" label="History" /></h4>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead><tr>
              <Th coreApi={coreApi} table={historyTable} column="id" label="Number">#</Th>
              <Th coreApi={coreApi} table={historyTable} column="when">When</Th>
              <Th coreApi={coreApi} table={historyTable} column="who">Who</Th>
              <Th coreApi={coreApi} table={historyTable} column="file">File</Th>
              <Th coreApi={coreApi} table={historyTable} column="action">Applied by</Th>
              <Th coreApi={coreApi} table={historyTable} column="result" tip={{ tab: 'config', tipKey: 'result', anchor: 'config-problems' }}>Result</Th>
              <th></th>
            </tr></thead>
            <tbody>
              {historyTable.rows.map(h => (
                <tr key={h.id}>
                  <td>{h.id}</td><td>{formatDateTime(h.createdAt)}</td><td>{h.usernameLabel || h.username}</td><td>{h.fileName}</td><td>{h.action}</td>
                  <td><span className={`${styles.chip} ${styles[STATUS_CHIP[h.status]] || styles.chipGray}`}>{h.status}</span></td>
                  <td><button className={`${styles.btn} ${styles.btnGray}`} onClick={() => openDetail(h.id)}>Details</button></td>
                </tr>
              ))}
              {history.length === 0 && <tr><td colSpan={7}>No config changes made through the app yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default ConfigTab;
