// People are shown as "First Last (username)" and every list of people is
// sorted by first name, then last name, case-insensitively (user rule from
// core); plus the GPU capacity endpoint finance reads.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const slurmCli = require('../backend/services/slurmCli');
const P = require('../backend/services/slurmPeople');
const { coreRoles, setupStubs, fakePool, corePages } = require('./support');

test('labels and ordering helpers', () => {
  assert.strictEqual(P.personLabel('alice', 'Alice', 'Smith'), 'Alice Smith (alice)');
  assert.strictEqual(P.personLabel('alice', '', ''), 'alice');
  assert.strictEqual(P.personLabel('alice', 'Alice', ''), 'Alice (alice)');
  const list = [
    { first: 'beth', last: 'Z', username: 'b2' }, { first: 'Beth', last: 'a', username: 'b1' },
    { first: 'al', last: '', username: 'x' }, { first: '', last: '', username: 'Zed' }, { first: 'Zoe', last: 'a', username: 'z' }
  ];
  assert.deepStrictEqual(list.sort(P.compareByName).map(p => p.username), ['x', 'b1', 'b2', 'Zed', 'z']);
});

test('GRES GPU counting: typed, untyped, suffixes, other GRES ignored', () => {
  assert.strictEqual(slurmCli.gpuCountFromGres('gpu:rtx_a5000:3,gpu:rtx_3090:4'), 7);
  assert.strictEqual(slurmCli.gpuCountFromGres('gpu:8'), 8);
  assert.strictEqual(slurmCli.gpuCountFromGres('gpu:a100:4(S:0-1)'), 4);
  assert.strictEqual(slurmCli.gpuCountFromGres('gpu:a:4,aicard:1,license:x:5'), 4);
  assert.strictEqual(slurmCli.gpuCountFromGres(''), 0);
  assert.strictEqual(slurmCli.gpuCountFromGres(null), 0);
});

let stubs;
let server;
let base;
let current;
let mffUsers;

function call(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.end();
  });
}

test.beforeEach(async () => {
  stubs = setupStubs();
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, adminUser: null });
  acc.invalidateCache();
  const pool = fakePool();
  const coreApi = {
    ...coreRoles,
    pool,
    ...corePages,
    authenticateToken: (req, res, next) => { req.user = current; next(); },
    checkRole: roles => (req, res, next) => (roles.some(r => (current.roles || []).includes(r)) ? next() : res.status(403).json({ error: 'forbidden' })),
    listUsers: async () => mffUsers
  };
  const app = express();
  app.use(express.json());
  app.use('/', require('../backend/routes/slurmAdminRoutes')(coreApi));
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.afterEach(async () => { await new Promise(r => server.close(r)); stubs.cleanup(); });

const u = (id, username, first_name, last_name) => ({ id, username, email: `${username}@x`, first_name, last_name, status: 'active', roles: [] });

test('Users tab data: names as "First Last (username)", sorted by first then last name, Slurm-only accounts by user name', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  mffUsers = [
    u(1, 'alice', 'zoe', 'Smith'), u(2, 'carol', 'Adam', 'Zed'),
    u(3, 'x1', 'beth', 'a'), u(4, 'x2', 'Beth', 'Z'), u(5, 'x3', 'Al', 'Low'), u(6, 'noname', '', '')
  ];
  const res = await call('GET', '/admin/users');
  assert.strictEqual(res.status, 200);
  // Slurm users in the stub: alice, bob (no MFF user), carol, root (no MFF user)
  assert.deepStrictEqual(res.body.slurmUsers.map(x => x.label), ['Adam Zed (carol)', 'bob', 'root', 'zoe Smith (alice)']);
  assert.deepStrictEqual(res.body.mffWithoutSlurm.map(x => x.label), ['Al Low (x3)', 'beth a (x1)', 'Beth Z (x2)', 'noname']);
  assert.deepStrictEqual(res.body.slurmWithoutMff, ['bob', 'root']);
});

test('labeller: username (any case) -> "First Last (username)", plain name when core cannot list users', async () => {
  const label = await P.labeller({ listUsers: async () => [u(1, 'Root-Admin', 'Rita', 'Oot')] });
  assert.strictEqual(label('root-admin'), 'Rita Oot (Root-Admin)');
  assert.strictEqual(label('stranger'), 'stranger');
  assert.strictEqual(label('root-admin', 1), 'Rita Oot (Root-Admin)');
  assert.strictEqual(label('root-admin', 2), 'root-admin', 'written under that name by somebody else');
  const none = await P.labeller({ listUsers: async () => { throw new Error('down'); } });
  assert.strictEqual(none('root-admin'), 'root-admin');
});

test('GPU capacity for finance: totals from the nodes, any finance role, no Slurm account needed', async () => {
  const nodes = { nodes: [
    { name: 'g1', state: ['IDLE', 'NOT_RESPONDING'], partitions: ['gpu'], gres: 'gpu:rtx_a5000:3,gpu:rtx_3090:4', gres_used: '' },
    { name: 'g2', state: ['MIXED'], partitions: ['gpu'], gres: 'gpu:nvidia_rtx_a5000:8', gres_used: '' },
    { name: 'g3', state: ['DOWN'], partitions: ['gpu'], gres: 'gpu:rtxpro6000_0:4,aicard:1', gres_used: '' },
    { name: 'c1', state: ['IDLE'], partitions: ['cpu'], gres: '', gres_used: '' }
  ] };
  fs.writeFileSync(path.join(stubs.dir, 'scontrol-node.json'), JSON.stringify(nodes));
  current = { id: 9, username: 'finance-person', roles: ['facility_staff'] };
  const res = await call('GET', '/external/gpu-capacity');
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.totalGpus, 19);
  assert.strictEqual(res.body.availableGpus, 8, 'g1 not responding and g3 down do not count as available');
  assert.strictEqual(res.body.nodes, 4);
  assert.strictEqual(res.body.nodesWithGpus, 3);
  assert.match(res.body.basis, /every node defined in Slurm/);
  assert.ok(!Number.isNaN(Date.parse(res.body.generatedAt)));
  current = { id: 10, username: 'nobody', roles: ['facility_user'] };
  assert.strictEqual((await call('GET', '/external/gpu-capacity')).status, 403);
  config.scontrolBin = '/nonexistent/scontrol';
  current = { id: 9, username: 'finance-person', roles: ['developer'] };
  const down = await call('GET', '/external/gpu-capacity');
  assert.strictEqual(down.status, 502);
  assert.strictEqual(down.body.success, false);
});

test('GPU capacity is a manifest publicRoute (no slurm module grant needed) but still refuses anonymous callers', async () => {
  const manifest = require('../module.manifest.json');
  assert.ok(manifest.publicRoutes.some(r => r.method === 'GET' && r.path === '/external/gpu-capacity'),
    'core lets the route past the module access gate only if it is listed');
  assert.deepStrictEqual(manifest.publicRoutes.map(r => r.path), ['/external/gpu-capacity'], 'nothing else is made public');
  // A strict authenticateToken like core's: 401 without a valid bearer token.
  const coreApi = {
    ...coreRoles,
    pool: fakePool(),
    authenticateToken: (req, res, next) => {
      if (req.headers.authorization === 'Bearer good') { req.user = { id: 9, username: 'fin', roles: ['facility_staff'] }; return next(); }
      return res.status(401).json({ error: 'unauthorized' });
    },
    checkRole: roles => (req, res, next) => (roles.some(r => (req.user.roles || []).includes(r)) ? next() : res.status(403).json({ error: 'forbidden' }))
  };
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  const srv = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  try {
    const url = `http://127.0.0.1:${srv.address().port}/external/gpu-capacity`;
    assert.strictEqual((await fetch(url)).status, 401, 'no token');
    assert.strictEqual((await fetch(url, { headers: { Authorization: 'Bearer bad' } })).status, 401, 'bad token');
    fs.writeFileSync(path.join(stubs.dir, 'scontrol-node.json'), JSON.stringify({ nodes: [{ name: 'g1', state: ['IDLE'], partitions: ['gpu'], gres: 'gpu:a:2', gres_used: '' }] }));
    config.scontrolBin = stubs.scontrol || config.scontrolBin;
    const ok = await fetch(url, { headers: { Authorization: 'Bearer good' } });
    assert.strictEqual(ok.status, 200, 'a valid finance user gets through');
    assert.strictEqual((await ok.json()).totalGpus, 2);
  } finally { srv.close(); }
});
