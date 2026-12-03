// Module entry point. mff-core's auto-loader (App_frontend/src/core/moduleLoader.js)
// finds this file and calls register(coreApi) once at app startup - see
// docs/MFF-Core_module-core-api.md for the full coreApi contract. This file is the ONLY place
// this module's frontend talks to core.
//
// One registration, one component: registerDashboardTab + sidebarEntry:
// true gives a left-sidebar button AND a Dashboard tab from a single call
// - clicking the sidebar button lands on Dashboard with this tab already
// selected. No separate registerMenuPage route/page - per
// docs/MFF-Core_module-ui-guide.md, that's only for content that can't
// live inside Dashboard's shared tab bar at all, which this isn't.
//
// `position` is just this module's own default - an admin can override it
// per deployment via MODULE_SLURM_DASHBOARD_POSITION in App_backend/.env
// with zero code change (see docs/MFF-Core_module-core-api.md), so this
// never needs its own configurable-position setting.
import SlurmPage from './components/SlurmPage';
import { PageStateProvider } from './components/usePageState';
import { setCoreDates } from './components/dates';
import manifest from '../module.manifest.json';

// Page state (selected tab, filters, open items, form drafts) is kept per
// user: the provider hands every page the logged-in user's id.
function SlurmRoot({ coreApi }) {
  const { userData } = coreApi.useAuth();
  return (
    <PageStateProvider userId={userData && userData.id} coreApi={coreApi}>
      <SlurmPage coreApi={coreApi} />
    </PageStateProvider>
  );
}

export function register(coreApi) {
  setCoreDates(coreApi.dates);
  coreApi.registerDashboardTab(manifest.id, {
    key: manifest.id,
    label: manifest.label,
    component: () => <SlurmRoot coreApi={coreApi} />,
    position: 20,
    // shown in core's left menu (core >= 0.1.275; an older core ignores it)
    icon: 'Sl',
    sidebarEntry: true
  });
}
