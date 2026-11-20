const test = require('node:test');
const assert = require('node:assert');
const config = require('../backend/config/slurmConfig');
const rt = require('../backend/services/slurmRuntime');
const V = require('../backend/services/slurmValidate');
const { setupStubs } = require('./support');

let stubs;
test.beforeEach(() => {
  stubs = setupStubs();
  config.scontrolBin = stubs.scontrol;
  config.adminUser = null;
});
test.afterEach(() => stubs.cleanup());

test('lists partitions with raw state, MaxTime and members', async () => {
  const list = await rt.listPartitionsEditable();
  assert.deepStrictEqual(list.find(p => p.name === 'cpu'), { name: 'cpu', state: 'UP', maxTime: 'INFINITE', nodes: ['n1', 'n2', 'n3'] });
  assert.strictEqual(list.find(p => p.name === 'gpu').maxTime, '1440');
});

test('partition update: state, MaxTime and nodes build one exact scontrol command', async () => {
  const plan = await rt.planPartitionUpdate({ partition: 'gpu', state: 'drain', maxTime: '2-00:00:00', nodes: ['n1', 'n2'] });
  assert.deepStrictEqual(plan.commands[0].args, ['update', 'PartitionName=gpu', 'State=DRAIN', 'MaxTime=2-00:00:00', 'Nodes=n1,n2']);
  assert.ok(plan.warnings[0].match(/Runtime change only/));
  assert.deepStrictEqual(plan.before, { state: 'UP', maxTime: '1440', nodes: ['n1'] });
});

test('partition update: unknown partition/node, bad values and no-ops are refused', async () => {
  await assert.rejects(rt.planPartitionUpdate({ partition: 'nope', state: 'UP' }), /unknown partition/);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu', nodes: ['n1', 'ghost'] }), /unknown node 'ghost'/);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu', nodes: [] }), V.ValidationError);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu', state: 'EXPLODE' }), V.ValidationError);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu', maxTime: 'whenever' }), V.ValidationError);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu', state: 'UP' }), /nothing to change/);
  await assert.rejects(rt.planPartitionUpdate({ partition: 'gpu; x', state: 'UP' }), V.ValidationError);
});

test('drain and resume: node must be known, reason required, state must make sense', async () => {
  const drain = await rt.planNodeDrain({ node: 'n1', reason: 'replacing a GPU' });
  assert.deepStrictEqual(drain.commands[0].args, ['update', 'NodeName=n1', 'State=DRAIN', 'Reason=replacing a GPU']);
  await assert.rejects(rt.planNodeDrain({ node: 'n1' }), V.ValidationError);
  await assert.rejects(rt.planNodeDrain({ node: 'ghost', reason: 'testing' }), /unknown node/);
  // a DOWN node can still be drained; one that is already draining cannot
  assert.ok(await rt.planNodeDrain({ node: 'n3', reason: 'broken hardware' }));
  const drained = setupStubs({ nodes: { nodes: [{ name: 'n9', state: ['IDLE', 'DRAIN'], reason: 'x', partitions: ['cpu'], cpus: 1, gres: '', gres_used: '' }] } });
  config.scontrolBin = drained.scontrol;
  await assert.rejects(rt.planNodeDrain({ node: 'n9', reason: 'again please' }), /already draining/);
  drained.cleanup();
  config.scontrolBin = stubs.scontrol;
  const resume = await rt.planNodeResume({ node: 'n3' });
  assert.deepStrictEqual(resume.commands[0].args, ['update', 'NodeName=n3', 'State=RESUME']);
  await assert.rejects(rt.planNodeResume({ node: 'n1' }), /not down\/drained/);
});
