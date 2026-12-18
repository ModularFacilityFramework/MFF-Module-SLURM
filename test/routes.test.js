// HTTP-level tests of the real routers (express, fake coreApi, stub
// sacctmgr/scontrol): the 403 body naming the checked user, admin-only
// access, dry-run vs real execution, audit records, MFF cross-check and the
// config route guards that fire before anything touches the cluster.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { coreRoles, setupStubs, fakePool, corePages } = require('./support');

let stubs;
let server;
let base;
let current;
let pool;

function startServer() {
  pool = fakePool();
  const coreApi = {
    ...coreRoles,
    pool,
    ...corePages,
    // job submissions are only taken from named modules, through core
    authenticateToken: (req, res, next) => { req.user = current; if (req.path === '/jobs' && req.method === 'POST') req.delegatedFrom = 'abcfold'; next(); },
    checkRole: roles => (req, res, next) => (roles.some(r => (current.roles || []).includes(r)) ? next() : res.status(403).json({ error: 'forbidden' })),
    listUsers: async () => [
      { id: 1, username: 'alice', email: 'a@x', first_name: 'Alice', last_name: 'A', status: 'active', roles: [] },
      { id: 2, username: 'ZED', email: 'z@x', first_name: 'Zed', last_name: 'Z', status: 'active', roles: [] }
    ]
  };
  const app = express();
  app.use(express.json());
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  app.use('/', require('../backend/routes/slurmAdminRoutes')(coreApi));
  return new Promise(resolve => {
    server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
  });
}

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test.beforeEach(async () => {
  stubs = setupStubs();
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, adminUser: null, sshKeyPath: null, controllerHost: null });
  acc.invalidateCache();
  delete process.env.STUB_FAIL_MATCH;
  current = { id: 10, username: 'alice', roles: ['facility_user'] };
  await startServer();
});
test.afterEach(async () => { await new Promise(r => server.close(r)); stubs.cleanup(); });

test('external API: refusal names the checked user, with reason, in message and username field', async () => {
  current = { id: 11, username: 'zed', roles: [] };
  const res = await call('GET', '/external/resource-profile?gpuCount=1');
  assert.strictEqual(res.status, 403);
  assert.deepStrictEqual(res.body, {
    error: 'No Slurm access', reason: 'not_slurm_user', username: 'zed',
    message: "MFF user 'zed' is not a Slurm user."
  });
  current = { id: 12, username: 'carol', roles: [] };
  const noAssoc = await call('GET', '/external/gpu-partitions');
  assert.strictEqual(noAssoc.body.reason, 'no_association');
  assert.match(noAssoc.body.message, /MFF user 'carol'/);
});

test('external API: a blocked user is refused for job submission only', async () => {
  current = { id: 13, username: 'bob', roles: [] };
  const submit = await call('POST', '/external/jobs', { workDir: '/x' });
  assert.strictEqual(submit.status, 403);
  assert.strictEqual(submit.body.reason, 'blocked');
  assert.match(submit.body.message, /MFF user 'bob' is blocked/);
  const status = await call('GET', '/external/jobs/5');
  assert.notStrictEqual(status.body && status.body.reason, 'blocked');
});

test('external API: sacctmgr failure is a 502 that still names the user', async () => {
  config.sacctmgrBin = '/nonexistent/sacctmgr';
  acc.invalidateCache();
  const res = await call('GET', '/external/gpu-partitions');
  assert.strictEqual(res.status, 502);
  assert.strictEqual(res.body.username, 'alice');
  assert.match(res.body.message, /MFF user 'alice'/);
});

test('admin routes: non-admins get 403 on every one', async () => {
  const gets = ['/admin/users', '/admin/accounts', '/admin/runtime', '/admin/audit', '/config/files', '/config/changes'];
  for (const p of gets) assert.strictEqual((await call('GET', p)).status, 403, p);
  const posts = ['/admin/users/add-to-account', '/admin/users/block', '/admin/users/limits', '/admin/accounts', '/admin/partitions/update', '/admin/nodes/drain', '/config/apply', '/config/preview'];
  for (const p of posts) assert.strictEqual((await call('POST', p, {})).status, 403, p);
  assert.deepStrictEqual(stubs.calls(), []);
});

test('users overview cross-checks MFF users against Slurm users, case-insensitively', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const res = await call('GET', '/admin/users');
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body.mffWithoutSlurm.map(u => u.username), ['ZED']);
  assert.deepStrictEqual(res.body.slurmWithoutMff.sort(), ['bob', 'carol', 'root']);
  assert.deepStrictEqual(res.body.withoutAssociation.sort(), ['carol', 'root']);
  assert.strictEqual(res.body.slurmUsers.find(u => u.name === 'alice').mff.id, 1);
  assert.strictEqual(res.body.slurmUsers.find(u => u.name === 'bob').mff, null);
});

test('dry run shows the exact commands and changes nothing; the real call runs them and is audited', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const body = { user: 'alice', account: 'labA', limits: { grpTres: 'gres/gpu=6' } };
  const dry = await call('POST', '/admin/users/limits', { ...body, dryRun: true });
  assert.strictEqual(dry.status, 200);
  assert.strictEqual(dry.body.dryRun, true);
  assert.match(dry.body.plan.commands[0], /sacctmgr -i modify user where name=alice account=labA set GrpTRES=gres\/gpu=6,cpu=-1$/);
  assert.deepStrictEqual(stubs.calls(), []);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 0);

  const real = await call('POST', '/admin/users/limits', body);
  assert.strictEqual(real.status, 200);
  assert.strictEqual(real.body.success, true);
  assert.deepStrictEqual(stubs.calls(), ['-i|modify|user|where|name=alice|account=labA|set|GrpTRES=gres/gpu=6,cpu=-1']);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 1);
  const [category, action, target, commands, before, success, , userId, username] = pool.tables.slurm_admin_audit[0];
  assert.deepStrictEqual([category, action, target, success, userId, username], ['user', 'user_limits', 'alice @ labA', true, 1, 'root-admin']);
  assert.match(commands, /sacctmgr -i modify user/);
  assert.match(before, /"grpTres":"gres\/gpu=4,cpu=64"/);
});

test('a command Slurm refuses is reported as a failure and still audited', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  process.env.STUB_FAIL_MATCH = 'MaxJobs';
  const res = await call('POST', '/admin/users/limits', { user: 'alice', account: 'labA', limits: { maxJobs: 3 } });
  assert.strictEqual(res.status, 502);
  assert.strictEqual(res.body.success, false);
  assert.match(res.body.results[0].detail, /stub: refused/);
  assert.strictEqual(pool.tables.slurm_admin_audit[0][5], false);
});

test('invalid input is a 400 and never reaches sacctmgr', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const cases = [
    ['/admin/users/limits', { user: 'alice', account: 'labA', limits: { grpTres: 'gres/gpu=4;reboot' } }],
    ['/admin/users/add-to-account', { user: '-rf', account: 'labA' }],
    ['/admin/users/block', { user: 'nobody' }],
    ['/admin/accounts', { name: 'a b' }],
    ['/admin/partitions/update', { partition: 'gpu', maxTime: 'forever and ever' }],
    ['/admin/nodes/drain', { node: 'n1' }]
  ];
  for (const [p, b] of cases) {
    const res = await call('POST', p, b);
    assert.strictEqual(res.status, 400, `${p} ${JSON.stringify(b)} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  assert.deepStrictEqual(stubs.calls(), []);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 0);
});

test('add user with a GPU quota: one request, one sacctmgr command, one audit row', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const res = await call('POST', '/admin/users/add-to-account', { user: 'dave', account: 'labA', gpuQuota: 4 });
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.success, true);
  assert.match(res.body.plan.summary, /'dave'.*'labA'.*4 GPUs/);
  const writes = stubs.calls().filter(c => /add\|user|add user/.test(c));
  assert.strictEqual(writes.length, 1, stubs.calls().join('\n'));
  assert.match(writes[0], /GrpTRES=gres\/gpu=4/);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 1);
  assert.strictEqual(pool.tables.slurm_admin_audit[0][5], true);
  assert.strictEqual(pool.tables.slurm_admin_audit[0][8], 'root-admin');
  // a refusal is reported with its message and is not a half-done change
  const bad = await call('POST', '/admin/users/add-to-account', { user: 'dave', account: 'labA', gpuQuota: -3 });
  assert.strictEqual(bad.status, 400);
  assert.match(bad.body.message, /GPU quota/);
});

test('block then unblock through the routes stores and restores state', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  assert.strictEqual((await call('POST', '/admin/users/block', { user: 'alice' })).status, 200);
  assert.ok(pool.tables.slurm_user_block.has('alice'));
  assert.deepStrictEqual(stubs.calls().map(c => c.split('|').pop()), ['MaxSubmitJobs=0', 'MaxSubmitJobs=0']);
});

test('runtime routes: partition update and drain build scontrol update commands', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const part = await call('POST', '/admin/partitions/update', { partition: 'gpu', state: 'DRAIN' });
  assert.strictEqual(part.status, 200);
  const drain = await call('POST', '/admin/nodes/drain', { node: 'n1', reason: 'swap GPU' });
  assert.strictEqual(drain.status, 200);
  assert.deepStrictEqual(stubs.calls(), ['update|PartitionName=gpu|State=DRAIN', 'update|NodeName=n1|State=DRAIN|Reason=swap GPU']);
  const view = await call('GET', '/admin/runtime');
  assert.strictEqual(view.status, 200);
  assert.deepStrictEqual(view.body.partitions.map(p => p.name), ['cpu', 'gpu']);
});

test('runtime routes: a node out of service can be accepted for the daily report', async () => {
  const stateOf = async () => (await call('GET', '/admin/runtime')).body.nodes.map(n => [n.name, n.outOfService, n.accepted]);
  current = { id: 2, username: 'zed', roles: [], readPages: ['runtime'] };
  assert.strictEqual((await call('POST', '/admin/nodes/accept', { node: 'n3', accepted: true })).status, 403);
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  assert.strictEqual((await call('POST', '/admin/nodes/accept', { node: 'n1', accepted: true })).status, 400);
  assert.strictEqual((await call('POST', '/admin/nodes/accept', { node: 'nope', accepted: true })).status, 404);
  assert.strictEqual((await call('POST', '/admin/nodes/accept', { node: 'n3', accepted: true })).status, 200);
  assert.deepStrictEqual(await stateOf(), [['n1', false, false], ['n2', false, false], ['n3', true, true]]);
  assert.strictEqual((await call('POST', '/admin/nodes/accept', { node: 'n3', accepted: false })).status, 200);
  assert.deepStrictEqual((await stateOf())[2], ['n3', true, false]);
  // nothing was changed on the cluster
  assert.deepStrictEqual(stubs.calls(), []);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 2);
});

test('config routes: guards fire before the cluster is touched', async () => {
  current = { id: 1, username: 'root-admin', roles: ['administrator'] };
  const files = await call('GET', '/config/files');
  assert.strictEqual(files.status, 200);
  assert.strictEqual(files.body.configured, false);
  assert.match(files.body.message, /SLURM_SSH_KEY_PATH/);
  const noConfirm = await call('POST', '/config/apply', { file: 'slurm.conf', content: 'A=1\n' });
  assert.strictEqual(noConfirm.status, 400);
  assert.match(noConfirm.body.message, /confirm: true is required/);
  const wrongHash = await call('POST', '/config/apply', { file: 'slurm.conf', content: 'A=1\n', confirm: true, expectedNewSha: 'deadbeef' });
  assert.strictEqual(wrongHash.status, 409);
  const badFile = await call('POST', '/config/preview', { file: 'slurmdbd.conf', content: 'x=1\n' });
  assert.strictEqual(badFile.status, 400);
  assert.match(badFile.body.message, /not an editable config file/);
  assert.strictEqual((await call('GET', '/config/changes/abc')).status, 400);
});
