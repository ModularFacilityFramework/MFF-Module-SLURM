// Core's resource provider: SLURM state of MFF users, add/disable/enable, and
// drains that only their owner lifts. Slurm commands are stubs that record.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../backend/config/slurmConfig');
const accounting = require('../backend/services/slurmAccounting');
const runtime = require('../backend/services/slurmRuntime');
const holds = require('../backend/services/slurmHolds');
const resourceProvider = require('../backend/services/slurmResources');
const { setupStubs, fakePool, FIXTURE, user } = require('./support');

const ACTOR = { id: 7, username: 'boss' };
const node = (name, state, reason = '', cpus = 0) => ({ name, state, reason, partitions: ['cpu'], cpus: 8, alloc_cpus: cpus, gres: '', gres_used: '' });
const USERS = { users: [...FIXTURE.user.users, user('dave', '')] };

let stubs; let pool; let provider; let saved;

function setNodes(nodes) {
  fs.writeFileSync(path.join(stubs.dir, 'scontrol-node.json'), JSON.stringify({ nodes }));
}

test.beforeEach(() => {
  stubs = setupStubs({ user: USERS });
  const scancel = path.join(stubs.dir, 'scancel');
  fs.writeFileSync(scancel, `#!/bin/bash\n(IFS='|'; echo "scancel|$*") >> "${stubs.dir}/calls.log"\n`, { mode: 0o755 });
  saved = { ...config };
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, scancelBin: scancel, adminUser: null });
  accounting.invalidateCache();
  pool = fakePool();
  provider = resourceProvider({
    pool,
    coreApi: { listGroups: async () => [{ id: 1, group_name: 'LABA', archived_at: null }, { id: 2, group_name: 'other', archived_at: null }, { id: 3, group_name: 'labB', archived_at: null }] }
  });
});
test.afterEach(() => { Object.assign(config, saved); stubs.cleanup(); accounting.invalidateCache(); });

const people = names => names.map((username, i) => ({ id: i + 1, username }));

test('state of each user; one account list per person', async () => {
  const got = await provider.status(people(['alice', 'bob', 'carol', 'dave', 'erin', 'ghost1']));
  assert.deepStrictEqual(got[1], { state: 'ready', accounts: ['labA', 'labB'], defaultAccount: 'labA' });
  assert.strictEqual(got[2].state, 'blocked');
  assert.strictEqual(got[3].state, 'no_association');
  assert.strictEqual(got[4].state, 'no_association');
  assert.strictEqual(got[5].state, 'not_added');
  assert.strictEqual(got[6].state, 'no_linux_account');
  assert.deepStrictEqual(stubs.calls(), []);
});

test('what cannot be read is unknown, never a guess', async t => {
  t.mock.method(console, 'error', () => {});
  config.getentBin = path.join(stubs.dir, 'missing');
  assert.strictEqual((await provider.status(people(['alice'])))[1].state, 'unknown');
  config.sacctmgrBin = path.join(stubs.dir, 'missing');
  accounting.invalidateCache();
  assert.strictEqual((await provider.status(people(['alice'])))[1].state, 'unknown');
  await assert.rejects(provider.disable({ username: 'alice' }, { actor: ACTOR }));
  await assert.rejects(provider.choices());
});

test('choices: accounts, and each group\'s account as the Allocations tab maps it', async () => {
  pool.tables.slurm_group_account.set(2, { groupId: 2, groupName: 'other', account: 'labB', ignored: 0 });
  pool.tables.slurm_group_account.set(3, { groupId: 3, groupName: 'labB', account: null, ignored: 1 });
  assert.deepStrictEqual(await provider.choices(), { accounts: ['labA', 'labB'], groupAccount: { 1: 'labA', 2: 'labB' } });
});

test('add: preview changes nothing; a new member gets one GPU; already there is nothing to do', async () => {
  const preview = await provider.add({ username: 'ghost1' }, { account: 'labA' }, { actor: ACTOR, dryRun: true });
  assert.match(preview.commands.join(), /add user ghost1 Account=labA GrpTRES=gres\/gpu=1/);
  assert.deepStrictEqual(stubs.calls(), []);
  await assert.rejects(provider.add({ username: 'ghost1' }, { account: 'labA' }, { actor: ACTOR }), /no Unix account/);
  await provider.add({ username: 'erin' }, { account: 'labA' }, { actor: ACTOR });
  assert.deepStrictEqual(stubs.calls(), ['-i|add|user|erin|Account=labA|GrpTRES=gres/gpu=1']);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 1);
  assert.deepStrictEqual(await provider.add({ username: 'alice' }, { account: 'labB' }, {}), { commands: [] });
  await assert.rejects(provider.add({ username: 'bob' }, { account: 'labA' }, {}), /blocked/);
});

test('disable blocks, then cancels the queued jobs; running ones only when asked; enable restores', async () => {
  const preview = await provider.disable({ username: 'alice' }, { actor: ACTOR, dryRun: true });
  assert.strictEqual(preview.commands.length, 3);
  assert.deepStrictEqual(stubs.calls(), []);
  await provider.disable({ username: 'alice' }, { actor: ACTOR });
  const calls = stubs.calls();
  assert.deepStrictEqual(calls.slice(-1), ['scancel|--user=alice|--state=PENDING']);
  assert.ok(calls.slice(0, 2).every(c => /MaxSubmitJobs=0/.test(c)), calls.join('\n'));
  assert.ok(!calls.some(c => /delete|remove/.test(c)));
  assert.ok(pool.tables.slurm_user_block.has('alice'));

  // already blocked: only the jobs are left to cancel
  const again = await provider.disable({ username: 'bob' }, { actor: ACTOR, cancelRunning: true });
  assert.deepStrictEqual(again.commands.map(c => c.split(' ').slice(1).join(' ')), ['--user=bob']);

  assert.deepStrictEqual(await provider.disable({ username: 'erin' }, {}), { commands: [] });
  assert.deepStrictEqual(await provider.enable({ username: 'alice' }, {}), { commands: [] });
  const unblock = await provider.enable({ username: 'bob' }, { actor: ACTOR, dryRun: true });
  assert.match(unblock.commands.join(), /MaxSubmitJobs=-1/);
});

test('a refused command is an error, and accounts the service runs as are never blocked', async () => {
  process.env.STUB_FAIL_MATCH = 'MaxSubmitJobs';
  try {
    await assert.rejects(provider.disable({ username: 'alice' }, { actor: ACTOR }), /stub: refused/);
  } finally {
    delete process.env.STUB_FAIL_MATCH;
  }
  assert.ok(!stubs.calls().some(c => c.startsWith('scancel')));
  for (const username of ['root', 'slurm']) {
    await assert.rejects(provider.disable({ username }, { actor: ACTOR }), /runs as/);
  }
});

test('nodeState: null for no compute node, whatever the capitals', async () => {
  setNodes([node('N1', ['MIXED', 'DRAIN'], 'mff(fleet): update', 4), node('n2', ['IDLE', 'DRAIN'], 'broken')]);
  assert.strictEqual(await provider.nodeState('nowhere'), null);
  assert.deepStrictEqual(await provider.nodeState('n1'),
    { name: 'N1', state: 'MIXED+DRAIN', reason: 'mff(fleet): update', drain: true, drained: false, busy: true, heldBy: ['fleet'], responding: true, slurmdStartedAt: null });
  assert.strictEqual((await provider.nodeState('n1.example.org')).name, 'N1');
  assert.strictEqual(await provider.nodeState('n11.example.org'), null);
  const other = await provider.nodeState('N2');
  assert.deepStrictEqual([other.drained, other.heldBy], [true, []]);
});

test('a domain is only ignored on one side, and never picks between two nodes', async () => {
  setNodes([node('gpu1.a.org', ['IDLE']), node('gpu2.a.org', ['IDLE']), node('gpu2.b.org', ['IDLE'])]);
  assert.strictEqual((await provider.nodeState('GPU1')).name, 'gpu1.a.org');
  assert.strictEqual(await provider.nodeState('gpu1.b.org'), null);
  assert.strictEqual(await provider.nodeState('gpu2'), null);
});

test('drain marks its owner; resume lifts only that, and the last owner returns the node', async () => {
  setNodes([node('n1', ['IDLE'])]);
  await provider.drain('N1', 'core', 'account "x" not there yet');
  setNodes([node('n1', ['IDLE', 'DRAIN'], 'mff(core): account x not there yet')]);
  assert.strictEqual((await provider.resume('n1', 'fleet')).changed, false);
  // asked again: still the caller's drain, and nothing to run
  const repeat = await provider.drain('n1', 'core', 'again');
  assert.deepStrictEqual([repeat.changed, repeat.commands], [true, []]);
  await provider.drain('n1', 'fleet', 'upgrade');
  setNodes([node('n1', ['IDLE', 'DRAIN'], 'mff(core,fleet): upgrade')]);
  await provider.resume('n1', 'core');
  setNodes([node('n1', ['IDLE', 'DRAIN'], 'mff(fleet): upgrade')]);
  await provider.resume('n1', 'fleet');
  assert.deepStrictEqual(stubs.calls(), [
    'update|NodeName=n1|State=DRAIN|Reason=mff(core): account x not there yet',
    'update|NodeName=n1|State=DRAIN|Reason=mff(core,fleet): upgrade',
    'update|NodeName=n1|State=DRAIN|Reason=mff(fleet): upgrade',
    'update|NodeName=n1|State=RESUME'
  ]);
});

test('after a reboot: a silent node keeps its drain, a returned one is resumed', async () => {
  const down = node('n1', ['DOWN', 'DRAIN', 'NOT_RESPONDING'], 'mff(fleet): reboot');
  setNodes([down]);
  await assert.rejects(provider.resume('n1', 'fleet'), /not answering SLURM yet/);
  assert.deepStrictEqual(stubs.calls(), []);
  const seen = await provider.nodeState('n1');
  assert.deepStrictEqual([seen.responding, seen.heldBy], [false, ['fleet']]);
  setNodes([{ ...down, state: ['DOWN', 'DRAIN'], slurmd_start_time: { set: true, infinite: false, number: 1800000000 } }]);
  assert.strictEqual((await provider.nodeState('n1')).slurmdStartedAt, '2027-01-15T08:00:00.000Z');
  await provider.resume('n1', 'fleet');
  assert.deepStrictEqual(stubs.calls(), ['update|NodeName=n1|State=RESUME']);
});

test('somebody else\'s drain or a down node is left alone', async () => {
  setNodes([node('n1', ['IDLE', 'DRAIN'], 'replacing a GPU'), node('n2', ['DOWN'], 'Not responding')]);
  for (const name of ['n1', 'n2']) {
    assert.strictEqual((await provider.drain(name, 'fleet', 'upgrade')).changed, false);
    assert.strictEqual((await provider.resume(name, 'fleet')).changed, false);
  }
  await assert.rejects(provider.drain('n9', 'fleet', 'x'), /not a compute node/);
  await assert.rejects(provider.drain('n1', 'Not An Owner', 'x'), /owner/);
  assert.deepStrictEqual(stubs.calls(), []);
});

test('the Runtime tab\'s Resume does not lift an MFF drain unless told to, and cannot forge one', async () => {
  setNodes([node('n1', ['IDLE', 'DRAIN'], holds.mark(['fleet'], 'upgrade')), node('n2', ['IDLE'])]);
  await assert.rejects(runtime.planNodeResume({ node: 'n1' }), /held out of service by fleet/);
  await assert.rejects(runtime.planNodeResume({ node: 'n1', overrideHold: 'true' }), /held/);
  assert.strictEqual((await runtime.planNodeResume({ node: 'n1', overrideHold: true })).commands.length, 1);
  await assert.rejects(runtime.planNodeDrain({ node: 'n2', reason: 'mff(fleet): mine' }), /cannot start/);
});

test('a reason is kept within what Slurm is given', () => {
  const reason = holds.mark(['core'], `${'long '.repeat(60)}<>`);
  assert.ok(reason.length <= 100);
  assert.deepStrictEqual(holds.holders(reason), ['core']);
  assert.strictEqual(holds.mark(['core'], ''), 'mff(core): maintenance');
});
