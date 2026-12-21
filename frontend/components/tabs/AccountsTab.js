// Admin-only. Slurm accounts: list (parent, users, QOS, limits), create,
// and edit an account's own limits/QOS. Changes run on click and are recorded
// in the Audit tab.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import FormModal from '../admin/FormModal';
import LimitsForm, { limitsDraftKeys } from '../admin/LimitsForm';
import useDirectAction from '../admin/useDirectAction';
import { errorText } from '../admin/errorText';
import { usePageState, useForget } from '../usePageState';
import { useTable, useSearchTable, TableSearch, Th } from '../sortableTable';
import { numberOrEmpty } from '../tableValues';
import { HelpIcon, HelpTip } from '../help';

const CREATE_DRAFT_KEYS = ['name', 'parent', 'description'].map(f => `accounts.create.${f}`);

function CreateAccountForm({ coreApi, accounts, onSubmit, onCancel, busy, error }) {
  const forget = useForget();
  const forgetDraft = () => CREATE_DRAFT_KEYS.forEach(forget);
  const [name, setName] = usePageState(CREATE_DRAFT_KEYS[0], '', v => typeof v === 'string');
  const [parent, setParent] = usePageState(CREATE_DRAFT_KEYS[1], 'root', v => v === 'root' || accounts.some(a => a.name === v));
  const [description, setDescription] = usePageState(CREATE_DRAFT_KEYS[2], '', v => typeof v === 'string');
  return (
    <FormModal coreApi={coreApi} title="Create Slurm account" submitDisabled={!name.trim()} submitLabel="Create account" busyLabel="Creating..." busy={busy} error={error}
      onSubmit={() => onSubmit({ name: name.trim(), parent, ...(description.trim() ? { description: description.trim() } : {}) }, forgetDraft)}
      onCancel={() => { forgetDraft(); onCancel(); }}>
      <div className="mff-form-grid">
        <label htmlFor="acc-name"><HelpTip coreApi={coreApi} tab="accounts" tipKey="account_name" anchor="accounts-change">Account name</HelpTip></label>
        <input id="acc-name" className="mff-input mff-input-block" value={name} onChange={e => setName(e.target.value)} />
        <label htmlFor="acc-parent"><HelpTip coreApi={coreApi} tab="accounts" tipKey="parent" anchor="accounts-change">Parent account</HelpTip></label>
        <select id="acc-parent" className="mff-input mff-input-block" value={parent} onChange={e => setParent(e.target.value)}>
          <option value="root">root</option>
          {accounts.map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
        </select>
        <label htmlFor="acc-desc"><HelpTip coreApi={coreApi} tab="accounts" tipKey="description" anchor="accounts-change">Description (no spaces)</HelpTip></label>
        <input id="acc-desc" className="mff-input mff-input-block" value={description} placeholder="defaults to the name" onChange={e => setDescription(e.target.value)} />
      </div>
    </FormModal>
  );
}

const lim = v => (v === null || v === undefined ? '-' : v);

function AccountsTab({ coreApi, canWrite }) {
  const { apiGet } = coreApi;
  const forget = useForget();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  // The open form is kept as names so it survives a reload; the account is
  // looked up again in the fresh data (a vanished account closes the form).
  const [formState, setFormState] = usePageState('accounts.form', null,
    v => v === null || (v && typeof v === 'object' && (v.type === 'create' || (v.type === 'limits' && typeof v.account === 'string'))));
  const setForm = f => setFormState(f ? (f.type === 'limits' ? { type: 'limits', account: f.account.name } : { type: f.type }) : null);
  const form = !formState ? null
    : formState.type === 'create' ? formState
      : (() => { const account = data && data.accounts.find(a => a.name === formState.account); return account ? { type: 'limits', account } : null; })();

  const refresh = useCallback(() => {
    apiGet('/slurm/admin/accounts')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);
  const direct = useDirectAction(coreApi, refresh);
  const [accountTable, accountSearch] = useSearchTable(coreApi, data ? data.accounts : [], {
    name: a => a.name,
    parent: a => a.parentAccount || '',
    users: { value: a => numberOrEmpty(a.users), type: 'number' },
    grpTres: a => a.grpTres || '',
    maxTres: a => a.maxTres || '',
    jobs: { value: a => numberOrEmpty(a.maxJobs), type: 'number' },
    qos: a => a.qos.join(', ')
  }, 'accounts.accounts', {
    text: a => [a.name, a.description, a.parentAccount, a.grpTres, a.maxTres, (a.qos || []).join(' ')].join(' ')
  });
  const qosTable = useTable(coreApi, data ? data.qos : [], {
    name: q => q.name,
    description: q => q.description,
    priority: { value: q => numberOrEmpty(q.priority), type: 'number' }
  }, 'accounts.qos');

  if (error) return <p className="mff-error">{error}</p>;
  if (!data) return <p className="mff-loading">Loading...</p>;

  // A form closes on success and stays open with the error otherwise.
  const submit = (url, body, forgetDraft) => direct.run(url, body).then(ok => { if (ok) { forgetDraft(); setForm(null); } });
  const closeForm = () => { direct.clearError(); setForm(null); };
  const openForm = f => { direct.clearError(); setForm(f); };

  return (
    <div>
      {direct.notice}
      {canWrite && form && form.type === 'create' && (
        <CreateAccountForm coreApi={coreApi} accounts={data.accounts} onCancel={closeForm} busy={direct.busy} error={direct.error}
          onSubmit={(body, forgetDraft) => submit('/slurm/admin/accounts', body, forgetDraft)} />
      )}
      {canWrite && form && form.type === 'limits' && (
        <LimitsForm coreApi={coreApi} help={{ tab: 'accounts', anchor: 'accounts-notes' }}
          note={(data.financeGroups || {})[form.account.name] ? `The number of GPUs of this account comes from the Finance grants of ${(data.financeGroups[form.account.name]).join(', ')}. Change the grant in Finance, not gres/gpu here.` : null} title={`Limits and QOS of account ${form.account.name}`} draftKey={`accounts.limits.${form.account.name}`} initial={form.account}
          qosOptions={data.qos.map(q => q.name)} onCancel={closeForm} keepOnSubmit busyLabel="Saving..." busy={direct.busy} error={direct.error}
          onSubmit={payload => submit('/slurm/admin/accounts/limits', { account: form.account.name, ...payload },
            () => limitsDraftKeys(`accounts.limits.${form.account.name}`).forEach(forget))} />
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}>
          <h4>Slurm accounts <HelpIcon coreApi={coreApi} page="accounts" label="Slurm accounts" /></h4>
          <div>
            {canWrite && <button className="mff-btn mff-btn-small mff-btn-primary" onClick={() => openForm({ type: 'create' })}>Create account...</button>}
            <button className="mff-btn mff-btn-small" onClick={refresh}>Refresh</button>
          </div>
        </div>
        <p className="mff-meta">
          Limits set on an account apply to everything under it. Accounts and users are never deleted from here.
        </p>
        <TableSearch coreApi={coreApi} search={accountSearch} placeholder="Search accounts" />
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead>
              <tr>
                <Th coreApi={coreApi} table={accountTable} column="name">Account</Th>
                <Th coreApi={coreApi} table={accountTable} column="parent" tip={{ tab: 'accounts', tipKey: 'parent', anchor: 'accounts-notes' }}>Parent</Th>
                <Th coreApi={coreApi} table={accountTable} column="users">Users</Th>
                <Th coreApi={coreApi} table={accountTable} column="grpTres" tip={{ tab: 'accounts', tipKey: 'group_tres', anchor: 'accounts-notes' }}>Group TRES</Th>
                <Th coreApi={coreApi} table={accountTable} column="maxTres" tip={{ tab: 'accounts', tipKey: 'max_tres', anchor: 'accounts-notes' }}>Max TRES/job</Th>
                <Th coreApi={coreApi} table={accountTable} column="jobs">Run / Submit / Group jobs</Th>
                <Th coreApi={coreApi} table={accountTable} column="qos">QOS</Th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {accountTable.rows.map(a => (
                <tr key={a.name}>
                  <td>{a.name}<div className="mff-muted">{a.description}</div>
                    {(data.financeGroups || {})[a.name] && <div className="mff-muted">GPUs from Finance: {data.financeGroups[a.name].join(', ')}</div>}</td>
                  <td>{a.parentAccount || '-'}</td>
                  <td>{a.users}</td>
                  <td>{a.grpTres || '-'}</td>
                  <td>{a.maxTres || '-'}</td>
                  <td>{lim(a.maxJobs)} / {lim(a.maxSubmitJobs)} / {lim(a.grpJobs)}</td>
                  <td>{a.qos.join(', ')}</td>
                  <td>{canWrite && <button className="mff-btn mff-btn-small mff-btn-primary" onClick={() => openForm({ type: 'limits', account: a })}>Limits / QOS</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className={styles.section}>
        <h4>QOS <HelpIcon coreApi={coreApi} page="accounts" anchor="accounts-notes" label="QOS" /></h4>
        <div className="mff-table-wrap">
          <table className="mff-table">
            <thead><tr>
              <Th coreApi={coreApi} table={qosTable} column="name">Name</Th>
              <Th coreApi={coreApi} table={qosTable} column="description">Description</Th>
              <Th coreApi={coreApi} table={qosTable} column="priority">Priority</Th>
            </tr></thead>
            <tbody>
              {qosTable.rows.map(q => <tr key={q.name}><td>{q.name}</td><td>{q.description}</td><td>{lim(q.priority)}</td></tr>)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default AccountsTab;
