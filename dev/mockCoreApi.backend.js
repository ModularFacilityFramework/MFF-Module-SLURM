// Stand-in for the real backend coreApi (App_backend/src/core/services/moduleLoader.js
// in a real mff-core checkout), used ONLY by dev/server.js so this module's backend
// code can be run and hit with zero mff-core checkout present on disk. Shape must
// match the real coreApi exactly - see docs/MFF-Core_module-core-api.md.
//
// Anything that joins against real core data (e.g. a real setup_users row) can
// only be smoke-tested against hand-seeded fixture rows in the throwaway
// <id>_dev database this points at, never real integration behavior - see
// docs/MFF-Module-template_dev-setup.md. git clone this module into a real local mff-core
// checkout's App_frontend/src/core/<id>/ (see docs/MFF-Core_module-database-provisioning.md) when you need that.
require('dotenv').config({ path: require('path').join(__dirname, '.env.dev') });
const mariadb = require('mariadb');

// Always "logged in" as a fixed dev persona. Override roles per-request via a
// header for permission testing: curl -H "x-mock-roles: developer,administrator" ...
// x-mock-username similarly overrides the username - useful for exercising
// requireSlurmAccess's rejection path (backend/routes/slurmApiRoutes.js)
// against dev/mockSlurmCli/sacctmgr's fixed user list, e.g.
// curl -H "x-mock-username: nobody" ...
function authenticateToken(req, res, next) {
  const rolesHeader = req.headers['x-mock-roles'];
  req.user = {
    id: 1,
    username: req.headers['x-mock-username'] || 'devuser',
    roles: rolesHeader ? rolesHeader.split(',').map(r => r.trim()) : ['developer']
  };
  next();
}
const authenticateTokenFromHeaderOrQuery = authenticateToken;

// Vendored copy of core's real checkRole logic (pure function, no DB/JWT
// dependency) - intentionally duplicated, not "fixed once at the source",
// because this file only ever runs in the throwaway dev harness. The actual
// deployed module always uses core's real checkRole via coreApi, required
// fresh at install time - no drift risk in what ships, only in what this
// harness tests. Diff against mff-core's App_backend/src/core/middleware/auth.js
// occasionally if permission-related bugs show up only in production.
function checkRole(allowedRoles) {
  return (req, res, next) => {
    const roles = (req.user && req.user.roles) || [];
    const ok = roles.includes('developer') || roles.some(r => allowedRoles.includes(r));
    if (!ok) return res.status(403).json({ error: 'Insufficient permissions' });
    next();
  };
}

// Same pool options as core's real pool (config/database.js) - fidelity matters
// here, bigIntAsNumber/insertIdAsNumber changes what values look like in code.
const pool = mariadb.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'slurm_dev',
  connectionLimit: 5,
  bigIntAsNumber: true,
  insertIdAsNumber: true
});

// Fixture stand-ins for core's real setup_roles/setup_users-backed
// endpoints - no real core database to query here, so these are just
// plausible fixed data, matching the documented shapes in docs/MFF-Core_module-core-api.md.
const FIXTURE_ROLES = ['developer', 'administrator', 'facility_manager', 'facility_staff', 'user'];
const FIXTURE_USERS = [
  { id: 1, username: 'devuser', email: 'devuser@example.test', first_name: 'Dev', last_name: 'User', status: 'active', roles: ['developer'] },
  { id: 2, username: 'admin1', email: 'admin1@example.test', first_name: 'Admin', last_name: 'One', status: 'active', roles: ['administrator'] },
  { id: 3, username: 'staff1', email: 'staff1@example.test', first_name: 'Staff', last_name: 'One', status: 'active', roles: ['facility_staff'] }
];
async function listRoles() {
  return FIXTURE_ROLES;
}
async function listUsers() {
  return FIXTURE_USERS;
}

module.exports = {
  authenticateToken,
  authenticateTokenFromHeaderOrQuery,
  checkRole,
  pool,
  apiBasePath: '/api',
  listRoles,
  listUsers,
  config: {
    apiBasePath: '/api',
    appName: 'Module Dev Harness',
    bannerTitle: 'Module Dev Harness',
    superuserRole: 'developer',
    nodeEnv: 'development'
  }
};
