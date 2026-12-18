// The read-only external views. The point of these tests is what a normal
// user must NOT get: another person's job, host names, state reasons, the
// AI card, scripts or paths - checked on the whole response text.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const R = require('../backend/services/slurmReadonly');
const { coreRoles, setupStubs, fakePool, wrap } = require('./support');

const HOSTS = ['HOST-ALPHA', 'HOST-BETA', 'HOST-GAMMA'];
// Things that must never appear for anyone: every one is present in the
// stubbed Slurm output.
const NEVER = ['/secret/workdir', 'secret-script', 'secret-submit-line', 'SECRET_ENV', '10.9.8.7'];

function squeueJob(over) {
  return {
    job_id: 1, name: 'job', user_name: 'alice', account: 'labA', job_state: ['RUNNING'], state_reason: 'None', state_description: '',
    partition: 'gpu', cpus: wrap(4), tres_req_str: 'cpu=4,mem=8G,node=1,gres/gpu=1', tres_alloc_str: 'cpu=4,mem=8G,node=1,gres/gpu=1',
    array_job_id: wrap(0), array_task_id: wrap(0, false), array_task_string: '', submit_time: wrap(1000), start_time: wrap(1100),
    time_limit: wrap(720), nodes: 'HOST-ALPHA', current_working_directory: '/secret/workdir', command: '/secret/workdir/secret-script.sh',
    environment: ['SECRET_ENV=1'], submit_line: 'secret-submit-line', batch_host: 'HOST-ALPHA',
    ...over
  };
}

const QUEUE = {
  jobs: [
    squeueJob({ job_id: 101, name: 'alice-run', tres_alloc_str: 'cpu=4,mem=8G,node=1,gres/gpu=1,gres/aicard=1' }),
    squeueJob({
      job_id: 102, name: 'alice-wait', job_state: ['PENDING'], state_reason: 'ReqNodeNotAvail, UnavailableNodes:HOST-BETA',
      state_description: 'waiting for HOST-BETA', nodes: 'HOST-BETA', tres_alloc_str: '', start_time: wrap(9999), time_limit: wrap(0, false)
    }),
    squeueJob({ job_id: 103, name: 'alice-done', job_state: ['COMPLETED'], nodes: 'HOST-GAMMA' }),
    squeueJob({ job_id: 201, name: 'bob-private-name', user_name: 'bob', account: 'labB', nodes: 'HOST-BETA' }),
    squeueJob({ job_id: 202, name: 'bob-array', user_name: 'bob', account: 'labB', job_state: ['PENDING'], array_job_id: wrap(202), array_task_string: '1-5', nodes: '' })
  ]
};

function sacctJob(over) {
  return {
    job_id: 201, user: 'bob', account: 'labB', name: 'bob-private-name', array: { job_id: 0, task_id: wrap(0, false) },
    state: { current: ['PENDING'], reason: 'ReqNodeNotAvail, UnavailableNodes:HOST-BETA' }, exit_code: { return_code: wrap(0) },
    time: { submission: 1000, start: 0, end: 0 }, nodes: 'HOST-BETA', working_directory: '/secret/workdir', script: 'secret-script',
    submit_line: 'secret-submit-line', ...over
  };
}
const SACCT = {
  101: [sacctJob({ job_id: 101, user: 'alice', state: { current: ['COMPLETED'], reason: 'None' }, time: { submission: 1000, start: 1100, end: 1200 }, nodes: 'HOST-ALPHA' })],
  201: [sacctJob({})],
  // array 300: task 1 is job 301, task 2 keeps the array's own id 300
  300: [sacctJob({ job_id: 301, user: 'alice', array: { job_id: 300, task_id: wrap(1) } }), sacctJob({ job_id: 300, user: 'alice', array: { job_id: 300, task_id: wrap(2) } })],
  '300_1': [sacctJob({ job_id: 301, user: 'alice', array: { job_id: 300, task_id: wrap(1) } })]
};

const NODES = {
  nodes: [
    { name: 'HOST-ALPHA', state: ['MIXED'], reason: '', partitions: ['cpu', 'gpu'], cpus: 16, alloc_cpus: 4, address: '10.9.8.7', gres: 'gpu:a:4,aicard:1', gres_used: 'gpu:a:2(IDX:0,2-3),aicard:1(IDX:0)' },
    { name: 'HOST-BETA', state: ['IDLE', 'DRAIN'], reason: 'bob broke the fan', partitions: ['gpu'], cpus: 8, alloc_cpus: 0, gres: 'gpu:a:2', gres_used: 'gpu:a:0(IDX:N/A)' },
    { name: 'HOST-GAMMA', state: ['DOWN'], reason: 'Not responding', partitions: ['old'], cpus: 8, alloc_cpus: 0, gres: '', gres_used: '' }
  ]
};
const PARTITIONS = { partitions: ['cpu', 'gpu', 'old'].map(name => ({ name, partition: { state: ['UP'] } })) };

const PEOPLE = {
  alice: { id: 1, username: 'alice', roles: ['facility_user'] },
  aliceCaps: { id: 1, username: 'Alice', roles: [] },
  stranger: { id: 5, username: 'stranger', roles: ['facility_user'] },
  facility_staff: { id: 6, username: 'fs', roles: ['facility_staff'] },
  facility_manager: { id: 7, username: 'fm', roles: ['facility_manager'] },
  administrator: { id: 8, username: 'adm', roles: ['administrator'] },
  developer: { id: 9, username: 'dev', roles: ['developer'] }
};
const STAFF = ['facility_staff', 'facility_manager', 'administrator', 'developer'];

let stubs; let server; let base; let current; let pool;

function write(file, body) { fs.writeFileSync(file, body, { mode: 0o755 }); return file; }

function get(p) {
  return new Promise((resolve, reject) => {
    http.get(base + p, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out, body: out && out[0] === '{' ? JSON.parse(out) : null }));
    }).on('error', reject);
  });
}

test.beforeEach(async () => {
  stubs = setupStubs({ nodes: NODES, partitions: PARTITIONS });
  fs.writeFileSync(path.join(stubs.dir, 'squeue.json'), JSON.stringify(QUEUE));
  for (const [id, jobs] of Object.entries(SACCT)) fs.writeFileSync(path.join(stubs.dir, `sacct-${id}.json`), JSON.stringify({ jobs }));
  fs.writeFileSync(path.join(stubs.dir, 'sacct-none.json'), JSON.stringify({ jobs: [] }));
  const squeue = write(path.join(stubs.dir, 'squeue'), `#!/bin/sh\ncat "${stubs.dir}/squeue.json"\n`);
  // called as: sacct -a -j <id> --json
  const sacct = write(path.join(stubs.dir, 'sacct'), `#!/bin/sh\n[ "$1" = -a ] || exit 3\nf="${stubs.dir}/sacct-$3.json"\n[ -f "$f" ] || f="${stubs.dir}/sacct-none.json"\ncat "$f"\n`);
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, squeueBin: squeue, sacctBin: sacct, adminUser: null });
  acc.invalidateCache();
  pool = fakePool();
  const coreApi = {
    ...coreRoles,
    pool,
    authenticateToken: (req, res, next) => { req.user = current; next(); },
    checkRole: () => (req, res, next) => next()
  };
  const app = express();
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/external`; resolve(); }); });
  current = PEOPLE.alice;
});
test.afterEach(async () => { await new Promise(r => server.close(r)); stubs.cleanup(); });

const noneOf = (text, words, who) => words.forEach(w => assert.ok(!text.toLowerCase().includes(w.toLowerCase()), `${who} must not see '${w}' in ${text}`));

test('queue, normal user: only own jobs, anonymous totals, a host only for the own running job, no AI card', async () => {
  const res = await get('/queue');
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(res.body.scope, 'own');
  assert.deepStrictEqual(res.body.totals, { running: 2, pending: 2 });
  assert.deepStrictEqual(res.body.jobs.map(j => j.jobId), [101, 102, 103]);
  const [run, wait, done] = res.body.jobs;
  assert.deepStrictEqual(run, {
    jobId: 101, arrayJobId: null, arrayTaskId: null, arrayTasks: null, name: 'alice-run', state: 'RUNNING', reason: null, partition: 'gpu',
    gpus: 1, cpus: 4, memMb: 8192, submittedAt: 1000, startedAt: 1100, timeLimitMin: 720, nodes: 'HOST-ALPHA'
  });
  assert.strictEqual(wait.reason, 'ReqNodeNotAvail');
  assert.strictEqual(wait.nodes, null);
  assert.strictEqual(wait.startedAt, null, 'a forecast start is not a start');
  assert.strictEqual(wait.timeLimitMin, null);
  assert.strictEqual(done.nodes, null, 'a node is shown only while the own job runs');
  noneOf(res.text, ['bob', 'labB', 'HOST-BETA', 'HOST-GAMMA', 'aicard', ...NEVER], 'a normal user');
});

test('queue: the user name match ignores case, and scope=all is refused to a normal user', async () => {
  current = PEOPLE.aliceCaps;
  assert.deepStrictEqual((await get('/queue')).body.jobs.map(j => j.jobId), [101, 102, 103]);
  current = PEOPLE.alice;
  const res = await get('/queue?scope=all');
  assert.strictEqual(res.status, 403);
  assert.strictEqual(res.body.reason, 'staff_only');
  noneOf(res.text, ['bob', ...HOSTS], 'a refused user');
  assert.strictEqual((await get('/queue?scope=everything')).status, 400);
  assert.strictEqual((await get('/queue?scope=all&scope=own')).status, 400);
});

test('every staff role sees all jobs with user, account and nodes; default scope is their own; no Slurm account needed', async () => {
  for (const role of STAFF) {
    current = PEOPLE[role];
    const own = await get('/queue');
    assert.strictEqual(own.status, 200, `${role} ${own.text}`);
    assert.deepStrictEqual(own.body.jobs, [], `${role}: no own jobs`);
    noneOf(own.text, ['bob', ...HOSTS], `${role} under scope=own`);
    const all = await get('/queue?scope=all');
    assert.strictEqual(all.body.jobs.length, 5, role);
    const bob = all.body.jobs.find(j => j.jobId === 201);
    assert.deepStrictEqual([bob.user, bob.account, bob.nodes], ['bob', 'labB', 'HOST-BETA']);
    assert.strictEqual(all.body.jobs.find(j => j.jobId === 202).arrayTasks, '1-5');
    assert.strictEqual(all.body.jobs.find(j => j.jobId === 102).reason, 'waiting for HOST-BETA');
    noneOf(all.text, ['aicard', ...NEVER], role);
  }
});

test('a MFF user who is not a Slurm user gets 403 not_slurm_user on all three calls', async () => {
  current = PEOPLE.stranger;
  for (const p of ['/queue', '/job-state/201', '/cluster-state']) {
    const res = await get(p);
    assert.strictEqual(res.status, 403, p);
    assert.strictEqual(res.body.reason, 'not_slurm_user');
    noneOf(res.text, ['bob', ...HOSTS, ...NEVER], 'a stranger');
  }
});

test("job-state: own job yes; another user's job and a missing job are the same 404", async () => {
  const own = await get('/job-state/101');
  assert.deepStrictEqual(own.body, { jobId: 101, state: 'COMPLETED', reason: null, exitCode: 0, submittedAt: 1000, startedAt: 1100, endedAt: 1200 });
  const other = await get('/job-state/201');
  const missing = await get('/job-state/999');
  assert.strictEqual(other.status, 404);
  assert.strictEqual(missing.status, 404);
  assert.strictEqual(other.text.replace('201', 'N'), missing.text.replace('999', 'N'));
  noneOf(other.text, ['bob', ...HOSTS, ...NEVER], 'a normal user');
  assert.strictEqual((await get('/job-state/abc')).status, 400);
  assert.strictEqual((await get('/job-state/1,201')).status, 400, 'no lists of ids reach sacct');
  assert.strictEqual((await get('/job-state/101.batch')).status, 400);
});

test('job-state: array ids pick exactly the asked task; staff see any job with the full reason', async () => {
  assert.strictEqual((await get('/job-state/300')).body.jobId, 300);
  const task = await get('/job-state/300_1');
  assert.strictEqual(task.body.jobId, 301);
  assert.strictEqual(task.body.reason, 'ReqNodeNotAvail', 'own job: still only the reason code');
  assert.strictEqual(task.body.exitCode, null, 'not finished');
  assert.strictEqual(task.body.startedAt, null);
  for (const role of STAFF) {
    current = PEOPLE[role];
    const res = await get('/job-state/201');
    assert.strictEqual(res.status, 200, role);
    assert.match(res.body.reason, /HOST-BETA/);
    noneOf(res.text, NEVER, role);
  }
});

test('job-state?scope=own: staff get their own jobs only, in the ordinary view; all else is the neutral 404', async () => {
  for (const role of STAFF) {
    current = PEOPLE[role];
    const other = await get('/job-state/201?scope=own');
    const missing = await get('/job-state/999?scope=own');
    assert.strictEqual(other.status, 404, role);
    assert.deepStrictEqual(other.body, { error: 'Unknown job', message: 'There is no job 201 that you can see.' });
    assert.strictEqual(other.text.replace('201', 'N'), missing.text.replace('999', 'N'));
    assert.strictEqual((await get('/job-state/300_1?scope=own')).status, 404, role);
  }
  // staff asking about their own job: reason cut to the code word
  current = { id: 20, username: 'bob', roles: ['administrator'] };
  const mine = await get('/job-state/201?scope=own');
  assert.strictEqual(mine.status, 200, mine.text);
  assert.strictEqual(mine.body.reason, 'ReqNodeNotAvail');
  noneOf(mine.text, [...HOSTS, ...NEVER], 'staff under scope=own');
  assert.strictEqual((await get('/job-state/101?scope=own')).status, 404, "not bob's");
  assert.match((await get('/job-state/201')).body.reason, /HOST-BETA/, 'without scope: as before');
  assert.strictEqual((await get('/job-state/101')).status, 200);
  // a normal user: no difference
  current = PEOPLE.alice;
  assert.strictEqual((await get('/job-state/101?scope=own')).status, 200);
  assert.strictEqual((await get('/job-state/201?scope=own')).status, 404);
});

test('cluster-state?scope=own: partition figures only, also for staff', async () => {
  const ordinary = (await get('/cluster-state')).body.partitions;
  for (const role of STAFF) {
    current = PEOPLE[role];
    const res = await get('/cluster-state?scope=own');
    assert.strictEqual(res.status, 200, role);
    assert.deepStrictEqual(Object.keys(res.body).sort(), ['generatedAt', 'partitions'], role);
    assert.deepStrictEqual(res.body.partitions, ordinary);
    noneOf(res.text, [...HOSTS, 'broke', 'responding', 'aicard', ...NEVER], role);
    assert.ok((await get('/cluster-state')).body.nodes, 'without scope: as before');
  }
});

test('any other scope value is refused, never read as the wide view', async () => {
  current = PEOPLE.developer;
  for (const p of ['/job-state/201', '/cluster-state']) {
    for (const q of ['scope=all', 'scope=Own', 'scope=', 'scope=own&scope=own']) {
      const res = await get(`${p}?${q}`);
      assert.strictEqual(res.status, 400, `${p}?${q}`);
      noneOf(res.text, ['bob', ...HOSTS], q);
    }
  }
});

test("a job recorded as another MFF user's is not 'own', although the name Slurm shows matches", async () => {
  // the name Slurm shows is alice's, but the record says who submitted
  pool.tables.slurm_submitted_job.push({ jobId: 101, userId: 55 }, { jobId: 300, userId: 55 }, { jobId: 102, userId: PEOPLE.alice.id });
  assert.deepStrictEqual((await get('/queue')).body.jobs.map(j => j.jobId), [102, 103], 'own submission stays, another\'s goes');
  for (const p of ['/job-state/101', '/job-state/101?scope=own', '/job-state/300', '/job-state/300_1']) {
    const res = await get(p);
    assert.strictEqual(res.status, 404, p);
    assert.strictEqual(res.body.error, 'Unknown job');
  }
  current = { ...PEOPLE.alice, roles: ['developer'] };
  assert.strictEqual((await get('/job-state/101?scope=own')).status, 404);
  assert.strictEqual((await get('/job-state/101')).status, 200, 'staff without scope still see every job');
  assert.strictEqual((await get('/queue?scope=all')).body.jobs.length, 5);
});

test('after a user name change, the jobs sent under the old name are still their sender\'s', async () => {
  pool.tables.slurm_submitted_job.push({ jobId: 101, userId: PEOPLE.alice.id, runAs: 'alice' });
  // renamed to another Slurm user's name: queue and job state follow the id
  current = { id: PEOPLE.alice.id, username: 'bob', roles: [] };
  assert.ok((await get('/queue')).body.jobs.some(j => j.jobId === 101));
  assert.strictEqual((await get('/job-state/101')).status, 200);
  // whoever is given the old name does not get them
  current = { id: 99, username: 'alice', roles: [] };
  assert.ok(!(await get('/queue')).body.jobs.some(j => j.jobId === 101));
  assert.strictEqual((await get('/job-state/101')).status, 404);
});

test('after a user name change, the sender can still ask for their job although the new name is no Slurm user', async () => {
  pool.tables.slurm_submitted_job.push({ jobId: 101, userId: PEOPLE.alice.id, runAs: 'alice' });
  write(config.sacctBin, `#!/bin/sh\ncat "${stubs.dir}/sacct-101.json"\n`);
  current = { id: PEOPLE.alice.id, username: 'alice.new', roles: [] };
  assert.strictEqual((await get('/jobs/101')).status, 200);
  // somebody else, or a job they did not send, is gated as before
  current = { id: 99, username: 'alice.new', roles: [] };
  assert.strictEqual((await get('/jobs/101')).body.reason, 'not_slurm_user');
  current = { id: PEOPLE.alice.id, username: 'alice.new', roles: [] };
  assert.strictEqual((await get('/jobs/102')).body.reason, 'not_slurm_user');
});

test("if the submission record cannot be read, 'own' answers fail closed", async t => {
  t.mock.method(console, 'error', () => {});
  pool.getConnection = async () => { throw new Error('db down at HOST-ALPHA'); };
  for (const p of ['/queue', '/job-state/101?scope=own']) {
    const res = await get(p);
    assert.strictEqual(res.status, 502, p);
    noneOf(res.text, [...HOSTS, 'alice-run'], p);
  }
});

test('cluster-state, normal user: per partition only - no hosts, no state reason, no AI card', async () => {
  const res = await get('/cluster-state');
  assert.strictEqual(res.status, 200, res.text);
  assert.deepStrictEqual(Object.keys(res.body).sort(), ['generatedAt', 'partitions']);
  assert.deepStrictEqual(res.body.partitions, [
    { name: 'cpu', isDefault: false, state: 'UP', nodesUp: 1, nodesDown: 0, gpusTotal: 4, gpusFree: 2, cpusTotal: 16, cpusFree: 12 },
    { name: 'gpu', isDefault: true, state: 'UP', nodesUp: 1, nodesDown: 1, gpusTotal: 6, gpusFree: 2, cpusTotal: 24, cpusFree: 12 },
    { name: 'old', isDefault: false, state: 'DOWN', nodesUp: 0, nodesDown: 1, gpusTotal: 0, gpusFree: 0, cpusTotal: 8, cpusFree: 0 }
  ]);
  noneOf(res.text, [...HOSTS, 'broke', 'responding', 'aicard', 'bob', ...NEVER], 'a normal user');
});

test('cluster-state, staff: each node with state, reason and GPU/CPU use', async () => {
  for (const role of STAFF) {
    current = PEOPLE[role];
    const res = await get('/cluster-state');
    assert.deepStrictEqual(res.body.nodes[0], { name: 'HOST-ALPHA', state: 'MIXED', stateReason: null, partitions: ['cpu', 'gpu'], gpusTotal: 4, gpusUsed: 2, cpusTotal: 16, cpusUsed: 4 }, role);
    assert.strictEqual(res.body.nodes[1].stateReason, 'bob broke the fan');
    noneOf(res.text, ['aicard', ...NEVER], role);
  }
});

test('a Slurm failure is a 502 with a fixed text: command errors (hosts, paths) stay in the log', async t => {
  const broken = write(path.join(stubs.dir, 'broken'), '#!/bin/sh\necho "cannot reach HOST-ALPHA at 10.9.8.7 /secret/workdir" >&2\nexit 1\n');
  t.mock.method(console, 'error', () => {});
  Object.assign(config, { squeueBin: broken, sacctBin: broken, scontrolBin: broken });
  for (const p of ['/queue', '/job-state/101', '/cluster-state']) {
    const res = await get(p);
    assert.strictEqual(res.status, 502, p);
    assert.strictEqual(res.body.error, 'Slurm unavailable');
    noneOf(res.text, [...HOSTS, ...NEVER], 'anyone');
  }
  config.sacctmgrBin = broken;
  acc.invalidateCache();
  const res = await get('/queue');
  assert.strictEqual(res.status, 502);
  noneOf(res.text, [...HOSTS, ...NEVER], 'anyone');
});

test('reason codes for normal users never carry anything after the code word', () => {
  assert.strictEqual(R.reasonFor('AssocGrpGRES', false), 'AssocGrpGRES');
  assert.strictEqual(R.reasonFor('Nodes required for job are DOWN: HOST-ALPHA', false), 'Nodes');
  assert.strictEqual(R.reasonFor('HOST-ALPHA is down', false), null, 'a hyphenated host name is not a code word');
  assert.strictEqual(R.reasonFor('None', false), null);
});

test('cluster-state isDefault: from the text listing, for every role and scope', async () => {
  const flags = async url => Object.fromEntries((await get(url)).body.partitions.map(p => [p.name, p.isDefault]));
  const write = text => fs.writeFileSync(path.join(stubs.dir, 'scontrol-partition.txt'), text);
  current = PEOPLE[STAFF[0]];
  for (const url of ['/cluster-state', '/cluster-state?scope=own']) {
    assert.deepStrictEqual(await flags(url), { cpu: false, gpu: true, old: false }, url);
  }
  // no partition is marked as default
  write('PartitionName=cpu Default=NO QoS=N/A\nPartitionName=gpu Default=NO QoS=N/A\n');
  assert.deepStrictEqual(await flags('/cluster-state'), { cpu: false, gpu: false, old: false });
  // 'DefaultTime=' and a Default= inside another word are not the flag
  write('PartitionName=cpu AllowQos=ALL Default=YES QoS=N/A\nPartitionName=gpu DefaultTime=NONE MyDefault=YES Default=NO\n');
  assert.deepStrictEqual(await flags('/cluster-state'), { cpu: true, gpu: false, old: false });
});

test('cluster-state isDefault is null when it cannot be read; the rest still answers', async t => {
  t.mock.method(console, 'error', () => {});
  for (const make of [
    file => fs.writeFileSync(file, 'nothing useful here\n'),
    file => fs.rmSync(file) // the command fails
  ]) {
    make(path.join(stubs.dir, 'scontrol-partition.txt'));
    const res = await get('/cluster-state');
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(res.body.partitions.map(p => p.isDefault), [null, null, null]);
    assert.strictEqual(res.body.partitions[0].gpusTotal, 4);
  }
});

test('job-state: a job requeued after a preemption is not shown as finished', async () => {
  const record = JSON.stringify({ jobs: [sacctJob({ job_id: 101, user: 'alice', state: { current: ['PREEMPTED'], reason: 'None' } })] });
  write(config.sacctBin, `#!/bin/sh\necho '${record}'\n`);
  const controller = jobs => write(config.scontrolBin, `#!/bin/sh\necho '${JSON.stringify({ jobs })}'\n`);
  controller([{ job_id: 101, requeue: true, job_state: ['PENDING'], state_reason: 'BeginTime', start_time: { number: 999 } }]);
  const waiting = (await get('/job-state/101?scope=own')).body;
  assert.deepStrictEqual([waiting.state, waiting.reason, waiting.exitCode, waiting.startedAt, waiting.endedAt], ['PENDING', 'BeginTime', null, null, null]);
  controller([]);
  assert.strictEqual((await get('/job-state/101')).body.state, 'PREEMPTED', 'forgotten by the controller: it ended');
});
