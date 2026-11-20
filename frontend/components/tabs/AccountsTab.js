// Admin-only. Slurm accounts: list (parent, users, QOS, limits), create,
// and edit an account's own limits/QOS. Same dry-run -> confirm -> audit
// flow as every other write.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import FormModal from '../admin/FormModal';
import LimitsForm from '../admin/LimitsForm';
import useChangeFlow from '../admin/useChangeFlow';
import { errorText } from '../admin/ConfirmChange';

function CreateAccountForm({ accounts, onSubmit, onCancel }) {
  const [name, setName] = useState('');
  const [parent, setParent] = useState('root');
  const [description, setDescription] = useState('');
  return (
    <FormModal title="Create Slurm account" submitDisabled={!name.trim()}
      onSubmit={() => onSubmit({ name: name.trim(), parent, ...(description.trim() ? { description: description.trim() } : {}) })} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor="acc-name">Account name</label>
        <input id="acc-name" className={styles.inputWide} value={name} onChange={e => setName(e.target.value)} />
        <label htmlFor="acc-parent">Parent account</label>
        <select id="acc-parent" className={styles.inputWide} value={parent} onChange={e => setParent(e.target.value)}>
          <option value="root">root</option>
          {accounts.map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
        </select>
        <label htmlFor="acc-desc">Description (no spaces)</label>
        <input id="acc-desc" className={styles.inputWide} value={description} placeholder="defaults to the name" onChange={e => setDescription(e.target.value)} />
      </div>
    </FormModal>
  );
}

const lim = v => (v === null || v === undefined ? '-' : v);

function AccountsTab({ coreApi, isAdmin }) {
  const { apiGet } = coreApi;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null);

  const refresh = useCallback(() => {
    apiGet('/slurm/admin/accounts')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);
  const flow = useChangeFlow(coreApi, refresh);

  if (!isAdmin) return <p className={styles.warningBanner}>Only administrator/developer users can manage Slurm accounts.</p>;
  if (error) return <p className={styles.errorBanner}>{error}</p>;
  if (!data) return <p className={styles.loading}>Loading...</p>;

  return (
    <div>
      {flow.error && <p className={styles.errorBanner}>{flow.error}</p>}
      {flow.dialog}
      {form && form.type === 'create' && (
        <CreateAccountForm accounts={data.accounts} onCancel={() => setForm(null)}
          onSubmit={body => { setForm(null); flow.propose('/slurm/admin/accounts', body, 'Create account'); }} />
      )}
      {form && form.type === 'limits' && (
        <LimitsForm title={`Limits and QOS of account ${form.account.name}`} initial={form.account}
          qosOptions={data.qos.map(q => q.name)} onCancel={() => setForm(null)}
          onSubmit={payload => { setForm(null); flow.propose('/slurm/admin/accounts/limits', { account: form.account.name, ...payload }, 'Change account limits / QOS'); }} />
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}>
          <h4>Slurm accounts</h4>
          <div>
            <button className={`${styles.btn} ${styles.btnGreen}`} onClick={() => setForm({ type: 'create' })}>Create account...</button>
            <button className={`${styles.btn} ${styles.btnGray}`} onClick={refresh}>Refresh</button>
          </div>
        </div>
        <p className={styles.metaText}>
          Limits set on an account apply to everything under it. Accounts and users are never deleted from here.
        </p>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr><th>Account</th><th>Parent</th><th>Users</th><th>Group TRES</th><th>Max TRES/job</th><th>Run / Submit / Group jobs</th><th>QOS</th><th></th></tr>
            </thead>
            <tbody>
              {data.accounts.map(a => (
                <tr key={a.name}>
                  <td>{a.name}<div className={styles.mutedText}>{a.description}</div></td>
                  <td>{a.parentAccount || '-'}</td>
                  <td>{a.users}</td>
                  <td>{a.grpTres || '-'}</td>
                  <td>{a.maxTres || '-'}</td>
                  <td>{lim(a.maxJobs)} / {lim(a.maxSubmitJobs)} / {lim(a.grpJobs)}</td>
                  <td>{a.qos.join(', ')}</td>
                  <td><button className={`${styles.btn} ${styles.btnBlue}`} onClick={() => setForm({ type: 'limits', account: a })}>Limits / QOS</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={styles.section}>
        <h4>QOS</h4>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead><tr><th>Name</th><th>Description</th><th>Priority</th></tr></thead>
            <tbody>
              {data.qos.map(q => <tr key={q.name}><td>{q.name}</td><td>{q.description}</td><td>{lim(q.priority)}</td></tr>)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default AccountsTab;
