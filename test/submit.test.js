// POST /external/jobs with and without a JSON body. The app here has NO body
// parser of its own, like a request that reaches the module unparsed:
// Express 5 then leaves req.body undefined, which once crashed with a 500.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { setupStubs, fakePool } = require('./support');
const { setupRunAs } = require('./runas-support');

let stubs; let as; let server; let base; let pool; let ran; let logged; let workspace; let jobDir;
const BODY_FOR = () => JSON.stringify({ workDir: jobDir, jobName: 'fold' });

async function start({ appParser = false } = {}) {
  pool = fakePool();
  as.seed(pool);
  const coreApi = {
    pool,
    authenticateToken: (req, res, next) => { req.user = { id: 10, username: 'alice', roles: ['facility_user'] }; req.delegatedFrom = 'abcfold'; next(); },
    checkRole: () => (req, res, next) => next(),
    getUserWorkspacePath: async () => ({ active: true, path: workspace, reason: null })
  };
  const app = express();
  if (appParser) app.use(express.json());
  app.use('/external', require('../backend/routes/slurmApiRoutes')(coreApi));
  // every other route that reads a body
  app.use('/', require('../backend/routes/slurmAdminRoutes')({ ...coreApi, checkRole: () => (req, res, next) => next() }));
  app.use('/', require('../backend/routes/pageAccessRoutes')(coreApi));
  app.use('/', require('../backend/routes/slurmRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
}

function send(method, url, raw, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers: raw === undefined ? headers : { 'content-length': Buffer.byteLength(raw), ...headers } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(out); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body, text: out });
      });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}
const JSON_TYPE = { 'content-type': 'application/json' };
const submit = (raw, headers) => send('POST', '/external/jobs', raw, headers);
const sbatchRuns = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : []);

test.beforeEach(t => {
  logged = [];
  t.mock.method(console, 'error', line => logged.push(String(line)));
  stubs = setupStubs();
  // a real job folder where abcfold puts it (which folders pass: workdir.test.js)
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mff-ws-')));
  jobDir = path.join(workspace, 'module-ABCFold', 'J1');
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'submit.sh'), '#!/bin/sh\n');
  ran = path.join(stubs.dir, 'sbatch.log');
  const sbatch = path.join(stubs.dir, 'sbatch');
  fs.writeFileSync(sbatch, `#!/bin/sh\necho "$*" >> "${ran}"\necho "Submitted batch job 4242"\n`, { mode: 0o755 });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent });
  as = setupRunAs(stubs.dir, { sbatch, scancel: path.join(stubs.dir, 'scancel') });
  acc.invalidateCache();
});
test.afterEach(async () => {
  await new Promise(r => server.close(r));
  stubs.cleanup();
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function goodSubmit(appParser) {
  await start({ appParser });
  const res = await submit(BODY_FOR(), JSON_TYPE);
  assert.strictEqual(res.status, 200, res.text);
  assert.deepStrictEqual(res.body, { jobId: 4242 });
  assert.strictEqual(sbatchRuns().length, 1);
  assert.ok(sbatchRuns()[0].startsWith(`--chdir ${jobDir} `), sbatchRuns()[0]);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 1);
}
test('a JSON job is submitted and recorded with no other body parser', () => goodSubmit(false));
test('a JSON job is submitted and recorded when the app already parsed the body', () => goodSubmit(true));

test('no usable body: a clear 400, never a 500, nothing submitted or recorded', async () => {
  await start();
  const cases = [
    ['nothing at all', undefined, {}, 'no_body'],
    ['JSON without a content type', '{"workDir":"/w"}', {}, 'no_body'],
    ['another content type', 'workDir=/w', { 'content-type': 'text/plain' }, 'no_body'],
    ['JSON type, empty body', '', JSON_TYPE, 'no_body'],
    ['empty object', '{}', JSON_TYPE, 'no_body'],
    ['a list', '["/w"]', JSON_TYPE, 'no_body'],
    ['broken JSON', '{"workDir":', JSON_TYPE, 'bad_body'],
    ['no workDir', '{"jobName":"x"}', JSON_TYPE, 'bad_work_dir'],
    ['blank workDir', '{"workDir":"  "}', JSON_TYPE, 'bad_work_dir'],
    ['workDir not text', '{"workDir":["/w"]}', JSON_TYPE, 'bad_work_dir'],
    ['jobName not text', '{"workDir":"/w","jobName":{"a":1}}', JSON_TYPE, 'bad_job_name']
  ];
  for (const [name, raw, headers, reason] of cases) {
    const res = await submit(raw, headers);
    assert.strictEqual(res.status, 400, `${name}: ${res.text}`);
    assert.strictEqual(res.body.error, 'Failed to submit job', name);
    assert.strictEqual(res.body.reason, reason, name);
    assert.match(res.body.message, /Content-Type: .*Content-Length: .*Nothing was submitted\./, name);
    assert.ok(!/destructure/i.test(res.text), name);
  }
  assert.deepStrictEqual(sbatchRuns(), []);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 0);
  // the backend log says who, through which module, and what arrived
  assert.strictEqual(logged.length, cases.length);
  assert.match(logged[1], /refused \(no_body\) for 'alice' via abcfold: .*Content-Type: none, Content-Length: 16/);
});

test('every other route that reads a body also answers an unparsed request without crashing', async () => {
  await start();
  const calls = [
    ['PUT', '/page-access'], ['POST', '/gpu-models'], ['POST', '/resource-profiles'],
    ['POST', '/config/preview'], ['POST', '/config/apply'], ['POST', '/admin/users/block'], ['POST', '/admin/nodes/drain']
  ];
  for (const [method, url] of calls) {
    const res = await send(method, url);
    assert.ok(res.status >= 400, `${url}: ${res.status}`);
    assert.ok(!/destructure|Cannot read properties/i.test(res.text), `${url}: ${res.text}`);
  }
});

// ---- sbatch worked, the record did not -----------------------------------

const submitted = require('../backend/services/slurmSubmitted');

// Breaks the module's database for the INSERT only, until repaired.
function breakInserts(how) {
  const real = pool.getConnection.bind(pool);
  const state = { broken: true, attempts: 0 };
  pool.getConnection = async () => {
    // only once sbatch has run: before that the database is needed for the account
    if (state.broken && how === 'no connection' && fs.existsSync(ran)) { state.attempts++; throw new Error('pool timeout'); }
    const conn = await real();
    const query = conn.query.bind(conn);
    conn.query = async (sql, params) => {
      if (state.broken && /^\s*INSERT INTO slurm_submitted_job/.test(sql)) {
        state.attempts++;
        if (how === 'hangs') await new Promise(resolve => { state.unhang = resolve; });
        else throw new Error('Duplicate entry or table is read only');
      }
      return query(sql, params);
    };
    return conn;
  };
  return state;
}

function fakeAccounting() {
  const sacct = path.join(stubs.dir, 'sacct');
  fs.writeFileSync(sacct, '#!/bin/sh\necho \'{"jobs":[{"job_id":4242,"state":{"current":["RUNNING"],"reason":"None"}}]}\'\n', { mode: 0o755 });
  const scancel = path.join(stubs.dir, 'scancel');
  fs.writeFileSync(scancel, `#!/bin/sh\necho "$*" >> "${path.join(stubs.dir, 'scancel.log')}"\n`, { mode: 0o755 });
  Object.assign(config, { sacctBin: sacct });
}
const until = async check => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(check(), 'timed out');
};

test.describe('the record cannot be written after sbatch queued the job', () => {
  const saved = { ...submitted.timing };
  test.beforeEach(() => { submitted.forget(); Object.assign(submitted.timing, { waitMs: 200, retryMs: 60000 }); });
  test.afterEach(() => { submitted.forget(); Object.assign(submitted.timing, saved); });

  async function answeredWithId(how) {
    await start();
    const db = breakInserts(how);
    const res = await submit(BODY_FOR(), JSON_TYPE);
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.jobId, 4242);
    assert.strictEqual(res.body.recorded, false);
    assert.match(res.body.warning, /Job 4242 is queued - do not submit it again/);
    assert.strictEqual(sbatchRuns().length, 1);
    assert.ok(logged.some(l => /WARNING: job 4242 IS QUEUED/.test(l) && l.includes(`"workDir":"${jobDir}"`) && l.includes('"userId":10')), logged.join('\n'));
    if (db.unhang) {
      db.broken = false;
      db.unhang(); // the slow write completes after the answer
      await until(() => pool.tables.slurm_submitted_job.length === 1);
      assert.strictEqual(submitted.unrecordedOwner(4242), undefined);
    }
  }
  for (const how of ['insert fails', 'no connection', 'hangs']) {
    test(`${how}: the answer is the job id, with a warning in it and in the log`, () => answeredWithId(how));
  }

  test('its submitter can still read and cancel it; another user cannot; it is written once the database is back', async () => {
    await start();
    fakeAccounting();
    const db = breakInserts('insert fails');
    assert.strictEqual((await submit(BODY_FOR(), JSON_TYPE)).status, 200);
    const status = await send('GET', '/external/jobs/4242');
    assert.strictEqual(status.status, 200, status.text);
    assert.strictEqual(status.body.state, 'RUNNING');
    assert.strictEqual(submitted.unrecordedOwner(4242), 10);
    const cancel = await send('POST', '/external/jobs/4242/cancel');
    assert.strictEqual(cancel.status, 200, cancel.text);

    // the read-only views must not hand it to someone else with the same Slurm name
    const readonly = require('../backend/services/slurmReadonly');
    const view = userId => readonly.getJobState('4242', { username: 'alice', userId, staff: false, pool });
    fs.writeFileSync(config.sacctBin, '#!/bin/sh\necho \'{"jobs":[{"job_id":4242,"user":"alice","state":{"current":["RUNNING"]},"time":{}}]}\'\n', { mode: 0o755 });
    assert.strictEqual((await view(99)), null, 'another user');
    assert.strictEqual((await view(10)).jobId, 4242, 'the submitter');

    db.broken = false;
    await send('GET', '/external/jobs/4242'); // asking tries the write again
    await until(() => pool.tables.slurm_submitted_job.length === 1);
    assert.deepStrictEqual(pool.tables.slurm_submitted_job[0], { jobId: 4242, userId: 10, username: 'alice', jobName: 'fold', workDir: jobDir, runAs: 'alice' });
    assert.strictEqual(submitted.unrecordedOwner(4242), undefined);
    assert.strictEqual(sbatchRuns().length, 1);
  });

  test('it is retried by itself, and the held record needs no database to be checked', async () => {
    await start();
    submitted.timing.retryMs = 20;
    const db = breakInserts('no connection');
    await submit(BODY_FOR(), JSON_TYPE);
    await until(() => db.attempts >= 3);
    db.broken = false;
    await until(() => pool.tables.slurm_submitted_job.length === 1);
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(pool.tables.slurm_submitted_job.length, 1, 'written once');
  });

  test('another user is refused the held job', async () => {
    await start();
    fakeAccounting();
    breakInserts('insert fails');
    // held for somebody else
    await submitted.record(pool, { jobId: 5000, userId: 77, username: 'other', jobName: null, workDir: '/w' });
    for (const [method, url] of [['GET', '/external/jobs/5000'], ['POST', '/external/jobs/5000/cancel']]) {
      const res = await send(method, url);
      assert.strictEqual(res.status, 403, res.text);
      assert.strictEqual(res.body.error, 'Not your job');
    }
    assert.ok(!fs.existsSync(path.join(stubs.dir, 'scancel.log')));
  });
});

test('sbatch itself failing is still a 400, and nothing is recorded', async () => {
  await start();
  fs.writeFileSync(path.join(stubs.dir, 'sbatch'), '#!/bin/sh\necho "sbatch: error: invalid partition" >&2\nexit 1\n', { mode: 0o755 });
  const res = await submit(BODY_FOR(), JSON_TYPE);
  assert.strictEqual(res.status, 400, res.text);
  assert.match(res.body.message, /invalid partition/);
  assert.strictEqual(pool.tables.slurm_submitted_job.length, 0);
});
