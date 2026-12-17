// SLURM's part of the daily report, against stub sacct / squeue / scontrol.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const config = require('../backend/config/slurmConfig');
const report = require('../backend/services/slurmDailyReport');
const { setupStubs, fakePool } = require('./support');

const from = new Date(2026, 11, 16);
const to = new Date(2026, 11, 17);
const span = { day: '2026-12-16', from, to };
const just = new Date(2026, 11, 17, 0, 1);
const at = (day, hour = 12) => Math.floor(new Date(2026, 11, day, hour).getTime() / 1000);

const node = (name, state, reason = '') => ({ name, state, reason, partitions: ['cpu'], cpus: 8, gres: '', gres_used: '' });

let stubs;
let pool;

function script(name, body) {
  const file = path.join(stubs.dir, name);
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return file;
}

function setup({ nodes = [node('n1', ['IDLE'])], jobs = [], queue = [] } = {}) {
  stubs = setupStubs({ nodes: { nodes } });
  pool = fakePool();
  // accounting rows: [state, end, name, restarts]
  fs.writeFileSync(path.join(stubs.dir, 'jobs.txt'), jobs.map(([state, end, name = 'job', restarts = 0], i) => `${i + 1}|${i + 1}|${state}|${end}|${end}|None|${restarts}|${name}\n`).join(''));
  fs.writeFileSync(path.join(stubs.dir, 'queue.json'), JSON.stringify({ jobs: queue.map((q, i) => ({ job_id: 900 + i, restart_cnt: 0, state_reason: 'None', ...(typeof q === 'string' ? { job_state: [q] } : q) })) }));
  Object.assign(config, {
    scontrolBin: stubs.scontrol,
    sacctBin: script('sacct', `echo "$SLURM_TIME_FORMAT $*" > "${stubs.dir}/sacct.args"; cat "${stubs.dir}/jobs.txt"`),
    squeueBin: script('squeue', `cat "${stubs.dir}/queue.json"`)
  });
}
test.afterEach(() => stubs.cleanup());

test('one sentence, four figures, seven days of jobs', async () => {
  setup({
    jobs: [['COMPLETED', at(16)], ['COMPLETED', at(16, 23)], ['FAILED', at(16)], ['TIMEOUT', at(10)], ['CANCELLED by 5', at(16)],
      ['PREEMPTED', at(16)], ['COMPLETED', at(15)], ['COMPLETED', at(9)], ['COMPLETED', at(17, 0)], ['RUNNING', 'Unknown']],
    queue: ['RUNNING', 'PENDING', 'PENDING', 'COMPLETED']
  });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'ok');
  assert.strictEqual(r.sentence, '2 jobs finished and 1 failed, 1 running and 2 waiting; the node is up.');
  assert.deepStrictEqual(r.figures, [{ label: 'Finished', value: '2' }, { label: 'Failed', value: '1' }, { label: 'Running', value: '1' }, { label: 'Waiting', value: '2' }]);
  assert.strictEqual(r.graph.labels.length, 7);
  assert.deepStrictEqual([r.graph.labels[0], r.graph.labels[6]], ['2026-12-10', '2026-12-16']);
  assert.deepStrictEqual(r.graph.series.map(s => [s.values[0], s.values[5], s.values[6]]), [[0, 1, 2], [1, 0, 1]]);
  assert.deepStrictEqual(r.needs, []);
  assert.strictEqual(fs.readFileSync(path.join(stubs.dir, 'sacct.args'), 'utf8').trim(),
    '%s -a -X -n -P -S 2026-12-10T00:00:00 -E 2026-12-17T00:00:00 -o JobID,JobIDRaw,State,Start,End,Reason,Restarts,JobName');
});

test('a job being requeued is not a failure', async () => {
  setup({ jobs: [['NODE_FAIL', at(16)]], queue: [{ job_id: 1, job_state: ['PENDING'], restart_cnt: 1 }] });
  const r = await report.build(span, { pool, now: just });
  assert.deepStrictEqual(r.figures.map(f => f.value), ['0', '0', '0', '1']);
  assert.strictEqual(r.light, 'ok');
});

test('many failures of one kind are named, and are a problem', async () => {
  const sparc = Array.from({ length: 9 }, (_, i) => ['FAILED', at(16), `cryosparc_P93_J${i}`]);
  const other = Array.from({ length: 5 }, (_, i) => ['OUT_OF_MEMORY', at(16), `screen-${i}`]);
  setup({ jobs: [...sparc, ...other, ['FAILED', at(16), 'one-off']] });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'problem');
  assert.deepStrictEqual(r.needs.map(n => n.text), ['9 cryoSPARC jobs of P93 failed.', '5 screen jobs failed.']);
  assert.match(r.sentence, /^0 jobs finished and 15 failed, /);
});

test('nodes out of service are listed with their reason; powered down is not one', async () => {
  setup({
    nodes: [node('n1', ['IDLE', 'DRAIN'], 'swap 2026-12-01'), node('n2', ['DOWN'], 'broken'), node('n3', ['IDLE', 'POWERED_DOWN']),
      node('n4', ['ALLOCATED', 'DRAIN'], 'mff(fleet): updating')]
  });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'problem');
  assert.match(r.sentence, /; 1 of 4 nodes are up \(1 down, 2 drained\)\.$/);
  assert.deepStrictEqual(r.needs.map(n => n.text), ['Node n2 is down: broken', 'Node n1 is drained: swap 01/12/2026', 'Node n4 is drained (held by fleet): updating']);
  assert.ok(r.needs.every(n => n.link.path.startsWith('/dashboard')));
});

test('a drain on purpose is to watch; one Slurm made after an error is a problem', async () => {
  setup({ nodes: [node('n1', ['IDLE', 'DRAIN'], 'new card on order')] });
  assert.strictEqual((await report.build(span, { pool, now: just })).light, 'watch');
  stubs.cleanup();
  setup({ nodes: [node('n1', ['IDLE', 'DRAIN'], 'Kill task failed')] });
  assert.strictEqual((await report.build(span, { pool, now: just })).light, 'problem');
});

test('an accepted node is left out until its state or reason changes', async () => {
  setup({ nodes: [node('n1', ['IDLE', 'DRAIN'], 'old card')] });
  await report.accept(pool, { name: 'n1', state: 'IDLE+DRAIN', stateReason: 'old card' }, 'admin');
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'ok');
  assert.match(r.sentence, /; 0 of 1 nodes are up \(1 left out on purpose\)\.$/);
  assert.deepStrictEqual(r.needs, []);
  // still drained, but now busy: the same thing
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [{ name: 'n1', state: 'ALLOCATED+DRAIN', stateReason: 'old card' }])], ['n1']);
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [])], []);
  assert.strictEqual(pool.tables.slurm_report_accepted.size, 1);
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [{ name: 'n1', state: 'DOWN+DRAIN', stateReason: 'old card' }])], []);
  assert.strictEqual(pool.tables.slurm_report_accepted.size, 0);
});

test('a quiet day still says the nodes are up; an old day has no running or waiting', async () => {
  setup({ queue: ['RUNNING'] });
  assert.strictEqual((await report.build(span, { pool, now: new Date(2026, 11, 19) })).sentence, 'No job finished or failed; the node is up.');
  assert.strictEqual((await report.build(span, { pool, now: just })).sentence, 'No job finished or failed, 1 running and 0 waiting; the node is up.');
});

test('today so far, asked by hand', async () => {
  setup({ jobs: [['COMPLETED', at(17, 9)]], queue: ['RUNNING'] });
  const noon = new Date(2026, 11, 17, 12);
  const r = await report.build({ day: '2026-12-17', from: to, to: noon }, { pool, now: noon });
  assert.strictEqual(r.sentence, '1 job finished and 0 failed, 1 running and 0 waiting; the node is up.');
  assert.strictEqual(r.graph.labels[6], '2026-12-17');
});

test('a job lost to its node is worth watching', async () => {
  setup({ jobs: [['NODE_FAIL', at(16)]] });
  assert.strictEqual((await report.build(span, { pool, now: just })).light, 'watch');
});

test('what cannot be read is said, never counted as nothing', async () => {
  setup({ nodes: [node('n2', ['DOWN'], 'broken')] });
  config.sacctBin = '/nonexistent/sacct';
  const r = await report.build(span, { pool, now: just });
  assert.match(r.sentence, /^The job history could not be read/);
  assert.strictEqual(r.graph, undefined);
  assert.deepStrictEqual(r.figures.map(f => f.label), ['Running', 'Waiting']);
  config.scontrolBin = '/nonexistent/scontrol';
  await assert.rejects(report.build(span, { pool, now: just }), /sacct failed/);
});
