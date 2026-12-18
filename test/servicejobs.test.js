// Service jobs (kind "precompute"): submitted under the backend's own account,
// only for their module and only from folders nobody but the backend can write.
// Real folders and real ACLs in a throwaway library; sbatch is a stand-in.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { coreRoles, setupStubs, fakePool } = require('./support');
const { setupRunAs } = require('./runas-support');

let stubs; let server; let base; let pool; let runas; let top; let library; let runs; let set; let run; let ran; let scancelled;
let who; // { id, username, roles, from }

const mkdir = p => { fs.mkdirSync(p); fs.chmodSync(p, 0o755); return p; };
const put = (p, text = 'x', mode = 0o644) => { fs.writeFileSync(p, text); fs.chmodSync(p, mode); return p; };
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);

function send(method, url, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) };
    const req = http.request(base + url, { method, headers }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out), text: out }));
    });
    req.on('error', reject);
    req.end(raw);
  });
}
const submit = (workDir = run, extra = { kind: 'precompute' }) => send('POST', '/external/jobs', { workDir, jobName: 'msa', ...extra });

async function refused(res, status, reason, what) {
  assert.strictEqual(res.status, status, `${what}: ${res.text}`);
  assert.strictEqual(res.body.reason, reason, `${what}: ${res.text}`);
  assert.match(res.body.message, /Nothing was submitted\./, what);
  assert.deepStrictEqual(lines(ran), [], what);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 0, what);
}

test.beforeEach(async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  stubs = setupStubs();
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mff-lib-')));
  fs.chmodSync(top, 0o755);
  library = mkdir(path.join(top, 'library'));
  // the data store, written by others too
  mkdir(path.join(library, 'features'));
  set = mkdir(path.join(library, 'features', 'human'));
  put(path.join(set, 'P12345.pkl'), 'x', 0o664);
  fs.chmodSync(path.join(library, 'features'), 0o2775);
  fs.chmodSync(set, 0o2775);
  runs = mkdir(path.join(library, 'precompute-runs'));
  run = mkdir(path.join(runs, 'run-3-batch-1'));
  put(path.join(run, 'submit.sh'), '#!/bin/sh\n', 0o755);

  ran = path.join(stubs.dir, 'sbatch.log');
  const sbatch = put(path.join(stubs.dir, 'sbatch'), `#!/bin/sh
echo "$*|umask=$(umask)|secret=$MFF_TEST_SECRET|user=$USER" >> "${ran}"
echo "Submitted batch job 4242"
`, 0o755);
  scancelled = path.join(stubs.dir, 'scancel.log');
  const scancel = put(path.join(stubs.dir, 'scancel'), `#!/bin/sh\necho "$*" >> "${scancelled}"\n`, 0o755);
  const sacct = put(path.join(stubs.dir, 'sacct'),
    '#!/bin/sh\necho \'{"jobs":[{"job_id":4242,"state":{"current":["RUNNING"],"reason":"None"}}]}\'\n', 0o755);
  Object.assign(config, {
    sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent,
    sbatchBin: sbatch, scancelBin: scancel, sacctBin: sacct, alphapulldownLibraryDir: library
  });
  runas = setupRunAs(stubs.dir, { sbatch, scancel });
  acc.invalidateCache();

  // 'carol' has no Slurm association: a service job does not need one
  who = { id: 12, username: 'carol', roles: ['facility_staff'], from: 'alphapulldown' };
  pool = fakePool();
  const coreApi = {
    ...coreRoles,
    pool,
    authenticateToken: (req, res, next) => { req.user = { id: who.id, username: who.username, roles: who.roles }; req.delegatedFrom = who.from; next(); },
    checkRole: () => (req, res, next) => next(),
    getUserWorkspacePath: async () => ({ active: false, path: null, reason: 'none' })
  };
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.afterEach(async () => {
  await new Promise(r => server.close(r));
  stubs.cleanup();
  fs.rmSync(top, { recursive: true, force: true });
  config.alphapulldownLibraryDir = null;
});

test('a precompute job runs under the backend account, without sudo and without its environment', async () => {
  process.env.MFF_TEST_SECRET = 'do-not-pass';
  try {
    const res = await submit();
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.body, { jobId: 4242 });
  } finally {
    delete process.env.MFF_TEST_SECRET;
  }
  assert.deepStrictEqual(lines(ran), [
    `--chdir ${run} --output=slurm.out --error=slurm.err submit.sh|umask=0022|secret=|user=${os.userInfo().username}`
  ]);
  assert.deepStrictEqual(runas.calls(), []);
  assert.deepStrictEqual(pool.tables.slurm_submitted_job,
    [{ jobId: 4242, userId: 12, username: 'carol', jobName: 'msa', workDir: run, runAs: null, kind: 'precompute' }]);
});

test('a library reached through a link may be named either way', async () => {
  const link = path.join(top, 'lib-link');
  fs.symlinkSync(library, link);
  config.alphapulldownLibraryDir = link;
  const named = path.join(link, 'precompute-runs', 'run-3-batch-1');
  const res = await submit(named);
  assert.strictEqual(res.status, 200, res.text);
  assert.ok(lines(ran)[0].startsWith(`--chdir ${named} `), lines(ran)[0]);
});

test('only alphapulldown may ask for it, and only known kinds exist', async () => {
  who.from = 'abcfold';
  who.username = 'alice';
  await refused(await submit(), 403, 'caller_not_allowed', 'abcfold');
  who.from = undefined;
  await refused(await submit(), 403, 'caller_not_allowed', 'a direct call');
  who.from = 'alphapulldown';
  for (const kind of ['other', '', ['precompute'], 'toString', 1]) {
    await refused(await submit(run, { kind }), 400, 'bad_kind', JSON.stringify(kind));
  }
});

test('without a library setting there are no service jobs', async () => {
  config.alphapulldownLibraryDir = null;
  await refused(await submit(), 503, 'service_not_configured', 'no setting');
  config.alphapulldownLibraryDir = path.join(top, 'gone');
  await refused(await submit(), 503, 'service_not_configured', 'missing folder');
});

test('only a precompute run folder, by its real path', async () => {
  const outside = mkdir(path.join(top, 'run-3-batch-1'));
  put(path.join(outside, 'submit.sh'));
  const other = mkdir(path.join(runs, 'mine'));
  put(path.join(other, 'submit.sh'));
  const inStore = mkdir(path.join(set, 'run-3-batch-1'));
  put(path.join(inStore, 'submit.sh'));
  const second = path.join(runs, 'run-9-batch-9');
  fs.symlinkSync(run, second);
  const around = path.join(top, 'around');
  fs.symlinkSync(runs, around);
  const cases = {
    'the library': library,
    'the data store': inStore,
    'the runs folder': runs,
    'another name': other,
    'outside the library': outside,
    'below a run': `${run}/..`,
    'a link to a run': second,
    'a way round through a link': path.join(around, 'run-3-batch-1'),
    'a relative path': 'precompute-runs/run-3-batch-1',
    'not there': path.join(runs, 'run-4-batch-1')
  };
  for (const [what, workDir] of Object.entries(cases)) await refused(await submit(workDir), 403, 'workdir_not_allowed', what);
});

test('nothing on the way or in the run folder may be writable by others', async () => {
  const entry = put(path.join(run, 'proteins.txt'));
  const nested = mkdir(path.join(run, 'input'));
  const deep = put(path.join(nested, 'a.fasta'));
  const targets = [top, library, runs, run, entry, nested, deep, path.join(run, 'submit.sh')];
  for (const target of targets) {
    const { mode } = fs.statSync(target);
    for (const bit of [0o020, 0o002]) {
      fs.chmodSync(target, (mode & 0o777) | bit);
      await refused(await submit(), 403, 'service_folder_unsafe', `${path.relative(top, target)} +${bit.toString(8)}`);
    }
    fs.chmodSync(target, mode & 0o777);
  }
  assert.strictEqual((await submit()).status, 200);
});

test('no links, hard links or other accounts\' write permission', async () => {
  const outside = put(path.join(top, 'elsewhere'));
  for (const [what, make] of Object.entries({
    'a link in the run folder': p => fs.symlinkSync(outside, p),
    'a hard link in the run folder': p => fs.linkSync(outside, p)
  })) {
    const p = path.join(run, 'x');
    make(p);
    await refused(await submit(), 403, 'service_folder_unsafe', what);
    fs.rmSync(p);
  }
  for (const target of [library, runs, run, path.join(run, 'submit.sh')]) {
    execFileSync('setfacl', ['-m', 'u:65534:rwx', target]);
    await refused(await submit(), 403, 'service_folder_unsafe', `ACL on ${path.basename(target)}`);
    execFileSync('setfacl', ['-b', target]);
  }
  for (const target of [library, runs, run]) {
    execFileSync('setfacl', ['-d', '-m', 'u:65534:rwx', target]);
    await refused(await submit(), 403, 'service_folder_unsafe', `default ACL on ${path.basename(target)}`);
    execFileSync('setfacl', ['-b', target]);
  }
  // a default ACL that only lets others read is fine, and the data store may
  // give write access as it likes
  execFileSync('setfacl', ['-d', '-m', 'u:65534:r-x', run]);
  execFileSync('setfacl', ['-m', 'u:65534:rwx', set]);
  execFileSync('setfacl', ['-d', '-m', 'u:65534:rwx', set]);
  assert.strictEqual((await submit()).status, 200);
});

test('the script and the output files must be ordinary files', async () => {
  const script = path.join(run, 'submit.sh');
  fs.rmSync(script);
  await refused(await submit(), 400, 'bad_script', 'no script');
  mkdir(script);
  await refused(await submit(), 400, 'bad_script', 'a folder as script');
  fs.rmdirSync(script);
  put(script);
  mkdir(path.join(run, 'slurm.out'));
  await refused(await submit(), 400, 'bad_output_file', 'a folder as slurm.out');
});

test('a failing sbatch is reported and nothing is recorded', async () => {
  put(config.sbatchBin, '#!/bin/sh\necho "no such partition" >&2\nexit 1\n', 0o755);
  const res = await submit();
  assert.strictEqual(res.status, 400, res.text);
  assert.match(res.body.message, /sbatch failed: no such partition/);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 0);
});

test('status and cancel belong to the module, not to whoever started it', async () => {
  assert.strictEqual((await submit()).status, 200);

  // the starter, but not through alphapulldown
  for (const from of [undefined, 'abcfold']) {
    who = { id: 12, username: 'alice', roles: ['facility_user'], from };
    for (const [method, url] of [['GET', '/external/jobs/4242'], ['POST', '/external/jobs/4242/cancel']]) {
      const res = await send(method, url);
      assert.strictEqual(res.status, 403, `${from} ${url}: ${res.text}`);
      assert.strictEqual(res.body.error, 'Not your job', res.text);
    }
  }
  assert.deepStrictEqual(lines(scancelled), []);

  // another user, not a Slurm user, through alphapulldown
  who = { id: 99, username: 'ghost', roles: ['facility_user'], from: 'alphapulldown' };
  const status = await send('GET', '/external/jobs/4242');
  assert.strictEqual(status.status, 200, status.text);
  assert.strictEqual(status.body.state, 'RUNNING');
  const cancel = await send('POST', '/external/jobs/4242/cancel');
  assert.strictEqual(cancel.status, 200, cancel.text);
  assert.deepStrictEqual(lines(scancelled), ['4242']);
  assert.deepStrictEqual(runas.calls(), []);

  // an administrator may from anywhere
  who = { id: 1, username: 'alice', roles: ['administrator'], from: undefined };
  assert.strictEqual((await send('GET', '/external/jobs/4242')).status, 200);
});

// ---- requeued jobs -------------------------------------------------------

// accounting's latest record, and what the controller says now
function slurmSays(recorded, controller) {
  put(config.sacctBin, `#!/bin/sh\necho '${JSON.stringify({ jobs: [{ job_id: 4242, state: { current: [recorded], reason: 'None' }, restart_cnt: 0, time: { submission: 100, start: 110, end: 120 } }] })}'\n`, 0o755);
  const answer = controller === 'down'
    ? 'echo "slurm_load_jobs error: Unable to contact slurm controller" >&2; exit 1'
    : `echo '${JSON.stringify({ jobs: controller ? [{ job_id: 4242, requeue: true, restart_cnt: 1, state_reason: 'BeginTime', start_time: { number: 999 }, job_state: controller }] : [], errors: [] })}'`;
  put(config.scontrolBin, `#!/bin/sh\n[ "$1 $2 $3 $4" = "show job 4242 --json" ] || exit 9\n${answer}\n`, 0o755);
}

test('a job requeued after a preemption or node failure is not reported finished, and can be cancelled', async () => {
  assert.strictEqual((await submit()).status, 200);
  const cases = [
    ['PREEMPTED', ['PENDING', 'COMPLETING'], 'PENDING', null],
    ['PREEMPTED', ['PENDING'], 'PENDING', null],
    ['NODE_FAIL', ['RUNNING'], 'RUNNING', 999],
    ['PREEMPTED', ['PREEMPTED', 'COMPLETING'], 'COMPLETING', null]
  ];
  for (const [recorded, controller, state, startedAt] of cases) {
    slurmSays(recorded, controller);
    const res = await send('GET', '/external/jobs/4242');
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.body, { jobId: 4242, state, reason: 'BeginTime', exitCode: null, submittedAt: 100, startedAt, endedAt: null, restarts: 1 });
    const cancel = await send('POST', '/external/jobs/4242/cancel');
    assert.strictEqual(cancel.status, 200, `${recorded} ${controller}: ${cancel.text}`);
  }
  assert.strictEqual(lines(scancelled).length, cases.length);
});

test('a job that really ended stays ended', async () => {
  assert.strictEqual((await submit()).status, 200);
  const cases = [
    ['PREEMPTED', null], // forgotten by the controller
    ['PREEMPTED', ['PREEMPTED']],
    ['CANCELLED', ['CANCELLED', 'COMPLETING']],
    ['COMPLETED', ['COMPLETED']],
    ['COMPLETED', 'down']
  ];
  for (const [recorded, controller] of cases) {
    slurmSays(recorded, controller);
    const res = await send('GET', '/external/jobs/4242');
    assert.strictEqual(res.body.state, recorded, `${recorded} ${controller}: ${res.text}`);
    assert.strictEqual(res.body.endedAt, 120);
    assert.strictEqual((await send('POST', '/external/jobs/4242/cancel')).status, 409);
  }
  assert.deepStrictEqual(lines(scancelled), []);
});

test('when the controller cannot say whether a preempted job was requeued, there is no answer', async () => {
  assert.strictEqual((await submit()).status, 200);
  slurmSays('PREEMPTED', 'down');
  assert.strictEqual((await send('GET', '/external/jobs/4242')).status, 502);
  assert.strictEqual((await send('POST', '/external/jobs/4242/cancel')).status, 502);
  assert.deepStrictEqual(lines(scancelled), []);
});

test('alphapulldown gets no say over ordinary jobs of other users', async () => {
  pool.tables.slurm_submitted_job.push({ jobId: 4242, userId: 10, username: 'alice', runAs: 'alice' });
  who = { id: 12, username: 'alice', roles: ['facility_user'], from: 'alphapulldown' };
  const res = await send('POST', '/external/jobs/4242/cancel');
  assert.strictEqual(res.status, 403, res.text);
  assert.deepStrictEqual(lines(scancelled), []);
  assert.deepStrictEqual(runas.calls(), []);
});
