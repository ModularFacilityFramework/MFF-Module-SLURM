// The page must never offer what the server refuses: every administration route
// and the "may I?" route the page asks share one role list, and the page takes
// that answer instead of guessing from role names.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('administration routes and GET /admin/can use the one shared role list', () => {
  for (const f of ['backend/routes/slurmRoutes.js', 'backend/routes/slurmAdminRoutes.js']) {
    assert.match(read(f), /const admin = coreApi\.checkRole\(ADMIN_ROLES\);/, f);
    assert.strictEqual((read(f).match(/checkRole\(/g) || []).length, 1, `${f}: another role list`);
  }
  assert.match(read('backend/routes/slurmAdminRoutes.js'), /router\.get\('\/admin\/can', \.\.\.guard,/);
  assert.match(read('backend/routes/pageAccessRoutes.js'), /router\.get\('\/page-access\/can-save', coreApi\.authenticateToken, admin,/);
  assert.match(read('backend/routes/pageAccessRoutes.js'), /router\.put\('\/page-access', coreApi\.authenticateToken, admin,/);
});

test('the page asks the server what may be changed', () => {
  const page = read('frontend/components/SlurmPage.js');
  assert.match(page, /ask\('\/slurm\/admin\/can'\)/);
  assert.match(page, /ask\('\/slurm\/page-access\/can-save'\)/);
  assert.match(page, /const isAdmin = !!may && may\.admin;/);
});
