// Copies ../../frontend into src/module-frontend before starting/building the
// dev harness. A plain symlink doesn't work here: CRA's babel-loader only
// transforms files inside its appSrc (dev/src), so a symlinked-in JSX file
// resolving outside that directory fails to parse regardless of whether
// ModuleScopePlugin allows the import (a separate, narrower check that a
// same-level symlink does satisfy - this is specifically a babel-loader
// `include` scoping issue, not a module-resolution one).
//
// This is a one-shot copy, not a live sync - re-run `npm run dev:frontend`
// (or `npm run dev`) after editing files under ../../frontend/ to see the
// change reflected here. Good enough for manual/visual dev; real hot-reload
// happens once this module is actually `git clone`d into a real mff-core
// checkout's App_frontend/src/core/<id>/ (see docs/MFF-Core_module-database-provisioning.md) - a real
// checkout, not this harness's own throwaway copy.
const fs = require('fs');
const path = require('path');

const templateRoot = path.join(__dirname, '..', '..');
const srcDir = path.join(__dirname, '..', 'src');

const frontendDest = path.join(srcDir, 'module-frontend');
fs.rmSync(frontendDest, { recursive: true, force: true });
fs.cpSync(path.join(templateRoot, 'frontend'), frontendDest, { recursive: true });

// frontend/index.js does `import manifest from '../module.manifest.json'` -
// once copied to dev/src/module-frontend/index.js, "one level up" means
// dev/src/module.manifest.json, so the manifest has to land there too for
// that relative import to keep resolving correctly.
fs.copyFileSync(path.join(templateRoot, 'module.manifest.json'), path.join(srcDir, 'module.manifest.json'));

console.log(`[dev] Synced frontend/ -> dev/src/module-frontend (re-run this after editing frontend/ files)`);
