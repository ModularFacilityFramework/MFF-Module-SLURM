// Lets an admin-tier user (isAdmin, computed in SlurmPage.js) control
// which roles can see which of this module's other tabs. Follows
// MFF-Module-template's page-access pattern, styled with this module's own
// CSS Module (Slurm.module.css) rather than inline styles - both are
// permitted by docs/MFF-Module-SLURM-module-ui-guide.md, and reusing the existing table/
// chip/button classes keeps this visually identical to the rest of the
// module for free.
import React, { useEffect, useState } from 'react';
import styles from '../styles/Slurm.module.css';

function PageAccessTab({ coreApi, isAdmin }) {
  const { apiGet, apiPut } = coreApi;
  const [pages, setPages] = useState([]);
  const [roles, setRoles] = useState([]);
  const [access, setAccess] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    apiGet('/slurm/page-access')
      .then(res => {
        setPages(res.data.pages);
        setRoles(res.data.roles);
        setAccess(res.data.access);
      })
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setLoading(false));
  }, [apiGet]);

  function toggleRole(pageKey, role) {
    if (!isAdmin) return;
    setSaved(false);
    setAccess(prev => {
      const current = prev[pageKey] || [];
      const next = current.includes(role) ? current.filter(r => r !== role) : [...current, role];
      return { ...prev, [pageKey]: next };
    });
  }

  function handleSave() {
    setSaving(true);
    setError('');
    apiPut('/slurm/page-access', { access })
      .then(() => setSaved(true))
      .catch(err => setError(err.response?.data?.message || err.message))
      .finally(() => setSaving(false));
  }

  if (loading) return <p className={styles.loading}>Loading...</p>;
  if (error) return <p className={styles.errorBanner}>{error}</p>;

  return (
    <div>
      <div className={styles.tabHeader}><h4>Page access</h4></div>
      {!isAdmin && (
        <p className={styles.warningBanner}>
          Read-only - only administrator/developer users can change page access.
        </p>
      )}
      <div className={styles.tableWrapper}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Page</th>
              {roles.map(role => <th key={role}>{role}</th>)}
            </tr>
          </thead>
          <tbody>
            {pages.map(page => (
              <tr key={page.key}>
                <td>{page.label}</td>
                {roles.map(role => (
                  <td key={role}>
                    <input
                      type="checkbox"
                      checked={(access[page.key] || []).includes(role)}
                      disabled={!isAdmin}
                      onChange={() => toggleRole(page.key, role)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isAdmin && (
        <div className={styles.tabHeader}>
          <button className={`${styles.btn} ${styles.btnBlue} ${styles.btnStandalone}`} onClick={handleSave} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          {saved && <span className={`${styles.chip} ${styles.chipGreen}`}>Saved</span>}
        </div>
      )}
    </div>
  );
}

export default PageAccessTab;
