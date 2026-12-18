// Project members in the owner's storage: what they are given, what stays shut
// to them, and taking it back. Real folders and real ACLs; the member's account
// is a made-up uid, core and the database are stand-ins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { execFileSync } = require('node:child_process');
const access = require('../backend/services/slurmProjectAccess');
const { coreRoles, fakePool } = require('./support');

const MEMBER = 1000 === process.getuid() ? 1001 : 1000;
let top; let pool; let levels; let coreApi;

const at = (...parts) => path.join(top, ...parts);
const dir = (...parts) => { const p = at(...parts); fs.mkdirSync(p, { recursive: true }); fs.chmodSync(p, 0o755); return p; };
const file = (...parts) => { const p = at(...parts); fs.writeFileSync(p, 'x'); fs.chmodSync(p, 0o644); return p; };
const entry = (p, kind = '') => {
  const found = new RegExp(`^${kind}user:${MEMBER}:(...)`, 'm').exec(execFileSync('getfacl', ['-n', '-p', p]).toString());
  return found ? found[1] : null;
};
const ABC = 'module-ABCFold';

test.beforeEach(t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mff-project-')));
  fs.chmodSync(top, 0o755);
  pool = fakePool();
  levels = {};
  coreApi = {
    getProjectWorkspace: async (userId, projectId, options = {}) => {
      const level = levels[projectId] || 'none';
      if (level === 'unavailable') return { active: false, path: null, reason: 'unavailable' };
      if (level === 'write' || (level === 'read' && options.forReading)) return { active: true, path: top, reason: null, can_write: level === 'write' };
      return { active: false, path: null, reason: 'no_access', can_write: false };
    }
  };
});
test.afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

// an ABCFold member job for a project, as the submit route hands it over
async function submit(project, n = 1) {
  levels[project] = 'write';
  const folder = dir(ABC, `project-${project}-U7-J${n}`);
  file(ABC, `project-${project}-U7-J${n}`, 'submit.sh');
  await access.grantMember({ coreApi, pool, checked: { workspace: top, dir: folder, also: [], root: folder }, projectId: project, userId: 7, uid: MEMBER });
  return folder;
}
const tell = (projectId, level) => access.recheck(coreApi, pool, { projectId, userId: 7, access: level });

test('a member gets their folder and passage; everything beside the path is shut, also what comes later', async () => {
  const secret = dir(ABC, 'J1');
  const out = file(ABC, 'J1', 'slurm.out');
  const loose = file('notes.txt');
  const folder = await submit(5);
  assert.strictEqual(entry(folder), 'rwx');
  assert.strictEqual(entry(path.join(folder, 'submit.sh')), 'rw-');
  assert.strictEqual(entry(top), '--x', 'passage, no listing');
  assert.strictEqual(entry(at(ABC)), '--x');
  assert.strictEqual(entry(secret), '---', 'the owner\'s other job, world-readable as it was');
  assert.strictEqual(entry(loose), '---');
  assert.strictEqual(entry(out), null, 'shut at its folder; nothing inside is touched');
  assert.strictEqual(entry(dir(ABC, 'J2')), '---', 'made after the grant');
  assert.strictEqual(entry(file(ABC, 'later.txt')), '---');
  assert.deepStrictEqual(pool.tables.slurm_project_folder.map(r => [r.projectId, r.userId, r.folder, r.access]), [['5', 7, folder, 'write']]);
});

test('something world-readable that cannot be shut stops the grant', async () => {
  dir(ABC);
  // a second hard link is not ours to change, like a file of another account
  fs.linkSync(file(ABC, 'someone-else'), at('second-name'));
  await assert.rejects(submit(5), { reason: 'workdir_permissions' });
});

test('leaving a project takes the access away at once; joining again gives it back', async () => {
  const folder = await submit(5);
  const inside = path.join(folder, 'submit.sh');
  levels[5] = 'none';
  assert.deepStrictEqual(await tell(5, 'none'), { folders: 1, access: 'none' });
  for (const p of [folder, inside, at(ABC), top]) assert.strictEqual(entry(p), '---', p);
  assert.strictEqual(entry(folder, 'default:'), '---');

  levels[5] = 'read';
  await tell(5, 'read');
  assert.strictEqual(entry(folder), 'r-x');
  assert.strictEqual(entry(inside), 'r--');
  assert.strictEqual(entry(at(ABC)), '--x');

  levels[5] = 'write';
  await tell(5, 'write');
  assert.strictEqual(entry(folder), 'rwx');
  assert.strictEqual(entry(inside), 'rw-');
});

test('passage stays while the member still has another project of that owner', async () => {
  const five = await submit(5);
  const six = await submit(6);
  levels[5] = 'none';
  await tell(5, 'none');
  assert.strictEqual(entry(five), '---');
  assert.strictEqual(entry(six), 'rwx');
  assert.strictEqual(entry(at(ABC)), '--x');
  assert.strictEqual(entry(top), '--x');
  levels[6] = 'none';
  await tell(6, 'none');
  assert.strictEqual(entry(top), '---');
});

test('core decides: a notice alone never gives access, and without an answer only takes it', async () => {
  const folder = await submit(5);
  levels[5] = 'write';
  assert.strictEqual((await tell(5, 'none')).access, 'write', 'still a member by another way');
  levels[5] = 'none';
  assert.strictEqual((await tell(5, 'write')).access, 'none');
  assert.strictEqual(entry(folder), '---');
  levels[5] = 'unavailable';
  await assert.rejects(tell(5, 'write'), /cannot say/);
  assert.strictEqual(entry(folder), '---');
  levels[5] = 'write';
  await tell(5, 'write');
  levels[5] = 'unavailable';
  assert.strictEqual((await tell(5, 'none')).access, 'none');
});

test('the recheck takes away what core no longer allows and leaves the rest', async () => {
  const five = await submit(5);
  const six = await submit(6);
  levels[5] = 'none';
  levels[6] = 'unavailable';
  await access.sweep(coreApi, pool);
  assert.strictEqual(entry(five), '---');
  assert.strictEqual(entry(six), 'rwx');
  assert.deepStrictEqual(pool.tables.slurm_project_folder.map(r => r.access), ['none', 'write']);
});

test('a read-only member keeps their read access through the recheck (core is asked about reading too)', async () => {
  const folder = await submit(5);
  levels[5] = 'read';
  await access.sweep(coreApi, pool);
  await access.sweep(coreApi, pool);
  assert.strictEqual(entry(folder), 'r-x');
  assert.strictEqual(entry(path.join(folder, 'submit.sh')), 'r--');
  assert.strictEqual(entry(at(ABC)), '--x');
  assert.deepStrictEqual(pool.tables.slurm_project_folder.map(r => r.access), ['read']);
});

test('a member who is no longer one when the job is submitted gets nothing', async () => {
  const folder = dir(ABC, 'project-5-U7-J1');
  await assert.rejects(access.grantMember({ coreApi, pool, checked: { workspace: top, dir: folder, also: [], root: folder }, projectId: 5, userId: 7, uid: MEMBER }),
    { reason: 'project_not_allowed' });
  assert.strictEqual(entry(folder), null);
  assert.deepStrictEqual(pool.tables.slurm_project_folder, []);
});

test('AlphaPulldown: the member reads their whole folder, writes the run and features, and keeps earlier runs', async () => {
  const mine = ['module-AlphaPulldown', 'project-5', 'u7'];
  const run = n => ({ workspace: top, dir: dir(...mine, 'msa', `run-${n}`), also: [dir(...mine, 'features')], root: at(...mine) });
  const targets = dir(...mine, 'targets');
  const colleague = dir('module-AlphaPulldown', 'project-5', 'u8');
  levels[5] = 'write';
  const first = run(1);
  await access.grantMember({ coreApi, pool, checked: first, projectId: 5, userId: 7, uid: MEMBER });
  assert.strictEqual(entry(targets), 'r-x');
  assert.strictEqual(entry(first.dir), 'rwx');
  assert.strictEqual(entry(colleague), '---');
  const second = run(2);
  await access.grantMember({ coreApi, pool, checked: second, projectId: 5, userId: 7, uid: MEMBER });
  assert.strictEqual(entry(first.dir), 'rwx', 'a run that may still be going keeps its rights');
  assert.strictEqual(entry(second.dir), 'rwx');
  assert.strictEqual(entry(second.also[0]), 'rwx');
  assert.strictEqual(entry(targets), 'r-x');
  levels[5] = 'none';
  await tell(5, 'none');
  for (const p of [at(...mine), first.dir, second.dir, targets, at('module-AlphaPulldown')]) assert.strictEqual(entry(p), '---', p);
});

test('only the science module, through core, may report a change', async () => {
  let from = 'science';
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')({
    ...coreRoles,
    ...coreApi,
    pool,
    authenticateToken: (req, res, next) => { req.user = { id: 1, username: 'owner', roles: [] }; if (from) req.delegatedFrom = from; next(); },
    checkRole: () => (req, res, next) => next()
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const call = body => new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = http.request(`http://127.0.0.1:${server.address().port}/external/project-access`,
      { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } }, res => {
        let out = '';
        res.on('data', c => { out += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
      });
    req.on('error', reject);
    req.end(raw);
  });
  try {
    const good = { projectId: 5, userId: 7, access: 'none' };
    for (from of [null, 'abcfold']) assert.strictEqual((await call(good)).status, 403, String(from));
    from = 'science';
    for (const bad of [{}, { ...good, userId: '7' }, { ...good, access: 'admin' }, { ...good, projectId: '../5' }]) {
      assert.strictEqual((await call(bad)).status, 400, JSON.stringify(bad));
    }
    const nothing = await call(good);
    assert.deepStrictEqual(nothing, { status: 200, body: { success: true, folders: 0, access: 'none' } });
    levels[5] = 'unavailable';
    assert.strictEqual((await call({ ...good, access: 'write' })).status, 503);
  } finally {
    await new Promise(r => server.close(r));
  }
});
