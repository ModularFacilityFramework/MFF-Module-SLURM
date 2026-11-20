// Admin-only. Live partition and node changes (scontrol update): partition
// state / MaxTime / member nodes, node drain and resume. These change
// slurmctld's memory only - they are lost on a slurmctld restart unless
// slurm.conf is changed too (Config tab), and the confirm dialog says so.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import FormModal from '../admin/FormModal';
import useChangeFlow from '../admin/useChangeFlow';
import { errorText } from '../admin/ConfirmChange';

function PartitionForm({ partition, states, allNodes, onSubmit, onCancel }) {
  const [state, setState] = useState(partition.state);
  const [maxTime, setMaxTime] = useState(partition.maxTime);
  const [nodes, setNodes] = useState(partition.nodes);
  const toggle = name => setNodes(n => (n.includes(name) ? n.filter(x => x !== name) : [...n, name]));
  function submit() {
    const body = { partition: partition.name };
    if (state !== partition.state) body.state = state;
    if (maxTime.trim().toUpperCase() !== partition.maxTime) body.maxTime = maxTime.trim();
    if ([...nodes].sort().join(',') !== [...partition.nodes].sort().join(',')) body.nodes = nodes;
    onSubmit(body);
  }
  return (
    <FormModal title={`Partition ${partition.name}`} submitDisabled={nodes.length === 0} onSubmit={submit} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor="part-state">State</label>
        <select id="part-state" className={styles.inputWide} value={state} onChange={e => setState(e.target.value)}>
          {[...new Set([partition.state, ...states])].map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <label htmlFor="part-time">MaxTime</label>
        <input id="part-time" className={styles.inputWide} value={maxTime} onChange={e => setMaxTime(e.target.value)} placeholder="INFINITE, 60, 12:00:00, 7-00:00:00" />
        <label>Nodes</label>
        <div className={styles.checkGrid}>
          {allNodes.map(n => (
            <label key={n.name}><input type="checkbox" checked={nodes.includes(n.name)} onChange={() => toggle(n.name)} /> {n.name}</label>
          ))}
        </div>
      </div>
      <p className={styles.warningBanner}>Runtime change only: slurmctld forgets it on restart unless slurm.conf is changed too (Config tab).</p>
    </FormModal>
  );
}

function DrainForm({ node, onSubmit, onCancel }) {
  const [reason, setReason] = useState('');
  return (
    <FormModal title={`Drain node ${node.name}`} submitDisabled={reason.trim().length < 3} onSubmit={() => onSubmit({ node: node.name, reason: reason.trim() })} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor="drain-reason">Reason</label>
        <input id="drain-reason" className={styles.inputWide} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. replacing a GPU" />
      </div>
      <p className={styles.mutedText}>Running jobs finish; no new jobs start on the node.</p>
    </FormModal>
  );
}

function RuntimeTab({ coreApi, isAdmin }) {
  const { apiGet } = coreApi;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null);

  const refresh = useCallback(() => {
    apiGet('/slurm/admin/runtime')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);
  const flow = useChangeFlow(coreApi, refresh);

  if (!isAdmin) return <p className={styles.warningBanner}>Only administrator/developer users can change partitions and nodes.</p>;
  if (error) return <p className={styles.errorBanner}>{error}</p>;
  if (!data) return <p className={styles.loading}>Loading...</p>;

  return (
    <div>
      {flow.error && <p className={styles.errorBanner}>{flow.error}</p>}
      {flow.dialog}
      {form && form.type === 'partition' && (
        <PartitionForm partition={form.partition} states={data.partitionStates} allNodes={data.nodes} onCancel={() => setForm(null)}
          onSubmit={body => { setForm(null); flow.propose('/slurm/admin/partitions/update', body, 'Update partition'); }} />
      )}
      {form && form.type === 'drain' && (
        <DrainForm node={form.node} onCancel={() => setForm(null)}
          onSubmit={body => { setForm(null); flow.propose('/slurm/admin/nodes/drain', body, 'Drain node'); }} />
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}><h4>Partitions (live)</h4><button className={`${styles.btn} ${styles.btnGray}`} onClick={refresh}>Refresh</button></div>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead><tr><th>Partition</th><th>State</th><th>MaxTime</th><th>Nodes</th><th></th></tr></thead>
            <tbody>
              {data.partitions.map(p => (
                <tr key={p.name}>
                  <td>{p.name}</td><td>{p.state}</td><td>{p.maxTime}</td><td>{p.nodes.join(', ')}</td>
                  <td><button className={`${styles.btn} ${styles.btnBlue}`} onClick={() => setForm({ type: 'partition', partition: p })}>Edit</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={styles.section}>
        <h4>Nodes</h4>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead><tr><th>Node</th><th>State</th><th>Reason</th><th>Partitions</th><th></th></tr></thead>
            <tbody>
              {data.nodes.map(n => {
                const bad = /DOWN|DRAIN|UNK/.test(n.state);
                return (
                  <tr key={n.name}>
                    <td>{n.name}</td>
                    <td><span className={`${styles.chip} ${bad ? styles.chipRed : styles.chipGreen}`}>{n.state}</span></td>
                    <td>{n.reason || ''}</td><td>{n.partitions.join(', ')}</td>
                    <td>
                      {bad
                        ? <button className={`${styles.btn} ${styles.btnGreen}`} onClick={() => flow.propose('/slurm/admin/nodes/resume', { node: n.name }, 'Resume node')}>Resume</button>
                        : null}
                      {!n.state.includes('DRAIN')
                        ? <button className={`${styles.btn} ${styles.btnRed}`} onClick={() => setForm({ type: 'drain', node: n })}>Drain</button>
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
