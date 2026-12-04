// Lets an admin-tier user control which roles can see which of this
// module's tabs (frontend/components/PageAccessTab.js). Follows
// MFF-Module-template's page-access pattern.
//
// Which roles exist is never this module's call - coreApi.listRoles() is
// the authoritative source (see docs/MFF-Core_module-core-api.md), so the grantable role
// list always comes straight from there, never hardcoded or guessed here.
const express = require('express');

// One entry per real tab SlurmPage.js registers.
const KNOWN_PAGES = [
  { key: 'monitor', label: 'Monitor' },
  { key: 'logs', label: 'Logs' },
  { key: 'stats', label: 'Stats' },
  { key: 'partitions', label: 'Partitions' }
];

module.exports = function buildRouter(coreApi) {
  const router = express.Router();
  const admin = coreApi.checkRole(['developer', 'administrator']);

  // GET /api/slurm/page-access - any authenticated user (the frontend
  // needs this to decide which tabs to even show)
  router.get('/page-access', coreApi.authenticateToken, async (req, res) => {
    const conn = await coreApi.pool.getConnection();
    try {
      const [accessRows, roles] = await Promise.all([
        conn.query('SELECT page_key, role FROM slurm_page_access'),
        coreApi.listRoles()
      ]);
      const access = {};
      for (const page of KNOWN_PAGES) access[page.key] = [];
      for (const row of accessRows) {
        if (!access[row.page_key]) access[row.page_key] = [];
        access[row.page_key].push(row.role);
      }
      res.json({ pages: KNOWN_PAGES, roles, access });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  // the page asks this before offering the Page Access tab (same guard as PUT)
  router.get('/page-access/can-save', coreApi.authenticateToken, admin, (req, res) => res.json({ canSave: true }));

  // PUT /api/slurm/page-access - admin-only, replaces the full grant set
  router.put('/page-access', coreApi.authenticateToken, admin, async (req, res) => {
    const { access } = req.body || {};
    if (!access || typeof access !== 'object') return res.status(400).json({ error: 'access object is required' });

    const conn = await coreApi.pool.getConnection();
    try {
      const validRoles = new Set(await coreApi.listRoles());
      await conn.beginTransaction();
      await conn.query('DELETE FROM slurm_page_access');
      for (const page of KNOWN_PAGES) {
        const requestedRoles = Array.isArray(access[page.key]) ? access[page.key] : [];
        for (const role of requestedRoles) {
          if (!validRoles.has(role)) continue;
          await conn.query('INSERT INTO slurm_page_access (page_key, role) VALUES (?, ?)', [page.key, role]);
        }
      }
      await conn.commit();
      res.json({ success: true });
    } catch (err) {
      await conn.rollback();
      res.status(500).json({ error: 'Failed to update page access', message: err.message });
    } finally {
      conn.release();
    }
  });

  return router;
};
