// Module entry point. mff-core's auto-loader (App_backend/src/core/services/moduleLoader.js)
// requires this file and calls register(coreApi) once at startup - see docs/MFF-Core_module-core-api.md
// for the full coreApi contract. This file is the ONLY place this module talks to core.
const express = require('express');
const manifest = require('../module.manifest.json');
const { createPool } = require('./config/database');
const slurmConfig = require('./config/slurmConfig');
const buildSlurmRouter = require('./routes/slurmRoutes');
const buildSlurmApiRouter = require('./routes/slurmApiRoutes');
const buildSlurmAdminRouter = require('./routes/slurmAdminRoutes');
const { markInterrupted } = require('./services/slurmConfigApply');
const { startPolling } = require('./services/slurmPoller');
const { startScheduler: startAllocationScheduler } = require('./services/slurmAllocations');
const resourceProvider = require('./services/slurmResources');
const dailyReport = require('./services/slurmDailyReport');
const { jobStates } = require('./services/slurmJobStates');
const { startRecheck: startProjectRecheck } = require('./services/slurmProjectAccess');

module.exports = function register(coreApi) {
  // Exactly one coreApi.getModuleConfig() call for this whole module - DB
  // credentials and every SLURM_* setting come back in this same object,
  // prefix stripped, and get shared below rather than each config module
  // fetching it separately.
  const moduleConfig = coreApi.getModuleConfig() || {};
  slurmConfig.init(moduleConfig);
  const modulePool = createPool(moduleConfig);
  const moduleApi = { ...coreApi, pool: modulePool };
  startPolling(modulePool);
  // A config change left 'applying' by a crashed/stopped backend must not
  // look in-progress forever - flag it for a human instead.
  markInterrupted(modulePool);
  // Daily GPU allocation -> Slurm quota sync (off until switched on in
  // the Allocations tab).
  startAllocationScheduler(modulePool, moduleApi);
  // Members who left a project lose their folder access (core >= 0.1.355).
  startProjectRecheck(moduleApi, modulePool);
  // Core's Resources column and node draining (core >= 0.1.335).
  if (typeof coreApi.registerResourceProvider === 'function') {
    coreApi.registerResourceProvider(resourceProvider({ pool: modulePool, coreApi }));
  }
  // This module's part of core's daily report (core >= 0.1.379).
  if (typeof coreApi.registerDailyReport === 'function') {
    coreApi.registerDailyReport(span => dailyReport.build(span, { pool: modulePool }), { area: 'computing' });
  }
  // How other modules' report parts ask how their jobs stand: core hands it
  // to them while it makes the report.
  if (typeof coreApi.registerJobStates === 'function') coreApi.registerJobStates(jobStates);
  const router = express.Router();
  router.use(buildSlurmRouter(moduleApi));
  // Management: Slurm users/accounts, runtime partition/node
  // changes, persistent config editor (see backend/routes/slurmAdminRoutes.js).
  router.use(buildSlurmAdminRouter(moduleApi));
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
