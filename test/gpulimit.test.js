// GET /external/my-gpu-limit: the caller's own GPU limit, from the user's and
// the accounts' GrpTRES, saying which applies - and never a guessed number.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { coreRoles, setupStubs, fakePool, assoc, qos, user, wrap } = require('./support');

let stubs; let server; let base; let current; let logged;
const realError = console.error;

function get(p) {
  return new Promise((resolve, reject) => {
    http.get(base + p, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out, body: out && out[0] === '{' ? JSON.parse(out) : null }));
    }).on('error', reject);
  });
}

// One Slurm with the given associations (root account added), then a server.
async function cluster({ users = [user('alice', 'lab'), user('bob', 'lab')], associations, qosList = [qos('normal')] }) {
  stubs = setupStubs({
    user: { users },
    assoc: { associations: [assoc({ account: 'root', parent: '' }), ...associations] },
    qos: { qos: qosList }
  });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, adminUser: null });
  acc.invalidateCache();
  const coreApi = {
    ...coreRoles,
    pool: fakePool(),
    authenticateToken: (req, res, next) => (current ? ((req.user = current), next()) : res.status(401).json({ error: 'no token' })),
    checkRole: () => (req, res, next) => next()
  };
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/external`; resolve(); }); });
}

// alice's limit with these associations
async function ask(setup) {
  await cluster(setup);
  const res = await get('/my-gpu-limit');
  await stop();
  return res;
}

async function stop() {
  if (!server) return;
  await new Promise(r => server.close(r));
  server = null;
  stubs.cleanup();
}

test.beforeEach(() => {
  current = { id: 1, username: 'alice', roles: ['facility_user'] };
  logged = [];
  console.error = line => logged.push(String(line));
});
test.afterEach(async () => { console.error = realError; await stop(); });

const lab = (over = {}) => assoc({ account: 'lab', ...over });
const alice = (over = {}) => assoc({ user: 'alice', account: 'lab', isDefault: true, ...over });
const pick = b => [b.gpuLimit, b.limitedBy, b.userLimit, b.accountLimit];

test('the whole answer: the user limit is the lower one', async () => {
  const res = await ask({ associations: [lab({ gpu: 8 }), alice({ gpu: 3, cpu: 64 })] });
  assert.strictEqual(res.status, 200, res.text);
  const { generatedAt, ...body } = res.body;
  assert.ok(!Number.isNaN(Date.parse(generatedAt)));
  assert.deepStrictEqual(body, {
    slurmUser: 'alice', account: 'lab', gpuLimit: 3, limitedBy: 'user',
    userLimit: 3, accountLimit: 8, accountLimitFrom: 'lab', maxPerJobLimit: null, qos: 'normal', qosLimit: null
  });
});

test('which limit applies: account lower, equal, only one of them, none, zero', async () => {
  const cases = [
    [{ gpu: 2 }, { gpu: 5 }, [2, 'account', 5, 2]],
    [{ gpu: 4 }, { gpu: 4 }, [4, 'both', 4, 4]],
    [{}, { gpu: 5 }, [5, 'user', 5, null]],
    [{ gpu: 6 }, {}, [6, 'account', null, 6]],
    [{}, {}, [null, null, null, null]],
    [{ gpu: 4 }, { gpu: 0 }, [0, 'user', 0, 4]],
    [{ gpu: 0 }, { gpu: 3 }, [0, 'account', 3, 0]],
    // a CPU limit is not a GPU limit
    [{ cpu: 8 }, { cpu: 2 }, [null, null, null, null]],
    // above 4: the real number is given, a caller's own cap is its business
    [{ gpu: 40 }, { gpu: 40 }, [40, 'both', 40, 40]]
  ];
  for (const [account, own, want] of cases) {
    const res = await ask({ associations: [lab(account), alice(own)] });
    assert.deepStrictEqual(pick(res.body), want, JSON.stringify([account, own, res.body]));
  }
});

test('parent accounts count too, and the answer names the account that sets the account limit', async () => {
  const res = await ask({ associations: [
    assoc({ account: 'dept', gpu: 2 }), assoc({ account: 'lab', parent: 'dept', gpu: 6 }), alice({ gpu: 4 })
  ] });
  assert.deepStrictEqual(pick(res.body), [2, 'account', 4, 2]);
  assert.strictEqual(res.body.account, 'lab');
  assert.strictEqual(res.body.accountLimitFrom, 'dept');
});

test('MaxTRES per job lowers the answer; the nearest level that sets it counts', async () => {
  let res = await ask({ associations: [lab({ gpu: 8, perJob: 1 }), alice({ gpu: 4, perJob: 2 })] });
  assert.deepStrictEqual([res.body.gpuLimit, res.body.limitedBy, res.body.maxPerJobLimit], [2, 'maxPerJob', 2]);
  res = await ask({ associations: [lab({ gpu: 8, perJob: 1 }), alice({ gpu: 4 })] });
  assert.deepStrictEqual([res.body.gpuLimit, res.body.limitedBy, res.body.maxPerJobLimit], [1, 'maxPerJob', 1]);
});

test('GPU limits of the QOS a job gets by default lower the answer; other QOS do not', async () => {
  for (const kind of ['grp', 'job', 'user', 'account']) {
    const res = await ask({ associations: [lab({ gpu: 8 }), alice({ gpu: 4 })], qosList: [qos('normal', { [kind]: 1 })] });
    assert.deepStrictEqual([res.body.gpuLimit, res.body.limitedBy, res.body.qosLimit], [1, 'qos', 1], kind);
  }
  const associations = [lab({ gpu: 8 }), alice({ gpu: 4, qos: ['normal', 'special'], defaultQos: 'special' })];
  const res = await ask({ associations, qosList: [qos('normal', { job: 1 }), qos('special', { job: 3 })] });
  assert.deepStrictEqual([res.body.gpuLimit, res.body.qos, res.body.qosLimit], [3, 'special', 3]);
  const unused = await ask({ associations: [lab(), alice({ gpu: 4, qos: ['normal', 'special'] })], qosList: [qos('normal'), qos('special', { job: 1 })] });
  assert.deepStrictEqual([unused.body.gpuLimit, unused.body.qos], [4, 'normal']);
});

test('with several accounts the default one counts; per-partition associations give the lowest', async () => {
  const associations = [
    lab({ gpu: 8 }), assoc({ account: 'other', gpu: 8 }),
    assoc({ user: 'alice', account: 'other', gpu: 1 }), alice({ gpu: 4 })
  ];
  let res = await ask({ associations });
  assert.deepStrictEqual([res.body.account, res.body.gpuLimit], ['lab', 4]);
  res = await ask({ associations, users: [user('alice', 'other')] });
  assert.deepStrictEqual([res.body.account, res.body.gpuLimit], ['other', 1]);
  res = await ask({ associations: [lab({ gpu: 8 }), alice({ gpu: 4 }), alice({ gpu: 2, partition: 'gpu' })] });
  assert.strictEqual(res.body.gpuLimit, 2);
});

test('only the caller is answered: nothing in the request names another user, and nothing about others is sent', async () => {
  await cluster({ associations: [
    lab({ gpu: 8 }), alice({ gpu: 3 }), assoc({ user: 'bob', account: 'lab', gpu: 7 })
  ] });
  const res = await get('/my-gpu-limit?username=bob&user=bob&slurmUser=bob');
  assert.deepStrictEqual([res.body.slurmUser, res.body.gpuLimit], ['alice', 3]);
  assert.ok(!res.text.includes('bob'), res.text);
  assert.strictEqual((await get('/my-gpu-limit/bob')).status, 404);
  current = { id: 2, username: 'Bob', roles: [] };
  assert.deepStrictEqual(pick((await get('/my-gpu-limit')).body), [7, 'user', 7, 8]);
});

test('the Slurm access gate: login needed; not a Slurm user and no association are 403, staff included', async () => {
  await cluster({ users: [user('alice', 'lab'), user('lonely', '')], associations: [lab({ gpu: 8 }), alice({ gpu: 3 })] });
  current = null;
  assert.strictEqual((await get('/my-gpu-limit')).status, 401);
  for (const [username, reason] of [['stranger', 'not_slurm_user'], ['lonely', 'no_association']]) {
    current = { id: 5, username, roles: ['administrator'] };
    const res = await get('/my-gpu-limit');
    assert.strictEqual(res.status, 403, res.text);
    assert.deepStrictEqual([res.body.reason, res.body.username, res.body.gpuLimit], [reason, username, undefined]);
  }
});

test('what cannot be read is a 502 with no number - never "no limit" - and the reason is logged', async () => {
  const noLists = alice({ gpu: 3 });
  noLists.max = { jobs: noLists.max.jobs };
  const badQos = { name: 'normal', description: 'n', priority: wrap(0) };
  const cases = [
    ['missing limit lists', { associations: [lab({ gpu: 8 }), noLists] }, /limits of user 'alice'/],
    ['no association for the account', { associations: [alice({ gpu: 3 })] }, /no association for account 'lab'/],
    ['missing parent', { associations: [assoc({ account: 'lab', parent: 'gone', gpu: 8 }), alice({ gpu: 3 })] }, /no association for account 'gone'/],
    ['QOS without limits', { associations: [lab({ gpu: 8 }), alice({ gpu: 3 })], qosList: [badQos] }, /QOS 'normal'/],
    ['unknown QOS', { associations: [lab({ gpu: 8 }), alice({ gpu: 3, qos: ['ghost'] })] }, /QOS 'ghost'/],
    ['negative count', { associations: [lab({ gpu: -1 }), alice({ gpu: 3 })] }, /unreadable gres\/gpu limit/],
    ['which account', { users: [user('alice', 'gone')], associations: [lab(), assoc({ account: 'b' }), alice(), assoc({ user: 'alice', account: 'b' })] }, /which account/]
  ];
  for (const [name, setup, why] of cases) {
    logged.length = 0;
    const res = await ask(setup);
    assert.strictEqual(res.status, 502, `${name}: ${res.text}`);
    assert.deepStrictEqual(res.body, { error: 'Failed to read the GPU limit', message: 'The GPU limit could not be read from Slurm (see the backend log).' }, name);
    assert.ok(logged.some(l => why.test(l)), `${name}: ${logged.join(' | ')}`);
  }
});

test('sacctmgr failing is a 502, and the route writes nothing to Slurm', async () => {
  await cluster({ associations: [lab({ gpu: 8 }), alice({ gpu: 3 })] });
  assert.strictEqual((await get('/my-gpu-limit')).status, 200);
  assert.deepStrictEqual(stubs.calls(), []);
  config.sacctmgrBin = '/nonexistent/sacctmgr';
  acc.invalidateCache();
  const res = await get('/my-gpu-limit');
  assert.strictEqual(res.status, 502);
  assert.strictEqual(res.body.gpuLimit, undefined);
});
