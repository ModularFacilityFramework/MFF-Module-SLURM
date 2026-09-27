// This module's own database - same single config mechanism as every
// other setting (see backend/config/slurmConfig.js's header comment):
// there is no separate "database config" path. Every module gets its own
// database automatically on Install (nothing to declare in
// module.manifest.json for this part) - DB_HOST/DB_USER/DB_PASSWORD/
// DB_NAME come back from the exact same coreApi.getModuleConfig() object
// as every other config key, prefix stripped. Never a locally-read .env
// file.
const mariadb = require('mariadb');

// Takes the already-fetched moduleConfig object (backend/index.js's
// register(coreApi) calls coreApi.getModuleConfig() exactly once for the
// whole module and shares the result with backend/config/slurmConfig.js's
// init() too - getModuleConfig() is never called a second time here).
function createPool(moduleConfig) {
  return mariadb.createPool({
    host: moduleConfig.DB_HOST || '127.0.0.1',
    user: moduleConfig.DB_USER,
    password: moduleConfig.DB_PASSWORD,
    database: moduleConfig.DB_NAME,
    connectionLimit: Number(moduleConfig.DB_CONNECTION_LIMIT) || 5,
    bigIntAsNumber: true,
    insertIdAsNumber: true
  });
}

module.exports = { createPool };
