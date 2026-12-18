// GPU allocations recorded in the finance module -> Slurm access.
// Shows every core group with its allocation lines, which Slurm account it
// maps to, the GPU quota it gets today (total of the lines active today) and
// what the account has now; flags groups with no matching account; lets you
// pick the account, run a preview or sync now, and switch the
// daily sync on. Every change a sync makes is in the Audit tab.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { errorText } from '../admin/errorText';
import { usePageState } from '../usePageState';
import { useTable, Th } from '../sortableTable';
import { LARGEST, numberOrEmpty } from '../tableValues';
import { dayFirstText } from '../dateText';
import { HelpIcon, HelpTip } from '../help';

const STATUS = {
  mapped: ['Mapped', 'chipGreen'],
  unmapped: ['No Slurm account', 'chipRed'],
  account_missing: ['Account missing in Slurm', 'chipRed'],
  data_problem: ['Bad allocation data', 'chipRed'],
  ignored: ['Ignored', 'chipGray']
};
const LINE_STATE = { active: 'active', upcoming: 'upcoming', expired: 'ended' };

function GroupRow({ g, accountNames, onMap, busy, canWrite, coreApi }) {
  const lineTable = useTable(coreApi, g.lines, {
    id: { value: l => l.id, type: 'number' },
    gpus: { value: l => numberOrEmpty(l.gpus), type: 'number' },
    from: { value: l => l.startDate, type: 'date' },
    to: { value: l => l.endDate, type: 'date' },
    state: l => LINE_STATE[l.state],
    note: l => l.label
  }, `allocations.lines.${g.groupId}`);
  const [open, setOpen] = usePageState(`allocations.open.${g.groupId}`, false, v => typeof v === 'boolean');
  const [label, chip] = STATUS[g.status] || [g.status, 'chipGray'];
  const value = g.status === 'ignored' ? '__ignore' : g.source === 'manual' && g.account ? g.account : '__auto';
  const autoText = g.suggestion ? `automatic: ${g.suggestion}` : 'automatic: no account with this name';
  return (
    <>
      <tr>
        <td>
          <button className={`${styles.btn} ${styles.btnGray}`} onClick={() => setOpen(o => !o)} aria-label={`lines of ${g.groupName}`}>{open ? '-' : '+'}</button>{' '}
          {g.groupName}{!g.nameKnown && <span className={styles.mutedText}> (name not known yet)</span>}
          {g.datesAssumed && <span className={`${styles.chip} ${styles.chipWarning}`} title="Some lines have no real dates in finance; they are read as their whole financial year. Correct them in finance.">dates assumed</span>}
        </td>
        <td>
          <select aria-label={`Slurm account for ${g.groupName}`} className={styles.input} disabled={busy || !canWrite} value={value}
            onChange={e => onMap(g, e.target.value)}>
            <option value="__auto">({autoText})</option>
            {accountNames.map(a => <option key={a} value={a}>{a}</option>)}
            <option value="__ignore">Ignore this group</option>
          </select>
        </td>
        <td><strong>{g.quotaToday}</strong></td>
        <td>{g.account ? (g.accountCurrentGpu === null ? 'unlimited' : g.accountCurrentGpu) : '-'}</td>
        <td>{g.nextChange ? `${g.nextChange.quota} from ${coreApi.dates.formatDate(g.nextChange.date)}` : '-'}</td>
        <td><span className={`${styles.chip} ${styles[chip]}`}>{label}</span>{g.account && g.status !== 'ignored' && g.inSync === false ? ' will change' : ''}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={6}>
            {g.problems.map(p => <div key={`p${p.id}`} className={styles.errorBanner}>Line #{p.id}: {dayFirstText(p.reason)}</div>)}
            {g.lines.length === 0 ? <span className={styles.mutedText}>No allocation lines.</span> : (
              <table className={styles.table}>
                <thead><tr>
                  <Th coreApi={coreApi} table={lineTable} column="id">Line</Th>
                  <Th coreApi={coreApi} table={lineTable} column="gpus">GPUs</Th>
                  <Th coreApi={coreApi} table={lineTable} column="from">From</Th>
                  <Th coreApi={coreApi} table={lineTable} column="to">To (inclusive)</Th>
                  <Th coreApi={coreApi} table={lineTable} column="state">State</Th>
                  <Th coreApi={coreApi} table={lineTable} column="note">Note</Th>
                </tr></thead>
                <tbody>
                  {lineTable.rows.map(l => (
                    <tr key={l.id}>
                      <td>#{l.id}</td><td>{l.gpus}</td><td>{coreApi.dates.formatDate(l.startDate)}</td><td>{l.endDate ? coreApi.dates.formatDate(l.endDate) : 'open'}</td>
                      <td>{LINE_STATE[l.state]}</td><td>{l.label}{l.datesAssumed ? ' (dates assumed - correct in finance)' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function AllocationsTab({ coreApi, canWrite }) {
  const { apiGet, apiPost } = coreApi;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  // an unsaved change of the daily sync setting, kept as page state
  const [draft, setDraft] = usePageState('allocations.sync', null,
    v => v === null || (!!v && typeof v.auto === 'boolean' && Number.isInteger(v.hour)));
  const saved = data ? { auto: !!data.settings.autoEnabled, hour: Number(data.settings.syncHour) } : { auto: false, hour: 1 };
  const { auto, hour } = (canWrite && draft) || saved;
  const change = patch => {
    const next = { auto, hour, ...patch };
    setDraft(next.auto === saved.auto && next.hour === saved.hour ? null : next);
  };
  const table = useTable(coreApi, data ? data.groups : [], {
    group: g => g.groupName,
    account: g => g.account || '',
    today: { value: g => numberOrEmpty(g.quotaToday), type: 'number' },
    now: { value: g => (!g.account ? null : g.accountCurrentGpu === null ? LARGEST : g.accountCurrentGpu), type: 'number' },
    next: { value: g => (g.nextChange ? g.nextChange.date : ''), type: 'date' },
    status: g => (STATUS[g.status] || [g.status])[0]
  }, 'allocations.groups');

  const refresh = useCallback(() => {
    return apiGet('/slurm/admin/allocations')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);

  async function act(fn) {
    setBusy(true);
    setError('');
    try { await fn(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }

  const sync = dryRun => act(async () => {
    try {
      const res = await apiPost('/slurm/admin/allocations/sync', { dryRun });
      setResult(res.data);
    } catch (err) {
      if (err.response && err.response.data && err.response.data.message) { setResult(err.response.data); } else throw err;
    }
    await refresh();
  });

  const saveSettings = () => act(async () => {
    await apiPost('/slurm/admin/allocations/settings', { autoEnabled: auto, syncHour: hour });
    await refresh();
    setDraft(null);
  });

  const mapGroup = (g, value) => act(async () => {
    await apiPost('/slurm/admin/allocations/mapping', {
      groupId: g.groupId, groupName: g.nameKnown ? g.groupName : '',
      account: value === '__auto' || value === '__ignore' ? null : value,
      ignored: value === '__ignore'
    });
    await refresh();
  });

  if (!data) return error ? <p className={styles.errorBanner}>{error}</p> : <p className={styles.loading}>Loading...</p>;

  const unmapped = data.groups.filter(g => g.status === 'unmapped' || g.status === 'account_missing');
  const last = data.runs[0];

  return (
    <div>
      {error && <p className={styles.errorBanner}>{error}</p>}
      {data.financeError && (
        <p className={styles.errorBanner}>Could not read the allocations from the finance module: {dayFirstText(data.financeError)}. Nothing in Slurm is changed while this lasts. <HelpIcon coreApi={coreApi} page="allocations" anchor="allocations-problems" label="this message" /></p>
      )}
      {unmapped.length > 0 && (
        <p className={styles.warningBanner}>
          {unmapped.length} group(s) have no usable Slurm account ({unmapped.map(g => g.groupName).join(', ')}). They are skipped until you pick an account for them or ignore them.
        </p>
      )}
      {data.unassigned.length > 0 && (
        <p className={styles.warningBanner}>{data.unassigned.length} allocation line(s) in finance have no group and are ignored.</p>
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}>
          <h4>GPU allocations - today is {coreApi.dates.formatDate(data.date)} <HelpIcon coreApi={coreApi} page="allocations" label="GPU allocations" /></h4>
          <div>
            {canWrite && <button className={`${styles.btn} ${styles.btnTeal}`} disabled={busy} onClick={() => sync(true)}>Preview</button>}
            {canWrite && <button className={`${styles.btn} ${styles.btnGreen}`} disabled={busy} onClick={() => sync(false)}>{busy ? 'Working...' : 'Sync now'}</button>}
            <button className={`${styles.btn} ${styles.btnGray}`} disabled={busy} onClick={refresh}>Refresh</button>
          </div>
        </div>
        <p className={styles.metaText}>
          Each group's Slurm account gets a GPU quota (GrpTRES gres/gpu) equal to the total of its allocation lines active today
          (from and to dates both included). When a line ends or a new one starts, the quota follows at the next sync.
        </p>

        <div className={styles.actionRow}>
          <label>
            <input type="checkbox" checked={auto} disabled={busy || !canWrite} onChange={e => change({ auto: e.target.checked })} /> Sync automatically every day at{' '}
          </label>
          <select aria-label="Sync hour" className={styles.input} value={hour} disabled={busy || !canWrite} onChange={e => change({ hour: Number(e.target.value) })}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
          <span className={styles.mutedText}> server time </span>
          <HelpTip coreApi={coreApi} tab="allocations" tipKey="auto_sync" anchor="allocations-sync" />
          {canWrite && <button className={`${styles.btn} ${styles.btnBlue}`} disabled={busy} onClick={saveSettings}>Save</button>}
          <span className={styles.mutedText}>
            {data.settings.autoEnabled ? 'Daily sync is ON.' : 'Daily sync is OFF - nothing changes by itself yet.'}
            {last ? ` Last run: ${coreApi.dates.formatDateTime(last.createdAt)} (${last.triggerType}, ${last.status}) - ${dayFirstText(last.summary)}` : ' It has not run yet.'}
          </span>
        </div>

        {result && (
          <div className={`${styles.panel} ${result.status === 'error' || result.status === 'refused' ? styles.errorBanner : ''}`}>
            <strong>{result.dryRun ? 'Preview' : 'Result'}: {dayFirstText(result.message)}</strong>
            {result.changed.map(c => (
              <div key={c.account}>{c.account}: {c.from === null ? 'unlimited' : c.from} -&gt; {c.to} GPUs</div>
            ))}
            {result.skipped.map(s => <div key={`s${s.target}`} className={styles.mutedText}>Skipped {s.target}: {dayFirstText(s.reason)}</div>)}
            {result.errors.map(e => <div key={`e${e.account}`} className={styles.errorBanner}>{e.account} FAILED: {dayFirstText(e.detail)}</div>)}
            {!result.dryRun && result.changed.length > 0 && <div className={styles.mutedText}>Every change is recorded in the Audit tab.</div>}
          </div>
        )}

        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <Th coreApi={coreApi} table={table} column="group">Group</Th>
                <Th coreApi={coreApi} table={table} column="account" tip={{ tab: 'allocations', tipKey: 'account', anchor: 'allocations-sync' }}>Slurm account</Th>
                <Th coreApi={coreApi} table={table} column="today" tip={{ tab: 'allocations', tipKey: 'today', anchor: 'allocations-quota' }}>GPUs today</Th>
                <Th coreApi={coreApi} table={table} column="now" tip={{ tab: 'allocations', tipKey: 'now', anchor: 'allocations-quota' }}>Account now</Th>
                <Th coreApi={coreApi} table={table} column="next" tip={{ tab: 'allocations', tipKey: 'next_change', anchor: 'allocations-quota' }}>Next change</Th>
                <Th coreApi={coreApi} table={table} column="status" tip={{ tab: 'allocations', tipKey: 'status', anchor: 'allocations-problems' }}>Status</Th>
              </tr>
            </thead>
            <tbody>
              {data.groups.length === 0 && <tr><td colSpan={6} className={styles.empty}>No allocation lines yet.</td></tr>}
              {table.rows.map(g => <GroupRow key={g.groupId} coreApi={coreApi} g={g} accountNames={data.accountNames} onMap={mapGroup} busy={busy} canWrite={canWrite} />)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default AllocationsTab;
