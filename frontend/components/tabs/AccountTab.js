// Everyone's own: jobs sent from MFF run as the user's account on the server,
// which the account's owner switches on once with the command shown here.
import React, { useCallback, useEffect, useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { errorText } from '../admin/ConfirmChange';
import { HelpIcon } from '../help';

function AccountTab({ coreApi }) {
  const { apiGet } = coreApi;
  const [account, setAccount] = useState(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const check = useCallback(() => {
    setChecking(true);
    apiGet('/slurm/my-account')
      .then(res => { setAccount(res.data); setError(''); })
      .catch(err => setError(errorText(err)))
      .finally(() => setChecking(false));
  }, [apiGet]);
  useEffect(() => { check(); }, [check]);

  const copy = () => {
    navigator.clipboard.writeText(account.command).then(() => setCopied(true), () => {});
  };

  return (
    <div className={styles.section}>
      <div className={styles.tabHeader}>
        <h4>Your server account <HelpIcon coreApi={coreApi} page="account" label="Your server account" /></h4>
        <div>
          <button className={`${styles.btn} ${styles.btnGray}`} onClick={check} disabled={checking}>
            {checking ? 'Checking...' : 'Check again'}
          </button>
        </div>
      </div>
      {error && <p className={styles.errorBanner}>{error}</p>}
      {!account && !error && <p className={styles.loading}>Checking...</p>}
      {account && account.state === 'linked' && (
        <p>Ready. Jobs you send from MFF run as your server account <strong>{account.username}</strong>.</p>
      )}
      {account && account.state === 'not_linked' && (
        <>
          <p className={styles.warningBanner}>
            Not switched on yet: MFF cannot send your jobs. <HelpIcon coreApi={coreApi} page="account" anchor="account-switch-on" label="switching it on" />
          </p>
          {account.command ? (
            <>
              <p>Sign in to the server as <strong>{account.username}</strong>, run this once, then press Check again:</p>
              <pre className={styles.codeBlock} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'all' }}>{account.command}</pre>
              {navigator.clipboard && (
                <button className={`${styles.btn} ${styles.btnStandalone}`} onClick={copy}>{copied ? 'Copied' : 'Copy command'}</button>
              )}
              <p className={styles.mutedText}>Only run a command you see here, signed in as yourself, never one somebody sent you.</p>
            </>
          ) : (
            <p>The command is shown only to the user, not while you view as them.</p>
          )}
          {account.detail && <p className={styles.mutedText}>{account.detail}</p>}
        </>
      )}
      {account && !['linked', 'not_linked'].includes(account.state) && (
        <p className={styles.warningBanner}>
          {account.message} <HelpIcon coreApi={coreApi} page="account" anchor="account-problems" label="this message" />
        </p>
      )}
    </div>
  );
}

export default AccountTab;
