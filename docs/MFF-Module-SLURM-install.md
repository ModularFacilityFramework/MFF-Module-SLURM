# Installing into a real mff-core checkout

This module has exactly one installed location, and it's a real `git clone`, not a copy or symlink from anywhere:

```
<mff-core checkout>/App_frontend/src/core/<id>/
```

mff-core's backend requires this module's `backend/` code straight from that same location (see mff-core's `App_backend/src/core/services/moduleLoader.js`) — there is no separate copy under `App_backend/`. One checkout, referenced from both sides. This works whether `<mff-core checkout>` is a dev sandbox or the real production checkout — it's the same operation either way.

## Install

```bash
git clone git@github.com:ModularFacilityFramework/<this-module's-repo>.git <mff-core checkout>/App_frontend/src/core/<id>
```

(In a real mff-core deployment this is normally done through mff-core's own Modules admin page — Preferences → 🧩 Modules → Install — which runs the same clone server-side and role-gates who can trigger it. Nothing in *this* repo needs to know that happened; from this repo's point of view, it's just been `git clone`d somewhere.)

## Update

```bash
git -C <mff-core checkout>/App_frontend/src/core/<id> pull
```

Same thing — mff-core's Modules page has an Update button that does this server-side, or run it directly.

## After installing or updating

Restart mff-core's backend to pick up backend changes (auto-discovered — no `index.js` edit needed). Rebuild mff-core's frontend (`npm run build` from mff-core's repo root) to pick up frontend changes — CRA has no dynamic loading, the component has to be in the compiled bundle.

## Why there's no install script in this repo

There used to be one (`scripts/install-into-core.js`) that copied/symlinked this repo's files into an mff-core checkout. That put the module's code in two places on disk and required this repo to know mff-core's internal directory layout — both wrong. A module's code should exist in exactly one place: wherever it's actually `git clone`d. Where that is, and how it gets there, is mff-core's decision to make (see mff-core's own `modulesManagementRoutes.js`) — not something this repo orchestrates.
