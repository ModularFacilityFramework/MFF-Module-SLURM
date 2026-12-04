// Lets an admin-tier user (isAdmin, computed in SlurmPage.js) control
// which roles can see which of this module's other tabs. Follows
// MFF-Module-template's page-access pattern, styled with this module's own
// CSS Module (Slurm.module.css) rather than inline styles - both are
// permitted by docs/MFF-Core_module-ui-guide.md, and reusing the existing table/
// chip/button classes keeps this visually identical to the rest of the
// module for free.
import React, { useEffect, useState } from 'react';
import { usePageState } from './usePageState';
import { useTable, Th } from './sortableTable';
import styles from '../styles/Slurm.module.css';
import { dayFirstText } from './dates';
import { HelpIcon } from './help';

function PageAccessTab({ coreApi, isAdmin }) {
  const { apiGet, apiPut } = coreApi;
  const [pages, setPages] = useState([]);
  const [roles, setRoles] = useState([]);
  const [access, setAccess] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // Unsaved edits to the grid are kept (per user) until saved; entries for a
  // page or role that no longer exists are dropped when they are restored.
  const [draft, setDraft] = usePageState('pageaccess.draft', null, v => v === null || (typeof v === 'object' && !Array.isArray(v)));

  const columns = { page: p => p.label };
  roles.forEach(role => { columns[`role:${role}`] = { value: p => ((access[p.key] || []).includes(role) ? 1 : 0), type: 'number' }; });
  const table = useTable(coreApi, pages, columns, 'pageaccess.grid');

  useEffect(() => {
    apiGet('/slurm/page-access')
      .then(res => {
        setPages(res.data.pages);
        setRoles(res.data.roles);
        const known = new Set(res.data.pages.map(p => p.key));
        const roleSet = new Set(res.data.roles);
        if (draft && isAdmin) {
          const restored = { ...res.data.access };
          Object.keys(draft).filter(k => known.has(k) && Array.isArray(draft[k])).forEach(k => { restored[k] = draft[k].filter(r => roleSet.has(r)); });
          setAccess(restored);
        } else {
          setAccess(res.data.access);
        }
      })
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setLoading(false));
  }, [apiGet]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggleRole(pageKey, role) {
    if (!isAdmin) return;
    setSaved(false);
    const current = access[pageKey] || [];
    const next = current.includes(role) ? current.filter(r => r !== role) : [...current, role];
    const updated = { ...access, [pageKey]: next };
    setAccess(updated);
    setDraft(updated);
  }

  function handleSave() {
    setSaving(true);
    setError('');
    apiPut('/slurm/page-access', { access })
      .then(() => { setSaved(true); setDraft(null); })
      .catch(err => setError(dayFirstText(err.response?.data?.message || err.message)))
      .finally(() => setSaving(false));
  }

  if (loading) return <p className={styles.loading}>Loading...</p>;
  if (error) return <p className={styles.errorBanner}>{error}</p>;

  return (
    <div>
      <div className={styles.tabHeader}><h4>Page access <HelpIcon coreApi={coreApi} page="page-access" label="Page access" /></h4></div>
      {!isAdmin && (
        <p className={styles.warningBanner}>
          Read-only - only administrator/developer users can change page access.
        </p>
      )}
      <div className={styles.tableWrapper}>
        <table className={styles.table}>
          <thead>
            <tr>
              <Th coreApi={coreApi} table={table} column="page" tip={{ tab: 'page-access', tipKey: 'page', anchor: 'page-access-notes' }}>Page</Th>
              {roles.map(role => <Th key={role} coreApi={coreApi} table={table} column={`role:${role}`} label={role}>{role}</Th>)}
            </tr>
          </thead>
          <tbody>
            {table.rows.map(page => (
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
