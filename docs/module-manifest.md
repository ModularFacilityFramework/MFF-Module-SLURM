# module.manifest.json

The single source of truth for this module's identity. Both of mff-core's auto-loaders (backend and frontend) detect a module purely by this file's presence — a `src/core/<x>/` folder with no `module.manifest.json` is never touched, no name blocklist involved.

```json
{
  "id": "example",
  "label": "Example Module",
  "version": "0.1.0",
  "tablePrefix": "example_",
  "mountPath": "/example",
  "backendEntry": "backend/index.js",
  "frontendEntry": "frontend/index.js"
}
```

| Field | Meaning |
|---|---|
| `id` | Unique, stable identifier. Used as the key in `/api/modules`, the `App_frontend/src/core/<id>/` folder name after install, and must exactly match what `register()` returns on both sides. Renaming this later means re-cloning under the new name (the old folder won't be cleaned up automatically) and updating `tablePrefix`/`mountPath` consistently. |
| `label` | Human-readable name, shown in the sidebar, the Dashboard tab bar, and the Modules status list in Preferences. |
| `version` | Free-form base string (e.g. `"0.1.0"`). mff-core combines its first two segments with this module's own commit count at load time (mirroring mff-core's own `v0.1.<commitCount>` scheme) to produce what's actually shown in the Modules list — not enforced/compared anywhere itself, bump it however you like. |
| `tablePrefix` | Every table this module creates in `backend/db/schema.sql` must start with this prefix, no exceptions (avoids collisions with `core_`/`setup_` and every other module's own prefix). |
| `mountPath` | Where this module's backend router gets mounted, appended to core's own `apiBasePath` (e.g. `/api` + `/example` = `/api/example`). |
| `backendEntry` | Path to the backend entry file, relative to this module's installed folder root. |
| `frontendEntry` | Path to the frontend entry file, relative to this module's installed folder root. |

## Renaming this template into a real module

1. Pick a real `id` (short, lowercase, matches your `tablePrefix` minus the trailing underscore) and update all five fields above.
2. Rename every `example_*` table in `backend/db/schema.sql` to `<id>_*`.
3. Update `dev/.env.dev.example`'s `DB_NAME` default to `<id>_dev`.
4. `package.json`'s `name` field, for tidiness (not load-bearing anywhere).
