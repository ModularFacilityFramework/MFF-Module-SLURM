// Jobs run as the submitting user's own account. The real launcher, the real
// module code and real ACLs on throwaway folders; sudo, the account database,
// core and Slurm are stand-ins (runas-support.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const runAs = require('../backend/services/slurmRunAs');
const { coreRoles, setupStubs, fakePool } = require('./support');
const { setupRunAs, LAUNCHER } = require('./runas-support');

let stubs; let as; let pool; let server; let base; let workspace; let jobDir; let sbatchLog; let scancelLog; let who; let caller;

const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);
const acl = p => execFileSync('getfacl', ['-c', '-n', '-p', p]).toString();
const OTHER = 1000; // the uid the stand-ins give the user's account
const mine = new RegExp(`^user:${OTHER}:`, 'm');

test.beforeEach(async t => {
  t.mock.method(console, 'error', () => {});
  stubs = setupStubs();
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mff-ws-')));
  fs.chmodSync(workspace, 0o755);
  jobDir = path.join(workspace, 'module-ABCFold', 'J1');
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'submit.sh'), '#!/bin/sh\n');
  sbatchLog = path.join(stubs.dir, 'sbatch.log');
  scancelLog = path.join(stubs.dir, 'scancel.log');
  const sbatch = path.join(stubs.dir, 'sbatch');
  fs.writeFileSync(sbatch, `#!/bin/sh\necho "$*" >> "${sbatchLog}"\nenv > "${stubs.dir}/sbatch.env"\necho "Submitted batch job 4242"\n`, { mode: 0o755 });
  const scancel = path.join(stubs.dir, 'scancel');
  fs.writeFileSync(scancel, `#!/bin/sh\necho "$*" >> "${scancelLog}"\n`, { mode: 0o755 });
  const sacct = path.join(stubs.dir, 'sacct');
  fs.writeFileSync(sacct, '#!/bin/sh\necho \'{"jobs":[{"job_id":4242,"state":{"current":["RUNNING"]}}]}\'\n', { mode: 0o755 });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, sacctBin: sacct, scancelBin: scancel });
  as = setupRunAs(stubs.dir, { sbatch, scancel });
  acc.invalidateCache();
  pool = fakePool();
  who = { id: 10, username: 'alice', roles: ['facility_user'] };
  caller = 'abcfold';
  const coreApi = {
    ...coreRoles,
    pool,
    authenticateToken: (req, res, next) => { req.user = { ...who }; req.delegatedFrom = caller; next(); },
    checkRole: () => (req, res, next) => next(),
    getUserWorkspacePath: async () => ({ active: true, path: workspace, reason: null })
  };
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.afterEach(async () => {
  await new Promise(r => server.close(r));
  stubs.cleanup();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function call(method, url, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.end(raw);
  });
}
const submit = () => call('POST', '/external/jobs', { workDir: jobDir, jobName: 'fold' });

// The launcher alone, as the stand-in sudo runs it.
function launcher(request, { name = 'alice', args = [] } = {}) {
  const input = typeof request === 'string' ? request : JSON.stringify({ protocol: runAs.PROTOCOL, ...request });
  const done = spawnSync(args.length ? '/usr/bin/python3' : as.sudoBin,
    args.length ? ['-I', LAUNCHER, ...args] : ['-n', '-u', name, '--', as.launcherPath], { input });
  return JSON.parse(done.stdout.toString().trim().split('\n').pop());
}
const reason = (request, options) => {
  const reply = launcher(request, options);
  return reply.ok ? 'ok' : reply.reason;
};

// ---- passage above the job folder ---------------------------------------

test('granting a job folder never lowers what the user already has on a folder above it', async () => {
  const project = path.join(workspace, 'module-ABCFold');
  execFileSync('setfacl', ['-m', `u:${OTHER}:rw-`, project]);
  await require('../backend/services/slurmFolderAccess').grant({ workspace, dir: jobDir, uid: OTHER });
  assert.match(acl(project), new RegExp(`^user:${OTHER}:rwx`, 'm'));
  assert.match(acl(workspace), new RegExp(`^user:${OTHER}:--x`, 'm'));
});

// ---- the launcher -------------------------------------------------------

test('launcher: root, system, service and administrator accounts are refused', () => {
  const cases = [
    ['root', { uid: 0 }], ['sys', { uid: 999 }], ['slurm', {}], ['munge', {}],
    ['g0', { gids: [100, 0] }],
    ['sudoer', { groups: ['users', 'sudo'] }],
    ['wheel1', { groups: ['wheel'] }],
    ['docker1', { groups: ['docker'] }],
    ['da1', { groups: ['EXAMPLE\\Domain Admins'] }],
    ['da2', { groups: ['domain_admins'] }],
    ['da3', { groups: ['DomainAdmins@example.org'] }]
  ];
  for (const [name, account] of cases) {
    as.account(name, account);
    assert.strictEqual(reason({ action: 'check' }, { name }), 'account_not_allowed', name);
  }
  as.account('ordinary', { groups: ['users', 'Domain Users', 'video'] });
  assert.strictEqual(reason({ action: 'check' }, { name: 'ordinary' }), 'ok');
});

test('launcher: root may exempt a named administrator account, never root or a system account', () => {
  as.account('boss', { groups: ['sudo'] });
  as.account('root', { uid: 0 });
  as.configure({ allowAdminAccounts: ['boss', 'root'], refusedAccounts: ['alice'] });
  assert.strictEqual(reason({ action: 'check' }, { name: 'boss' }), 'ok');
  assert.strictEqual(reason({ action: 'check' }, { name: 'root' }), 'account_not_allowed');
  assert.strictEqual(reason({ action: 'check' }), 'account_not_allowed', 'refusedAccounts');
});

test('launcher: an ordinary account needs nothing set up by its owner', () => {
  as.account('newbie');
  assert.strictEqual(reason({ action: 'check' }, { name: 'newbie' }), 'ok');
  assert.deepStrictEqual(fs.readdirSync(path.join(as.state, 'home', 'newbie')), []);
});

test('launcher: bad requests, arguments, versions and configuration', () => {
  assert.strictEqual(reason('not json'), 'bad_request');
  assert.strictEqual(reason('[]'), 'bad_request');
  assert.strictEqual(reason({ action: 'shell' }), 'bad_request');
  assert.strictEqual(reason({ action: 'check', protocol: 99 }), 'launcher_outdated');
  assert.strictEqual(reason({ action: 'check' }, { args: ['--help'] }), 'bad_request');
  for (const jobId of ['1', '1;id', -1, 0, true, 1.5, null]) {
    assert.strictEqual(reason({ action: 'cancel', jobId }), 'bad_request', String(jobId));
  }
  assert.deepStrictEqual(lines(scancelLog), []);
  assert.strictEqual(reason({ action: 'submit', workDir: 'relative' }), 'bad_request');
  as.configure({ sbatch: 'sbatch' });
  assert.strictEqual(reason({ action: 'submit', workDir: jobDir }), 'launcher_config', 'a program by name only');
  fs.chmodSync(path.join(as.state, 'launch.json'), 0o666);
  assert.strictEqual(reason({ action: 'check' }), 'launcher_config', 'a configuration others can change');
  assert.deepStrictEqual(lines(sbatchLog), []);
});

test('launcher: only an ordinary submit.sh and ordinary output files', () => {
  const out = path.join(jobDir, 'slurm.out');
  fs.symlinkSync('/etc/passwd', out);
  assert.strictEqual(reason({ action: 'submit', workDir: jobDir }), 'bad_output_file');
  fs.rmSync(out);
  fs.rmSync(path.join(jobDir, 'submit.sh'));
  assert.strictEqual(reason({ action: 'submit', workDir: jobDir }), 'bad_script');
  fs.symlinkSync('/etc/passwd', path.join(jobDir, 'submit.sh'));
  assert.strictEqual(reason({ action: 'submit', workDir: jobDir }), 'bad_script');
  assert.strictEqual(reason({ action: 'submit', workDir: '/nonexistent' }), 'no_folder_access');
  assert.deepStrictEqual(lines(sbatchLog), []);
});

// The copy in the repository, run directly with its real account lookup.
test('launcher: run directly, the real one answers one line of JSON', () => {
  const done = spawnSync(LAUNCHER, [], { input: JSON.stringify({ protocol: runAs.PROTOCOL, action: 'nothing' }) });
  const reply = JSON.parse(done.stdout.toString());
  assert.deepStrictEqual([reply.protocol, reply.ok, reply.reason], [runAs.PROTOCOL, false, 'bad_request']);
});

test('the installed copy of the previous version is refused as outdated', () => {
  assert.strictEqual(runAs.PROTOCOL, 2);
  assert.strictEqual(reason({ action: 'check', protocol: 1 }), 'launcher_outdated');
  assert.match(fs.readFileSync(LAUNCHER, 'utf8'), /^PROTOCOL = 2$/m);
});

// ---- submission through the module --------------------------------------

test('a job goes through sudo as the user, with none of the backend\'s environment', async () => {
  process.env.MFF_BACKEND_SECRET = 'do-not-pass';
  const res = await submit().finally(() => delete process.env.MFF_BACKEND_SECRET);
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(res.body, { jobId: 4242 });
  assert.deepStrictEqual([...new Set(as.calls())], [`-n -u alice -- ${as.launcherPath}`]);
  assert.strictEqual(lines(sbatchLog)[0], `--chdir ${jobDir} --output=slurm.out --error=slurm.err submit.sh`);
  const env = fs.readFileSync(path.join(stubs.dir, 'sbatch.env'), 'utf8');
  assert.ok(!env.includes('do-not-pass'), env);
  assert.match(env, new RegExp(`^HOME=${path.join(as.state, 'home', 'alice')}$`, 'm'));
  assert.match(env, /^USER=alice$/m);
  assert.strictEqual(pool.tables.slurm_submitted_job[0].runAs, 'alice');
});

test('the user\'s account gets the job folder, and nothing a link in it points to', async () => {
  const secret = path.join(stubs.dir, 'secret');
  const secretDir = path.join(stubs.dir, 'secrets');
  fs.writeFileSync(secret, 'x', { mode: 0o600 });
  fs.mkdirSync(secretDir, { mode: 0o700 });
  fs.symlinkSync(secret, path.join(jobDir, 'to-file'));
  fs.symlinkSync(secretDir, path.join(jobDir, 'to-folder'));
  fs.linkSync(secret, path.join(jobDir, 'hard'));
  fs.mkdirSync(path.join(jobDir, 'inputs'));
  fs.writeFileSync(path.join(jobDir, 'inputs', 'a.json'), '{}');
  const sibling = path.join(workspace, 'module-ABCFold', 'J2');
  fs.mkdirSync(sibling);

  assert.strictEqual((await submit()).status, 200);
  for (const p of [jobDir, path.join(jobDir, 'inputs')]) {
    assert.match(acl(p), new RegExp(`^user:${OTHER}:rwx$`, 'm'), p);
    assert.match(acl(p), new RegExp(`^default:user:${OTHER}:rwx$`, 'm'), p);
    assert.match(acl(p), new RegExp(`^default:user:${process.getuid()}:rwx$`, 'm'), p);
  }
  for (const f of ['submit.sh', 'inputs/a.json']) assert.match(acl(path.join(jobDir, f)), new RegExp(`^user:${OTHER}:rw-$`, 'm'), f);
  for (const p of [workspace, path.join(workspace, 'module-ABCFold')]) {
    assert.match(acl(p), new RegExp(`^user:${OTHER}:--x$`, 'm'), p);
    assert.ok(!acl(p).includes('default:'), p);
  }
  for (const p of [secret, secretDir, sibling]) assert.ok(!mine.test(acl(p)), `${p}: ${acl(p)}`);

  // what is made later gets it too, and the backend keeps access to it
  fs.mkdirSync(path.join(jobDir, 'out'), { mode: 0o755 });
  assert.match(acl(path.join(jobDir, 'out')), new RegExp(`^user:${OTHER}:rwx`, 'm'));
  assert.strictEqual((await submit()).status, 200, 'a second submission from the same folder');
});

test('an AlphaPulldown job also gets its project\'s features folder, and no other', async () => {
  const project = path.join(workspace, 'module-AlphaPulldown', 'P3');
  const run = path.join(project, 'msa', 'run-12');
  const features = path.join(project, 'features');
  const models = path.join(project, 'models');
  const otherProject = path.join(workspace, 'module-AlphaPulldown', 'P4', 'features');
  for (const d of [run, features, models, otherProject]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(run, 'submit.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(features, 'old.pkl'), 'x');
  const outside = path.join(stubs.dir, 'shared-set');
  fs.writeFileSync(outside, 'x');
  fs.symlinkSync(outside, path.join(features, 'linked'));
  caller = 'alphapulldown';
  const res = await call('POST', '/external/jobs', { workDir: run });
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  for (const d of [run, features]) assert.match(acl(d), new RegExp(`^user:${OTHER}:rwx$`, 'm'), d);
  assert.match(acl(path.join(features, 'old.pkl')), new RegExp(`^user:${OTHER}:rw-$`, 'm'));
  for (const d of [project, path.join(project, 'msa')]) assert.match(acl(d), new RegExp(`^user:${OTHER}:--x$`, 'm'), d);
  for (const d of [models, otherProject, outside]) assert.ok(!mine.test(acl(d)), `${d}: ${acl(d)}`);
});

async function refused(status, why) {
  const res = await submit();
  assert.strictEqual(res.status, status, JSON.stringify(res.body));
  assert.strictEqual(res.body.reason, why);
  assert.match(res.body.message, /Nothing was submitted\.$/);
  assert.deepStrictEqual(lines(sbatchLog), []);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 0);
  assert.ok(!mine.test(acl(jobDir)), 'the folder was not opened to anyone');
  return res.body.message;
}

test('a user who has never done anything on the server can submit, and so can a renamed one', async () => {
  assert.deepStrictEqual(fs.readdirSync(path.join(as.state, 'home', 'alice')), []);
  assert.strictEqual((await submit()).status, 200);
  assert.deepStrictEqual(as.calls().slice(-1), [`-n -u alice -- ${as.launcherPath}`]);
});

test('an administrator account that root has listed can submit', async () => {
  as.account('alice', { groups: ['sudo'] });
  as.configure({ sbatch: path.join(stubs.dir, 'sbatch'), allowAdminAccounts: ['alice'] });
  assert.strictEqual((await submit()).status, 200);
});

test('no such account on the server', async () => {
  fs.writeFileSync(stubs.getent, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  await refused(403, 'no_unix_account');
  assert.deepStrictEqual(as.calls(), []);
});

test('an account differing only in capitals is not the user\'s account', async () => {
  fs.writeFileSync(stubs.getent, '#!/bin/sh\necho "Alice:x:1000:1000::/home/Alice:/bin/bash"\n', { mode: 0o755 });
  await refused(403, 'no_unix_account');
});

test('names that sudo would read otherwise never reach it', async () => {
  for (const name of ['#0', '0', '-u', 'a b', '', 'x;id']) {
    assert.strictEqual(await runAs.lookupAccount(name), null, name);
    await assert.rejects(runAs.launch(name, { action: 'check' }), { reason: 'no_unix_account' }, name);
  }
  assert.deepStrictEqual(as.calls(), []);
});

test('an administrator account is refused', async () => {
  as.account('alice', { groups: ['sudo'] });
  await refused(403, 'account_not_allowed');
});

test('no sudo rule, no launcher, or a launcher others can change: nothing runs as anyone', async () => {
  fs.writeFileSync(path.join(as.state, 'no-rule-alice'), '');
  await refused(503, 'launcher_unavailable');
  fs.rmSync(path.join(as.state, 'no-rule-alice'));
  const before = as.calls().length;
  fs.chmodSync(as.launcherPath, 0o775);
  await refused(503, 'launcher_unavailable');
  fs.chmodSync(as.launcherPath, 0o755);
  config.launcherOwner = 0; // as in production: ours is not root's
  await refused(503, 'launcher_unavailable');
  config.launcherOwner = process.getuid();
  fs.rmSync(as.launcherPath);
  await refused(503, 'launcher_unavailable');
  assert.strictEqual(as.calls().length, before, 'sudo was not run');
});

test('a job folder that cannot be opened to the account: nothing submitted', async () => {
  config.setfaclBin = '/bin/false';
  try {
    await refused(503, 'workdir_permissions');
  } finally {
    config.setfaclBin = '/usr/bin/setfacl';
  }
});

test('sbatch giving no answer is not reported as "nothing was submitted", nor with a status callers retry', async () => {
  const launch = runAs.launch;
  runAs.launch = async (name, request) => {
    if (request.action === 'submit') throw new runAs.RunAsRefused('slurm_timeout', 'No answer. Check the queue before sending it again.', 409);
    return launch(name, request);
  };
  try {
    const res = await submit();
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.doesNotMatch(res.body.message, /Nothing was submitted/);
  } finally {
    runAs.launch = launch;
  }
});

// ---- cancel --------------------------------------------------------------

test('cancel runs as the account the job runs as, also for an administrator', async () => {
  assert.strictEqual((await submit()).status, 200);
  const before = as.calls().length;
  who = { id: 1, username: 'alice', roles: ['administrator'] }; // another MFF user
  const res = await call('POST', '/external/jobs/4242/cancel');
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(as.calls().slice(before), [`-n -u alice -- ${as.launcherPath}`]);
  assert.deepStrictEqual(lines(scancelLog), ['4242']);
});

test('an administrator or developer who is no Slurm user follows and cancels anybody\'s job, as its account', async () => {
  assert.strictEqual((await submit()).status, 200);
  for (const role of ['administrator', 'developer']) {
    const before = as.calls().length;
    who = { id: 1, username: 'no-slurm-user', roles: [role] };
    assert.strictEqual((await call('GET', '/external/jobs/4242')).status, 200, role);
    const res = await call('POST', '/external/jobs/4242/cancel');
    assert.strictEqual(res.status, 200, `${role}: ${JSON.stringify(res.body)}`);
    assert.deepStrictEqual(as.calls().slice(before), [`-n -u alice -- ${as.launcherPath}`], role);
    assert.strictEqual((await call('GET', '/external/jobs/999')).status, 404, role);
  }
  who = { id: 1, username: 'no-slurm-user', roles: ['facility_staff'] };
  assert.strictEqual((await call('POST', '/external/jobs/4242/cancel')).status, 403);
});

test('cancel for an account that may no longer run jobs is refused, not done as the backend', async () => {
  assert.strictEqual((await submit()).status, 200);
  as.account('alice', { groups: ['sudo'] });
  const res = await call('POST', '/external/jobs/4242/cancel');
  assert.strictEqual(res.status, 403, JSON.stringify(res.body));
  assert.strictEqual(res.body.reason, 'account_not_allowed');
  assert.deepStrictEqual(lines(scancelLog), []);
});

// ---- cancel only while pending ---------------------------------------------

// A scancel that, like Slurm's with --state=PENDING, cancels only a pending
// job; sacct reports whatever state the stand-in cluster is in.
function pendingCluster(state) {
  const file = path.join(stubs.dir, 'state');
  fs.writeFileSync(file, state);
  const scancel = path.join(stubs.dir, 'scancel');
  fs.writeFileSync(scancel, `#!/bin/sh
echo "$*" >> "${scancelLog}"
case "$*" in *--state=PENDING*) [ "$(cat "${file}")" = PENDING ] && echo CANCELLED > "${file}";; *) echo CANCELLED > "${file}";; esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(config.sacctBin, `#!/bin/sh\necho "{\\"jobs\\":[{\\"job_id\\":4242,\\"state\\":{\\"current\\":[\\"$(cat "${file}")\\"]}}]}"\n`.replace(/\\\\/g, '\\'), { mode: 0o755 });
  return file;
}

test('pendingOnly cancels a pending job, as the account it runs as', async () => {
  assert.strictEqual((await submit()).status, 200);
  pendingCluster('PENDING');
  const before = as.calls().length;
  const res = await call('POST', '/external/jobs/4242/cancel', { pendingOnly: true });
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(res.body, { jobId: 4242, cancelled: true, started: false, state: 'CANCELLED' });
  assert.deepStrictEqual(as.calls().slice(before), [`-n -u alice -- ${as.launcherPath}`]);
  assert.deepStrictEqual(lines(scancelLog), ['--state=PENDING 4242']);
});

test('pendingOnly never touches a job that has started, and says so', async () => {
  assert.strictEqual((await submit()).status, 200);
  const file = pendingCluster('RUNNING');
  const res = await call('POST', '/external/jobs/4242/cancel?pendingOnly=true');
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(res.body, { jobId: 4242, cancelled: false, started: true, state: 'RUNNING' });
  assert.deepStrictEqual(lines(scancelLog), []);
  // it started between the check and scancel: scancel does nothing, the answer still says started
  fs.writeFileSync(file, 'PENDING');
  const fake = fs.readFileSync(path.join(stubs.dir, 'scancel'), 'utf8').replace('echo CANCELLED > "' + file + '";;', 'echo RUNNING > "' + file + '";;');
  fs.writeFileSync(path.join(stubs.dir, 'scancel'), fake, { mode: 0o755 });
  const raced = await call('POST', '/external/jobs/4242/cancel', { pendingOnly: true });
  assert.deepStrictEqual(raced.body, { jobId: 4242, cancelled: false, started: true, state: 'RUNNING' });
});

test('pendingOnly on a finished job: nothing cancelled, started', async () => {
  assert.strictEqual((await submit()).status, 200);
  pendingCluster('COMPLETED');
  const res = await call('POST', '/external/jobs/4242/cancel', { pendingOnly: true });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual([res.body.cancelled, res.body.started, res.body.state], [false, true, 'COMPLETED']);
  assert.deepStrictEqual(lines(scancelLog), []);
});

test('pendingOnly with an unreadable body cancels nothing', async () => {
  assert.strictEqual((await submit()).status, 200);
  pendingCluster('RUNNING');
  const res = await new Promise((resolve, reject) => {
    const raw = '{"pendingOnly": tru';
    const req = http.request(base + '/external/jobs/4242/cancel', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': raw.length } }, r => {
      let out = ''; r.on('data', c => { out += c; }); r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(out) }));
    });
    req.on('error', reject); req.end(raw);
  });
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(lines(scancelLog), []);
});

test('pendingOnly with an installed launcher that predates it cancels nothing', async () => {
  assert.strictEqual((await submit()).status, 200);
  pendingCluster('PENDING');
  const old = path.join(as.state, 'harness.py');
  const text = fs.readFileSync(old, 'utf8');
  fs.writeFileSync(old, text.replace('launch.main()', "launch.handle_request = (lambda orig: lambda raw: orig(raw.replace(b'cancel_pending', b'nothing')))(launch.handle_request)\nlaunch.main()"));
  const res = await call('POST', '/external/jobs/4242/cancel', { pendingOnly: true });
  assert.strictEqual(res.status, 503, JSON.stringify(res.body));
  assert.strictEqual(res.body.reason, 'launcher_outdated');
  assert.deepStrictEqual(lines(scancelLog), []);
});

test('pendingOnly on a job queued before this change is cancelled directly, still only while pending', async () => {
  pool.tables.slurm_submitted_job.push({ jobId: 4242, userId: 10, username: 'alice', runAs: null });
  pendingCluster('PENDING');
  const res = await call('POST', '/external/jobs/4242/cancel', { pendingOnly: true });
  assert.deepStrictEqual(res.body, { jobId: 4242, cancelled: true, started: false, state: 'CANCELLED' });
  assert.deepStrictEqual(as.calls(), []);
  assert.deepStrictEqual(lines(scancelLog), ['--state=PENDING 4242']);
});

test('a job queued before this change is still cancelled directly', async () => {
  pool.tables.slurm_submitted_job.push({ jobId: 4242, userId: 10, username: 'alice', runAs: null });
  const res = await call('POST', '/external/jobs/4242/cancel');
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(as.calls(), []);
  assert.deepStrictEqual(lines(scancelLog), ['4242']);
});

// ---- what is installed ---------------------------------------------------

test('the sudo rule example allows that one program, with no arguments, for one group', () => {
  const rules = fs.readFileSync(path.join(__dirname, '..', 'launcher', 'sudoers.example'), 'utf8')
    .split('\n').filter(l => l && !l.startsWith('#'));
  assert.deepStrictEqual(rules, ['mff-service-account ALL=(%mff-slurm-users) NOPASSWD: /usr/local/libexec/mff-slurm/slurm-launch ""']);
  assert.ok(fs.statSync(LAUNCHER).mode & 0o111);
  // the paths the module uses are the ones the rule names, and no setting changes them
  const fresh = fs.readFileSync(path.join(__dirname, '..', 'backend', 'config', 'slurmConfig.js'), 'utf8');
  assert.ok(fresh.includes("launcherPath: '/usr/local/libexec/mff-slurm/slurm-launch'"));
  assert.ok(fresh.includes('launcherOwner: 0'));
  assert.ok(!/moduleConfig\.\w*(SUDO_BIN|LAUNCH|SETFACL)/.test(fresh));
});
