// Second tab (SlurmPage.js) - one-click download of the controller's
// slurmctld.log tail. Admin-only, same as every other operationally
// -sensitive action in this module. No refresh button here - there's no
// live stat to refresh, just an on-demand download.
import React, { useState } from 'react';
import styles from '../../styles/Slurm.module.css';
import { dayFirstText, fileStamp } from '../dates';
import { HelpIcon } from '../help';

async function extractErrorMessage(err) {
  if (err.response?.data instanceof Blob) {
    try {
      const parsed = JSON.parse(await err.response.data.text());
      return parsed.message || parsed.error || err.message;
    } catch {
      return err.message;
    }
  }
  return err.response?.data?.message || err.message;
}

function LogsTab({ coreApi, isAdmin }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!isAdmin) {
    return (
      <div>
        <div className={styles.tabHeader}><h4>Logs <HelpIcon coreApi={coreApi} page="logs" label="Logs" /></h4></div>
        <p className={styles.empty}>Administrator access required to download Slurm logs.</p>
      </div>
    );
  }

  async function download() {
    setBusy(true);
    setError('');
    try {
      const res = await coreApi.apiGet('/slurm/logs/controller', { responseType: 'blob' });
      const text = dayFirstText(await res.data.text());
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `slurmctld-${fileStamp()}.log`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(dayFirstText(await extractErrorMessage(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className={styles.tabHeader}><h4>Logs <HelpIcon coreApi={coreApi} page="logs" label="Logs" /></h4></div>
      <p className={styles.metaText}>Downloads the most recent lines of the Slurm controller's log
        (<code>slurmctld.log</code>) over SSH.</p>
      <button className={`${styles.btn} ${styles.btnTeal} ${styles.btnStandalone}`} onClick={download} disabled={busy}>
        {busy ? 'Downloading…' : 'Download controller log'}
      </button>
      {error && <p className={styles.errorBanner}>{error}</p>}
    </div>
  );
}

export default LogsTab;
