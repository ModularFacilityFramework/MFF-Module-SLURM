// Limits + QOS editor shared by the Users tab (one user in one account) and
// the Accounts tab (the account itself). Only fields the admin actually
// changed are sent, so an untouched field can never be overwritten.
import React, { useState } from 'react';
import FormModal from './FormModal';
import styles from '../../styles/Slurm.module.css';

const INT_FIELDS = [
  ['maxJobs', 'Max running jobs'],
  ['maxSubmitJobs', 'Max submitted jobs'],
  ['grpJobs', 'Group running jobs']
];
const TRES_FIELDS = [
  ['grpTres', 'Group TRES (e.g. gres/gpu=4,cpu=64)'],
  ['maxTres', 'Max TRES per job']
];

const show = v => (v === null || v === undefined ? '' : String(v));

function LimitsForm({ title, initial, qosOptions, onSubmit, onCancel, submitLabel, busyLabel, busy, error }) {
  const [values, setValues] = useState({
    grpTres: show(initial.grpTres), maxTres: show(initial.maxTres),
    maxJobs: show(initial.maxJobs), maxSubmitJobs: show(initial.maxSubmitJobs), grpJobs: show(initial.grpJobs)
  });
  const [qos, setQos] = useState(initial.qos || []);
  const [defaultQos, setDefaultQos] = useState(initial.defaultQos || '');
  const [problem, setProblem] = useState('');

  function toggleQos(name) {
    setQos(q => (q.includes(name) ? q.filter(n => n !== name) : [...q, name]));
  }

  function submit() {
    const limits = {};
    for (const [key] of TRES_FIELDS) {
      if (values[key].trim() !== show(initial[key])) limits[key] = values[key].trim();
    }
    for (const [key] of INT_FIELDS) {
      if (values[key].trim() !== show(initial[key])) {
        const raw = values[key].trim();
        if (raw === '') limits[key] = null;
        else if (!/^\d+$/.test(raw)) { setProblem(`${key} must be a whole number, or empty for unlimited`); return; }
        else limits[key] = Number(raw);
      }
    }
    const payload = { limits };
    if ([...qos].sort().join(',') !== [...(initial.qos || [])].sort().join(',')) {
      if (qos.length === 0) { setProblem('Pick at least one QOS'); return; }
      payload.qos = qos;
    }
    if (defaultQos !== (initial.defaultQos || '') && defaultQos) payload.defaultQos = defaultQos;
    if (Object.keys(limits).length === 0 && !payload.qos && !payload.defaultQos) {
      setProblem('Nothing changed yet.');
      return;
    }
    setProblem('');
    onSubmit(payload);
  }

  return (
    <FormModal title={title} onSubmit={submit} onCancel={onCancel} submitLabel={submitLabel} busyLabel={busyLabel} busy={busy} error={error}>
      {problem && <p className={styles.warningBanner}>{problem}</p>}
      <div className={styles.formGrid}>
        {TRES_FIELDS.map(([key, label]) => (
          <React.Fragment key={key}>
            <label htmlFor={`lim-${key}`}>{label}</label>
            <input id={`lim-${key}`} className={styles.inputWide} value={values[key]} placeholder="no limit"
              onChange={e => setValues({ ...values, [key]: e.target.value })} />
          </React.Fragment>
        ))}
        {INT_FIELDS.map(([key, label]) => (
          <React.Fragment key={key}>
            <label htmlFor={`lim-${key}`}>{label}</label>
            <input id={`lim-${key}`} className={styles.inputWide} value={values[key]} placeholder="unlimited"
              onChange={e => setValues({ ...values, [key]: e.target.value })} />
          </React.Fragment>
        ))}
        <label>QOS allowed</label>
        <div className={styles.checkGrid}>
          {qosOptions.map(name => (
            <label key={name}><input type="checkbox" checked={qos.includes(name)} onChange={() => toggleQos(name)} /> {name}</label>
          ))}
        </div>
        <label htmlFor="lim-defqos">Default QOS</label>
        <select id="lim-defqos" className={styles.inputWide} value={defaultQos} onChange={e => setDefaultQos(e.target.value)}>
          <option value="">(unchanged)</option>
          {qosOptions.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      <p className={styles.mutedText}>
        TRES: the field is the complete list - an entry you remove is cleared. Empty number = unlimited.
      </p>
    </FormModal>
  );
}

export default LimitsForm;
