// The GPU limits the cluster's submission rule reads: what is computed from the
// associations, the file written to the controller, and the rule itself (run with
// the real Lua when it is installed here).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const config = require('../backend/config/slurmConfig');
const { submitLimits } = require('../backend/services/slurmGpuLimit');
const limits = require('../backend/services/slurmSubmitLimits');

const row = (o = {}) => ({ user: '', account: '', partition: '', parentAccount: 'root', grpTres: '', maxTres: '', limitsRead: true, ...o });
const users = [{ name: 'alice', defaultAccount: 'labA' }, { name: 'bob', defaultAccount: 'labB' }, { name: 'carol', defaultAccount: 'labA' }];
const assocs = [
  row({ account: 'root', parentAccount: '' }),
  row({ account: 'labA', grpTres: 'gres/gpu=3' }),
  row({ account: 'labB' }),
  row({ user: 'alice', account: 'labA', grpTres: 'gres/gpu=8,cpu=64' }),
  row({ user: 'alice', account: 'labB', grpTres: 'gres/gpu=2' }),
  row({ user: 'bob', account: 'labB' }),
  row({ user: 'carol', account: 'labA', maxTres: 'gres/gpu=1' }),
  row({ user: 'carol', account: 'labA', partition: 'small', grpTres: 'gres/gpu=0' })
];

test('the lowest of the user limit, the group limit and the per-job limit, and whose it is', () => {
  const out = Object.fromEntries(submitLimits({ users, assocs }).map(u => [u.name, u]));
  assert.deepStrictEqual(out.alice.accounts, { labA: { limit: 3, by: 'account', from: 'labA' }, labB: { limit: 2, by: 'user', from: 'labB' } });
  assert.strictEqual(out.alice.defaultAccount, 'labA');
  assert.strictEqual(out.bob, undefined, 'no limit anywhere: nothing written');
  // a limit on one partition only is never used, and MaxTRES per job is
  assert.deepStrictEqual(out.carol.accounts, { labA: { limit: 1, by: 'maxPerJob', from: 'labA' } });
});

test('a user whose limits could not be read for certain is left out', () => {
  const broken = assocs.map(a => (a.user === 'alice' && a.account === 'labA' ? { ...a, limitsRead: false } : a));
  const alice = submitLimits({ users, assocs: broken }).find(u => u.name === 'alice');
  assert.deepStrictEqual(Object.keys(alice.accounts), ['labB']);
});

test('the file holds user ids and plain data only', () => {
  const text = limits.toLua([{ uid: 1001, name: 'alice', defaultAccount: 'labA', accounts: { labA: { limit: 3, by: 'account', from: 'labA' } } }], new Date('2026-12-21T10:00:00Z'));
  assert.match(text, /^-- Written by the MFF Slurm module/);
  assert.match(text, /\[1001\] = \{ name = "alice", default = "labA", accounts = \{ \["labA"\] = \{ limit = 3, by = "account", from = "labA" \} \} \},/);
  assert.strictEqual(limits.fingerprint(text), limits.fingerprint(text.replace('10:00:00', '11:30:00')));
});

// --- writing the file

function deps(over = {}) {
  const writes = [];
  return {
    writes,
    d: {
      accounting: { getUsers: async () => users, getAssociations: async () => assocs },
      userId: async name => ({ alice: 1001, bob: 1002, carol: 1003 })[name] || null,
      sshExec: async (host, command, opts) => { writes.push({ host, command, text: opts.input }); return { success: true, detail: '' }; },
      now: () => new Date('2026-12-21T10:00:00Z'),
      ...over
    }
  };
}

test.beforeEach(() => {
  limits.reset();
  Object.assign(config, { sshKeyPath: '/k', controllerHost: 'ctl', confDir: '/etc/slurm', confWriteCmd: 'sudo -n /usr/bin/install -m 0644 /dev/stdin {path}' });
});

test('written to the controller on the exact path, and again only when something changed', async () => {
  const { writes, d } = deps();
  assert.deepStrictEqual(await limits.refresh(d), { status: 'written', users: 2 });
  assert.strictEqual(writes[0].host, 'ctl');
  assert.strictEqual(writes[0].command, 'sudo -n /usr/bin/install -m 0644 /dev/stdin /etc/slurm/gpu_limits.lua');
  assert.deepStrictEqual(await limits.refresh(d), { status: 'unchanged', users: 2 });
  assert.strictEqual(writes.length, 1);
  d.accounting.getAssociations = async () => assocs.map(a => (a.account === 'labA' && !a.user ? { ...a, grpTres: 'gres/gpu=2' } : a));
  assert.strictEqual((await limits.refresh(d)).status, 'written');
  assert.match(writes[1].text, /limit = 2, by = "account"/);
});

test('when Slurm cannot be read or the write is refused, nothing is claimed as written', async () => {
  const bad = deps({ accounting: { getUsers: async () => { throw new Error('sacctmgr down'); }, getAssociations: async () => assocs } });
  assert.deepStrictEqual(await limits.refresh(bad.d), { status: 'unreadable', detail: 'sacctmgr down' });
  assert.strictEqual(bad.writes.length, 0);
  const refused = deps({ sshExec: async () => ({ success: false, detail: 'sudo: a password is required' }) });
  assert.strictEqual((await limits.refresh(refused.d)).status, 'not_written');
  const ok = deps();
  assert.strictEqual((await limits.refresh(ok.d)).status, 'written', 'tried again, not remembered as written');
  config.sshKeyPath = null;
  assert.strictEqual((await limits.refresh(deps().d)).status, 'not_set_up');
});

// --- the rule, in real Lua

const lua = spawnSync('lua5.4', ['-v']).error ? null : 'lua5.4';

function runRule(dir, jobs) {
  const { writes, d } = deps();
  return limits.refresh(d).then(() => {
    const limitsFile = path.join(dir, 'gpu_limits.lua');
    fs.writeFileSync(limitsFile, writes[0].text);
    const rule = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'job_submit_gpu_check.lua'), 'utf8')
      .split('/etc/slurm/gpu_limits.lua').join(limitsFile);
    const driver = `${rule}
slurm = { log_error = function() end }
local jobs = ${jobs}
for _, j in ipairs(jobs) do print(gpu_refusal(j) or "ok") end
`;
    fs.writeFileSync(path.join(dir, 'run.lua'), driver);
    return execFileSync(lua, [path.join(dir, 'run.lua')], { encoding: 'utf8' }).trim().split('\n');
  });
}

test('the rule refuses a job asking for more than its group may use, and lets the rest through', { skip: !lua }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurm-rule-'));
  try {
    const out = await runRule(dir, `{
      { user_id = 1001, tres_per_node = "gres/gpu:4" },
      { user_id = 1001, tres_per_node = "gres/gpu:3" },
      { user_id = 1001, tres_per_node = "gres/gpu:a100:2", min_nodes = 2 },
      { user_id = 1001, account = "labB", tres_per_job = "gres/gpu:3" },
      { user_id = 1001, account = "labC", tres_per_job = "gres/gpu:9" },
      { user_id = 1001, tres_per_node = "gres/aicard:5" },
      { user_id = 1001 },
      { user_id = 1002, tres_per_node = "gres/gpu:16" },
      { user_id = 4242, tres_per_node = "gres/gpu:16" },
      { user_id = 1003, tres_per_task = "gres/gpu:1", num_tasks = 2 },
      { user_id = 1001, tres_per_node = "gres/gpu:lots" },
      { user_id = 1001, tres_per_node = "gres/gpu:4K" }
    }`);
    assert.deepStrictEqual(out, [
      'Refused: this job asks for 4 GPUs, but group labA may use at most 3 GPUs at once. Ask for 3 or fewer.',
      'ok',
      'Refused: this job asks for 4 GPUs, but group labA may use at most 3 GPUs at once. Ask for 3 or fewer.',
      'Refused: this job asks for 3 GPUs, but you may use at most 2 GPUs at once. Ask for 2 or fewer.',
      'ok', 'ok', 'ok', 'ok', 'ok',
      'Refused: this job asks for 2 GPUs, but one job may use at most 1 GPUs. Ask for 1 or fewer.',
      'ok', 'ok'
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a missing or damaged limits file never refuses', { skip: !lua }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurm-rule-'));
  try {
    const rule = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'job_submit_gpu_check.lua'), 'utf8');
    for (const content of [null, 'this is not lua {', 'return 5', 'os.execute("x")']) {
      const limitsFile = path.join(dir, 'gpu_limits.lua');
      fs.rmSync(limitsFile, { force: true });
      if (content !== null) fs.writeFileSync(limitsFile, content);
      fs.writeFileSync(path.join(dir, 'run.lua'), `${rule.split('/etc/slurm/gpu_limits.lua').join(limitsFile)}
slurm = { log_error = function() end }
print(gpu_refusal({ user_id = 1, tres_per_node = "gres/gpu:99" }) or "ok")`);
      assert.strictEqual(execFileSync(lua, [path.join(dir, 'run.lua')], { encoding: 'utf8' }).trim(), 'ok', `content: ${content}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
