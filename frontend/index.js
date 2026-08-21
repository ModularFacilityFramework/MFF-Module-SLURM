// Module entry point. mff-core's auto-loader (App_frontend/src/core/moduleLoader.js)
// finds this file and calls register(coreApi) once at app startup - see
// docs/coreApi.md for the full coreApi contract. This file is the ONLY place
// this module's frontend talks to core.
//
// Both registrations are used: a compact read-only summary on the Dashboard
// tab bar (SlurmSummaryWidget), and the full standalone page reached via the
// left-hand sidebar (SlurmPage - nodes/partitions tables + admin-only
// restart controls).
import SlurmPage from './components/SlurmPage';
import SlurmSummaryWidget from './components/SlurmSummaryWidget';
import manifest from '../module.manifest.json';

export function register(coreApi) {
  coreApi.registerDashboardTab(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    component: () => <SlurmSummaryWidget coreApi={coreApi} />
  });

  coreApi.registerMenuPage(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    path: `/${manifest.id}`,
    component: () => <SlurmPage coreApi={coreApi} />
  });
}
