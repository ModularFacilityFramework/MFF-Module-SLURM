# coreApi

`coreApi` is the entire surface area this module has onto MFF-core. A module's `backend/index.js` and `frontend/index.js` each export a `register(coreApi)` function — mff-core's auto-loader calls it once at startup and hands in the object described below. A module never imports anything from an mff-core checkout directly (blocked outright by this repo's `.eslintrc.json`); if something you need isn't here, that's a gap to raise, not a reason to reach into a sibling checkout's files.

## Backend `coreApi`

Passed to `register(coreApi)` in `backend/index.js`.

```js
{
  authenticateToken,                  // Express middleware - requires a valid Bearer token, sets req.user = {id, username, roles}
  authenticateTokenFromHeaderOrQuery, // same, also accepts ?token= (only for <img>/<a> style requests that can't send a header)
  checkRole,                          // checkRole(['administrator', ...]) -> Express middleware, run AFTER authenticateToken
  pool,                               // the real mariadb pool - same object core's own routes use (bigIntAsNumber/insertIdAsNumber already set)
  apiBasePath,                        // e.g. '/api' - convenience, matches config.apiBasePath below
  listRoles,                          // () => Promise<string[]> - every role name, from setup_roles. The authoritative source for "what roles exist" - never hardcode/guess a roles list, call this.
  listUsers,                          // () => Promise<Array<{id, username, email, first_name, last_name, status, roles: string[]}>> - full list, no pagination
  config: {
    apiBasePath,
    appName,
    bannerTitle,
    superuserRole,                    // the role name that bypasses checkRole (see checkRole below) - empty string if disabled
    nodeEnv
  }
}
```

Current user on any given request: `req.user = {id, username, roles}`, already set by `authenticateToken` - no separate lookup needed.

Deliberately **not** included: `jwtAccessSecret`, `jwtRefreshSecret`, or any other secret. A module authenticates users only via `authenticateToken`/`checkRole` — it never has a legitimate reason to verify or issue a token itself, so those never get handed out.

`register()` must return:

```js
{ router, moduleId, label, version }
```

`moduleId` must exactly match `module.manifest.json`'s `id` — the loader throws if it doesn't. `router` is a plain Express router; it gets mounted at `${apiBasePath}${manifest.mountPath}`.

### Database: `coreApi.pool` vs this module's own pool

`coreApi.pool` (above) still passes through unchanged, for any genuine cross-cutting need a module might have. But by default, a module's own routes should use its **own dedicated pool** instead: mff-core provisions a dedicated MariaDB database + user for every installed module at Install/Update time (see mff-core's `docs/module-database-provisioning.md`), writing `MODULE_DB_HOST`/`MODULE_DB_USER`/`MODULE_DB_PASSWORD`/`MODULE_DB_NAME` to a `.env` at this module's install root. `backend/config/database.js` reads that file (via `dotenv.parse`, never `dotenv.config` — see the comment in that file for why) and builds a pool from it.

`backend/index.js` shadows `coreApi.pool` with that dedicated pool before handing off to route files, so route files never need to know the difference:

```js
const manifest = require('../module.manifest.json');
const modulePool = require('./config/database');
const buildRouter = require('./routes/exampleRoutes');

module.exports = function register(coreApi) {
  const moduleApi = { ...coreApi, pool: modulePool };
  return {
    router: buildRouter(moduleApi),
    moduleId: manifest.id,
    label: manifest.label,
    version: manifest.version
  };
};
```

## Frontend `coreApi`

Passed to `register(coreApi)` in `frontend/index.js`.

```js
{
  api, apiGet, apiPost, apiPut, apiDelete,  // the shared axios instance + verb helpers (auth header, token refresh already wired in)
  buildFileUrl, buildPublicAssetUrl,        // URL builders for private/public uploaded files
  useAuth,                                  // hook - call as coreApi.useAuth() from within your OWN component, not here
  useRoles,                                 // hook - call as coreApi.useRoles(userData) from within your OWN component
  registerDashboardTab,                     // (moduleId, {key, label, component}) - embeds as a Dashboard tab
  registerMenuPage,                         // (moduleId, {key, label, path, component}) - own standalone page + sidebar entry
  getAllRoles,                              // () => Promise<string[]> - every role name that exists. The authoritative source for "what roles exist" - never hardcode/guess a roles list, call this.
  getAllUsers                               // (params) => Promise<{success, items, total, page, pages, limit}> - thin pass-through to GET /users, admin-only (same permission gate as core's own admin UI - a non-admin caller gets the same 403). params: page, limit, sortBy, sortDir, search
}
```

Current user: `coreApi.useAuth().userData`, called inside your own component (it's a hook, already in this bundle) - no separate `getCurrentUser()`.

**`useAuth`/`useRoles` are hooks, not pre-resolved values.** They can't be called inside `register()` itself (no component context exists yet at that point) — a component receiving `coreApi` as a prop calls `coreApi.useAuth()` / `coreApi.useRoles(userData)` itself, during its own render, same as calling any other hook. See `frontend/components/ExampleTab.js` for the pattern.

**`registerDashboardTab` and `registerMenuPage` are independent calls — a module may use either or both, not exclusive:**
- `registerDashboardTab` — embeds as an extra tab inside the existing Dashboard tab bar. Good for something small/contextual.
- `registerMenuPage` — gets its own standalone page, reached via a button in the left-hand sidebar and its own route. Good for a module with enough of its own UI to deserve a full page.

Both can point at the same component, or different ones, depending on whether the module wants one piece of UI reachable two ways or two distinct pieces of UI. `coreApi` currently has no way to specify placement/order within the Dashboard tab bar (e.g. "after the File Upload tab") — `registerDashboardTab`'s options are just `{key, label, component}`. Requesting a specific position is a coreApi/core-level feature, not something a module can do from its own `register()`.

## The one hard constraint neither side of coreApi can remove

MFF-core's frontend is an unmodified Create React App build (no module federation, no dynamic `import()`). Whatever component you register **must be physically present under `App_frontend/src`** when `npm run build` runs to end up in the compiled bundle at all — there's no way to load a module's UI at runtime that wasn't bundled in at build time. That's exactly why this module's one and only installed location is `App_frontend/src/core/<id>/` — a real `git clone` there, not a symlink from elsewhere (see `docs/MFF-Module-SLURM-install.md`) — and exactly why frontend "isolation" during development means *your own harness*, not an ambient shared build with core.
