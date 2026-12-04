// Who may submit a job, and from where. Real folders and links on disk, laid
// out as each caller module's own session described its code (30/11/2026);
// core (delegation mark, user workspace) and sbatch are stand-ins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { CALLER_BASES } = require('../backend/services/slurmWorkDir');
const { setupStubs, fakePool } = require('./support');
const { setupRunAs } = require('./runas-support');

let stubs; let server; let base; let pool; let tmp; let storage; let ran; let who; let workspaceAnswer;

// storage is reached through a link, like a mounted disk
function makeStorage() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-workdir-'));
  fs.mkdirSync(path.join(tmp, 'disk', 'workspaces', '10'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'disk', 'workspaces', '11'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'outside'));
  fs.symlinkSync(path.join(tmp, 'disk'), path.join(tmp, 'storage'));
  storage = path.join(tmp, 'storage', 'workspaces');
}
const ws = (id = 10) => path.join(storage, String(id));
function job(dir, files = ['submit.sh']) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(dir, f), '#!/bin/sh\n', { mode: 0o755 });
  return dir;
}
const LAYOUTS = {
  abcfold: () => job(path.join(ws(), 'module-ABCFold', 'J7'), ['submit.sh', 'model.input.json', 'job.json']),
  alphapulldown: () => job(path.join(ws(), 'module-AlphaPulldown', 'P3', 'msa', 'run-12'), ['submit.sh', 'run_one.sh', 'capture_env.py'])
};

test.beforeEach(async t => {
  t.mock.method(console, 'error', () => {});
  makeStorage();
  stubs = setupStubs();
  ran = path.join(stubs.dir, 'sbatch.log');
  const sbatch = path.join(stubs.dir, 'sbatch');
  fs.writeFileSync(sbatch, `#!/bin/sh\necho "$*" >> "${ran}"\necho "Submitted batch job 4242"\n`, { mode: 0o755 });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent });
  const as = setupRunAs(stubs.dir, { sbatch });
  acc.invalidateCache();
  who = { delegatedFrom: 'abcfold' };
  workspaceAnswer = user => ({ active: true, path: ws(user.id), reason: null });
  pool = fakePool();
  as.seed(pool);
  const coreApi = {
    pool,
    authenticateToken: (req, res, next) => {
      req.user = { id: 10, username: 'alice', roles: who.roles || ['facility_user'], ...(who.backgroundBy ? { backgroundBy: who.backgroundBy } : {}) };
      if (who.delegatedFrom !== undefined) req.delegatedFrom = who.delegatedFrom;
      next();
    },
    checkRole: () => (req, res, next) => next(),
    getUserWorkspacePath: async user => workspaceAnswer(user)
  };
  const app = express();
  app.use(express.json());
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.afterEach(async () => {
  await new Promise(r => server.close(r));
  stubs.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function submit(workDir, headers = {}) {
  const data = JSON.stringify({ workDir, jobName: 'j' });
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/external/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out), text: out }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
const runs = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : []);
const chdirOf = line => line.split(' ')[1];
async function refused(workDir, reason, status = 403, label = workDir) {
  const before = runs().length;
  const res = await submit(workDir);
  assert.strictEqual(res.status, status, `${label}: ${res.text}`);
  assert.strictEqual(res.body.reason, reason, `${label}: ${res.text}`);
  assert.match(res.body.message, /Nothing was submitted\./);
  assert.strictEqual(runs().length, before, `${label}: sbatch ran`);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, before, `${label}: recorded`);
}

test('exactly these two modules, each with its own folder', () => {
  assert.deepStrictEqual(CALLER_BASES, { abcfold: 'module-ABCFold', alphapulldown: 'module-AlphaPulldown' });
  assert.ok(Object.isFrozen(CALLER_BASES));
});

async function layoutPasses(name) {
  who = { delegatedFrom: name };
  const dir = LAYOUTS[name]();
  const res = await submit(dir);
  assert.strictEqual(res.status, 200, res.text);
  assert.deepStrictEqual(res.body, { jobId: 4242 });
  assert.strictEqual(chdirOf(runs()[0]), dir, 'the link in core\'s base is not rewritten');
  assert.strictEqual(pool.tables.slurm_submitted_job[0].workDir, dir);
}
for (const name of Object.keys(LAYOUTS)) {
  test(`${name}: its real layout passes, and sbatch gets that folder as the module spelt it`, () => layoutPasses(name));
}

test('a background call (abcfold\'s queue timer) passes; a mark that disagrees does not', async () => {
  const dir = LAYOUTS.abcfold();
  who = { delegatedFrom: 'abcfold', backgroundBy: 'abcfold' };
  assert.strictEqual((await submit(dir)).status, 200);
  who = { delegatedFrom: 'abcfold', backgroundBy: 'ai' };
  await refused(dir, 'caller_not_allowed');
  who = { backgroundBy: 'abcfold' };
  await refused(dir, 'caller_not_allowed');
});

test('a reused job folder with its own links to outside and old output files passes', async () => {
  who = { delegatedFrom: 'abcfold' };
  const dir = LAYOUTS.abcfold();
  fs.mkdirSync(path.join(dir, 'config'));
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(dir, 'config', 'ccpem'));
  fs.writeFileSync(path.join(dir, 'slurm.out'), 'old');
  fs.writeFileSync(path.join(dir, 'slurm.err'), 'old');
  assert.strictEqual((await submit(dir)).status, 200);
});

test('harmless spellings of a real folder pass (workspace through its link or not, doubled slashes)', async () => {
  const dir = LAYOUTS.abcfold();
  for (const spelling of [fs.realpathSync(dir), dir.replace('/module-ABCFold', '//module-ABCFold'), `${dir}/`]) {
    const res = await submit(spelling);
    assert.strictEqual(res.status, 200, `${spelling}: ${res.text}`);
    assert.strictEqual(chdirOf(runs().at(-1)), dir);
  }
});

test('refused callers: a direct call by anyone (staff too), other modules, and faked headers', async () => {
  const dir = LAYOUTS.abcfold();
  for (const from of [undefined, '', 'ai', 'science', 'slurm', 'cryoem', 'doppio', 'ABCFold', 'abcfold2', 'toString', '__proto__', 'constructor']) {
    who = { delegatedFrom: from, roles: ['administrator', 'developer'] };
    await refused(dir, 'caller_not_allowed', 403, `from ${from}`);
  }
  who = {};
  const res = await submit(dir, { 'x-delegated-from': 'abcfold', 'x-mff-delegated-from': 'abcfold' });
  assert.strictEqual(res.body.reason, 'caller_not_allowed');
  assert.deepStrictEqual(runs(), []);
});

test('a module is held to its own folder, in the submitting user\'s own workspace', async () => {
  const dirs = Object.fromEntries(Object.entries(LAYOUTS).map(([k, make]) => [k, make()]));
  for (const from of Object.keys(dirs)) {
    who = { delegatedFrom: from };
    for (const [owner, dir] of Object.entries(dirs)) if (owner !== from) await refused(dir, 'workdir_not_allowed', 403, `${from} using ${owner}'s`);
  }
  who = { delegatedFrom: 'abcfold' };
  await refused(job(path.join(ws(11), 'module-ABCFold', 'J1')), 'workdir_not_allowed', 403, "another user's workspace");
});

test('refused folders: anywhere else, the base itself, look-alikes, climbing out, relative, missing', async () => {
  const good = LAYOUTS.abcfold();
  const moduleBase = path.join(ws(), 'module-ABCFold');
  fs.writeFileSync(path.join(moduleBase, 'submit.sh'), '');
  const cases = {
    outside: job(path.join(tmp, 'outside', 'mine')),
    'the workspace': job(ws()),
    'the base itself': moduleBase,
    'a sibling with the same start': job(path.join(ws(), 'module-ABCFold-evil', 'J1')),
    'elsewhere in the workspace': job(path.join(ws(), 'my-folder')),
    'climbing out': `${good}/../../my-folder`,
    'climbing far out': `${good}/../../../../../outside/mine`,
    relative: path.relative(process.cwd(), good),
    'a plain name': 'J7',
    missing: path.join(moduleBase, 'J999'),
    'a file': path.join(good, 'job.json'),
    'a null byte': `${good}\u0000/x`,
    'an option': '--wrap=id',
    root: '/', tmp: os.tmpdir()
  };
  for (const [label, dir] of Object.entries(cases)) await refused(dir, 'workdir_not_allowed', 403, label);
  // "missing" and "outside" answer the same
  assert.strictEqual((await submit(cases.missing)).text, (await submit(cases.outside)).text);
});

test('symlinks that lead out are refused: the job folder, a parent, the module base', async () => {
  const evil = job(path.join(tmp, 'outside', 'evil'));
  job(path.join(tmp, 'outside', 'tree', 'J1'));
  const moduleBase = path.join(ws(), 'module-ABCFold');
  fs.mkdirSync(moduleBase, { recursive: true });
  fs.symlinkSync(evil, path.join(moduleBase, 'J1'));
  await refused(path.join(moduleBase, 'J1'), 'workdir_not_allowed', 403, 'job folder is a link');
  fs.symlinkSync(path.join(tmp, 'outside', 'tree'), path.join(moduleBase, 'sub'));
  await refused(path.join(moduleBase, 'sub', 'J1'), 'workdir_not_allowed', 403, 'parent is a link');
  fs.rmSync(moduleBase, { recursive: true });
  fs.symlinkSync(path.join(tmp, 'outside', 'tree'), moduleBase);
  await refused(path.join(moduleBase, 'J1'), 'workdir_not_allowed', 403, 'the module base is a link');
  // even to another folder of the same user's workspace
  fs.rmSync(moduleBase);
  job(path.join(ws(), 'my-folder', 'J1'));
  fs.symlinkSync(path.join(ws(), 'my-folder'), moduleBase);
  await refused(path.join(moduleBase, 'J1'), 'workdir_not_allowed', 403, 'base linked within the workspace');
});

test('a link below the base that stays below it is followed to the real names', async () => {
  const dir = LAYOUTS.abcfold();
  const alias = path.join(ws(), 'module-ABCFold', 'latest');
  fs.symlinkSync(dir, alias);
  assert.strictEqual((await submit(alias)).status, 200);
  assert.strictEqual(chdirOf(runs()[0]), dir, 'sbatch gets the checked folder, not the link');
});

test('submit.sh must be an ordinary file; slurm.out and slurm.err must not be links', async () => {
  const dir = job(path.join(ws(), 'module-ABCFold', 'J2'), []);
  await refused(dir, 'bad_script', 400, 'no script');
  const evil = path.join(tmp, 'outside', 'evil.sh');
  fs.writeFileSync(evil, '#!/bin/sh\n');
  fs.symlinkSync(evil, path.join(dir, 'submit.sh'));
  await refused(dir, 'bad_script', 400, 'script is a link');
  fs.rmSync(path.join(dir, 'submit.sh'));
  fs.mkdirSync(path.join(dir, 'submit.sh'));
  await refused(dir, 'bad_script', 400, 'script is a folder');
  fs.rmdirSync(path.join(dir, 'submit.sh'));
  fs.writeFileSync(path.join(dir, 'submit.sh'), '#!/bin/sh\n');
  for (const [name, target] of [['slurm.out', path.join(tmp, 'outside', 'victim')], ['slurm.err', path.join(tmp, 'outside', 'not-there')]]) {
    if (name === 'slurm.out') fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, path.join(dir, name));
    await refused(dir, 'bad_output_file', 400, `${name} is a link`);
    fs.rmSync(path.join(dir, name));
  }
});

test('no usable workspace, or a core without workspaces, refuses', async () => {
  const dir = LAYOUTS.abcfold();
  for (const answer of [{ active: false, path: null, reason: 'forbidden' }, { active: false, path: null, reason: 'not_configured' }, { active: true, path: path.join(tmp, 'nowhere') }]) {
    workspaceAnswer = () => answer;
    await refused(dir, 'no_workspace');
  }
  workspaceAnswer = () => { throw new Error('disk gone'); };
  const res = await submit(dir);
  assert.strictEqual(res.status, 502);
  assert.ok(!res.text.includes('disk gone'));
  assert.deepStrictEqual(runs(), []);
});
