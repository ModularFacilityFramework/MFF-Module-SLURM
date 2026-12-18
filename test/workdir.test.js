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
const { coreRoles, setupStubs, fakePool } = require('./support');
const { setupRunAs } = require('./runas-support');

let stubs; let server; let base; let pool; let tmp; let storage; let ran; let who; let workspaceAnswer; let projectAnswer;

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
  alphapulldown: () => job(path.join(ws(), 'module-AlphaPulldown', 'P3', 'msa', 'run-12'), ['submit.sh', 'run_one.sh', 'capture_env.py']),
  bindcraft2: () => job(path.join(ws(), 'module-BindCraft2', 'campaign-1', 'run-1'))
};

test.beforeEach(async t => {
  t.mock.method(console, 'error', () => {});
  makeStorage();
  stubs = setupStubs();
  ran = path.join(stubs.dir, 'sbatch.log');
  const sbatch = path.join(stubs.dir, 'sbatch');
  fs.writeFileSync(sbatch, `#!/bin/sh\necho "$*" >> "${ran}"\necho "Submitted batch job 4242"\n`, { mode: 0o755 });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent });
  setupRunAs(stubs.dir, { sbatch });
  acc.invalidateCache();
  who = { delegatedFrom: 'abcfold' };
  workspaceAnswer = user => ({ active: true, path: ws(user.id), reason: null });
  pool = fakePool();
  // project 5 belongs to user 11; alice (10) may write in it
  projectAnswer = (user, id) => (String(id) === '5'
    ? { active: true, path: ws(11), reason: null, owner_id: 11, can_write: true }
    : { active: false, path: null, reason: 'no_access', can_write: false });
  const coreApi = {
    ...coreRoles,
    pool,
    authenticateToken: (req, res, next) => {
      req.user = { id: 10, username: 'alice', roles: who.roles || ['facility_user'], ...(who.backgroundBy ? { backgroundBy: who.backgroundBy } : {}) };
      if (who.delegatedFrom !== undefined) req.delegatedFrom = who.delegatedFrom;
      next();
    },
    checkRole: () => (req, res, next) => next(),
    getUserWorkspacePath: async user => workspaceAnswer(user),
    getProjectWorkspace: async (user, id) => projectAnswer(user, id)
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

function submit(workDir, headers = {}, extra = {}) {
  const data = JSON.stringify({ workDir, jobName: 'j', ...extra });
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
async function refused(workDir, reason, status = 403, label = workDir, extra = {}) {
  const before = runs().length;
  const res = await submit(workDir, {}, extra);
  assert.strictEqual(res.status, status, `${label}: ${res.text}`);
  assert.strictEqual(res.body.reason, reason, `${label}: ${res.text}`);
  assert.match(res.body.message, /Nothing was submitted\./);
  assert.strictEqual(runs().length, before, `${label}: sbatch ran`);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, before, `${label}: recorded`);
}

test('exactly these three modules, each with its own folder', () => {
  assert.deepStrictEqual(CALLER_BASES, { abcfold: 'module-ABCFold', alphapulldown: 'module-AlphaPulldown', bindcraft2: 'module-BindCraft2' });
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

// ---- jobs in a project: the owner's storage -----------------------------

const PROJECT_LAYOUTS = {
  abcfold: () => job(path.join(ws(11), 'module-ABCFold', 'project-5-U10-J1')),
  alphapulldown: () => job(path.join(ws(11), 'module-AlphaPulldown', 'project-5', 'u10', 'msa', 'run-1')),
  bindcraft2: () => job(path.join(ws(11), 'module-BindCraft2', 'project-5', 'u10', 'campaign-1'))
};

async function memberFolderPasses(name) {
  who = { delegatedFrom: name };
  const dir = PROJECT_LAYOUTS[name]();
  await refused(dir, 'workdir_not_allowed');
  const res = await submit(dir, {}, { projectId: 5 });
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(chdirOf(runs()[0]), dir);
  assert.strictEqual(pool.tables.slurm_submitted_job[0].workDir, dir);
}
test('abcfold: a member\'s project folder in the owner\'s workspace is accepted with projectId only', () => memberFolderPasses('abcfold'));
test('alphapulldown: a member\'s project folder in the owner\'s workspace is accepted with projectId only', () => memberFolderPasses('alphapulldown'));
test('bindcraft2: a member\'s project folder in the owner\'s workspace is accepted with projectId only', () => memberFolderPasses('bindcraft2'));

test('a member needs no storage of their own', async () => {
  workspaceAnswer = () => ({ active: false, path: null, reason: 'forbidden' });
  const dir = PROJECT_LAYOUTS.abcfold();
  const res = await submit(dir, {}, { projectId: '5' });
  assert.strictEqual(res.status, 200, res.text);
});

test('nothing else in the owner\'s workspace is accepted, projectId or not', async () => {
  const folders = [
    path.join('module-ABCFold', 'J3'),                      // the owner's private job
    path.join('module-ABCFold', 'project-6-U10-J1'),        // another project
    path.join('module-ABCFold', 'project-5-U12-J1'),        // another member
    path.join('module-ABCFold', 'project-5-U100-J1'),
    path.join('module-ABCFold', 'project-55-U10-J1'),
    path.join('module-ABCFold', 'project-5-U10-J1', 'sub'),
    path.join('module-AlphaPulldown', 'project-5-U10-J1')   // another module's base
  ];
  for (const folder of folders) await refused(job(path.join(ws(11), folder)), 'workdir_not_allowed', 403, folder, { projectId: 5 });
  who = { delegatedFrom: 'alphapulldown' };
  for (const folder of [['P1', 'msa', 'run-1'], ['project-5', 'u12', 'msa', 'run-1'], ['project-6', 'u10', 'msa', 'run-1'], ['project-5', 'u10']]) {
    await refused(job(path.join(ws(11), 'module-AlphaPulldown', ...folder)), 'workdir_not_allowed', 403, folder.join('/'), { projectId: 5 });
  }
});

test('a link out of the project folder is judged by where it leads', async () => {
  const secret = job(path.join(ws(11), 'module-ABCFold', 'J3'));
  const link = path.join(ws(11), 'module-ABCFold', 'project-5-U10-J2');
  fs.symlinkSync(secret, link);
  await refused(link, 'workdir_not_allowed', 403, link, { projectId: 5 });
});

test('without write access, without the project service or with a bad id nothing runs', async () => {
  const dir = PROJECT_LAYOUTS.abcfold();
  projectAnswer = () => ({ active: false, path: null, reason: 'no_access', can_write: false });
  await refused(dir, 'project_not_allowed', 403, 'no access', { projectId: 5 });
  projectAnswer = () => ({ active: true, path: ws(11), reason: null, can_write: false });
  await refused(dir, 'project_not_allowed', 403, 'read only', { projectId: 5 });
  projectAnswer = () => ({ active: false, path: null, reason: 'unavailable' });
  await refused(dir, 'project_unavailable', 503, 'unavailable', { projectId: 5 });
  projectAnswer = () => ({ active: false, path: null, reason: 'forbidden' });
  await refused(dir, 'no_workspace', 403, 'owner without storage', { projectId: 5 });
  for (const projectId of ['../5', '5/6', '.*', '', 0, -1, 1.5, true, {}]) {
    await refused(dir, 'bad_project_id', 400, JSON.stringify(projectId), { projectId });
  }
});

test('the submitter\'s own folder still works when a projectId is sent', async () => {
  projectAnswer = () => { throw new Error('not to be asked'); };
  const res = await submit(LAYOUTS.abcfold(), {}, { projectId: 5 });
  assert.strictEqual(res.status, 200, res.text);
});

test('a submit also rechecks the folders given before: someone gone from the project loses them', async () => {
  const res = await submit(PROJECT_LAYOUTS.abcfold(), {}, { projectId: 5 });
  assert.strictEqual(res.status, 200, res.text);
  assert.deepStrictEqual(pool.tables.slurm_project_folder.map(r => r.access), ['write']);
  projectAnswer = () => ({ active: false, path: null, reason: 'no_access', can_write: false });
  assert.strictEqual((await submit(LAYOUTS.abcfold())).status, 200);
  for (let i = 0; i < 100 && pool.tables.slurm_project_folder[0].access !== 'none'; i++) await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(pool.tables.slurm_project_folder[0].access, 'none');
});

// ---- an administrator continues somebody else's run ---------------------

// bob (user 11) has sent a job from this folder before
const earlier = (workDir, userId = 11) => pool.tables.slurm_submitted_job.push({ jobId: 7, userId, username: 'alice', workDir, runAs: 'alice' });
const screenBatch = (n, ...under) => job(path.join(ws(11), 'module-AlphaPulldown', ...(under.length ? under : ['P3']), 'screen', 'screen-2', `batch-${n}`));
const asAdmin = () => { who = { delegatedFrom: 'alphapulldown', roles: ['administrator'] }; };
const last = () => pool.tables.slurm_submitted_job[pool.tables.slurm_submitted_job.length - 1];

test('an administrator continues another\'s run: the same folder or one beside it, and it stays theirs', async () => {
  asAdmin();
  const first = screenBatch(1);
  earlier(first);
  for (const dir of [first, screenBatch(2)]) {
    const res = await submit(dir);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(chdirOf(runs()[runs().length - 1]), dir);
    assert.deepStrictEqual([last().userId, last().username, last().runAs], [11, 'alice', 'alice']);
  }
});

test('nobody else may, and only folders already known to be that person\'s', async () => {
  const first = screenBatch(1);
  earlier(first);
  who = { delegatedFrom: 'alphapulldown' };
  await refused2(first);
  who = { delegatedFrom: 'alphapulldown', roles: ['facility_staff'] };
  await refused2(first);
  asAdmin();
  await refused2(job(path.join(ws(11), 'module-AlphaPulldown', 'P3', 'screen', 'screen-9', 'batch-1')));
  // directly in the module's base a neighbour says nothing about whose it is
  who = { delegatedFrom: 'abcfold', roles: ['administrator'] };
  pool.tables.slurm_submitted_job.push({ jobId: 8, userId: 11, username: 'alice', workDir: job(path.join(ws(11), 'module-ABCFold', 'J1')), runAs: 'alice' });
  await refused2(job(path.join(ws(11), 'module-ABCFold', 'J2')));
});

async function refused2(dir, extra = {}) {
  const before = runs().length;
  const res = await submit(dir, {}, extra);
  assert.strictEqual(res.status, 403, `${dir}: ${res.text}`);
  assert.strictEqual(res.body.reason, 'workdir_not_allowed', res.text);
  assert.strictEqual(runs().length, before);
}

test('a member\'s run in the owner\'s storage is continued as the member, with the projectId', async () => {
  asAdmin();
  const dir = screenBatch(1, 'project-5', 'u12');
  earlier(dir, 12);
  await refused2(dir);
  await refused2(dir, { projectId: 6 });
  const res = await submit(dir, {}, { projectId: 5 });
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(last().userId, 12);
  assert.deepStrictEqual(pool.tables.slurm_project_folder.map(r => [r.userId, r.folder]), [[12, dir]]);
});
