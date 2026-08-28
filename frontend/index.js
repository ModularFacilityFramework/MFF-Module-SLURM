// Module entry point. mff-core's auto-loader (App_frontend/src/core/moduleLoader.js)
// finds this file and calls register(coreApi) once at app startup - see
// docs/MFF-Core_module-core-api.md for the full coreApi contract. This file is the ONLY place
// this module's frontend talks to core.
//
// One component, SlurmPage, registered both ways - the Dashboard tab and
// the sidebar page show the exact same content (Monitor/Logs/Stats/
// Partitions tabs, nodes/partitions tables, restart/recover controls).
// There is no separate, reduced Dashboard-only view.
import SlurmPage from './components/SlurmPage';
import manifest from '../module.manifest.json';

export function register(coreApi) {
  coreApi.registerDashboardTab(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    component: () => <SlurmPage coreApi={coreApi} embedded />
  });

  coreApi.registerMenuPage(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    path: `/${manifest.id}`,
    component: () => <SlurmPage coreApi={coreApi} />
  });
}
