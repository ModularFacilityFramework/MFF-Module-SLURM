// One access mechanism: core's page access. Every route behind a page of this
// module asks core (also for a call made through another module), every tab is
// a page declared in the manifest, and nothing here decides it by role.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const manifest = require('../module.manifest.json');
const { setupStubs, corePages } = require('./support');

const KEYS = manifest.pages.map(p => p.key);
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const emptyPool = { async getConnection() { return { release() {}, async query() { return []; } }; } };

// one reading route per page that has one without side effects
const ROUTES = {
  monitor: ['/nodes', '/partitions', '/stats', '/stats/history?hours=24'],
  partitions: ['/nodes', '/partitions', '/stats', '/stats/history?hours=24'],
  stats: ['/stats/usage?granularity=day'],
  runtime: ['/nodes/n1/recover/none'],
  audit: ['/admin/audit'],
  job_profiles: ['/gpu-models', '/resource-profiles']
};
const EVERY = [...new Set(Object.values(ROUTES).flat())];

let stubs; let server; let base; let current; let delegatedFrom;

function send(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out }));
    });
    req.on('error', reject);
    req.end();
  });
}
const get = p => send('GET', p);

// every route of the module's own pages that can change something
const CHANGING = ['backend/routes/slurmRoutes.js', 'backend/routes/slurmAdminRoutes.js']
  .flatMap(f => [...read(f).matchAll(/router\.(post|put|delete)\('([^']+)'/g)])
  .map(m => [m[1].toUpperCase(), m[2].replace(/:\w+/g, 'x')])
  .filter(([, p]) => p !== '/config/preview');

async function start(extra = {}) {
  const coreApi = {
    pool: emptyPool,
    ...corePages,
    authenticateToken: (req, res, next) => {
      if (!current) return res.status(401).json({ error: 'unauthorized' });
      req.user = current;
      if (delegatedFrom) req.delegatedFrom = delegatedFrom;
      next();
    },
    ...extra
  };
  const app = express();
  app.use(express.json());
  app.use('/', require('../backend/routes/slurmRoutes')(coreApi));
  app.use('/', require('../backend/routes/slurmAdminRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
}

// which of the sample routes let the current user past the gate
async function open() {
  const answers = await Promise.all(EVERY.map(async r => [r, await get(r)]));
  return answers.filter(([, a]) => ![401, 403, 503].includes(a.status)).map(([r]) => r).sort();
}

test.beforeEach(() => {
  stubs = setupStubs();
  const squeue = path.join(stubs.dir, 'squeue');
  fs.writeFileSync(squeue, '#!/bin/sh\necho \'{"jobs":[]}\'\n', { mode: 0o755 });
  Object.assign(config, { scontrolBin: stubs.scontrol, squeueBin: squeue });
  current = null; delegatedFrom = null;
});
test.afterEach(async () => {
  if (server) await new Promise(r => server.close(r));
  server = null;
  stubs.cleanup();
});

test('a page grant opens that page\'s routes and no others, whatever the role', async () => {
  await start();
  for (const from of [null, 'ai']) {
    delegatedFrom = from;
    for (const [key, routes] of Object.entries(ROUTES)) {
      current = { id: 5, username: 'u', roles: ['facility_staff'], pages: [key] };
      assert.deepStrictEqual(await open(), [...routes].sort(), `${key} via ${from}`);
    }
  }
});

test('without a grant nothing opens, also through another module or in the background; no server data leaks', async () => {
  await start();
  for (const [from, extra] of [[null, {}], ['ai', {}], ['ai', { backgroundBy: 'ai' }], [null, { backgroundBy: 'ai' }]]) {
    delegatedFrom = from;
    current = { id: 2, username: 'nogrant', roles: ['facility_manager'], ...extra };
    assert.deepStrictEqual(await open(), [], `${from} ${JSON.stringify(extra)}`);
  }
  delegatedFrom = 'abcfold';
  const res = await get('/nodes');
  assert.strictEqual(JSON.parse(res.text).reason, 'no_page_access');
  assert.ok(!/n1|n2|n3/.test(res.text), res.text);
});

test('a page grant without access to the module is not enough through another module', async () => {
  await start({ getModulesForUser: async () => [{ id: 'abcfold' }] });
  delegatedFrom = 'abcfold';
  current = { id: 3, username: 'u', roles: [], pages: KEYS };
  assert.deepStrictEqual(await open(), []);
});

test('administrators and developers have every page; no login is 401', async () => {
  await start();
  for (const from of [null, 'ai']) {
    delegatedFrom = from;
    for (const role of ['administrator', 'developer']) {
      current = { id: 1, username: role, roles: [role] };
      assert.deepStrictEqual(await open(), [...EVERY].sort(), `${role} via ${from}`);
    }
  }
  current = null;
  assert.strictEqual((await get('/nodes')).status, 401);
});

test('a failing access check refuses (503) rather than letting through', async t => {
  t.mock.method(console, 'error', () => {});
  await start({ hasPage: async () => { throw new Error('db down'); } });
  delegatedFrom = 'ai';
  current = { id: 1, username: 'u', roles: ['administrator'] };
  assert.strictEqual((await get('/nodes')).status, 503);
});

test('someone who may only look cannot change anything, also through another module or in the background', async () => {
  await start();
  assert.ok(CHANGING.length >= 20, `found ${CHANGING.length}`);
  for (const [from, extra] of [[null, {}], ['ai', {}], [null, { backgroundBy: 'ai' }]]) {
    delegatedFrom = from;
    current = { id: 4, username: 'looker', roles: [], readPages: KEYS, ...extra };
    assert.deepStrictEqual(await open(), [...EVERY].sort(), `reads via ${from}`);
    for (const [method, p] of CHANGING) {
      assert.strictEqual((await send(method, p)).status, 403, `${method} ${p} via ${from}`);
    }
    assert.notStrictEqual((await send('POST', '/config/preview')).status, 403, `preview via ${from}`);
  }
});

test('write on the page lets a change through another module', async () => {
  await start();
  delegatedFrom = 'ai';
  current = { id: 5, username: 'u', roles: [], pages: ['users'] };
  // an empty request is turned down for its content, not for who sent it
  assert.ok(![401, 403, 503].includes((await send('POST', '/admin/users/block')).status));
  assert.strictEqual((await send('POST', '/admin/accounts')).status, 403);
});

test('the manifest tells read from write: administration pages, and the one POST that only looks', () => {
  assert.strictEqual(manifest.accessLevels, true);
  assert.deepStrictEqual(manifest.pages.filter(p => p.admin).map(p => p.key),
    ['logs', 'users', 'accounts', 'allocations', 'runtime', 'config', 'audit', 'job_profiles']);
  assert.deepStrictEqual(manifest.readRoutes, [{ method: 'POST', path: '/config/preview' }]);
  assert.ok(read('backend/routes/slurmAdminRoutes.js').includes("router.post('/config/preview'"));
  // every tab with something to change is told whether the user may
  const page = read('frontend/components/SlurmPage.js');
  for (const [tag, key] of [['UsersTab', 'users'], ['AccountsTab', 'accounts'], ['AllocationsTab', 'allocations'],
    ['RuntimeTab', 'runtime'], ['ConfigTab', 'config'], ['JobProfilesTab', 'job_profiles']]) {
    assert.ok(page.includes(`<${tag} coreApi={coreApi} canWrite={mayWrite('${key}')} />`), tag);
  }
});

test('every route behind the module\'s pages names a declared page, and every page is used', () => {
  const used = new Set();
  for (const f of ['backend/routes/slurmRoutes.js', 'backend/routes/slurmAdminRoutes.js']) {
    const source = read(f);
    assert.ok(!/checkRole|\.roles\.|ROLES/.test(source.replace('roles: u.roles || []', '')), `${f}: a role gate`);
    const routes = source.match(/router\.(get|post|put|delete)\('[^']+'[^\n]*/g);
    for (const line of routes) {
      const gate = line.match(/(?:page|guard)\(([^)]*)\)/);
      assert.ok(gate, `${f}: not gated: ${line}`);
      for (const key of gate[1].match(/\w+/g)) {
        assert.ok(KEYS.includes(key), `${f}: undeclared page ${key}`);
        used.add(key);
      }
    }
  }
  assert.deepStrictEqual([...used].sort(), [...KEYS].sort());
});

test('the page shows exactly the tabs core grants: one per declared page', () => {
  const page = read('frontend/components/SlurmPage.js');
  const tabs = [...page.matchAll(/\{ key: '([\w-]+)', label: '[^']+'(?:, page: '(\w+)')? \}/g)].map(m => m[2] || m[1]);
  assert.deepStrictEqual(tabs, KEYS);
  assert.match(page, /useModuleAccess\(manifest\.id\)/);
  assert.ok(!/useRoles|hasRole|page-access/.test(page));
  assert.ok(!read('backend/db/schema.sql').includes('page_access'));
});
