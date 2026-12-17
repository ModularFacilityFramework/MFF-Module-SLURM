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
  fs.writeFileSync(path.join(stubs.dir, 'jobs.txt'), jobs.map((j, i) => `${i + 1}|${j[0]}|${j[1]}\n`).join(''));
  fs.writeFileSync(path.join(stubs.dir, 'queue.json'), JSON.stringify({ jobs: queue.map(s => ({ job_state: [s], partition: 'cpu' })) }));
  Object.assign(config, {
    scontrolBin: stubs.scontrol,
    sacctBin: script('sacct', `echo "$SLURM_TIME_FORMAT $*" > "${stubs.dir}/sacct.args"; cat "${stubs.dir}/jobs.txt"`),
    squeueBin: script('squeue', `cat "${stubs.dir}/queue.json"`)
  });
}
test.afterEach(() => stubs.cleanup());

test('counts the day\'s jobs, the queue and the days before', async () => {
  setup({
    jobs: [['COMPLETED', at(16)], ['COMPLETED', at(16, 23)], ['FAILED', at(16)], ['TIMEOUT', at(3)], ['CANCELLED by 5', at(16)],
      ['COMPLETED', at(15)], ['COMPLETED', at(2)], ['COMPLETED', at(17, 0)], ['RUNNING', 'Unknown']],
    queue: ['RUNNING', 'PENDING', 'PENDING']
  });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'ok');
  assert.strictEqual(r.sentence, '2 jobs finished and 1 failed. 1 running and 2 waiting at the end of the day.');
  assert.deepStrictEqual(r.figures, [{ label: 'Finished', value: 2 }, { label: 'Failed', value: 1 }, { label: 'Running', value: 1 }, { label: 'Waiting', value: 2 }]);
  assert.strictEqual(r.graph.labels.length, 14);
  assert.deepStrictEqual([r.graph.labels[0], r.graph.labels[13]], ['2026-12-03', '2026-12-16']);
  assert.deepStrictEqual(r.graph.series.map(s => [s.values[0], s.values[12], s.values[13]]), [[0, 1, 2], [1, 0, 1]]);
  assert.deepStrictEqual(r.needs, []);
  assert.strictEqual(fs.readFileSync(path.join(stubs.dir, 'sacct.args'), 'utf8').trim(),
    '%s -a -X -n -P -S 2026-12-03T00:00:00 -E 2026-12-17T00:00:00 -o JobIDRaw,State,End');
});

test('nodes out of service are listed with their reason; powered down is not one', async () => {
  setup({
    nodes: [node('n1', ['IDLE', 'DRAIN'], 'swap 2026-12-01'), node('n2', ['DOWN'], 'broken'), node('n3', ['IDLE', 'POWERED_DOWN']),
      node('n4', ['ALLOCATED', 'DRAIN'], 'mff(fleet): updating')]
  });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'problem');
  assert.match(r.sentence, /1 node down and 2 nodes drained\./);
  assert.deepStrictEqual(r.needs.map(n => n.text), ['Node n2 is down: broken', 'Node n1 is drained: swap 01/12/2026', 'Node n4 is drained (held by fleet): updating']);
  assert.ok(r.needs.every(n => n.link.path.startsWith('/dashboard')));
});

test('an accepted node is left out until its state or reason changes', async () => {
  setup({ nodes: [node('n1', ['IDLE', 'DRAIN'], 'old card')] });
  await report.accept(pool, { name: 'n1', state: 'IDLE+DRAIN', stateReason: 'old card' }, 'admin');
  assert.strictEqual(await report.build(span, { pool, now: just }), null);
  // still drained, but now busy: the same thing
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [{ name: 'n1', state: 'ALLOCATED+DRAIN', stateReason: 'old card' }])], ['n1']);
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [])], []);
  assert.strictEqual(pool.tables.slurm_report_accepted.size, 1);
  assert.deepStrictEqual([...await report.acceptedNodes(pool, [{ name: 'n1', state: 'DOWN+DRAIN', stateReason: 'old card' }])], []);
  assert.strictEqual(pool.tables.slurm_report_accepted.size, 0);
});

test('a quiet day says nothing; an old day has no running or waiting', async () => {
  setup({ queue: ['RUNNING'] });
  assert.strictEqual(await report.build(span, { pool, now: new Date(2026, 11, 19) }), null);
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.sentence, 'No job finished or failed. 1 running and 0 waiting at the end of the day.');
});

test('a job lost to its node is worth watching', async () => {
  setup({ jobs: [['NODE_FAIL', at(16)]] });
  const r = await report.build(span, { pool, now: just });
  assert.strictEqual(r.light, 'watch');
  assert.match(r.sentence, /0 jobs finished and 1 failed \(1 because of a node\)\./);
});

test('what cannot be read is said, never counted as nothing', async () => {
  setup({ nodes: [node('n2', ['DOWN'], 'broken')] });
  config.sacctBin = '/nonexistent/sacct';
  const r = await report.build(span, { pool, now: just });
  assert.match(r.sentence, /^The job history could not be read\./);
  assert.strictEqual(r.graph, undefined);
  assert.deepStrictEqual(r.figures.map(f => f.label), ['Running', 'Waiting']);
  config.scontrolBin = '/nonexistent/scontrol';
  await assert.rejects(report.build(span, { pool, now: just }), /sacct failed/);
});
