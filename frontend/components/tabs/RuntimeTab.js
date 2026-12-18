// Admin-only. Live partition and node changes (scontrol update): partition
// state / MaxTime / member nodes, node drain and resume. These change
// slurmctld's memory only - they are lost on a slurmctld restart unless
// slurm.conf is changed too (Config tab), and the page says so.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import FormModal from '../admin/FormModal';
import useDirectAction from '../admin/useDirectAction';
import { errorText } from '../admin/errorText';
import { dayFirstText } from '../dateText';
import { usePageState, useForget } from '../usePageState';
import { useTable, useSearchTable, TableSearch, Th } from '../sortableTable';
import { slurmMinutes } from '../tableValues';
import { HelpIcon, HelpTip } from '../help';

function PartitionForm({ coreApi, partition, states, allNodes, onSubmit, onCancel, busy, error }) {
  const forget = useForget();
  const keys = ['state', 'maxTime', 'nodes'].map(f => `runtime.partition.${partition.name}.${f}`);
  const forgetDraft = () => keys.forEach(forget);
  const [state, setState] = usePageState(keys[0], partition.state, v => typeof v === 'string');
  const [maxTime, setMaxTime] = usePageState(keys[1], partition.maxTime, v => typeof v === 'string');
  const [nodes, setNodes] = usePageState(keys[2], partition.nodes, v => Array.isArray(v) && v.every(n => allNodes.some(x => x.name === n)));
  const toggle = name => setNodes(n => (n.includes(name) ? n.filter(x => x !== name) : [...n, name]));
  function submit() {
    const body = { partition: partition.name };
    if (state !== partition.state) body.state = state;
    if (maxTime.trim().toUpperCase() !== partition.maxTime) body.maxTime = maxTime.trim();
    if ([...nodes].sort().join(',') !== [...partition.nodes].sort().join(',')) body.nodes = nodes;
    onSubmit(body, forgetDraft);
  }
  return (
    <FormModal coreApi={coreApi} title={`Partition ${partition.name}`} submitDisabled={nodes.length === 0} busyLabel="Saving..." busy={busy} error={error} onSubmit={submit} onCancel={() => { forgetDraft(); onCancel(); }}>
      <div className="mff-form-grid">
        <label htmlFor="part-state">State</label>
        <select id="part-state" className="mff-input mff-input-block" value={state} onChange={e => setState(e.target.value)}>
          {[...new Set([partition.state, ...states])].map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <label htmlFor="part-time"><HelpTip coreApi={coreApi} tab="runtime" tipKey="max_time" anchor="runtime-change">MaxTime</HelpTip></label>
        <input id="part-time" className="mff-input mff-input-block" value={maxTime} onChange={e => setMaxTime(e.target.value)} placeholder="INFINITE, 60, 12:00:00, 7-00:00:00" />
        <label>Nodes</label>
        <div className={styles.checkGrid}>
          {allNodes.map(n => (
            <label key={n.name}><input type="checkbox" checked={nodes.includes(n.name)} onChange={() => toggle(n.name)} /> {n.name}</label>
          ))}
        </div>
      </div>
      <p className="mff-warning">Runtime change only: slurmctld forgets it on restart unless slurm.conf is changed too (Config tab).</p>
    </FormModal>
  );
}

function DrainForm({ coreApi, node, onSubmit, onCancel, busy, error }) {
  const forget = useForget();
  const key = `runtime.drain.${node.name}.reason`;
  const [reason, setReason] = usePageState(key, '', v => typeof v === 'string');
  return (
    <FormModal coreApi={coreApi} title={`Drain node ${node.name}`} submitDisabled={reason.trim().length < 3}
      submitLabel="Drain" busyLabel="Draining..." busy={busy} error={error}
      onSubmit={() => onSubmit({ node: node.name, reason: reason.trim() }, () => forget(key))} onCancel={() => { forget(key); onCancel(); }}>
      <div className="mff-form-grid">
        <label htmlFor="drain-reason"><HelpTip coreApi={coreApi} tab="runtime" tipKey="drain_reason" anchor="runtime-change">Reason</HelpTip></label>
        <input id="drain-reason" className="mff-input mff-input-block" value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. replacing a GPU" />
      </div>
      <p className="mff-muted">Running jobs finish; no new jobs start on the node.</p>
    </FormModal>
  );
}

function RuntimeTab({ coreApi, canWrite }) {
  const { apiGet } = coreApi;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [formState, setFormState] = usePageState('runtime.form', null,
    v => v === null || (v && typeof v === 'object' && (v.type === 'partition' || v.type === 'drain') && typeof v.name === 'string'));
  const setForm = f => setFormState(f ? { type: f.type, name: f.type === 'partition' ? f.partition.name : f.node.name } : null);
  // Looked up again in the fresh data; a partition or node that is gone closes the form.
  let form = null;
  if (formState && data) {
    if (formState.type === 'partition') { const partition = data.partitions.find(x => x.name === formState.name); if (partition) form = { type: 'partition', partition }; }
    else { const node = data.nodes.find(x => x.name === formState.name); if (node) form = { type: 'drain', node }; }
  }

  const refresh = useCallback(() => {
    apiGet('/slurm/admin/runtime')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);
  const direct = useDirectAction(coreApi, refresh);
  const partitionTable = useTable(coreApi, data ? data.partitions : [], {
    name: p => p.name,
    state: p => p.state,
    maxTime: { value: p => slurmMinutes(p.maxTime), type: 'number' },
    nodes: p => p.nodes.join(', ')
  }, 'runtime.partitions');
  const [nodeTable, nodeSearch] = useSearchTable(coreApi, data ? data.nodes : [], {
    name: n => n.name,
    state: n => n.state,
    reason: n => n.reason || '',
    partitions: n => n.partitions.join(', ')
  }, 'runtime.nodes', { text: n => [n.name, n.state, n.reason || '', n.partitions.join(' ')].join(' ') });

  if (error) return <p className="mff-error">{error}</p>;
  if (!data) return <p className="mff-loading">Loading...</p>;

  // A form closes on success and stays open with the error otherwise.
  const submit = (url, body, forgetDraft) => direct.run(url, body).then(ok => { if (ok) { forgetDraft(); setForm(null); } });
  const closeForm = () => { direct.clearError(); setForm(null); };
  const openForm = f => { direct.clearError(); setForm(f); };

  return (
    <div>
      {!form && direct.error && <p className="mff-error">{direct.error}</p>}
      {direct.notice}
      {canWrite && form && form.type === 'partition' && (
        <PartitionForm coreApi={coreApi} partition={form.partition} states={data.partitionStates} allNodes={data.nodes} onCancel={closeForm} busy={direct.busy} error={direct.error}
          onSubmit={(body, forgetDraft) => submit('/slurm/admin/partitions/update', body, forgetDraft)} />
      )}
      {canWrite && form && form.type === 'drain' && (
        <DrainForm coreApi={coreApi} node={form.node} onCancel={closeForm} busy={direct.busy} error={direct.error}
          onSubmit={(body, forgetDraft) => submit('/slurm/admin/nodes/drain', body, forgetDraft)} />
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}><h4>Partitions (live) <HelpIcon coreApi={coreApi} page="runtime" label="Runtime changes" /></h4><button className="mff-btn mff-btn-small" onClick={refresh}>Refresh</button></div>
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead><tr>
              <Th coreApi={coreApi} table={partitionTable} column="name">Partition</Th>
              <Th coreApi={coreApi} table={partitionTable} column="state">State</Th>
              <Th coreApi={coreApi} table={partitionTable} column="maxTime" tip={{ tab: 'runtime', tipKey: 'max_time', anchor: 'runtime-change' }}>MaxTime</Th>
              <Th coreApi={coreApi} table={partitionTable} column="nodes">Nodes</Th>
              <th></th>
            </tr></thead>
            <tbody>
              {partitionTable.rows.map(p => (
                <tr key={p.name}>
                  <td>{p.name}</td><td>{p.state}</td><td>{p.maxTime}</td><td>{p.nodes.join(', ')}</td>
                  <td>{canWrite && <button className="mff-btn mff-btn-small mff-btn-primary" onClick={() => openForm({ type: 'partition', partition: p })}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={styles.section}>
        <h4>Nodes <HelpIcon coreApi={coreApi} page="runtime" anchor="runtime-change" label="Drain and resume" /></h4>
        <TableSearch coreApi={coreApi} search={nodeSearch} placeholder="Search nodes" />
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead><tr>
              <Th coreApi={coreApi} table={nodeTable} column="name">Node</Th>
              <Th coreApi={coreApi} table={nodeTable} column="state">State</Th>
              <Th coreApi={coreApi} table={nodeTable} column="reason">Reason</Th>
              <Th coreApi={coreApi} table={nodeTable} column="partitions">Partitions</Th>
              <th></th>
            </tr></thead>
            <tbody>
              {nodeTable.rows.map(n => {
                const bad = /DOWN|DRAIN|UNK/.test(n.state);
                // drained by MFF itself (core or a module), not by a person
                const held = !!(n.heldBy && n.heldBy.length);
                return (
                  <tr key={n.name}>
                    <td>{n.name}</td>
                    <td><span className={`mff-chip ${bad ? 'mff-chip-danger' : 'mff-chip-ok'}`}>{n.state}</span>{n.accepted ? <span className="mff-muted"> accepted</span> : null}</td>
                    <td>{held ? `Held by ${n.heldBy.join(', ')} - ` : ''}{dayFirstText((held ? n.reason.replace(/^mff\([^)]*\): /, '') : n.reason) || '')}</td><td>{n.partitions.join(', ')}</td>
                    <td>
                      {canWrite && bad
                        ? <button className="mff-btn mff-btn-small mff-btn-primary" disabled={direct.busy} onClick={() => direct.run('/slurm/admin/nodes/resume', { node: n.name, ...(held ? { overrideHold: true } : {}) })}>{held ? 'Resume anyway' : 'Resume'}</button>
                        : null}
                      {canWrite && !n.state.includes('DRAIN')
                        ? <button className="mff-btn mff-btn-small mff-btn-danger" onClick={() => openForm({ type: 'drain', node: n })}>Drain</button>
                        : null}
                      {canWrite && n.outOfService
                        ? <button className="mff-btn mff-btn-small" disabled={direct.busy} title={n.accepted ? 'Put this node back in the daily report' : 'Leave this node out of the daily report while it stays as it is'} onClick={() => direct.run('/slurm/admin/nodes/accept', { node: n.name, accepted: !n.accepted })}>{n.accepted ? 'Report again' : 'Accept'}</button>
                        : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default RuntimeTab;
