// The job states core hands to other modules' report parts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../backend/config/slurmConfig');
const { jobStates } = require('../backend/services/slurmJobStates');

let dir;

function script(name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return file;
}

// records: [jobId, raw, state, start, end, reason, restarts]
function setup(records, live = []) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurm-states-'));
  fs.writeFileSync(path.join(dir, 'jobs.txt'), records.map(r => `${r.join('|')}|secret-name\n`).join(''));
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ jobs: live }));
  config.sacctBin = script('sacct', `echo "$*" >> "${dir}/sacct.args"; cat "${dir}/jobs.txt"`);
  config.squeueBin = script('squeue', `cat "${dir}/queue.json"`);
}
test.afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('states, times and reasons for the ids asked, and nothing else', async () => {
  setup([[10, 10, 'COMPLETED', 100, 200, 'None', 0], [11, 11, 'CANCELLED by 1000', 'Unknown', 300, 'None', 0], [12, 12, 'FAILED', 100, 150, 'NonZeroExitCode', 0]]);
  assert.deepStrictEqual(await jobStates([10, 11, 12, 99, 10]), [
    { jobId: 10, state: 'COMPLETED', startedAt: 100, endedAt: 200, reason: null, requeued: false },
    { jobId: 11, state: 'CANCELLED', startedAt: null, endedAt: 300, reason: null, requeued: false },
    { jobId: 12, state: 'FAILED', startedAt: 100, endedAt: 150, reason: 'NonZeroExitCode', requeued: false }
  ]);
  assert.match(fs.readFileSync(path.join(dir, 'sacct.args'), 'utf8'), /-j 10,11,12,99 /);
});

test('a preempted or requeued job is marked, and the queue wins over an ended record', async () => {
  setup([[20, 20, 'PREEMPTED', 100, 200, 'None', 0], [21, 21, 'NODE_FAIL', 100, 200, 'None', 0]],
    [{ job_id: 21, job_state: ['PENDING'], state_reason: 'Resources', restart_cnt: 1, start_time: { set: true, number: 999 } }]);
  assert.deepStrictEqual(await jobStates([20, 21]), [
    { jobId: 20, state: 'PREEMPTED', startedAt: 100, endedAt: 200, reason: null, requeued: true },
    { jobId: 21, state: 'PENDING', startedAt: null, endedAt: null, reason: 'Resources', requeued: true }
  ]);
});

test('an array answers as one job', async () => {
  setup([['30_1', 31, 'COMPLETED', 100, 200, 'None', 0], ['30_2', 32, 'FAILED', 110, 260, 'None', 0],
    ['40_1', 41, 'COMPLETED', 100, 200, 'None', 0], ['40_2', 40, 'RUNNING', 120, 'Unknown', 'None', 0]],
  [{ job_id: 40, array_job_id: { set: true, number: 40 }, array_task_id: { set: true, number: 2 }, job_state: ['RUNNING'], start_time: { set: true, number: 120 } }]);
  assert.deepStrictEqual(await jobStates([30, 40]), [
    { jobId: 30, state: 'FAILED', startedAt: 100, endedAt: 260, reason: null, requeued: false },
    { jobId: 40, state: 'RUNNING', startedAt: 100, endedAt: null, reason: null, requeued: false }
  ]);
});

test('bad input is refused, and no answer is given when Slurm cannot be read', async () => {
  setup([]);
  for (const bad of [null, [0], ['1'], [1.5], Array.from({ length: 1001 }, (_, i) => i + 1)]) await assert.rejects(jobStates(bad), /job numbers/);
  assert.deepStrictEqual(await jobStates([]), []);
  config.squeueBin = '/nonexistent/squeue';
  await assert.rejects(jobStates([1]), /squeue/);
});
