// Standalone Express app for local development - no mff-core checkout needed.
// Requires this module's real backend/index.js against the mock coreApi above,
// so the module's actual production code (never a copy of it) is what's under
// test. Run: npm run dev:backend (or npm run dev to run both sides together).
const express = require('express');
const mockCoreApi = require('./mockCoreApi.backend');
const register = require('../backend/index');
const manifest = require('../module.manifest.json');

const app = express();
app.use(express.json());

// The frontend harness (CRA, normally :3000 but reflects the actual origin
// below since another module's dev harness may already be sitting on 3000)
// calls this backend harness (:4100) straight from the browser, so it needs
// CORS - real mff-core serves both from the same origin, so this only ever
// matters here, never in production. Reflecting any localhost origin (never
// anything else) keeps this working regardless of which port CRA lands on.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && /^http:\/\/localhost:\d+$/.test(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  }
  res.header('Access-Control-Allow-Headers', 'Content-Type, x-mock-roles, x-mock-username, x-mock-workspace-inactive');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const { router } = register(mockCoreApi);
app.use(`${mockCoreApi.apiBasePath}${manifest.mountPath}`, router);

app.get('/health', (req, res) => res.json({ status: 'ok', module: manifest.id }));

const PORT = process.env.DEV_PORT || 4100;
app.listen(PORT, () => {
  console.log(`[dev] '${manifest.id}' backend harness listening on http://localhost:${PORT}${mockCoreApi.apiBasePath}${manifest.mountPath}`);
  console.log(`[dev] Logged in as devuser (roles: developer). Override with: curl -H "x-mock-roles: administrator" ...`);
});
