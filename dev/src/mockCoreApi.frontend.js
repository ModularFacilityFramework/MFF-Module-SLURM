// Stand-in for the real frontend coreApi (App_frontend/src/core/App.js in a
// real mff-core checkout), used ONLY by dev/App.dev.js so this module's
// frontend code can be run and viewed with zero mff-core checkout present on
// disk. Shape must match the real coreApi exactly - see docs/MFF-Core_module-core-api.md.
import axios from 'axios';

const DEV_PORT = process.env.REACT_APP_DEV_PORT || 4100;
const api = axios.create({ baseURL: `http://localhost:${DEV_PORT}/api` });

export const apiGet = (url, config) => api.get(url, config);
export const apiPost = (url, data, config) => api.post(url, data, config);
export const apiPut = (url, data, config) => api.put(url, data, config);
export const apiDelete = (url, config) => api.delete(url, config);

// Stub - the dev harness has no file storage. Returns the input unchanged so
// components at least render without crashing; not meaningful for testing
// actual file-serving behavior (needs a real mff-core checkout, see docs/MFF-Core_module-database-provisioning.md).
export function buildFileUrl(pathOrFilename) { return pathOrFilename || ''; }
export function buildPublicAssetUrl(pathOrFilename) { return pathOrFilename || ''; }

// Fixed dev persona, matching the real useAuth()'s userData shape
// (userData.user.*, userData.roles). Not a real hook internally (no
// useState/useContext) since there's nothing to change during a dev
// session - kept as a function named useX only to match the real coreApi's
// call-it-from-your-component-body contract.
const DEV_USER_DATA = {
  user: { id: 1, first_name: 'Dev', last_name: 'User', email: 'devuser@example.test' },
  roles: ['developer']
};
export function useAuth() {
  return {
    userData: DEV_USER_DATA,
    isAuthenticated: true,
    logout: async () => console.log('[dev] logout() called (no-op in harness)')
  };
}

// Vendored copy of core's real useRoles.js - it's a pure function with no
// React/context dependency (despite the "use" name, it's not actually a
// hook), so this is a straight, safe-to-duplicate copy rather than a
// simplified stand-in. Diff against mff-core's
// App_frontend/src/core/hooks/useRoles.js occasionally.
function normalizeRoles(userData) {
  if (!userData) return [];
  const raw = Array.isArray(userData.roles) ? userData.roles : [];
  return [...new Set(
    raw.map((r) => (typeof r === 'string' ? r : r && r.role)).filter(Boolean).map((r) => String(r).toLowerCase())
  )];
}
const MANAGE_USERS_ROLES = new Set(['developer', 'administrator', 'facility_manager', 'facility_staff']);
export function useRoles(userData) {
  const roles = normalizeRoles(userData);
  const roleSet = new Set(roles);
  const hasRole = (role) => roleSet.has(String(role || '').toLowerCase());
  return {
    roles,
    hasRole,
    hasAnyRole: (rs) => Array.isArray(rs) && rs.some(hasRole),
    hasAllRoles: (rs) => Array.isArray(rs) && rs.every(hasRole),
    canManageUsers: roles.some((r) => MANAGE_USERS_ROLES.has(r))
  };
}

// Minimal local re-implementation of moduleSlots.js's array-push pattern -
// App.dev.js reads these to render whatever this module registers, without
// importing mff-core's real moduleSlots.js.
const dashboardTabs = [];
const menuPages = [];
export function registerDashboardTab(moduleId, entry) { dashboardTabs.push({ moduleId, ...entry }); }
export function registerMenuPage(moduleId, entry) { menuPages.push({ moduleId, ...entry }); }
export function getDashboardTabs() { return dashboardTabs; }
export function getMenuPages() { return menuPages; }

// Fixture stand-ins for core's real setup_roles/setup_users-backed
// endpoints - matches dev/mockCoreApi.backend.js's fixtures, and the
// shapes documented in docs/MFF-Core_module-core-api.md.
const FIXTURE_ROLES = ['developer', 'administrator', 'facility_manager', 'facility_staff', 'user'];
const FIXTURE_USERS = [
  { id: 1, username: 'devuser', email: 'devuser@example.test', first_name: 'Dev', last_name: 'User', status: 'active', roles: ['developer'] },
  { id: 2, username: 'admin1', email: 'admin1@example.test', first_name: 'Admin', last_name: 'One', status: 'active', roles: ['administrator'] },
  { id: 3, username: 'staff1', email: 'staff1@example.test', first_name: 'Staff', last_name: 'One', status: 'active', roles: ['facility_staff'] }
];
export async function getAllRoles() {
  return FIXTURE_ROLES;
}
export async function getAllUsers({ page = 1, limit = 20, sortBy, sortDir, search } = {}) {
  let items = FIXTURE_USERS;
  if (search) {
    const q = search.toLowerCase();
    items = items.filter(u => u.username.includes(q) || u.email.includes(q));
  }
  return { success: true, items, total: items.length, page, pages: 1, limit };
}

const mockCoreApi = {
  api, apiGet, apiPost, apiPut, apiDelete,
  buildFileUrl, buildPublicAssetUrl,
  useAuth, useRoles,
  registerDashboardTab, registerMenuPage,
  getAllRoles, getAllUsers
};
export default mockCoreApi;
