// What GET /external/jobs/:jobId says about a job, against stub sacct / scontrol.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../backend/config/slurmConfig');
const { getJobStatus } = require('../backend/services/slurmJobs');

let dir;

function setup(job) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurm-status-'));
  const script = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return file;
  };
  fs.writeFileSync(path.join(dir, 'sacct.json'), JSON.stringify({ jobs: [job] }));
  fs.writeFileSync(path.join(dir, 'scontrol.json'), JSON.stringify({ jobs: [] }));
  config.sacctBin = script('sacct', `cat "${dir}/sacct.json"`);
  config.scontrolBin = script('scontrol', `cat "${dir}/scontrol.json"`);
}
test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const n = v => ({ set: true, infinite: false, number: v });

test('a job killed by the memory limit: the step says so, with signal, nodes and run time', async () => {
  setup({
    job_id: 7,
    state: { current: ['FAILED'], reason: 'OutOfMemory' },
    exit_code: { status: ['SIGNALED'], return_code: n(0), signal: { id: n(9), name: 'SIGKILL' } },
    derived_exit_code: { status: ['SUCCESS'], return_code: n(0) },
    time: { submission: 100, start: 110, end: 200, elapsed: 90 },
    nodes: 'node01',
    kill_request_user: '',
    restart_cnt: 0,
    steps: [{ state: ['COMPLETED'] }, { state: ['OUT_OF_MEMORY'] }, { state: ['OUT_OF_MEMORY'] }]
  });
  assert.deepStrictEqual(await getJobStatus(7), {
    jobId: 7, state: 'FAILED', reason: 'OutOfMemory', exitCode: 0, submittedAt: 100, startedAt: 110, endedAt: 200, restarts: 0,
    exitSignal: 9, exitStatus: ['SIGNALED'], derivedExitCode: 0, elapsedSeconds: 90, nodes: 'node01', cancelledBy: null,
    stepStates: ['COMPLETED', 'OUT_OF_MEMORY']
  });
});

test('a cancelled job names who cancelled it; what Slurm did not record is null or empty', async () => {
  setup({
    job_id: 8,
    state: { current: ['CANCELLED'], reason: 'None' },
    exit_code: { status: ['SUCCESS'], return_code: n(0), signal: { id: { set: false, infinite: false, number: 0 } } },
    time: { submission: 100, start: 0, end: 150 },
    kill_request_user: 'alice'
  });
  const status = await getJobStatus(8);
  assert.strictEqual(status.cancelledBy, 'alice');
  assert.strictEqual(status.exitSignal, null);
  assert.strictEqual(status.derivedExitCode, null);
  assert.strictEqual(status.elapsedSeconds, null);
  assert.strictEqual(status.nodes, null);
  assert.deepStrictEqual(status.stepStates, []);
});

test('a job still running gets the plain answer only', async () => {
  setup({ job_id: 9, state: { current: ['RUNNING'], reason: 'None' }, time: { submission: 1, start: 2, end: 0 }, nodes: 'node01' });
  const status = await getJobStatus(9);
  assert.deepStrictEqual(Object.keys(status), ['jobId', 'state', 'reason', 'exitCode', 'submittedAt', 'startedAt', 'endedAt', 'restarts']);
});
