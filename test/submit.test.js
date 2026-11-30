// POST /external/jobs with and without a JSON body. The app here has NO body
// parser of its own, like a request that reaches the module unparsed:
// Express 5 then leaves req.body undefined, which once crashed with a 500.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const { setupStubs, fakePool } = require('./support');

let stubs; let server; let base; let pool; let ran; let logged;

async function start({ appParser = false } = {}) {
  pool = fakePool();
  const coreApi = {
    pool,
    authenticateToken: (req, res, next) => { req.user = { id: 10, username: 'alice', roles: ['facility_user'] }; req.delegatedFrom = 'doppio'; next(); },
    checkRole: () => (req, res, next) => next()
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
  ran = path.join(stubs.dir, 'sbatch.log');
  const sbatch = path.join(stubs.dir, 'sbatch');
  fs.writeFileSync(sbatch, `#!/bin/sh\necho "$*" >> "${ran}"\necho "Submitted batch job 4242"\n`, { mode: 0o755 });
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, sbatchBin: sbatch });
  acc.invalidateCache();
});
test.afterEach(async () => { await new Promise(r => server.close(r)); stubs.cleanup(); });

async function goodSubmit(appParser) {
  await start({ appParser });
  const res = await submit(JSON.stringify({ workDir: '/work/job1', jobName: 'doppio' }), JSON_TYPE);
  assert.strictEqual(res.status, 200, res.text);
  assert.deepStrictEqual(res.body, { jobId: 4242 });
  assert.strictEqual(sbatchRuns().length, 1);
  assert.match(sbatchRuns()[0], /--chdir \/work\/job1 /);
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
  assert.match(logged[1], /refused \(no_body\) for 'alice' via doppio: .*Content-Type: none, Content-Length: 16/);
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
