// Module entry point. mff-core's auto-loader (App_backend/src/core/services/moduleLoader.js)
// requires this file and calls register(coreApi) once at startup - see docs/MFF-Core_module-core-api.md
// for the full coreApi contract. This file is the ONLY place this module talks to core.
const express = require('express');
const manifest = require('../module.manifest.json');
const modulePool = require('./config/database');
const slurmConfig = require('./config/slurmConfig');
const buildSlurmRouter = require('./routes/slurmRoutes');
const buildPageAccessRouter = require('./routes/pageAccessRoutes');
const buildSlurmApiRouter = require('./routes/slurmApiRoutes');
const { startPolling } = require('./services/slurmPoller');

module.exports = function register(coreApi) {
  // Must run before anything below reads a single backend/config/
  // slurmConfig.js value (startPolling's timer, and every route) - see
  // that file for why this module.manifest.json "config"-provisioned
  // values, not a locally-read .env file, are the source of truth here.
  slurmConfig.init(coreApi);
  const moduleApi = { ...coreApi, pool: modulePool };
  startPolling(modulePool);
  const router = express.Router();
  router.use(buildSlurmRouter(moduleApi));
  router.use(buildPageAccessRouter(moduleApi));
  // External, other-module-facing surface (see backend/routes/slurmApiRoutes.js)
  // - own path prefix so it's obviously distinct from this module's own UI routes.
  router.use('/external', buildSlurmApiRouter(moduleApi));
  return {
    router,
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
