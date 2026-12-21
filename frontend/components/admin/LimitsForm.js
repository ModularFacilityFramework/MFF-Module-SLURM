// Limits + QOS editor shared by the Users tab (one user in one account) and
// the Accounts tab (the account itself). Only fields the admin actually
// changed are sent, so an untouched field can never be overwritten.
import React, { useState } from 'react';
import { usePageState, useForget } from '../usePageState';
import FormModal from './FormModal';
import styles from '../../styles/Slurm.module.css';
import { HelpTip } from '../help';

// [field, label, key of its tip in tips.md]
const INT_FIELDS = [
  ['maxJobs', 'Max running jobs', 'max_jobs'],
  ['maxSubmitJobs', 'Max submitted jobs', 'max_submit_jobs'],
  ['grpJobs', 'Group running jobs', 'group_jobs']
];
const TRES_FIELDS = [
  ['grpTres', 'Group TRES (e.g. gres/gpu=4,cpu=64)', 'group_tres'],
  ['maxTres', 'Max TRES per job', 'max_tres']
];

const show = v => (v === null || v === undefined ? '' : String(v));

export const limitsDraftKeys = draftKey => ['values', 'qos', 'defaultQos'].map(part => `${draftKey}.${part}`);

// draftKey: where this form's unsaved values are kept (per user, survives
// leaving the tab and reload); forgotten on cancel and on a valid submit -
// with keepOnSubmit the caller forgets them once the save has succeeded.
// help: { tab, anchor } of the page that explains these fields.
function LimitsForm({ coreApi, help, note, gpuCap, account, title, initial, qosOptions, onSubmit, onCancel, submitLabel, busyLabel, busy, error, draftKey, keepOnSubmit }) {
  const forget = useForget();
  const forgetDraft = () => limitsDraftKeys(draftKey).forEach(forget);
  const [values, setValues] = usePageState(`${draftKey}.values`, {
    grpTres: show(initial.grpTres), maxTres: show(initial.maxTres),
    maxJobs: show(initial.maxJobs), maxSubmitJobs: show(initial.maxSubmitJobs), grpJobs: show(initial.grpJobs)
  }, v => v && typeof v === 'object' && !Array.isArray(v));
  const [qos, setQos] = usePageState(`${draftKey}.qos`, initial.qos || [], v => Array.isArray(v) && v.every(n => qosOptions.includes(n)));
  const [defaultQos, setDefaultQos] = usePageState(`${draftKey}.defaultQos`, initial.defaultQos || '', v => v === '' || qosOptions.includes(v));
  const [problem, setProblem] = useState('');

  const tipped = (tipKey, text) => <HelpTip coreApi={coreApi} {...help} tipKey={tipKey}>{text}</HelpTip>;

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
    // one person's GPUs cannot be more than the group has in Finance
    const asked = /(?:^|,)gres\/gpu=(\d+)(?:,|$)/.exec(values.grpTres || '');
    if (gpuCap !== undefined && limits.grpTres !== undefined && asked && Number(asked[1]) > gpuCap) {
      setProblem(`${account} has ${gpuCap} GPU${gpuCap === 1 ? '' : 's'} from the Finance grants: one person's limit cannot be more than ${gpuCap}.`);
      return;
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
    if (!keepOnSubmit) forgetDraft();
    onSubmit(payload);
  }

  return (
    <FormModal coreApi={coreApi} title={title} onSubmit={submit} onCancel={() => { forgetDraft(); onCancel(); }} submitLabel={submitLabel} busyLabel={busyLabel} busy={busy} error={error}>
      {note && <p className="mff-note">{note}</p>}
      {gpuCap !== undefined && <p className="mff-note">{account} has {gpuCap} GPU{gpuCap === 1 ? '' : 's'} from the Finance grants: the GPUs in Group TRES here cannot be more than that.</p>}
      {problem && <p className="mff-warning">{problem}</p>}
      <div className="mff-form-grid">
        {TRES_FIELDS.map(([key, label, tipKey]) => (
          <React.Fragment key={key}>
            <label htmlFor={`lim-${key}`}>{tipped(tipKey, label)}</label>
            <input id={`lim-${key}`} className="mff-input mff-input-block" value={values[key]} placeholder="no limit"
              onChange={e => setValues({ ...values, [key]: e.target.value })} />
          </React.Fragment>
        ))}
        {INT_FIELDS.map(([key, label, tipKey]) => (
          <React.Fragment key={key}>
            <label htmlFor={`lim-${key}`}>{tipped(tipKey, label)}</label>
            <input id={`lim-${key}`} className="mff-input mff-input-block" value={values[key]} placeholder="unlimited"
              onChange={e => setValues({ ...values, [key]: e.target.value })} />
          </React.Fragment>
        ))}
        <label>{tipped('qos', 'QOS allowed')}</label>
        <div className={styles.checkGrid}>
          {qosOptions.map(name => (
            <label key={name}><input type="checkbox" checked={qos.includes(name)} onChange={() => toggleQos(name)} /> {name}</label>
          ))}
        </div>
        <label htmlFor="lim-defqos">{tipped('default_qos', 'Default QOS')}</label>
        <select id="lim-defqos" className="mff-input mff-input-block" value={defaultQos} onChange={e => setDefaultQos(e.target.value)}>
          <option value="">(unchanged)</option>
          {qosOptions.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      <p className="mff-muted">
        TRES: the field is the complete list - an entry you remove is cleared. Empty number = unlimited.
      </p>
    </FormModal>
  );
}

export default LimitsForm;
