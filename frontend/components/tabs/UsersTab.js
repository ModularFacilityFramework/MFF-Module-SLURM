// Admin-only. Every Slurm user with accounts, limits, QOS and admin level,
// cross-checked against the MFF users: MFF users who have no Slurm user
// (with a one-click "Add to Slurm"), and Slurm users who have no MFF user.
// Changes run on click and are recorded in the Audit tab.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import FormModal from '../admin/FormModal';
import LimitsForm, { limitsDraftKeys } from '../admin/LimitsForm';
import useDirectAction from '../admin/useDirectAction';
import { errorText } from '../admin/errorText';
import { usePageState, useForget } from '../usePageState';
import { useTable, Th } from '../sortableTable';
import { HelpIcon, HelpTip } from '../help';

function limitSummary(a) {
  const parts = [];
  if (a.grpTres) parts.push(a.grpTres);
  if (a.maxTres) parts.push(`per job ${a.maxTres}`);
  if (a.maxJobs !== null && a.maxJobs !== undefined) parts.push(`${a.maxJobs} running`);
  if (a.maxSubmitJobs !== null && a.maxSubmitJobs !== undefined) parts.push(`${a.maxSubmitJobs} submitted`);
  if (a.grpJobs !== null && a.grpJobs !== undefined) parts.push(`${a.grpJobs} group`);
  return parts.join(', ');
}

// One simple form: who, which account, how many GPUs. One button does it all.
// Who: a person picked from core's picker (personId, person = their user name),
// or a typed Linux account that has no MFF login (name).
const addDraftKeys = user => ['name', 'account', 'gpus', 'personId', 'person'].map(f => `users.add.${user || '_new'}.${f}`);

function AddToAccountForm({ coreApi, user, accounts, defaultAccount, onSubmit, onCancel, lockUser, busy, error }) {
  // Unsaved values are kept (per user) until the form is cancelled or done.
  const [kName, kAccount, kGpus, kPersonId, kPerson] = addDraftKeys(user);
  const [typed, setTyped] = usePageState(kName, '', v => typeof v === 'string');
  const [personId, setPersonId] = usePageState(kPersonId, null, v => v === null || Number.isInteger(v));
  const [person, setPerson] = usePageState(kPerson, '', v => typeof v === 'string');
  const name = lockUser ? user : (personId !== null ? person : typed);
  const { UserPicker } = coreApi.ui;
  const [account, setAccount] = usePageState(kAccount, defaultAccount || accounts[0] || '', v => accounts.includes(v));
  const [gpus, setGpus] = usePageState(kGpus, '1', v => typeof v === 'string');
  const validGpus = /^\d+$/.test(gpus.trim());
  return (
    <FormModal title="Add user to Slurm" submitLabel="Add user" busyLabel="Adding..." busy={busy} error={error}
      submitDisabled={!name.trim() || !account || !validGpus}
      onSubmit={() => onSubmit({ user: name.trim().toLowerCase(), account, gpuQuota: Number(gpus) })} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor={lockUser ? 'add-user' : undefined}><HelpTip coreApi={coreApi} tab="users" tipKey="user_name" anchor="users-add">User name</HelpTip></label>
        {lockUser
          ? <input id="add-user" className={styles.inputWide} value={name} disabled />
          : <UserPicker mode="single" allowFreeText value={personId} text={typed} onTextChange={setTyped}
              onChange={(id, picked) => { setPersonId(id); setPerson(picked ? picked.username : ''); }}
              placeholder="Search a person, or type a Linux user name" />}
        <label htmlFor="add-account"><HelpTip coreApi={coreApi} tab="users" tipKey="account" anchor="users-add">Account</HelpTip></label>
        <select id="add-account" className={styles.inputWide} value={account} onChange={e => setAccount(e.target.value)}>
          {accounts.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        <label htmlFor="add-gpus"><HelpTip coreApi={coreApi} tab="users" tipKey="gpu_quota" anchor="users-add">GPU quota (number of GPUs)</HelpTip></label>
        <input id="add-gpus" className={styles.inputWide} type="number" min="0" step="1" value={gpus} onChange={e => setGpus(e.target.value)} />
      </div>
    </FormModal>
  );
}

function DefaultAccountForm({ coreApi, user, onSubmit, onCancel, busy, error }) {
  const mine = [...new Set(user.accounts.map(a => a.account))];
  const [account, setAccount] = useState(mine.find(a => a !== user.defaultAccount) || mine[0] || '');
  return (
    <FormModal title={`Default account of ${user.name}`} submitLabel="Save" busyLabel="Saving..." busy={busy} error={error} submitDisabled={!account} onSubmit={() => onSubmit({ user: user.name, account })} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor="def-account"><HelpTip coreApi={coreApi} tab="users" tipKey="default_account" anchor="users-change">Default account</HelpTip></label>
        <select id="def-account" className={styles.inputWide} value={account} onChange={e => setAccount(e.target.value)}>
          {mine.map(a => <option key={a} value={a}>{a}{a === user.defaultAccount ? ' (current)' : ''}</option>)}
        </select>
      </div>
    </FormModal>
  );
}

function PickAccountForm({ user, onPick, onCancel }) {
  const mine = user.accounts.filter(a => !a.partition);
  const [account, setAccount] = useState(mine[0] ? mine[0].account : '');
  return (
    <FormModal title={`Limits of ${user.name}: which account?`} submitLabel="Next" submitDisabled={!account} onSubmit={() => onPick(account)} onCancel={onCancel}>
      <div className={styles.formGrid}>
        <label htmlFor="pick-account">Account</label>
        <select id="pick-account" className={styles.inputWide} value={account} onChange={e => setAccount(e.target.value)}>
          {mine.map(a => <option key={a.account} value={a.account}>{a.account}</option>)}
        </select>
      </div>
      <p className={styles.mutedText}>Limits are set on one user-in-account association at a time.</p>
    </FormModal>
  );
}

function UsersTab({ coreApi, canWrite }) {
  const { apiGet } = coreApi;
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = usePageState('users.filter', '', v => typeof v === 'string');
  // The open form is kept as plain names (not the user object) so it can be
  // restored after a reload; it is looked up again in the fresh data below.
  const [formState, setFormState] = usePageState('users.form', null,
    v => v === null || (v && typeof v === 'object' && typeof v.type === 'string'));
  const forget = useForget();
  const setForm = f => setFormState(f ? { type: f.type, user: f.user && typeof f.user === 'object' ? f.user.name : (f.user || ''), account: f.account || '' } : null);

  const refresh = useCallback(() => {
    apiGet('/slurm/admin/users')
      .then(res => { setData(res.data); setError(''); })
      .catch(err => setError(errorText(err)));
  }, [apiGet]);
  useEffect(() => { refresh(); }, [refresh]);

  const direct = useDirectAction(coreApi, refresh);

  const shown = useMemo(() => {
    if (!data) return [];
    const f = filter.trim().toLowerCase();
    return data.slurmUsers.filter(u => !f || u.name.toLowerCase().includes(f) || (u.label || '').toLowerCase().includes(f)
      || u.accounts.some(a => a.account.toLowerCase().includes(f))
      || (u.mff && (u.mff.email || '').toLowerCase().includes(f)));
  }, [data, filter]);

  // A saved form whose user (or account) no longer exists is dropped quietly.
  const form = useMemo(() => {
    if (!formState || !data) return null;
    if (formState.type === 'add') return { type: 'add', user: formState.user };
    const user = data.slurmUsers.find(u => u.name === formState.user);
    if (!user) return null;
    if (formState.type === 'limits') {
      return user.accounts.some(a => a.account === formState.account && !a.partition) ? { type: 'limits', user, account: formState.account } : null;
    }
    if (formState.type === 'default' || formState.type === 'pick') return { type: formState.type, user };
    return null;
  }, [formState, data]);

  const missingTable = useTable(coreApi, data ? data.mffWithoutSlurm || [] : [], {
    user: u => u.label,
    email: u => u.email,
    status: u => u.status
  }, 'users.mffWithoutSlurm');
  const userTable = useTable(coreApi, shown, {
    user: u => u.label || u.name,
    mff: u => (u.mff === undefined ? '' : u.mff ? u.mff.status || 'yes' : 'no MFF user'),
    defaultAccount: u => u.defaultAccount,
    accounts: u => u.accounts.map(a => a.account).join(', '),
    qos: u => [...new Set(u.accounts.flatMap(a => a.qos))].join(', '),
    adminLevel: u => u.adminLevel,
    state: u => (u.blocked ? 'blocked' : 'active')
  }, 'users.slurmUsers');

  if (error) return <p className={styles.errorBanner}>{error}</p>;
  if (!data) return <p className={styles.loading}>Loading...</p>;

  // A form closes on success (the banner shows the result) and stays open with
  // the error otherwise.
  function submitForm(url, body) {
    direct.run(url, body).then(ok => {
      if (!ok) return;
      if (form && form.type === 'add') addDraftKeys(form.user).forEach(forget);
      if (form && form.type === 'limits') limitsDraftKeys(`users.limits.${form.user.name}.${form.account}`).forEach(forget);
      setForm(null);
    });
  }
  const closeForm = () => { if (form && form.type === 'add') addDraftKeys(form.user).forEach(forget); setForm(null); direct.clearError(); };
  // an error from an earlier button press does not belong in the form
  const openForm = f => { direct.clearError(); setForm(f); };

  // Most common default account = the sensible pre-selection for a new user.
  const counts = {};
  data.slurmUsers.forEach(u => { if (u.defaultAccount) counts[u.defaultAccount] = (counts[u.defaultAccount] || 0) + 1; });
  const commonAccount = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0] || data.accounts[0] || '';

  const blockedCount = data.slurmUsers.filter(u => u.blocked).length;

  return (
    <div>
      {!form && direct.error && <p className={styles.errorBanner}>{direct.error}</p>}
      {direct.notice}
      {canWrite && form && form.type === 'add' && (
        <AddToAccountForm coreApi={coreApi} user={form.user} lockUser={!!form.user} accounts={data.accounts} defaultAccount={commonAccount}
          busy={direct.busy} error={direct.error} onCancel={closeForm}
          onSubmit={body => submitForm('/slurm/admin/users/add-to-account', body)} />
      )}
      {canWrite && form && form.type === 'default' && (
        <DefaultAccountForm coreApi={coreApi} user={form.user} busy={direct.busy} error={direct.error} onCancel={closeForm}
          onSubmit={body => submitForm('/slurm/admin/users/default-account', body)} />
      )}
      {canWrite && form && form.type === 'pick' && (
        <PickAccountForm user={form.user} onCancel={() => setForm(null)} onPick={account => setForm({ type: 'limits', user: form.user, account })} />
      )}
      {canWrite && form && form.type === 'limits' && (
        <LimitsForm
          coreApi={coreApi}
          help={{ tab: 'users', anchor: 'users-limits' }}
          title={`Limits and QOS of ${form.user.name} in ${form.account}`}
          draftKey={`users.limits.${form.user.name}.${form.account}`}
          keepOnSubmit
          initial={form.user.accounts.find(a => a.account === form.account && !a.partition)}
          qosOptions={data.qos}
          onCancel={closeForm}
          submitLabel="Save" busyLabel="Saving..." busy={direct.busy} error={direct.error}
          onSubmit={payload => submitForm('/slurm/admin/users/limits', { user: form.user.name, account: form.account, ...payload })}
        />
      )}

      <div className={styles.statsRow}>
        <div className={styles.statTile}><strong>{data.slurmUsers.length}</strong><br />Slurm users</div>
        <div className={styles.statTile}><strong>{data.mffAvailable ? data.mffWithoutSlurm.length : '?'}</strong><br />MFF users without Slurm</div>
        <div className={styles.statTile}><strong>{data.mffAvailable ? data.slurmWithoutMff.length : '?'}</strong><br />Slurm users without MFF</div>
        <div className={styles.statTile}><strong>{data.withoutAssociation.length}</strong><br />without any account</div>
        <div className={styles.statTile}><strong>{blockedCount}</strong><br />blocked</div>
      </div>

      {data.mffError && <p className={styles.warningBanner}>Could not read MFF users, so the cross-check is unavailable: {data.mffError}</p>}

      {data.mffAvailable && data.mffWithoutSlurm.length > 0 && (
        <div className={styles.section}>
          <div className={styles.tabHeader}><h4>MFF users with no Slurm user <HelpIcon coreApi={coreApi} page="users" anchor="users-add" label="Adding a person" /></h4></div>
          <p className={styles.metaText}>
            These people can log in to the app but cannot submit jobs: Slurm refuses them with
            "MFF user '...' is not a Slurm user". The MFF user name is used as the Slurm (Linux) user name.
          </p>
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead><tr>
                <Th coreApi={coreApi} table={missingTable} column="user">MFF user</Th>
                <Th coreApi={coreApi} table={missingTable} column="email">Email</Th>
                <Th coreApi={coreApi} table={missingTable} column="status">Status</Th>
                <th></th>
              </tr></thead>
              <tbody>
                {missingTable.rows.map(u => (
                  <tr key={u.id}>
                    <td>{u.label}</td><td>{u.email}</td><td>{u.status}</td>
                    <td>{canWrite && <button className={`${styles.btn} ${styles.btnGreen}`} onClick={() => openForm({ type: 'add', user: u.username })}>Add to Slurm</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className={styles.section}>
        <div className={styles.tabHeader}>
          <h4>Slurm users <HelpIcon coreApi={coreApi} page="users" label="Slurm users" /></h4>
          <div>
            <input className={styles.filterInput} placeholder="Filter by user, account or email" value={filter} onChange={e => setFilter(e.target.value)} />
            {canWrite && <button className={`${styles.btn} ${styles.btnBlue}`} onClick={() => openForm({ type: 'add', user: '' })}>Add user...</button>}
            <button className={`${styles.btn} ${styles.btnGray}`} onClick={refresh}>Refresh</button>
          </div>
        </div>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <Th coreApi={coreApi} table={userTable} column="user">User</Th>
                <Th coreApi={coreApi} table={userTable} column="mff" tip={{ tab: 'users', tipKey: 'mff', anchor: 'users-change' }}>MFF</Th>
                <Th coreApi={coreApi} table={userTable} column="defaultAccount" tip={{ tab: 'users', tipKey: 'default_account', anchor: 'users-change' }}>Default account</Th>
                <Th coreApi={coreApi} table={userTable} column="accounts" tip={{ tab: 'users', tipKey: 'limits', anchor: 'users-limits' }}>Accounts and limits</Th>
                <Th coreApi={coreApi} table={userTable} column="qos" tip={{ tab: 'users', tipKey: 'qos', anchor: 'users-limits' }}>QOS</Th>
                <Th coreApi={coreApi} table={userTable} column="adminLevel" tip={{ tab: 'users', tipKey: 'admin_level', anchor: 'users-change' }}>Admin level</Th>
                <Th coreApi={coreApi} table={userTable} column="state" tip={{ tab: 'users', tipKey: 'block', anchor: 'users-change' }}>State</Th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {userTable.rows.map(u => (
                <tr key={u.name}>
                  <td>{u.label || u.name}</td>
                  <td>
                    {u.mff === undefined ? '?' : u.mff
                      ? <span title={u.mff.email}>{u.mff.status || 'yes'}</span>
                      : <span className={`${styles.chip} ${styles.chipWarning}`}>no MFF user</span>}
                  </td>
                  <td>{u.defaultAccount}</td>
                  <td>
                    {u.accounts.length === 0 && <span className={`${styles.chip} ${styles.chipRed}`}>no association</span>}
                    {u.accounts.map(a => (
                      <div key={`${a.account}/${a.partition}`}>
                        <strong>{a.account}</strong>{a.partition ? ` [${a.partition}]` : ''}{a.isDefault ? ' (default)' : ''}
                        {limitSummary(a) && <span className={styles.mutedText}> - {limitSummary(a)}</span>}
                      </div>
                    ))}
                  </td>
                  <td>{[...new Set(u.accounts.flatMap(a => a.qos))].join(', ')}</td>
                  <td>{u.adminLevel}</td>
                  <td>{u.blocked ? <span className={`${styles.chip} ${styles.chipRed}`}>blocked</span> : <span className={`${styles.chip} ${styles.chipGreen}`}>active</span>}</td>
                  <td>
                    {canWrite && (<>
                      <button className={`${styles.btn} ${styles.btnBlue}`} onClick={() => openForm({ type: 'add', user: u.name })}>Add to account</button>
                      <button className={`${styles.btn} ${styles.btnBlue}`} disabled={u.accounts.length < 2} onClick={() => openForm({ type: 'default', user: u })}>Default</button>
                      <button className={`${styles.btn} ${styles.btnBlue}`} disabled={u.accounts.length === 0} onClick={() => openForm({ type: 'pick', user: u })}>Limits</button>
                      {u.blocked
                        ? <button className={`${styles.btn} ${styles.btnGreen}`} disabled={direct.busy} onClick={() => direct.run('/slurm/admin/users/unblock', { user: u.name })}>Unblock</button>
                        : <button className={`${styles.btn} ${styles.btnRed}`} disabled={u.accounts.length === 0 || direct.busy} onClick={() => direct.run('/slurm/admin/users/block', { user: u.name })}>Block</button>}
                    </>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.mffAvailable && data.slurmWithoutMff.length > 0 && (
          <p className={styles.metaText}>Slurm users with no MFF user: {data.slurmWithoutMff.join(', ')}</p>
        )}
      </div>
    </div>
  );
}

export default UsersTab;
