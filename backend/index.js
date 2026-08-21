// Module entry point. mff-core's auto-loader (App_backend/src/core/services/moduleLoader.js)
// requires this file and calls register(coreApi) once at startup - see docs/coreApi.md
// for the full coreApi contract. This file is the ONLY place this module talks to core.
const manifest = require('../module.manifest.json');
const modulePool = require('./config/database');
const buildRouter = require('./routes/slurmRoutes');
const { startPolling } = require('./services/slurmPoller');

module.exports = function register(coreApi) {
  const moduleApi = { ...coreApi, pool: modulePool };
  startPolling(modulePool);
  return {
    router: buildRouter(moduleApi),
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
