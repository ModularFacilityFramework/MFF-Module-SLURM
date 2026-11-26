// The module's own node/partition/stats routes: only staff/developers or
// users holding the slurm module grant, also on calls made through another
// module (core's own gate lets those through).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const { setupStubs } = require('./support');

const ROUTES = ['/nodes', '/partitions', '/stats', '/stats/history?hours=24', '/stats/usage?granularity=day'];
const emptyPool = { async getConnection() { return { release() {}, async query() { return []; } }; } };

let stubs; let server; let base; let current; let delegatedFrom; let grants; let grantCalls;

function get(p) {
  return new Promise((resolve, reject) => {
    http.get(base + p, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out }));
    }).on('error', reject);
  });
}

async function start(extra = {}) {
  const coreApi = {
    pool: emptyPool,
    authenticateToken: (req, res, next) => {
      if (!current) return res.status(401).json({ error: 'unauthorized' });
      req.user = current;
      if (delegatedFrom) req.delegatedFrom = delegatedFrom;
      next();
    },
    checkRole: () => (req, res, next) => next(),
    getModulesForUser: async user => {
      grantCalls.push(user.id);
      return grants.includes(user.id) ? [{ id: 'abcfold' }, { id: 'slurm' }] : [{ id: 'abcfold' }, { id: 'ai' }];
    },
    ...extra
  };
  const app = express();
  app.use('/', require('../backend/routes/slurmRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
}

test.beforeEach(() => {
  stubs = setupStubs();
  const squeue = path.join(stubs.dir, 'squeue');
  fs.writeFileSync(squeue, '#!/bin/sh\necho \'{"jobs":[]}\'\n', { mode: 0o755 });
  Object.assign(config, { scontrolBin: stubs.scontrol, squeueBin: squeue });
  current = null; delegatedFrom = null; grants = [1]; grantCalls = [];
});
test.afterEach(async () => { await new Promise(r => server.close(r)); stubs.cleanup(); });

const statuses = async () => Promise.all(ROUTES.map(async r => (await get(r)).status));
const all = code => ROUTES.map(() => code);

test('a user with the slurm grant keeps the module pages: direct calls work', async () => {
  await start();
  current = { id: 1, username: 'granted', roles: ['facility_user'] };
  assert.deepStrictEqual(await statuses(), all(200));
});

test('every staff and developer role works without asking for a grant, also through another module', async () => {
  await start();
  for (const role of ['developer', 'administrator', 'facility_manager', 'facility_staff']) {
    current = { id: 50, username: role, roles: [role] };
    delegatedFrom = 'ai';
    assert.deepStrictEqual(await statuses(), all(200), role);
  }
  assert.deepStrictEqual(grantCalls, []);
});

test('no grant and no staff role: refused on all five, direct, delegated and background, with no server data', async () => {
  await start();
  const cases = [
    ['direct', null, {}],
    ['delegated', 'ai', {}],
    ['background', 'ai', { backgroundBy: 'ai' }],
    ['delegated by abcfold', 'abcfold', {}]
  ];
  for (const [name, from, extra] of cases) {
    current = { id: 2, username: 'nogrant', roles: ['facility_user'], ...extra };
    delegatedFrom = from;
    for (const route of ROUTES) {
      const res = await get(route);
      assert.strictEqual(res.status, 403, `${name} ${route}`);
      assert.deepStrictEqual(Object.keys(JSON.parse(res.text)), ['error', 'reason', 'message'], `${name} ${route}`);
      assert.ok(!/n1|n2|n3|broken|partitions"/.test(res.text), `${name} ${route} leaks: ${res.text}`);
    }
  }
});

test('a granted user is also served when the call comes through another module', async () => {
  await start();
  current = { id: 1, username: 'granted', roles: [], backgroundBy: 'ai' };
  delegatedFrom = 'ai';
  assert.deepStrictEqual(await statuses(), all(200));
});

test('no login is 401; a failing access check refuses (503) rather than letting through', async t => {
  t.mock.method(console, 'error', () => {});
  await start({ getModulesForUser: async () => { throw new Error('db down'); } });
  assert.deepStrictEqual(await statuses(), all(401));
  current = { id: 1, username: 'granted', roles: [] };
  assert.deepStrictEqual(await statuses(), all(503));
});

test('older core without getModulesForUser: direct pages still work, calls through a module are refused', async () => {
  await start({ getModulesForUser: undefined });
  current = { id: 1, username: 'granted', roles: [] };
  assert.deepStrictEqual(await statuses(), all(200));
  delegatedFrom = 'ai';
  assert.deepStrictEqual(await statuses(), all(403));
  delegatedFrom = null;
  current = { id: 1, username: 'granted', roles: [], backgroundBy: 'ai' };
  assert.deepStrictEqual(await statuses(), all(403));
});
