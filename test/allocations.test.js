// GPU allocations (finance) -> Slurm account quotas: line validation, date
// arithmetic, group -> account mapping, the sync against stub sacctmgr, the
// "never change anything on bad data" rules, the daily scheduler and the
// admin routes.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const config = require('../backend/config/slurmConfig');
const acc = require('../backend/services/slurmAccounting');
const A = require('../backend/services/slurmAllocations');
const { setupStubs, fakePool, corePages } = require('./support');

const line = (id, groupId, groupName, gpus, startDate, endDate = null, extra = {}) => ({ id, groupId, groupName, gpus, startDate, endDate, ...extra });
const TODAY = '2026-11-21';

// ---------------------------------------------------------------- lines --

test('parseLines: usable lines, problems named per line, lines without a core group reported', () => {
  const out = A.parseLines({ lines: [
    line(1, 3, 'labA', 4, '2026-08-01', '2027-07-31'),
    line(2, 3, 'labA', 2, '2026-12-01', null),
    line(3, 3, 'labA', 0, '2026-08-01', null),
    line(4, 3, 'labA', 1.5, '2026-08-01', null),
    line(5, 3, 'labA', 2, '2026-02-30', null),
    line(6, 3, 'labA', 2, '2026-08-01', '2026-07-01'),
    line(7, null, 'nogroup', 2, '2026-08-01', null),
    line(8, 4, 'labB', 2, '2026-08-01', 'tomorrow')
  ] });
  assert.deepStrictEqual(out.lines.map(l => l.id), [1, 2]);
  assert.deepStrictEqual(out.problems.map(p => p.id), [3, 4, 5, 6, 8]);
  assert.match(out.problems[0].reason, /gpus must be a whole number/);
  assert.match(out.problems[2].reason, /startDate/);
  assert.match(out.problems[3].reason, /before startDate/);
  assert.deepStrictEqual(out.unassigned.map(u => u.id), [7]);
  assert.throws(() => A.parseLines({}), /no 'lines' array/);
  assert.throws(() => A.parseLines(null), /no 'lines' array/);
});

test('dates: both ends inclusive, open end, next change day', () => {
  const lines = [
    line(1, 1, 'g', 4, '2026-08-01', '2026-11-21'),   // last day = today
    line(2, 1, 'g', 2, '2026-11-22', '2027-01-31'),   // starts tomorrow
    line(3, 1, 'g', 1, '2026-01-01', null)            // open-ended
  ].map(l => A.parseLines({ lines: [l] }).lines[0]);
  assert.strictEqual(A.quotaAt(lines, '2026-11-21'), 5, 'end date still counts');
  assert.strictEqual(A.quotaAt(lines, '2026-11-22'), 3, 'day after end: line 1 gone, line 2 in');
  assert.strictEqual(A.quotaAt(lines, '2027-02-01'), 1);
  assert.strictEqual(A.quotaAt(lines, '2025-12-31'), 0);
  assert.deepStrictEqual(A.nextChange(lines, '2026-11-21'), { date: '2026-11-22', quota: 3 });
  assert.deepStrictEqual(A.nextChange(lines, '2027-02-01'), null);
  assert.strictEqual(A.addDays('2026-12-31', 1), '2027-01-01');
  assert.strictEqual(A.addDays('2028-02-28', 1), '2028-02-29');
  assert.strictEqual(A.ymd(new Date(2026, 10, 5)), '2026-11-05');
});

test('GrpTRES helpers keep every other entry', () => {
  assert.strictEqual(A.currentGpuLimit('cpu=64,gres/gpu=8'), 8);
  assert.strictEqual(A.currentGpuLimit('cpu=64'), null);
  assert.strictEqual(A.currentGpuLimit(''), null);
  assert.strictEqual(A.grpTresWithGpu('cpu=64,gres/gpu=8', 6), 'cpu=64,gres/gpu=6');
  assert.strictEqual(A.grpTresWithGpu('cpu=64', 0), 'cpu=64,gres/gpu=0');
  assert.strictEqual(A.grpTresWithGpu('', 3), 'gres/gpu=3');
});

// ----------------------------------------------------------------- view --

const ACCOUNTS = [
  { name: 'labA', grpTres: 'cpu=64,gres/gpu=8' },
  { name: 'labB', grpTres: 'gres/gpu=4' },
  { name: 'shared', grpTres: '' }
];

test('view: same name maps itself, explicit mapping wins, unmapped is flagged not guessed, shared account adds up', () => {
  const parsed = A.parseLines({ lines: [
    line(1, 1, 'LabA', 4, '2026-08-01', '2027-07-31'),
    line(2, 1, 'LabA', 3, '2026-10-01', '2026-12-31'),
    line(3, 1, 'LabA', 9, '2026-01-01', '2026-06-30'),   // expired
    line(4, 1, 'LabA', 2, '2027-01-01', null),           // upcoming
    line(5, 2, 'Big Group', 5, '2026-08-01', null),
    line(6, 3, 'Other Group', 2, '2026-08-01', null),
    line(7, 4, 'Nothing like it', 1, '2026-08-01', null),
    line(8, 5, 'Ghost', 1, '2026-08-01', null),
    line(9, 6, 'Skip me', 1, '2026-08-01', null)
  ] });
  const mappings = [
    { groupId: 2, groupName: 'Big Group', account: 'shared', ignored: false },
    { groupId: 3, groupName: 'Other Group', account: 'shared', ignored: false },
    { groupId: 5, groupName: 'Ghost', account: 'deleted-account', ignored: false },
    { groupId: 6, groupName: 'Skip me', account: null, ignored: true }
  ];
  const v = A.computeView({ ...parsed, mappings, accounts: ACCOUNTS, today: TODAY });
  const g = id => v.groups.find(x => x.groupId === id);
  assert.strictEqual(g(1).status, 'mapped');
  assert.strictEqual(g(1).source, 'name');
  assert.strictEqual(g(1).account, 'labA');
  assert.strictEqual(g(1).quotaToday, 7, '4 + 3 active; expired and upcoming do not count');
  assert.deepStrictEqual(g(1).nextChange, { date: '2027-01-01', quota: 6 }, 'line 2 (3 GPUs) ends 2026-12-31 and line 4 (2 GPUs) starts 2027-01-01: 4 + 2');
  assert.deepStrictEqual(g(1).lines.map(l => `${l.id}:${l.state}`), ['3:expired', '1:active', '2:active', '4:upcoming']);
  assert.strictEqual(g(2).source, 'manual');
  assert.strictEqual(g(4).status, 'unmapped');
  assert.strictEqual(g(5).status, 'account_missing');
  assert.strictEqual(g(6).status, 'ignored');
  const shared = v.accounts.find(a => a.account === 'shared');
  assert.strictEqual(shared.quota, 7, 'two groups on one account add up');
  assert.strictEqual(shared.currentGpu, null);
  assert.strictEqual(shared.change, true);
  assert.strictEqual(v.accounts.find(a => a.account === 'labA').currentGpu, 8);
  assert.strictEqual(v.accounts.find(a => a.account === 'labA').change, true);
  assert.ok(!v.accounts.some(a => a.account === 'deleted-account'));
});

test('view: a bad line blocks that group\'s account; a mapped group with no lines left goes to 0', () => {
  const parsed = A.parseLines({ lines: [line(1, 1, 'labA', 4, '2026-08-01', null), line(2, 1, 'labA', -1, '2026-08-01', null), line(3, 2, 'labB', 2, '2025-01-01', '2025-12-31')] });
  const v = A.computeView({ ...parsed, mappings: [], accounts: ACCOUNTS, today: TODAY });
  assert.strictEqual(v.groups.find(g => g.groupId === 1).status, 'data_problem');
  assert.match(v.accounts.find(a => a.account === 'labA').blocked, /#2 gpus must be a whole number/);
  assert.strictEqual(v.accounts.find(a => a.account === 'labA').change, false);
  assert.strictEqual(v.accounts.find(a => a.account === 'labB').quota, 0);
  assert.strictEqual(v.accounts.find(a => a.account === 'labB').change, true, 'allocation ended -> 4 becomes 0');
});

// ----------------------------------------------------------------- sync --

let stubs;
let pool;
const actor = { id: 7, username: 'admin1' };

function finance(lines, extra = {}) {
  const calls = [];
  const fn = async (userId, moduleId, method, path, opts) => {
    calls.push({ userId, moduleId, method, path, opts });
    return { ok: true, status: 200, data: { schema: 1, lines }, error: null, ...extra };
  };
  fn.calls = calls;
  return fn;
}

test.beforeEach(() => {
  stubs = setupStubs();
  Object.assign(config, { sacctmgrBin: stubs.sacctmgr, scontrolBin: stubs.scontrol, getentBin: stubs.getent, adminUser: null, allocationsPath: '/gpu-allocations' });
  acc.invalidateCache();
  A.forgetManaged();
  pool = fakePool();
});
test.afterEach(() => stubs.cleanup());

test('sync applies the total of the lines active today to the mapped account, keeps cpu limit, audits it', async () => {
  const fin = finance([
    line(1, 1, 'labA', 4, '2026-08-01', '2027-07-31'),
    line(2, 1, 'labA', 2, '2026-11-01', '2026-11-21'),   // ends today: still counts
    line(3, 1, 'labA', 9, '2026-01-01', '2026-11-20'),   // ended yesterday
    line(4, 2, 'labB', 4, '2026-08-01', null),           // equals the current 4: unchanged
    line(5, 9, 'brand new lab', 3, '2026-08-01', null)   // no account: flagged
  ]);
  const res = await A.runSync({ pool, callModuleAsUser: fin, trigger: 'manual', actor, today: TODAY });
  assert.strictEqual(res.status, 'ok', JSON.stringify(res));
  assert.deepStrictEqual(res.changed.map(c => [c.account, c.from, c.to]), [['labA', 8, 6]]);
  assert.deepStrictEqual(res.unchanged.map(u => u.account), ['labB']);
  assert.deepStrictEqual(res.skipped.map(s => s.target), ['brand new lab']);
  assert.match(res.skipped[0].reason, /no matching Slurm account/);
  assert.deepStrictEqual(fin.calls.map(c => [c.userId, c.moduleId, c.method, c.path]), [[7, 'finance', 'GET', '/gpu-allocations']]);
  const w = stubs.calls();
  assert.strictEqual(w.length, 1, w.join('\n'));
  assert.match(w[0], /-i\|modify\|account\|where\|name=labA\|set\|GrpTRES=gres\/gpu=6$/);
  const [category, action, target, commands, before, success, detail, userId, username] = pool.tables.slurm_admin_audit[0];
  assert.deepStrictEqual([category, action, target, success, userId, username], ['allocation', 'allocation_apply', 'labA', true, 7, 'admin1']);
  assert.match(commands, /GrpTRES=gres\/gpu=6/);
  const b = JSON.parse(before);
  assert.strictEqual(b.gpuBefore, 8);
  assert.strictEqual(b.gpuAfter, 6);
  assert.deepStrictEqual(b.groups[0].lines.map(l => l.id), [1, 2]);
  assert.strictEqual(pool.tables.slurm_allocation_run.length, 1);
  assert.strictEqual(pool.tables.slurm_allocation_run[0].status, 'ok');
});

test('an allocation that has ended sets the quota to 0 (access ends by itself)', async () => {
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 2, 'labB', 4, '2025-08-01', '2026-07-31'), line(2, 1, 'labA', 8, '2026-08-01', null)]), trigger: 'auto', actor, today: TODAY });
  assert.deepStrictEqual(res.changed.map(c => [c.account, c.from, c.to]), [['labB', 4, 0]]);
  assert.match(stubs.calls()[0], /name=labB\|set\|GrpTRES=gres\/gpu=0$/);
});

test('dry run: reports the changes, runs nothing, writes no audit or run row', async () => {
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 2, '2026-08-01', null), line(2, 2, 'labB', 4, '2026-08-01', null)]), trigger: 'manual', actor, dryRun: true, today: TODAY });
  assert.deepStrictEqual(res.changed.map(c => [c.account, c.to]), [['labA', 2]]);
  assert.deepStrictEqual(stubs.calls(), []);
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 0);
  assert.strictEqual(pool.tables.slurm_allocation_run.length, 0);
});

test('finance failing, refusing, malformed or empty changes NOTHING', async () => {
  const cases = [
    [async () => ({ ok: false, status: 404, data: null, error: 'Module not found' }), /finance answered 404/],
    [async () => ({ ok: false, status: 0, data: null, error: 'x', refused: true, reason: 'not_required' }), /core refused the call to finance \(not_required/],
    [async () => ({ ok: true, status: 200, data: { nope: 1 }, error: null }), /no 'lines' array/],
    [finance([]), /no allocation lines at all/]
  ];
  for (const [fn, re] of cases) {
    const res = await A.runSync({ pool, callModuleAsUser: fn, trigger: 'auto', actor, today: TODAY });
    assert.ok(['error', 'refused'].includes(res.status), res.status);
    assert.match(res.message, re);
    assert.deepStrictEqual(stubs.calls(), []);
  }
  assert.strictEqual(pool.tables.slurm_admin_audit.length, 0);
  assert.strictEqual(pool.tables.slurm_allocation_run.length, 4, 'every attempt is recorded');
  const noActor = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 1, '2026-08-01')]), trigger: 'auto', actor: { id: null, username: 'x' }, today: TODAY });
  assert.match(noActor.message, /nobody is set to act/);
});

test('a bad line for a group leaves that account untouched, other accounts are still synced', async () => {
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 4, '2026-08-01'), line(2, 1, 'labA', 0, '2026-08-01'), line(3, 2, 'labB', 1, '2026-08-01')]), trigger: 'manual', actor, today: TODAY });
  assert.deepStrictEqual(res.changed.map(c => c.account), ['labB']);
  assert.ok(res.skipped.some(s => s.target === 'labA' && /unusable allocation line/.test(s.reason)));
  // labB is lowered to 1, so alice's 2 there is lowered with it; labA, untouched, keeps its members as they are
  assert.deepStrictEqual(res.members.map(m => [m.user, m.account, m.from, m.to]), [['alice', 'labB', 2, 1]]);
  assert.strictEqual(stubs.calls().length, 2);
});

test('explicit mapping applies to another account; ignored groups are never touched', async () => {
  await A.saveMapping(pool, { groupId: 5, groupName: 'Structural Biology', account: 'labB' }, actor);
  await A.saveMapping(pool, { groupId: 6, groupName: 'labA', ignored: true }, actor);
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 5, 'Structural Biology', 3, '2026-08-01'), line(2, 6, 'labA', 1, '2026-08-01')]), trigger: 'manual', actor, today: TODAY });
  assert.deepStrictEqual(res.changed.map(c => [c.account, c.to]), [['labB', 3]]);
  assert.strictEqual(stubs.calls().length, 1);
  await assert.rejects(A.saveMapping(pool, { groupId: 5, groupName: 'x', account: 'nope' }, actor), /unknown Slurm account/);
  await assert.rejects(A.saveMapping(pool, { groupId: 0, groupName: 'x', account: 'labA' }, actor), /groupId/);
  await A.saveMapping(pool, { groupId: 5, groupName: 'Structural Biology', account: null, ignored: false }, actor);
  assert.ok(!pool.tables.slurm_group_account.has(5), 'clearing returns the group to automatic');
});

test('a sacctmgr failure is reported, audited as failed, and the run is partial/error', async () => {
  process.env.STUB_FAIL_MATCH = 'name=labA';
  try {
    const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 2, '2026-08-01'), line(2, 2, 'labB', 1, '2026-08-01')]), trigger: 'manual', actor, today: TODAY });
    assert.strictEqual(res.status, 'partial');
    assert.deepStrictEqual(res.errors.map(e => e.account), ['labA']);
    assert.deepStrictEqual(res.changed.map(c => c.account), ['labB']);
    assert.strictEqual(pool.tables.slurm_admin_audit.find(r => r[2] === 'labA')[5], false);
  } finally { delete process.env.STUB_FAIL_MATCH; }
});

test("sync asks finance for today's date and accepts its full answer (extra fields, null label, legacy datesAssumed rows)", async () => {
  const data = {
    schema: 1, generatedAt: '2026-11-21T10:00:00Z', date: TODAY,
    lines: [
      { id: 2, groupId: 2, groupName: 'labB', gpus: 1, startDate: '2026-08-01', endDate: null, active: true, datesAssumed: true, label: null, piUserId: 4, purchaseCost: null, notes: null, yearId: 2, yearName: '2026-2027' },
      { id: 3, groupId: null, groupName: null, gpus: 2, startDate: '2026-08-01', endDate: null, active: true, datesAssumed: true, label: null }
    ],
    groups: [{ groupId: 2, groupName: 'labB', activeGpus: 1, activeLines: 1, lines: [] }, { groupId: null, activeGpus: 2 }]
  };
  const seen = [];
  const fn = async (...a) => { seen.push(a); return { ok: true, status: 200, data, error: null }; };
  const res = await A.runSync({ pool, callModuleAsUser: fn, trigger: 'manual', actor, dryRun: true, today: TODAY });
  assert.deepStrictEqual(seen[0], [7, 'finance', 'GET', '/gpu-allocations', { params: { date: TODAY }, timeoutMs: 20000 }]);
  assert.deepStrictEqual(res.changed.map(c => [c.account, c.from, c.to]), [['labB', 4, 1]]);
  assert.strictEqual(res.view.groups[0].datesAssumed, true);
  assert.strictEqual(res.view.unassigned.length, 1);
});

test('finance placeholder names (groupNameKnown false) are not names: shown as group N, never matched', () => {
  const parsed = A.parseLines({ lines: [
    { id: 1, groupId: 3, groupName: 'Group #3', groupNameKnown: false, gpus: 2, startDate: '2026-08-01', endDate: null, label: null },
    { id: 2, groupId: 4, groupName: 'labA', groupNameKnown: true, gpus: 1, startDate: '2026-08-01', endDate: null, label: null }
  ] });
  assert.deepStrictEqual(parsed.lines.map(l => l.groupName), ['', 'labA']);
  const v = A.computeView({ ...parsed, mappings: [], accounts: [{ name: 'Group #3', grpTres: '' }, { name: 'labA', grpTres: '' }], today: TODAY });
  assert.strictEqual(v.groups.find(g => g.groupId === 3).status, 'unmapped');
  assert.strictEqual(v.groups.find(g => g.groupId === 3).groupName, 'group 3');
  assert.strictEqual(v.groups.find(g => g.groupId === 4).account, 'labA');
});

test("finance's own group totals must agree with ours, else that account is not touched", async () => {
  const data = {
    schema: 1, date: TODAY,
    lines: [line(1, 1, 'labA', 4, '2026-08-01', null), line(2, 2, 'labB', 1, '2026-08-01', null)],
    groups: [{ groupId: 1, activeGpus: 5 }, { groupId: 2, activeGpus: 1 }]
  };
  const fn = async () => ({ ok: true, status: 200, data, error: null });
  const res = await A.runSync({ pool, callModuleAsUser: fn, trigger: 'manual', actor, today: TODAY });
  assert.deepStrictEqual(res.changed.map(c => c.account), ['labB']);
  assert.ok(res.skipped.some(s => s.target === 'labA' && /finance reports 5 GPUs active today .* add up to 4/.test(s.reason)));
});

test('group name unknown (finance sends null): shown as "group N", never name-matched, mapping by id still works', async () => {
  const data = { schema: 1, date: TODAY, lines: [{ id: 1, groupId: 3, groupName: null, gpus: 2, startDate: '2026-08-01', endDate: null, label: null, datesAssumed: true }], groups: [{ groupId: 3, groupName: null, activeGpus: 2 }] };
  const acctNamedLikeIt = [{ name: 'group 3', grpTres: '' }, { name: 'labA', grpTres: '' }];
  const parsed = A.parseLines(data);
  const v1 = A.computeView({ ...parsed, mappings: [], accounts: acctNamedLikeIt, today: TODAY });
  assert.strictEqual(v1.groups[0].status, 'unmapped');
  assert.strictEqual(v1.groups[0].datesAssumed, true);
  const v2 = A.computeView({ ...parsed, mappings: [{ groupId: 3, groupName: '', account: 'labA', ignored: false }], accounts: acctNamedLikeIt, today: TODAY });
  assert.strictEqual(v2.groups[0].status, 'mapped');
  assert.strictEqual(v2.groups[0].account, 'labA');
  assert.strictEqual(v2.groups[0].nameKnown, false);
});

// ------------------------------------------------------------ scheduler --

test('scheduler: off by default, waits for the hour, once a day, retries errors after an hour', async () => {
  const calls = [];
  const fake = async args => { calls.push(args); return { status: 'ok', message: 'x' }; };
  const at = (h, d = 21) => new Date(2026, 10, d, h, 0, 0);
  assert.strictEqual((await A.schedulerTick({ pool, callModuleAsUser: null, now: at(3) }, { runSync: fake })).ran, false);
  await A.saveSettings(pool, { autoEnabled: true, syncHour: 2, actorUserId: 7 }, actor);
  assert.match((await A.schedulerTick({ pool, callModuleAsUser: null, now: at(1) }, { runSync: fake })).reason, /not yet the sync hour/);
  assert.strictEqual((await A.schedulerTick({ pool, callModuleAsUser: null, now: at(3) }, { runSync: fake })).ran, true);
  assert.deepStrictEqual([calls[0].trigger, calls[0].actor.id, calls[0].today], ['auto', 7, '2026-11-21']);
  // the real runSync records a run; simulate one
  pool.tables.now = () => at(3);
  pool.tables.slurm_allocation_run.push({ id: 1, triggerType: 'auto', runDate: '2026-11-21', status: 'ok', createdAt: at(3) });
  assert.match((await A.schedulerTick({ pool, callModuleAsUser: null, now: at(9) }, { runSync: fake })).reason, /already ran today/);
  assert.strictEqual((await A.schedulerTick({ pool, callModuleAsUser: null, now: at(3, 22) }, { runSync: fake })).ran, true, 'next day runs again');
  pool.tables.slurm_allocation_run.push({ id: 2, triggerType: 'auto', runDate: '2026-11-22', status: 'error', createdAt: at(3, 22) });
  const soon = new Date(2026, 10, 22, 3, 30);
  assert.strictEqual((await A.schedulerTick({ pool, callModuleAsUser: null, now: soon }, { runSync: fake })).ran, false);
  assert.strictEqual((await A.schedulerTick({ pool, callModuleAsUser: null, now: new Date(2026, 10, 22, 4, 30) }, { runSync: fake })).ran, true, 'error retried after an hour');
});

// --------------------------------------------------------------- routes --

let server;
let base;
let current;
let financeFn;

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers: { 'content-type': 'application/json' } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined || method === 'GET' ? undefined : JSON.stringify(body));
  });
}

async function withServer(fn) {
  const coreApi = {
    pool,
    ...corePages,
    callModuleAsUser: (...a) => financeFn(...a),
    authenticateToken: (req, res, next) => { req.user = current; next(); },
    checkRole: roles => (req, res, next) => (roles.some(r => (current.roles || []).includes(r)) ? next() : res.status(403).json({ error: 'forbidden' })),
    listUsers: async () => []
  };
  const app = express();
  app.use(express.json());
  app.use('/', require('../backend/routes/slurmAdminRoutes')(coreApi));
  await new Promise(resolve => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
  try { await fn(); } finally { await new Promise(r => server.close(r)); }
}

test('routes: view, mapping, settings and sync work end to end and are admin only', async () => {
  const today = A.ymd();
  financeFn = finance([line(1, 1, 'labA', 5, '2020-01-01', null), line(2, 8, 'Unmatched Group', 2, '2020-01-01', null)]);
  await withServer(async () => {
    current = { id: 2, username: 'someone', roles: ['facility_user'] };
    for (const [m, p] of [['GET', '/admin/allocations'], ['POST', '/admin/allocations/sync'], ['POST', '/admin/allocations/mapping'], ['POST', '/admin/allocations/settings']]) {
      assert.strictEqual((await call(m, p, {})).status, 403, p);
    }
    assert.deepStrictEqual(stubs.calls(), []);

    current = { id: 1, username: 'root-admin', roles: ['administrator'] };
    const view = await call('GET', '/admin/allocations');
    assert.strictEqual(view.status, 200);
    assert.strictEqual(view.body.date, today);
    assert.strictEqual(view.body.financeError, null);
    assert.deepStrictEqual(view.body.groups.map(g => [g.groupName, g.status, g.quotaToday]), [['labA', 'mapped', 5], ['Unmatched Group', 'unmapped', 2]]);
    assert.ok(view.body.accountNames.includes('labB'));

    const map = await call('POST', '/admin/allocations/mapping', { groupId: 8, groupName: 'Unmatched Group', account: 'labB' });
    assert.strictEqual(map.status, 200);
    assert.strictEqual((await call('POST', '/admin/allocations/mapping', { groupId: 8, groupName: 'x', account: 'nope' })).status, 400);

    const set = await call('POST', '/admin/allocations/settings', { autoEnabled: true, syncHour: 4 });
    assert.deepStrictEqual(set.body.settings, { autoEnabled: true, syncHour: 4, actorUserId: 1 });
    assert.strictEqual((await call('POST', '/admin/allocations/settings', { autoEnabled: true, syncHour: 25 })).status, 400);

    const dry = await call('POST', '/admin/allocations/sync', { dryRun: true });
    assert.deepStrictEqual(dry.body.changed.map(c => [c.account, c.to]), [['labA', 5], ['labB', 2]]);
    assert.deepStrictEqual(stubs.calls(), []);

    const sync = await call('POST', '/admin/allocations/sync', {});
    assert.strictEqual(sync.status, 200, JSON.stringify(sync.body));
    assert.strictEqual(sync.body.changed.length, 2);
    assert.strictEqual(stubs.calls().length, 2);
    assert.ok(pool.tables.slurm_admin_audit.some(r => r[0] === 'allocation' && r[1] === 'allocation_mapping'));
    assert.ok(pool.tables.slurm_admin_audit.some(r => r[1] === 'allocation_settings'));
    assert.strictEqual(pool.tables.slurm_admin_audit.filter(r => r[1] === 'allocation_apply').length, 2);

    financeFn = async () => ({ ok: false, status: 404, data: null, error: 'not found' });
    const down = await call('POST', '/admin/allocations/sync', {});
    assert.strictEqual(down.status, 502);
    assert.match(down.body.message, /Nothing was changed/);
    const viewDown = await call('GET', '/admin/allocations');
    assert.match(viewDown.body.financeError, /finance answered 404/);
    assert.strictEqual(viewDown.body.runs.length, 2);
  });
});

test('an account a Finance group maps to takes no typed GPU count; its other limits stay editable', async () => {
  financeFn = finance([line(1, 1, 'labA', 5, '2020-01-01', null)]);
  await withServer(async () => {
    current = { id: 2, username: 'admin1', roles: ['administrator'] };
    const list = await call('GET', '/admin/accounts');
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(list.body.financeGroups, { labA: ['labA'] });
    const gpu = acc.listAccountsOverview && (await acc.listAccountsOverview()).accounts.find(a => a.name === 'labA').grpTres;
    // a different GPU count is refused, with the reason
    const typed = await call('POST', '/admin/accounts/limits', { account: 'labA', dryRun: true, limits: { grpTres: 'gres/gpu=99' } });
    assert.strictEqual(typed.status, 409);
    assert.match(typed.body.message, /come from the grants of group labA in Finance/);
    // the same GPU count with another entry changed, and another limit, go through
    const other = await call('POST', '/admin/accounts/limits', { account: 'labA', dryRun: true, limits: { grpTres: `${gpu},cpu=64` } });
    assert.strictEqual(other.status, 200, JSON.stringify(other.body));
    const jobs = await call('POST', '/admin/accounts/limits', { account: 'labA', dryRun: true, limits: { maxJobs: 5 } });
    assert.strictEqual(jobs.status, 200, JSON.stringify(jobs.body));
    // an account no group maps to is typed as before
    const free = await call('POST', '/admin/accounts/limits', { account: 'labB', dryRun: true, limits: { grpTres: 'gres/gpu=99' } });
    assert.strictEqual(free.status, 200, JSON.stringify(free.body));
  });
});

test('when Finance cannot be asked, the account limits are edited as before', async () => {
  financeFn = async () => ({ ok: false, status: 503, data: null, error: 'down' });
  await withServer(async () => {
    current = { id: 2, username: 'admin1', roles: ['administrator'] };
    const list = await call('GET', '/admin/accounts');
    assert.deepStrictEqual(list.body.financeGroups, {});
    assert.match(list.body.financeError, /finance answered/);
    const typed = await call('POST', '/admin/accounts/limits', { account: 'labA', dryRun: true, limits: { grpTres: 'gres/gpu=99' } });
    assert.strictEqual(typed.status, 200, JSON.stringify(typed.body));
  });
});

test('sync lowers a member who has more GPUs than the group; one with no limit of their own, or below it, is left', async () => {
  // labA gets 2: alice has 4 there (lowered), the group itself was 8
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 2, '2026-08-01'), line(2, 2, 'labB', 4, '2026-08-01')]), trigger: 'manual', actor, today: TODAY });
  assert.deepStrictEqual(res.members.map(m => [m.user, m.account, m.from, m.to]), [['alice', 'labA', 4, 2]]);
  assert.deepStrictEqual(res.errors, []);
  const writes = stubs.calls();
  assert.strictEqual(writes.length, 2, writes.join('\n'));
  assert.match(writes[0], /name=labA\|set\|GrpTRES=gres\/gpu=2$/);
  assert.match(writes[1], /name=alice\|account=labA\|set\|GrpTRES=gres\/gpu=2$/);
  assert.match(res.message, /1 member limit\(s\) lowered/);
  const rows = pool.tables.slurm_admin_audit.map(r => [r[1], r[2]]);
  assert.deepStrictEqual(rows, [['allocation_apply', 'labA'], ['allocation_member', 'alice @ labA']]);
});

test('dry run names the member limits it would lower and changes nothing', async () => {
  const res = await A.runSync({ pool, callModuleAsUser: finance([line(1, 1, 'labA', 2, '2026-08-01')]), trigger: 'manual', actor, dryRun: true, today: TODAY });
  assert.deepStrictEqual(res.members.map(m => [m.user, m.from, m.to]), [['alice', 4, 2]]);
  assert.deepStrictEqual(stubs.calls(), []);
});

test('no person may be given more GPUs than the group has in Finance, in the add and the limits forms', async () => {
  financeFn = finance([line(1, 1, 'labA', 3, '2020-01-01', null)]);
  await withServer(async () => {
    current = { id: 2, username: 'admin1', roles: ['administrator'] };
    assert.deepStrictEqual((await call('GET', '/admin/users')).body.memberCaps, { labA: 3 });
    const add = await call('POST', '/admin/users/add-to-account', { user: 'bob', account: 'labA', gpuQuota: 4, dryRun: true });
    assert.strictEqual(add.status, 409);
    assert.match(add.body.message, /labA has 3 GPUs from the Finance grants/);
    assert.strictEqual((await call('POST', '/admin/users/add-to-account', { user: 'bob', account: 'labA', gpuQuota: 3, dryRun: true })).status, 200);
    const limits = await call('POST', '/admin/users/limits', { user: 'alice', account: 'labA', dryRun: true, limits: { grpTres: 'gres/gpu=5,cpu=64' } });
    assert.strictEqual(limits.status, 409);
    assert.strictEqual((await call('POST', '/admin/users/limits', { user: 'alice', account: 'labA', dryRun: true, limits: { grpTres: 'gres/gpu=3,cpu=64' } })).status, 200);
    // another limit of the same person is not about GPUs
    assert.strictEqual((await call('POST', '/admin/users/limits', { user: 'alice', account: 'labA', dryRun: true, limits: { maxJobs: 3 } })).status, 200);
    // an account Finance gives nothing to is not capped
    assert.strictEqual((await call('POST', '/admin/users/limits', { user: 'alice', account: 'labB', dryRun: true, limits: { grpTres: 'gres/gpu=9' } })).status, 200);
  });
});

test('when Finance cannot be asked, or has no grants, nobody is capped (never "no data" = 0)', async () => {
  for (const fn of [async () => ({ ok: false, status: 503, data: null, error: 'down' }), finance([])]) {
    A.forgetManaged();
    financeFn = fn;
    await withServer(async () => {
      current = { id: 2, username: 'admin1', roles: ['administrator'] };
      assert.deepStrictEqual((await call('GET', '/admin/users')).body.memberCaps, {});
      assert.strictEqual((await call('POST', '/admin/users/limits', { user: 'alice', account: 'labA', dryRun: true, limits: { grpTres: 'gres/gpu=9' } })).status, 200);
    });
  }
});
