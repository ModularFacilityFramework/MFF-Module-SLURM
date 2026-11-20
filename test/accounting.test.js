const test = require('node:test');
const assert = require('node:assert');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const V = require('../backend/services/slurmValidate');
const { adminInvocation, displayCommand } = require('../backend/services/slurmExec');
const { setupStubs, fakePool, FIXTURE, assoc } = require('./support');

let stubs;
test.beforeEach(() => {
  stubs = setupStubs();
  config.sacctmgrBin = stubs.sacctmgr;
  config.scontrolBin = stubs.scontrol;
  config.getentBin = stubs.getent;
  config.adminUser = null;
  acc.invalidateCache();
  delete process.env.STUB_FAIL_MATCH;
});
test.afterEach(() => stubs.cleanup());

test('access gate: names the checked user and the reason', async () => {
  assert.deepStrictEqual(
    (({ ok, username, slurmUser }) => ({ ok, username, slurmUser }))(await acc.getSlurmAccess('Alice')),
    { ok: true, username: 'Alice', slurmUser: 'alice' }
  );
  const nope = await acc.getSlurmAccess('zed');
  assert.strictEqual(nope.ok, false);
  assert.strictEqual(nope.reason, 'not_slurm_user');
  assert.strictEqual(nope.username, 'zed');
  assert.match(nope.message, /MFF user 'zed' is not a Slurm user/);

  // carol is in `show user` but has no association at all
  const noAssoc = await acc.getSlurmAccess('carol');
  assert.strictEqual(noAssoc.reason, 'no_association');
  assert.match(noAssoc.message, /MFF user 'carol'.*no association/);
});

test('access gate: blocked users are refused for submit only', async () => {
  const submit = await acc.getSlurmAccess('bob', { forSubmit: true });
  assert.strictEqual(submit.ok, false);
  assert.strictEqual(submit.reason, 'blocked');
  assert.match(submit.message, /MFF user 'bob' is blocked/);
  assert.strictEqual((await acc.getSlurmAccess('bob')).ok, true);
});

test('access gate: a name that cannot be a Slurm user never reaches sacctmgr', async () => {
  const r = await acc.getSlurmAccess('a b; rm -rf /');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'not_slurm_user');
  assert.strictEqual(r.username, 'a b; rm -rf /');
  assert.deepStrictEqual(stubs.shows(), []);
});

test('users overview joins accounts, limits, QOS, admin level and blocked flag', async () => {
  const { slurmUsers, accounts, qos } = await acc.listUsersOverview();
  const alice = slurmUsers.find(u => u.name === 'alice');
  assert.strictEqual(alice.defaultAccount, 'labA');
  assert.strictEqual(alice.accounts.length, 2);
  assert.deepStrictEqual(alice.accounts.find(a => a.account === 'labA'), {
    account: 'labA', partition: '', isDefault: true, qos: ['normal'], defaultQos: '',
    grpTres: 'gres/gpu=4,cpu=64', maxTres: '', maxJobs: 10, maxSubmitJobs: null, grpJobs: null, grpSubmitJobs: null
  });
  assert.strictEqual(slurmUsers.find(u => u.name === 'bob').blocked, true);
  assert.strictEqual(slurmUsers.find(u => u.name === 'alice').blocked, false);
  assert.strictEqual(slurmUsers.find(u => u.name === 'carol').accounts.length, 0);
  assert.strictEqual(slurmUsers.find(u => u.name === 'root').adminLevel, 'Administrator');
  assert.deepStrictEqual(accounts, ['labA', 'labB']);
  assert.deepStrictEqual(qos, ['high', 'normal']);
});

test('add user: exact commands, duplicates and unknown accounts refused', async () => {
  const plan = await acc.planAddUserToAccount({ user: 'Dave', account: 'labA', makeDefault: true });
  assert.deepStrictEqual(acc.publicPlan(plan).commands, [
    `${stubs.sacctmgr} -i add user dave Account=labA`,
    `${stubs.sacctmgr} -i modify user where name=dave set DefaultAccount=labA`
  ]);
  assert.match(plan.summary, /Create Slurm user 'dave'/);
  await assert.rejects(acc.planAddUserToAccount({ user: 'alice', account: 'labA' }), /already belongs/);
  await assert.rejects(acc.planAddUserToAccount({ user: 'dave', account: 'nope' }), /unknown account/);
  await assert.rejects(acc.planAddUserToAccount({ user: 'dave; x', account: 'labA' }), V.ValidationError);
  // a mistyped name with no Unix account must not become a Slurm user
  await assert.rejects(acc.planAddUserToAccount({ user: 'ghostly', account: 'labA' }), /no Unix account on this host/);
  // GPU quota is set in the same add command (one command, one sacctmgr call)
  const q = await acc.planAddUserToAccount({ user: 'dave', account: 'labA', gpuQuota: 4 });
  assert.deepStrictEqual(q.commands.map(c => c.args), [['-i', 'add', 'user', 'dave', 'Account=labA', 'GrpTRES=gres/gpu=4']]);
  assert.match(q.summary, /Create Slurm user 'dave' in account 'labA' with a quota of 4 GPUs/);
  assert.deepStrictEqual((await acc.planAddUserToAccount({ user: 'dave', account: 'labA', gpuQuota: '0' })).commands[0].args.slice(-1), ['GrpTRES=gres/gpu=0']);
  for (const bad of [-1, 1.5, 'lots', true]) await assert.rejects(acc.planAddUserToAccount({ user: 'dave', account: 'labA', gpuQuota: bad }), /GPU quota/);
  // an existing member can have just their quota changed
  const requota = await acc.planAddUserToAccount({ user: 'alice', account: 'labA', gpuQuota: 2 });
  assert.deepStrictEqual(requota.commands[0].args, ['-i', 'modify', 'user', 'where', 'name=alice', 'account=labA', 'set', 'GrpTRES=gres/gpu=2']);
  // existing user into a second account, not default
  const second = await acc.planAddUserToAccount({ user: 'carol', account: 'labB' });
  assert.deepStrictEqual(second.commands.map(c => c.args), [['-i', 'add', 'user', 'carol', 'Account=labB']]);
});

test('default account: needs an existing association and a real change', async () => {
  const plan = await acc.planSetDefaultAccount({ user: 'alice', account: 'labB' });
  assert.deepStrictEqual(plan.commands[0].args, ['-i', 'modify', 'user', 'where', 'name=alice', 'set', 'DefaultAccount=labB']);
  await assert.rejects(acc.planSetDefaultAccount({ user: 'alice', account: 'labA' }), /already/);
  await assert.rejects(acc.planSetDefaultAccount({ user: 'bob', account: 'labA' }), /no association/);
  await assert.rejects(acc.planSetDefaultAccount({ user: 'zed', account: 'labA' }), /not a Slurm user/);
});

test('user limits: only real changes are sent, removed TRES entries are cleared', async () => {
  const plan = await acc.planSetUserLimits({
    user: 'alice', account: 'labA',
    limits: { grpTres: 'gres/gpu=8', maxJobs: null, maxSubmitJobs: 20 }
  });
  // cpu=64 was set and is absent from the request -> cleared; maxJobs 10 -> unlimited
  assert.deepStrictEqual(plan.commands[0].args, [
    '-i', 'modify', 'user', 'where', 'name=alice', 'account=labA', 'set',
    'GrpTRES=gres/gpu=8,cpu=-1', 'MaxJobs=-1', 'MaxSubmitJobs=20'
  ]);
  assert.deepStrictEqual(plan.changes.map(c => c.field), ['grpTres', 'maxJobs', 'maxSubmitJobs']);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labA', limits: { grpTres: 'gres/gpu=4,cpu=64', maxJobs: 10 } }), /nothing to change/);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labA', limits: { grpTres: 'gres/gpu=4;id' } }), V.ValidationError);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labA', limits: { maxJobs: 'lots' } }), V.ValidationError);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labC', limits: { maxJobs: 1 } }), /no association/);
});

test('QOS: must exist, replaces the list, default QOS separately', async () => {
  const plan = await acc.planSetUserLimits({ user: 'alice', account: 'labA', qos: ['high', 'normal'], defaultQos: 'high' });
  assert.deepStrictEqual(plan.commands[0].args.slice(6), ['set', 'QOS=high,normal', 'DefaultQOS=high']);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labA', qos: ['nonexistent'] }), /unknown QOS/);
  await assert.rejects(acc.planSetUserLimits({ user: 'alice', account: 'labA', qos: [] }), V.ValidationError);
});

test('accounts: create validates parent/name, limits target the account association', async () => {
  const plan = await acc.planCreateAccount({ name: 'labC', parent: 'labA', description: 'Lab_C' });
  assert.deepStrictEqual(plan.commands[0].args, ['-i', 'add', 'account', 'labC', 'Description=Lab_C', 'Organization=labC', 'Parent=labA']);
  await assert.rejects(acc.planCreateAccount({ name: 'labA' }), /already exists/);
  await assert.rejects(acc.planCreateAccount({ name: 'labC', parent: 'ghost' }), /unknown parent/);
  await assert.rejects(acc.planCreateAccount({ name: 'lab C' }), V.ValidationError);
  const lim = await acc.planSetAccountLimits({ account: 'labB', limits: { grpTres: 'gres/gpu=6' } });
  assert.deepStrictEqual(lim.commands[0].args, ['-i', 'modify', 'account', 'where', 'name=labB', 'set', 'GrpTRES=gres/gpu=6']);
  await assert.rejects(acc.planSetAccountLimits({ account: 'ghost', limits: { maxJobs: 1 } }), /unknown account/);
});

test('block/unblock: nothing is deleted, previous values are stored and restored', async () => {
  const pool = fakePool();
  const actor = { id: 7, username: 'admin1' };
  const block = await acc.planBlockUser({ user: 'alice' }, { pool, actor });
  assert.deepStrictEqual(block.commands.map(c => c.args), [
    ['-i', 'modify', 'user', 'where', 'name=alice', 'account=labA', 'set', 'MaxSubmitJobs=0'],
    ['-i', 'modify', 'user', 'where', 'name=alice', 'account=labB', 'set', 'MaxSubmitJobs=0']
  ]);
  assert.ok(!acc.publicPlan(block).commands.join(' ').match(/delete|remove/i));
  const run = await acc.executePlan(block);
  assert.strictEqual(run.success, true);
  assert.deepStrictEqual(JSON.parse(pool.tables.slurm_user_block.get('alice').previousState), [
    { account: 'labA', partition: '', maxSubmitJobs: null }, { account: 'labB', partition: '', maxSubmitJobs: null }
  ]);
  await assert.rejects(acc.planBlockUser({ user: 'bob' }, { pool, actor }), /already blocked/);
  await assert.rejects(acc.planUnblockUser({ user: 'alice' }, { pool, actor }), /not blocked/);

  // bob is blocked in the fixture but not through this module: back to unlimited, with a note
  const unblockBob = await acc.planUnblockUser({ user: 'bob' }, { pool, actor });
  assert.deepStrictEqual(unblockBob.commands[0].args.slice(-2), ['set', 'MaxSubmitJobs=-1']);
  assert.match(unblockBob.summary, /no stored previous values/);

  // restore a stored previous value (alice had maxSubmit 3 on labA before)
  pool.tables.slurm_user_block.set('bob', { previousState: JSON.stringify([{ account: 'labB', partition: '', maxSubmitJobs: 3 }]) });
  const restore = await acc.planUnblockUser({ user: 'bob' }, { pool, actor });
  assert.deepStrictEqual(restore.commands[0].args.slice(-2), ['set', 'MaxSubmitJobs=3']);
  await acc.executePlan(restore);
  assert.strictEqual(pool.tables.slurm_user_block.has('bob'), false);
});

test('executePlan runs commands in order through the stub and stops at the first failure', async () => {
  const plan = await acc.planAddUserToAccount({ user: 'dave', account: 'labA', makeDefault: true });
  process.env.STUB_FAIL_MATCH = 'add user';
  const failed = await acc.executePlan(plan);
  assert.strictEqual(failed.success, false);
  assert.strictEqual(failed.results.length, 1);
  assert.match(failed.results[0].detail, /stub: refused/);
  // the refused command was attempted; the DefaultAccount one never ran
  assert.deepStrictEqual(stubs.calls(), ['-i|add|user|dave|Account=labA']);
  delete process.env.STUB_FAIL_MATCH;
  const ok = await acc.executePlan(plan);
  assert.strictEqual(ok.success, true);
  assert.deepStrictEqual(stubs.calls().slice(1), ['-i|add|user|dave|Account=labA', '-i|modify|user|where|name=dave|set|DefaultAccount=labA']);
});

test('writes run as the configured admin identity via sudo -n -u', () => {
  config.adminUser = 'root';
  assert.deepStrictEqual(adminInvocation('sacctmgr', ['-i', 'add']), ['sudo', ['-n', '-u', 'root', 'sacctmgr', '-i', 'add']]);
  assert.strictEqual(displayCommand('sacctmgr', ['-i', 'modify', 'x=a b']), "sudo -n -u root sacctmgr -i modify 'x=a b'");
  config.adminUser = null;
  assert.deepStrictEqual(adminInvocation('sacctmgr', ['-i']), ['sacctmgr', ['-i']]);
});

test('unused fixtures stay importable', () => {
  assert.ok(FIXTURE.assoc.associations.length > 0 && assoc({ account: 'x' }).account === 'x');
});
