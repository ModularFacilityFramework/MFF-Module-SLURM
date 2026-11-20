// End-to-end tests of the config change flow against a simulated cluster
// (controller + 3 nodes, files in memory, health that depends on file
// content), covering success, rollback and every refusal.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../backend/config/slurmConfig');
const apply = require('../backend/services/slurmConfigApply');
const { fakePool } = require('./support');

const GOOD = `ClusterName=testc
SlurmctldHost=ctl
GresTypes=gpu
MaxJobCount=10000
NodeName=n[1-2] CPUs=8 Gres=gpu:a100:2
NodeName=n3 CPUs=4
PartitionName=cpu Nodes=n[1-3] Default=YES MaxTime=INFINITE State=UP
PartitionName=gpu Nodes=n[1-2] Default=NO MaxTime=INFINITE State=UP
`;
const user = { id: 3, username: 'admin1' };

function makeCluster({ n3Down = true, unreachable = [], writeFail = [], reconfigureFails = false, nodeRestartFails = [] } = {}) {
  const files = { ctl: GOOD, n1: GOOD, n2: GOOD, n3: GOOD };
  const events = [];
  const cluster = { files, events, unreachable: new Set(unreachable), writeFail: new Set(writeFail) };
  const ctlHealthy = () => !files.ctl.includes('POISON');
  const nodeHealthy = n => !files[n].includes('BADNODE');
  cluster.deps = {
    async sshExec(host, command, { input } = {}) {
      if (!(host in files) || cluster.unreachable.has(host)) return { host, success: false, detail: 'ssh: connect to host timed out', stdout: '' };
      let m = /^cat \/etc\/slurm\/([a-z.]+)$/.exec(command);
      if (m) {
        if (m[1] !== 'slurm.conf') return { host, success: false, detail: `cat: /etc/slurm/${m[1]}: No such file or directory`, stdout: '' };
        return { host, success: true, detail: files[host].trim(), stdout: files[host] };
      }
      m = /^sudo -n \/usr\/bin\/install -m 0644 \/dev\/stdin \/etc\/slurm\/(slurm\.conf)$/.exec(command);
      if (m) {
        if (cluster.writeFail.has(host)) return { host, success: false, detail: 'sudo: a password is required', stdout: '' };
        files[host] = input;
        events.push(`write ${host}`);
        return { host, success: true, detail: '', stdout: '' };
      }
      if (command === config.restartMasterCmd) { events.push('restart slurmctld'); return { host, success: true, detail: '', stdout: '' }; }
      if (command === config.restartNodeCmd) {
        events.push(`restart slurmd ${host}`);
        if (nodeRestartFails.includes(host)) return { host, success: false, detail: 'Job for slurmd.service failed', stdout: '' };
        return { host, success: true, detail: '', stdout: '' };
      }
      throw new Error(`unexpected ssh command: ${command}`);
    },
    async runFile(bin, args) {
      if (args[0] === 'ping') return ctlHealthy() ? { success: true, stdout: 'Slurmctld(primary) at ctl is UP\n', detail: '' } : { success: false, stdout: '', stderr: 'down', detail: 'down' };
      if (args[0] === 'show') return { success: true, stdout: '', stderr: '', detail: '' };
      throw new Error(`unexpected runFile ${args}`);
    },
    async runAdmin(bin, args) {
      assert.deepStrictEqual(args, ['reconfigure']);
      events.push('reconfigure');
      return reconfigureFails && !files.ctl.includes('RESTORED') && files.ctl !== GOOD
        ? { success: false, stdout: '', detail: 'slurm_reconfigure error: Invalid configuration' }
        : { success: true, stdout: '', detail: '' };
    },
    async getNodes() {
      if (!ctlHealthy()) throw new Error('slurm_load_node error: Unable to contact slurm controller');
      return ['n1', 'n2', 'n3'].map(n => ({ name: n, state: n === 'n3' && n3Down ? 'DOWN' : nodeHealthy(n) ? 'IDLE' : 'DOWN+NOT_RESPONDING', stateReason: null, partitions: [] }));
    },
    sleep: async () => {}
  };
  return cluster;
}

let pool;
test.beforeEach(() => {
  Object.assign(config, { sshKeyPath: '/key', controllerHost: 'ctl', healthTimeoutMs: 3, healthPollMs: 1, confFiles: ['slurm.conf', 'gres.conf'], confDir: '/etc/slurm' });
  pool = fakePool();
});

const run = (cluster, content, extra = {}) => apply.applyChange({ file: 'slurm.conf', content, user, pool, ...extra }, cluster.deps);

test('preview: diff, validation, suggested action; native check runs; stale file hash returned', async () => {
  const c = makeCluster();
  const pv = await apply.previewChange({ file: 'slurm.conf', content: GOOD.replace('MaxTime=INFINITE State=UP\nPartitionName=gpu', 'MaxTime=60 State=UP\nPartitionName=gpu') }, c.deps);
  assert.strictEqual(pv.canApply, true);
  assert.strictEqual(pv.action, 'reconfigure');
  assert.strictEqual(pv.baseSha, apply.sha(GOOD));
  assert.strictEqual(pv.diff.added, 1);
  const bad = await apply.previewChange({ file: 'slurm.conf', content: GOOD.replace('Nodes=n[1-2]', 'Nodes=n[1-2],ghost') }, c.deps);
  assert.strictEqual(bad.canApply, false);
  assert.match(bad.errors[0], /ghost/);
  const same = await apply.previewChange({ file: 'slurm.conf', content: GOOD }, c.deps);
  assert.strictEqual(same.canApply, false);
  assert.strictEqual(same.action, 'none');
});

test('only allowlisted files; path never comes from the request', async () => {
  const c = makeCluster();
  await assert.rejects(apply.previewChange({ file: 'slurmdbd.conf', content: 'x=1' }, c.deps), /not an editable config file/);
  await assert.rejects(apply.previewChange({ file: '../../etc/passwd', content: 'x' }, c.deps), /not an editable config file/);
  await assert.rejects(apply.applyChange({ file: 'cgroup.conf', content: 'x=1', user, pool }, c.deps), /not an editable config file/);
});

test('reconfigure path: written to every host, reconfigure once, verified, recorded', async () => {
  const c = makeCluster();
  const next = GOOD.replace('MaxTime=INFINITE State=UP\nPartitionName=gpu', 'MaxTime=60 State=UP\nPartitionName=gpu');
  const r = await run(c, next, { baseSha: apply.sha(GOOD) });
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual(r.action, 'reconfigure');
  for (const h of ['ctl', 'n1', 'n2', 'n3']) assert.strictEqual(c.files[h], next, h);
  assert.deepStrictEqual(c.events.filter(e => !e.startsWith('write')), ['reconfigure']);
  assert.strictEqual(c.events[0], 'write ctl', 'controller first');
  const row = pool.tables.slurm_config_change[0];
  assert.strictEqual(row.status, 'applied');
  assert.strictEqual(row.before, GOOD);
  assert.strictEqual(row.after, next);
  assert.ok(JSON.parse(row.steps).some(s => s.step === 'backup'));
});

test('restart path: controller restarted and awaited before any slurmd, nodes rolling', async () => {
  const c = makeCluster();
  const r = await run(c, GOOD.replace('CPUs=4', 'CPUs=6'));
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual(r.action, 'restart');
  const order = c.events.filter(e => e.startsWith('restart'));
  assert.deepStrictEqual(order.slice(0, 1), ['restart slurmctld']);
  assert.deepStrictEqual(order.slice(1).sort(), ['restart slurmd n1', 'restart slurmd n2', 'restart slurmd n3']);
  assert.ok(!c.events.includes('reconfigure'));
});

test('a downgrade to reconfigure is refused when a restart is required', async () => {
  const c = makeCluster();
  await assert.rejects(run(c, GOOD.replace('CPUs=4', 'CPUs=6'), { mode: 'reconfigure' }), /needs a restart/);
  assert.strictEqual(c.files.ctl, GOOD);
});

test('slurmctld does not come back: files restored, daemons restarted again, reported rolled_back', async () => {
  const c = makeCluster();
  const r = await run(c, GOOD.replace('CPUs=4', 'CPUs=6') + '# POISON\n');
  assert.strictEqual(r.status, 'rolled_back');
  for (const h of ['ctl', 'n1', 'n2', 'n3']) assert.strictEqual(c.files[h], GOOD, `${h} restored`);
  assert.strictEqual(c.events.filter(e => e === 'restart slurmctld').length, 2);
  assert.match(r.detail, /rolled back automatically.*slurmctld did not come back/);
  assert.strictEqual(pool.tables.slurm_config_change[0].status, 'rolled_back');
});

test('a node does not recover after the change: rolled back by the health check', async () => {
  const c = makeCluster();
  const r = await run(c, GOOD.replace('CPUs=4', 'CPUs=6') + '# BADNODE\n');
  assert.strictEqual(r.status, 'rolled_back');
  assert.match(r.steps.find(s => s.step === 'failure').detail, /node n1 is DOWN\+NOT_RESPONDING/);
  assert.strictEqual(c.files.n1, GOOD);
});

test('reconfigure rejected by slurmctld: rolled back', async () => {
  const c = makeCluster({ reconfigureFails: true });
  const r = await run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=20000'));
  assert.strictEqual(r.status, 'rolled_back');
  assert.match(r.detail, /scontrol reconfigure failed/);
  assert.strictEqual(c.files.n2, GOOD);
});

test('slurmd restart failure on one node: rolled back and restarted back to the old config', async () => {
  const c = makeCluster({ nodeRestartFails: ['n2'] });
  // second attempt (rollback) fails too on n2 -> the cluster is reported as not fully restored
  const r = await run(c, GOOD.replace('CPUs=4', 'CPUs=6'));
  assert.strictEqual(r.status, 'rolled_back', 'files restored + cluster healthy, n2 restart failure only logged');
  assert.ok(r.steps.some(s => s.step === 'restart slurmd n2' && !s.ok));
  assert.strictEqual(c.files.n2, GOOD);
});

test('write failure on one node: written hosts are restored, no daemon touched', async () => {
  const c = makeCluster({ writeFail: ['n2'] });
  const r = await run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=20000'));
  assert.strictEqual(r.status, 'rolled_back');
  for (const h of ['ctl', 'n1', 'n2', 'n3']) assert.strictEqual(c.files[h], GOOD, h);
  assert.deepStrictEqual(c.events.filter(e => !e.startsWith('write')), []);
});

test('unreachable healthy node: nothing is changed at all', async () => {
  const c = makeCluster({ unreachable: ['n1'] });
  await assert.rejects(run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=20000')), /cannot reach host.*nothing was changed.*n1/);
  assert.deepStrictEqual(c.events, []);
  assert.strictEqual(pool.tables.slurm_config_change.length, 0);
});

test('unreachable node that is already DOWN is skipped and reported', async () => {
  const c = makeCluster({ unreachable: ['n3'] });
  const r = await run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=20000'));
  assert.strictEqual(r.status, 'applied');
  assert.deepStrictEqual(r.skippedHosts.map(s => s.host), ['n3']);
  assert.strictEqual(c.files.n3, GOOD);
  assert.strictEqual(c.files.n1, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=20000'));
});

test('refusals happen before anything is written', async () => {
  const c = makeCluster();
  await assert.rejects(run(c, GOOD.replace('Nodes=n[1-2]', 'Nodes=n[1-2],ghost')), /validation failed.*ghost/);
  await assert.rejects(run(c, GOOD + 'Prolog=/tmp/x.sh\n'), /runs a program or plugin as root/);
  await assert.rejects(run(c, GOOD), /no changes to apply/);
  await assert.rejects(run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=2'), { baseSha: 'f'.repeat(64) }), /changed after you opened it/);
  assert.deepStrictEqual(c.events, []);
  assert.strictEqual(pool.tables.slurm_config_change.length, 0);
});

test('only one change at a time', async () => {
  const c = makeCluster();
  let release;
  const gate = new Promise(r => { release = r; });
  const slowDeps = { ...c.deps, sleep: async () => {}, getNodes: async () => { await gate; return c.deps.getNodes(); } };
  const first = apply.applyChange({ file: 'slurm.conf', content: GOOD.replace('MaxJobCount=10000', 'MaxJobCount=2'), user, pool }, slowDeps);
  await new Promise(r => setImmediate(r));
  await assert.rejects(run(c, GOOD.replace('MaxJobCount=10000', 'MaxJobCount=3')), /already in progress/);
  release();
  assert.strictEqual((await first).status, 'applied');
});

test('SSH not configured: clear error, no changes', async () => {
  config.sshKeyPath = null;
  const c = makeCluster();
  await assert.rejects(apply.listFiles(c.deps), /SLURM_SSH_KEY_PATH is not set/);
  await assert.rejects(run(c, GOOD + '# x\n'), /SLURM_SSH_KEY_PATH/);
});
