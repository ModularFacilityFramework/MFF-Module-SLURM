// Node "Recover" (backend/services/slurmRecover.js) against a simulated
// controller + one node: slurmd dead and disabled, stale slurm.conf, munge
// down, SSH refused (changed host key), no SSH configured, slurmd that will
// not start, plus the HTTP routes (start, poll, audit, guards).
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const recover = require('../backend/services/slurmRecover');
const { setupStubs, fakePool, corePages } = require('./support');

const CTL_CONF = 'ClusterName=c\nSlurmctldHost=ctl\nGresTypes=gpu,aicard\nNodeName=node2 CPUs=8\n';
const STALE_CONF = 'ClusterName=c\nSlurmctldHost=ctl\nGresTypes=gpu\nNodeName=node2 CPUs=8\n';
const GRES = 'NodeName=node2 Name=gpu File=/dev/nvidia0\n';

const BASE_CONFIG = {
  sshKeyPath: '/key', controllerHost: 'ctl', sshUser: 'slurm', confDir: '/etc/slurm', confFiles: ['slurm.conf', 'gres.conf'],
  confReadCmd: 'cat {path}', confWriteCmd: 'sudo -n /usr/bin/install -m 0644 /dev/stdin {path}',
  restartNodeCmd: 'sudo systemctl restart slurmd', restartMungeCmd: 'sudo -n systemctl restart munge', enableNodeCmd: 'sudo -n systemctl enable slurmd',
  slurmdCheckCmd: 'sudo -n slurmd -G 2>&1', slurmdLogPath: '/var/log/slurm/slurmd.log', ctldLogPath: '/var/log/slurm/slurmctld.log', slurmdPort: 6818, recoverTimeoutMs: 10000, recoverPollMs: 1000
};

function makeSim(over = {}) {
  const sim = {
    baseState: 'IDLE+NOT_RESPONDING', reason: null,
    ctlFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': null },
    nodeFiles: { 'slurm.conf': STALE_CONF, 'gres.conf': GRES },
    munge: 'active', mungeCross: true,
    slurmd: 'inactive', enabled: 'disabled', startFails: null, enableFails: false, writeFails: false,
    journal: '', slurmdLog: '', ctlLog: '',
    gres: '', devices: [], smi: null, checkSudo: true, sshDown: null, skew: 0, pollsToHealthy: 1, sinceFix: null, resumeFails: false,
    port: { state: 'refused', detail: 'node2:6818: ECONNREFUSED' },
    calls: [], resumed: 0, t: 1_800_000_000_000,
    ...over
  };
  const ok = (stdout = '') => ({ success: true, detail: stdout.trim(), stdout });
  const bad = (detail, stdout = '') => ({ success: false, detail, stdout });
  sim.deps = {
    async sshExec(host, cmd, { input } = {}) {
      sim.calls.push(`${host}|${cmd}`);
      if (sim.sshDown && host === 'node2') return bad(sim.sshDown);
      const node = host === 'node2';
      if (cmd === 'echo mff-ok') return ok('mff-ok\n');
      if (cmd === 'date +%s') return ok(`${Math.floor(sim.t / 1000) + sim.skew}\n`);
      if (cmd === 'systemctl is-active munge') return sim.munge === 'active' ? ok('active\n') : bad('', `${sim.munge}\n`);
      if (cmd === config.restartMungeCmd) { sim.munge = 'active'; return ok(); }
      if (cmd === 'munge -n | unmunge') return ok('STATUS:          Success (0)\n');
      if (cmd === 'munge -n') return ok('CREDENTIAL\n');
      if (cmd === 'unmunge') return ok(sim.mungeCross ? 'STATUS:          Success (0)\n' : 'STATUS:          Rewound credential (16)\n');
      let m = /^cat \/etc\/slurm\/([a-z.]+)$/.exec(cmd);
      if (m) {
        const content = (node ? sim.nodeFiles : sim.ctlFiles)[m[1]];
        return content == null ? bad(`cat: /etc/slurm/${m[1]}: No such file or directory`) : ok(content);
      }
      m = /^sudo -n \/usr\/bin\/install -m 0644 \/dev\/stdin \/etc\/slurm\/([a-z.]+)$/.exec(cmd);
      if (m) {
        if (sim.writeFails) return bad('sudo: a password is required');
        (node ? sim.nodeFiles : sim.ctlFiles)[m[1]] = input;
        return ok();
      }
      if (cmd === 'ls -1 /dev/nvidia[0-9]* 2>/dev/null') return sim.devices.length ? ok(sim.devices.map(n => `/dev/nvidia${n}`).join('\n')) : bad('', '');
      if (cmd.startsWith('nvidia-smi --query-gpu=index,name')) return sim.smi ? ok(sim.smi) : bad('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.', 'NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.');
      if (cmd === config.slurmdCheckCmd) {
        if (!sim.checkSudo) return bad('sudo: a password is required', 'sudo: a password is required');
        const gone = (sim.nodeFiles['gres.conf'] || '').match(/\/dev\/nvidia(\d+)/g) || [];
        const missing = !sim.devices.length ? null : gone.find(f => !sim.devices.includes(Number(f.replace('/dev/nvidia', ''))));
        return missing ? ok(`[t] error: Waiting for gres.conf file ${missing}\n[t] fatal: can't stat gres.conf file ${missing}: No such file or directory\n`) : ok('');
      }
      if (cmd === 'systemctl is-active slurmd') return sim.slurmd === 'active' ? ok('active\n') : bad('', `${sim.slurmd}\n`);
      if (cmd === 'systemctl is-enabled slurmd') return sim.enabled === 'enabled' ? ok('enabled\n') : bad('', `${sim.enabled}\n`);
      if (cmd === config.restartNodeCmd) {
        const gresBroken = sim.devices.length && (sim.nodeFiles['gres.conf'] || '').match(/\/dev\/nvidia(\d+)/g).some(f => !sim.devices.includes(Number(f.replace('/dev/nvidia', ''))));
        if (sim.startFails || gresBroken) { sim.slurmd = 'failed'; return bad('Job for slurmd.service failed because the control process exited with error code.'); }
        sim.slurmd = 'active';
        sim.sinceFix = 0;
        return ok();
      }
      if (cmd === config.enableNodeCmd) { if (sim.enableFails) return bad('sudo: a password is required'); sim.enabled = 'enabled'; return ok(); }
      if (cmd.includes('journalctl -u slurmd')) return ok(sim.journal);
      if (cmd.startsWith('tail -n 30')) return ok(sim.slurmdLog);
      if (cmd.startsWith('tail -n 20000')) return ok(sim.ctlLog);
      throw new Error(`unexpected ssh command: ${host}|${cmd}`);
    },
    async getNodes() {
      let state = sim.baseState;
      if (sim.sinceFix !== null && sim.slurmd === 'active') { sim.sinceFix++; if (sim.sinceFix > sim.pollsToHealthy) state = 'IDLE'; }
      return [{ name: 'node2', state, stateReason: state === 'IDLE' ? null : sim.reason, partitions: [], gres: sim.gres }];
    },
    async resumeNode() {
      sim.resumed++;
      if (sim.resumeFails) return { success: false, detail: 'Invalid user id' };
      sim.sinceFix = 0;
      return { success: true, detail: 'resumed' };
    },
    sleep: async ms => { sim.t += ms; },
    now: () => sim.t,
    keyReadable: () => true,
    tcpCheck: async () => sim.port
  };
  return sim;
}

async function run(sim, nodeName = 'node2') {
  const { run: r, finished } = await recover.startRecovery(nodeName, { user: { id: 1, username: 'admin1' } }, sim.deps);
  await finished;
  return r;
}
const stepOf = (r, id) => r.steps.find(s => s.id === id);

test.beforeEach(() => { Object.assign(config, BASE_CONFIG); recover._reset(); });

test('node2 case: slurmd dead and disabled, stale slurm.conf - config pushed, slurmd started, enabled at boot, node healthy', async () => {
  const sim = makeSim();
  const r = await run(sim);
  assert.strictEqual(r.recovered, true, JSON.stringify(r.steps, null, 1));
  assert.deepStrictEqual(r.steps.map(s => `${s.id}:${s.status}`), [
    'ssh:ok', 'clock:ok', 'munge:ok', 'config:fixed', 'slurmd:fixed', 'boot:fixed', 'resume:skipped', 'wait:ok'
  ]);
  assert.strictEqual(sim.nodeFiles['slurm.conf'], CTL_CONF, "controller's slurm.conf was pushed");
  assert.strictEqual(sim.nodeFiles['gres.conf'], GRES, 'node-only gres.conf left alone');
  assert.match(stepOf(r, 'config').detail, /gres\.conf: only exists on the node/);
  assert.strictEqual(sim.slurmd, 'active');
  assert.strictEqual(sim.enabled, 'enabled');
  assert.strictEqual(sim.resumed, 0, 'an IDLE node needs no resume');
  assert.strictEqual(r.after.state, 'IDLE');
  assert.deepStrictEqual(r.configBackups, { 'slurm.conf': STALE_CONF }, 'previous node file kept for the audit row');
});

test('slurmd does not start: the real reason comes from the journal, nothing is resumed', async () => {
  const sim = makeSim({
    startFails: true,
    journal: "slurmd[10]: slurmd: error: gres.conf: can't stat file /dev/nvidia7: No such file or directory\nslurmd[10]: slurmd: fatal: Unable to process configuration file\n",
    slurmdLog: ''
  });
  const r = await run(sim);
  assert.strictEqual(r.recovered, false);
  assert.strictEqual(stepOf(r, 'slurmd').status, 'failed');
  assert.strictEqual(stepOf(r, 'resume').status, 'skipped');
  assert.match(r.failureReason, /slurmd does not start on node2: .*Unable to process configuration file/);
  assert.match(r.logs.slurmd, /nvidia7/);
  assert.match(stepOf(r, 'why').detail, /REFUSES connections/);
  assert.strictEqual(sim.resumed, 0);
});

test('munge down is restarted (and slurmd restarted after it); a credential the node rejects is reported', async () => {
  const sim = makeSim({ munge: 'inactive', slurmd: 'active', enabled: 'enabled', nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': null }, mungeCross: false });
  const r = await run(sim);
  assert.strictEqual(sim.munge, 'active');
  const munge = stepOf(r, 'munge');
  assert.strictEqual(munge.status, 'failed');
  assert.match(munge.detail, /was "inactive" and has been restarted/);
  assert.match(munge.detail, /NOT accepted on the node/);
  assert.match(stepOf(r, 'slurmd').detail, /munge was just restarted|slurmctld says the node is not responding/);
  assert.ok(sim.calls.includes(`node2|${config.restartNodeCmd}`));
});

test('SSH refused because the host key changed: says so, still resumes, final reason names the host key', async () => {
  const sim = makeSim({
    baseState: 'DOWN+NOT_RESPONDING', reason: 'Not responding', slurmd: 'inactive',
    sshDown: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.'
  });
  const r = await run(sim);
  assert.strictEqual(stepOf(r, 'ssh').status, 'failed');
  assert.match(stepOf(r, 'ssh').detail, /ssh-keygen -R node2/);
  assert.deepStrictEqual(r.steps.map(s => s.id), ['ssh', 'resume', 'wait', 'why']);
  assert.strictEqual(sim.resumed, 1);
  assert.strictEqual(r.recovered, false);
  assert.match(r.failureReason, /host key changed/);
  assert.match(stepOf(r, 'why').detail, /Slurm's reason: Not responding/);
});

test('no SSH key configured: only the Slurm resume is attempted and the UI is told why', async () => {
  config.sshKeyPath = null;
  const sim = makeSim({ baseState: 'DOWN', slurmd: 'active' });
  const r = await run(sim);
  assert.strictEqual(stepOf(r, 'ssh').status, 'failed');
  assert.match(stepOf(r, 'ssh').detail, /SLURM_SSH_KEY_PATH is not set/);
  assert.match(stepOf(r, 'ssh').detail, /MODULE_SLURM_SLURM_SSH_KEY_PATH=.*App_backend\/\.env|App_backend\/\.env.*MODULE_SLURM_SLURM_SSH_KEY_PATH/);
  assert.strictEqual(r.setup.code, 'no_key');
  assert.match(r.setup.message, /restart the backend/);
  assert.strictEqual(sim.calls.length, 0, 'no ssh call at all');
  assert.strictEqual(sim.resumed, 1);
  assert.strictEqual(r.recovered, true);
});

test('SSH key file missing or unreadable is reported as a setup problem, not as a half-run', async () => {
  const sim = makeSim({ baseState: 'DOWN', slurmd: 'active' });
  sim.deps.keyReadable = () => false;
  const r = await run(sim);
  assert.strictEqual(r.setup.code, 'key_unreadable');
  assert.match(stepOf(r, 'ssh').detail, /does not exist or the backend's OS user cannot read it/);
  assert.strictEqual(sim.calls.length, 0);
});

test('a healthy node with everything in place is left alone', async () => {
  const sim = makeSim({ baseState: 'IDLE', slurmd: 'active', enabled: 'enabled', nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': null } });
  const r = await run(sim);
  assert.strictEqual(r.recovered, true);
  assert.ok(!sim.calls.includes(`node2|${config.restartNodeCmd}`));
  assert.strictEqual(stepOf(r, 'slurmd').status, 'ok');
  assert.strictEqual(stepOf(r, 'config').status, 'ok');
  assert.strictEqual(sim.resumed, 0);
});

test('slurmd running but the node is NOT_RESPONDING (hung): restarted; boot not enabled and no sudo rule is a warning only', async () => {
  const sim = makeSim({ slurmd: 'active', enabled: 'disabled', enableFails: true, nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': null } });
  const r = await run(sim);
  assert.match(stepOf(r, 'slurmd').detail, /not responding \(hung or unreachable\)/);
  assert.strictEqual(stepOf(r, 'boot').status, 'warn');
  assert.match(stepOf(r, 'boot').detail, /sudo systemctl enable slurmd/);
  assert.strictEqual(r.recovered, true);
});

test('push of the controller config refused by sudo: step fails with the reason, flow continues', async () => {
  const sim = makeSim({ writeFails: true, slurmd: 'active', enabled: 'enabled' });
  const r = await run(sim);
  assert.strictEqual(stepOf(r, 'config').status, 'failed');
  assert.match(stepOf(r, 'config').detail, /pushing the controller's copy failed: sudo: a password is required/);
  assert.strictEqual(sim.nodeFiles['slurm.conf'], STALE_CONF, 'nothing half-written');
});

test('clock skew is flagged', async () => {
  const sim = makeSim({ skew: 900, slurmd: 'active', enabled: 'enabled' });
  const r = await run(sim);
  assert.strictEqual(stepOf(r, 'clock').status, 'warn');
  assert.match(stepOf(r, 'clock').detail, /900s/);
});

test('unhealthy means DOWN/DRAIN/UNK or NOT_RESPONDING, also on an IDLE node', () => {
  assert.strictEqual(recover.isUnhealthy('IDLE'), false);
  assert.strictEqual(recover.isUnhealthy('MIXED'), false);
  assert.strictEqual(recover.isUnhealthy('IDLE+NOT_RESPONDING'), true);
  assert.strictEqual(recover.isUnhealthy('DOWN'), true);
  assert.strictEqual(recover.isUnhealthy('IDLE+DRAIN'), true);
});

test('unknown or invalid node names are refused before anything runs; a second start joins the running one', async () => {
  const sim = makeSim();
  await assert.rejects(() => recover.startRecovery('nope', {}, sim.deps), /unknown node 'nope'/);
  await assert.rejects(() => recover.startRecovery('node2; reboot', {}, sim.deps), /not a valid node name|unknown node/);
  assert.deepStrictEqual(sim.calls, []);
  const first = await recover.startRecovery('node2', { user: { id: 1, username: 'a' } }, sim.deps);
  const second = await recover.startRecovery('node2', { user: { id: 1, username: 'a' } }, sim.deps);
  assert.strictEqual(second.alreadyRunning, true);
  assert.strictEqual(second.run.id, first.run.id);
  await first.finished;
});

// ------------------------------------------------------------- routes --

let server;
let base;
let current;
let pool;
let stubs;

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers: { 'content-type': 'application/json' } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(fn) {
  stubs = setupStubs();
  Object.assign(config, { scontrolBin: stubs.scontrol, adminUser: null, sshKeyPath: null, controllerHost: null, recoverTimeoutMs: 300, recoverPollMs: 50 });
  pool = fakePool();
  const coreApi = {
    pool,
    ...corePages,
    authenticateToken: (req, res, next) => { req.user = current; next(); },
    checkRole: roles => (req, res, next) => (roles.some(r => (current.roles || []).includes(r)) ? next() : res.status(403).json({ error: 'forbidden' }))
  };
  const app = express();
  app.use(express.json());
  app.use('/', require('../backend/routes/slurmRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
  try { await fn(); } finally { await new Promise(r => server.close(r)); stubs.cleanup(); }
}

test('routes: POST starts a run, GET polls it to the end, the finished run lands in the audit table', async () => {
  await withServer(async () => {
    current = { id: 1, username: 'root-admin', roles: ['administrator'] };
    const start = await call('POST', '/nodes/n3/recover');
    assert.strictEqual(start.status, 202, JSON.stringify(start.body));
    assert.strictEqual(start.body.node, 'n3');
    assert.strictEqual(start.body.status, 'running');
    let snap;
    for (let i = 0; i < 100; i++) {
      snap = (await call('GET', `/nodes/n3/recover/${start.body.runId}`)).body;
      if (snap.status === 'done') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.strictEqual(snap.status, 'done');
    // the stub cluster keeps n3 DOWN, so this run honestly reports failure
    assert.strictEqual(snap.recovered, false);
    assert.strictEqual(snap.steps.find(s => s.id === 'resume').status, 'ok');
    assert.ok(snap.failureReason);
    const deadline = Date.now() + 2000;
    while (pool.tables.slurm_admin_audit.length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    const [category, action, target, , , success] = pool.tables.slurm_admin_audit[0];
    assert.deepStrictEqual([category, action, target, success], ['runtime', 'node_recover', 'n3', false]);
  });
});

test('routes: admin only, unknown node and unknown run are clean errors', async () => {
  await withServer(async () => {
    current = { id: 2, username: 'someone', roles: ['facility_user'] };
    assert.strictEqual((await call('POST', '/nodes/n3/recover')).status, 403);
    assert.strictEqual((await call('GET', '/nodes/n3/recover/abc')).status, 403);
    current = { id: 1, username: 'root-admin', roles: ['administrator'] };
    const unknown = await call('POST', '/nodes/ghost/recover');
    assert.strictEqual(unknown.status, 400);
    assert.match(unknown.body.message, /unknown node 'ghost'/);
    assert.strictEqual((await call('GET', '/nodes/n3/recover/doesnotexist')).status, 404);
  });
});

test('routes: Restart node without SSH set up says exactly what to configure', async () => {
  await withServer(async () => {
    current = { id: 1, username: 'root-admin', roles: ['administrator'] };
    const res = await call('POST', '/restart/node/n1');
    assert.strictEqual(res.status, 400);
    assert.match(res.body.message, /SLURM_SSH_KEY_PATH is not set/);
    assert.match(res.body.message, /App_backend\/\.env/);
    assert.match(res.body.message, /MODULE_SLURM_SLURM_SSH_KEY_PATH/);
    assert.match(res.body.message, /restart the backend/);
  });
});

// ---- gres.conf against the GPUs the node really has (the real node2 case) ----
const NODE2_GRES = ['rtx_a5000', 'rtx_3090', 'rtx_a5000', 'rtx_3090', 'rtx_a5000', 'rtx_3090', 'rtx_3090']
  .map((t, i) => `NodeName=node2 Name=gpu Type=${t} File=/dev/nvidia${i === 6 ? 7 : i}`).join('\n') + '\n';
const NODE2_SMI = '0, NVIDIA RTX A5000\n1, NVIDIA GeForce RTX 3090\n2, NVIDIA RTX A5000\n3, NVIDIA GeForce RTX 3090\n4, NVIDIA RTX A5000\n5, NVIDIA GeForce RTX 3090\n6, NVIDIA GeForce RTX 3090\n';
const node2Sim = over => makeSim({ gres: 'gpu:rtx_a5000:3,gpu:rtx_3090:4', devices: [0, 1, 2, 3, 4, 5, 6], smi: NODE2_SMI, nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': NODE2_GRES }, ...over });

test('node2 for real: gres.conf names /dev/nvidia7 but only 0-6 exist - corrected, verified with slurmd -G, slurmd started, node healthy', async () => {
  const sim = node2Sim();
  const r = await run(sim);
  assert.strictEqual(r.recovered, true, JSON.stringify(r.steps, null, 1));
  assert.deepStrictEqual(r.steps.map(s => `${s.id}:${s.status}`), [
    'ssh:ok', 'clock:ok', 'munge:ok', 'config:ok', 'gres:fixed', 'slurmd:fixed', 'boot:fixed', 'resume:skipped', 'wait:ok'
  ]);
  assert.match(sim.nodeFiles['gres.conf'], /Type=rtx_3090 File=\/dev\/nvidia6\n$/);
  assert.doesNotMatch(sim.nodeFiles['gres.conf'], /nvidia7/);
  assert.strictEqual(sim.nodeFiles['gres.conf'].split('\n').length, NODE2_GRES.split('\n').length, 'only the one line changed');
  const g = stepOf(r, 'gres');
  assert.match(g.detail, /do not exist on the node: \/dev\/nvidia7/);
  assert.match(g.detail, /\/dev\/nvidia7 -> \/dev\/nvidia6 \(NVIDIA GeForce RTX 3090\)/);
  assert.match(g.detail, /slurmd accepts it/);
  assert.strictEqual(r.configBackups['gres.conf'], NODE2_GRES, 'old file kept for the audit row');
  assert.strictEqual(r.proposal.applied, true);
  assert.strictEqual(sim.enabled, 'enabled');
});

test('gres.conf it cannot fix safely (a GPU line shared with other nodes) is proposed, not written; the real slurmd start error is shown', async () => {
  const shared = NODE2_GRES.replace(/NodeName=node2 /g, 'NodeName=node[1-2] ');
  const sim = node2Sim({ nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': shared } });
  const r = await run(sim);
  assert.strictEqual(r.recovered, false);
  assert.strictEqual(sim.nodeFiles['gres.conf'], shared, 'nothing written');
  assert.strictEqual(stepOf(r, 'gres').status, 'failed');
  assert.match(stepOf(r, 'gres').detail, /Proposed gres\.conf/);
  assert.match(stepOf(r, 'gres').detail, /AutoDetect=nvidia/);
  assert.strictEqual(r.proposal.applied, false);
  assert.match(r.proposal.content, /nvidia6/);
  assert.match(r.failureReason, /gres\.conf does not match the GPUs of node2/);
  assert.match(r.logs.slurmd, /fatal: can't stat gres\.conf file \/dev\/nvidia7/, 'the real start error from slurmd -G');
  assert.strictEqual(stepOf(r, 'slurmd').status, 'failed');
});

test('no NVIDIA device at all: says the driver is the problem, does not touch gres.conf', async () => {
  const sim = node2Sim({ devices: [], smi: null });
  const r = await run(sim);
  assert.strictEqual(stepOf(r, 'gres').status, 'failed');
  assert.match(stepOf(r, 'gres').detail, /NVIDIA driver is not loaded/);
  assert.strictEqual(sim.nodeFiles['gres.conf'], NODE2_GRES);
});

test('matching gres.conf: nothing to do; node without GPUs: step not shown; sudo for slurmd -G missing is a warning, not a failure', async () => {
  const good = NODE2_GRES.replace('nvidia7', 'nvidia6');
  let r = await run(node2Sim({ nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': good } }));
  assert.strictEqual(stepOf(r, 'gres').status, 'ok');
  recover._reset();
  r = await run(makeSim());
  assert.strictEqual(stepOf(r, 'gres'), undefined);
  recover._reset();
  r = await run(node2Sim({ checkSudo: false }));
  assert.strictEqual(stepOf(r, 'gres').status, 'warn');
  assert.match(stepOf(r, 'gres').detail, /sudo is not allowed/);
  assert.strictEqual(r.recovered, true);
});

test('a card removed (or back again): gres.conf and slurm.conf Gres= must change together - nothing is written, both changes are proposed', async () => {
  const conf = gres => `GresTypes=gpu\nNodeName=node2 CPUs=8 Gres=${gres} State=UNKNOWN\n`;
  // slurm.conf still says 8 GPUs (4 x 3090), the repaired node has 7
  const stale = conf('gpu:rtx_a5000:3,gpu:rtx_3090:5');
  const sim = node2Sim({ gres: 'gpu:rtx_a5000:3,gpu:rtx_3090:5', ctlFiles: { 'slurm.conf': stale, 'gres.conf': null }, nodeFiles: { 'slurm.conf': stale, 'gres.conf': NODE2_GRES } });
  const r = await run(sim);
  assert.strictEqual(sim.nodeFiles['gres.conf'], NODE2_GRES, 'gres.conf alone would make Slurm drain the node: not written');
  assert.strictEqual(sim.ctlFiles['slurm.conf'], stale, 'controller slurm.conf not written either');
  const g = stepOf(r, 'gres');
  assert.strictEqual(g.status, 'failed');
  assert.match(g.detail, /slurm\.conf declares 8, the node has 7/);
  assert.match(g.detail, /Gres=gpu:rtx_a5000:3,gpu:rtx_3090:4 State=UNKNOWN/);
  assert.strictEqual(r.proposal.slurmConf.newGres, 'gpu:rtx_a5000:3,gpu:rtx_3090:4');
  assert.match(r.proposal.content, /nvidia6/);
  // the card comes back: 8 devices, slurm.conf says 7
  recover._reset();
  const ok7 = conf('gpu:rtx_a5000:3,gpu:rtx_3090:4');
  const back = node2Sim({ devices: [0, 1, 2, 3, 4, 5, 6, 7], smi: `${NODE2_SMI}7, NVIDIA GeForce RTX 3090\n`, ctlFiles: { 'slurm.conf': ok7, 'gres.conf': null }, nodeFiles: { 'slurm.conf': ok7, 'gres.conf': NODE2_GRES } });
  const r2 = await run(back);
  assert.match(stepOf(r2, 'gres').detail, /slurm\.conf declares 7, the node has 8/);
  assert.strictEqual(r2.proposal.slurmConf.newGres, 'gpu:rtx_a5000:3,gpu:rtx_3090:5');
  assert.strictEqual(back.nodeFiles['gres.conf'], NODE2_GRES);
  // consistent case says so (7 in slurm.conf, 7 lines, 7 devices)
  recover._reset();
  const fine = node2Sim({ ctlFiles: { 'slurm.conf': ok7, 'gres.conf': null }, nodeFiles: { 'slurm.conf': ok7, 'gres.conf': NODE2_GRES.replace('nvidia7', 'nvidia6') } });
  const r3 = await run(fine);
  assert.match(stepOf(r3, 'gres').detail, /slurm\.conf declares 7 GPU\(s\).*gres\.conf lists 7, the node has 7/);
});

test('a node MFF holds drained is checked and mended, but not resumed', async () => {
  const sim = makeSim({ baseState: 'IDLE+DRAIN', reason: 'mff(fleet): upgrade', slurmd: 'active', enabled: 'enabled', nodeFiles: { 'slurm.conf': CTL_CONF, 'gres.conf': null } });
  const r = await run(sim);
  assert.strictEqual(sim.resumed, 0);
  assert.strictEqual(stepOf(r, 'resume').status, 'warn');
  assert.match(stepOf(r, 'resume').detail, /held out of service by fleet/);
  assert.strictEqual(r.recovered, false);
  assert.match(r.failureReason, /held out of service by fleet/);
});
