// Shared test helpers: stub `sacctmgr` / `scontrol` executables that serve
// canned JSON for reads and just record argv for writes, plus builders for
// the JSON shapes Slurm 25.11 emits (captured from the real cluster).
const fs = require('fs');
const os = require('os');
const path = require('path');

const wrap = (number, set = true) => ({ set, infinite: !set, number: set ? number : 0 });

function assoc({ user = '', account, parent = 'root', isDefault = false, gpu, cpu, maxJobs, maxSubmit, qos = ['normal'], partition = '', perJob, defaultQos = '' }) {
  const total = [];
  if (gpu !== undefined) total.push({ type: 'gres', name: 'gpu', id: 1001, count: gpu });
  if (cpu !== undefined) total.push({ type: 'cpu', name: '', id: 1, count: cpu });
  return {
    account, user, partition, parent_account: parent, is_default: isDefault, qos,
    default: { qos: defaultQos },
    max: {
      jobs: {
        per: { count: wrap(maxJobs, maxJobs !== undefined), submitted: wrap(maxSubmit, maxSubmit !== undefined) },
        active: wrap(0, false), total: wrap(0, false)
      },
      tres: { total, per: { job: perJob === undefined ? [] : [{ type: 'gres', name: 'gpu', id: 1001, count: perJob }] } }
    }
  };
}

// A QOS as Slurm gives it; each of grp/job/user/account is a gres/gpu limit
function qos(name, { grp, job, user: perUser, account } = {}, priority = 0) {
  const gpu = n => (n === undefined ? [] : [{ type: 'gres', name: 'gpu', id: 1001, count: n }]);
  return {
    name, description: name[0], priority: wrap(priority),
    limits: { max: { tres: { total: gpu(grp), per: { job: gpu(job), user: gpu(perUser), account: gpu(account), node: [] } } } }
  };
}

const user = (name, account, level = 'None') => ({ name, default: { account }, administrator_level: [level], associations: [] });

const FIXTURE = {
  user: { users: [user('alice', 'labA'), user('bob', 'labB'), user('carol', 'labA'), user('root', 'root', 'Administrator')] },
  account: { accounts: [{ name: 'labA', description: 'labA', organization: 'x' }, { name: 'labB', description: 'labB', organization: 'x' }] },
  qos: { qos: [qos('normal', {}, 0), qos('high', {}, 100)] },
  assoc: {
    associations: [
      assoc({ account: 'root', parent: '' }),
      assoc({ account: 'labA', gpu: 8 }),
      assoc({ account: 'labB', gpu: 4 }),
      assoc({ user: 'alice', account: 'labA', isDefault: true, gpu: 4, cpu: 64, maxJobs: 10 }),
      assoc({ user: 'alice', account: 'labB', gpu: 2 }),
      assoc({ user: 'bob', account: 'labB', isDefault: true, maxSubmit: 0 })
    ]
  }
};

const NODES = {
  nodes: [
    { name: 'n1', state: ['IDLE'], reason: '', partitions: ['cpu', 'gpu'], cpus: 8, gres: 'gpu:a:2', gres_used: 'gpu:a:0' },
    { name: 'n2', state: ['ALLOCATED'], reason: '', partitions: ['cpu'], cpus: 8, gres: '', gres_used: '' },
    { name: 'n3', state: ['DOWN'], reason: 'broken', partitions: ['cpu'], cpus: 8, gres: '', gres_used: '' }
  ]
};
const PARTITIONS = {
  partitions: [
    { name: 'cpu', partition: { state: ['UP'] }, maximums: { time: wrap(0, false) }, nodes: { total: 3 }, cpus: { total: 24 } },
    { name: 'gpu', partition: { state: ['UP'] }, maximums: { time: wrap(1440) }, nodes: { total: 1 }, cpus: { total: 8 } }
  ]
};

function setupStubs(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurm-test-'));
  const log = path.join(dir, 'calls.log');
  const data = { ...FIXTURE, ...overrides };
  for (const [name, json] of Object.entries(data)) fs.writeFileSync(path.join(dir, `sacctmgr-${name}.json`), JSON.stringify(json));
  fs.writeFileSync(path.join(dir, 'scontrol-node.json'), JSON.stringify(overrides.nodes || NODES));
  fs.writeFileSync(path.join(dir, 'scontrol-partition.json'), JSON.stringify(overrides.partitions || PARTITIONS));
  // text form of the same partitions; only here does Slurm say which is default
  fs.writeFileSync(path.join(dir, 'scontrol-partition.txt'), overrides.partitionText ?? (overrides.partitions || PARTITIONS).partitions
    .map(p => `PartitionName=${p.name} AllowGroups=ALL AllocNodes=ALL Default=${p.name === 'gpu' ? 'YES' : 'NO'} QoS=N/A DefaultTime=NONE State=UP\n`).join(''));
  const sacctmgr = path.join(dir, 'sacctmgr');
  const scontrol = path.join(dir, 'scontrol');
  const getent = path.join(dir, 'getent');
  fs.writeFileSync(getent, `#!/bin/bash\ncase "$2" in ghost*) exit 2;; *) echo "$2:x:1000:1000::/home/$2:/bin/bash";; esac\n`, { mode: 0o755 });
  fs.writeFileSync(sacctmgr, `#!/bin/bash
D="${dir}"
if [ "$1" = show ]; then echo "show $2" >> "$D/shows.log"; cat "$D/sacctmgr-$2.json"; exit 0; fi
(IFS='|'; echo "$*") >> "${log}"
if [ -n "$STUB_FAIL_MATCH" ] && echo "$*" | grep -q -- "$STUB_FAIL_MATCH"; then echo "stub: refused" >&2; exit 1; fi
echo ok
`, { mode: 0o755 });
  fs.writeFileSync(scontrol, `#!/bin/bash
D="${dir}"
if [ "$1" = show ] && [ "$2" = node ]; then cat "$D/scontrol-node.json"; exit 0; fi
if [ "$1" = show ] && [ "$2" = partition ] && [ "$3" = --oneliner ]; then cat "$D/scontrol-partition.txt"; exit 0; fi
if [ "$1" = show ] && [ "$2" = partition ]; then cat "$D/scontrol-partition.json"; exit 0; fi
(IFS='|'; echo "$*") >> "${log}"
if [ -n "$STUB_FAIL_MATCH" ] && echo "$*" | grep -q -- "$STUB_FAIL_MATCH"; then echo "stub: refused" >&2; exit 1; fi
echo ok
`, { mode: 0o755 });
  return {
    dir, sacctmgr, scontrol, getent,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
    shows: () => (fs.existsSync(path.join(dir, 'shows.log')) ? fs.readFileSync(path.join(dir, 'shows.log'), 'utf8').trim().split('\n') : []),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

// Minimal in-memory stand-in for the mariadb pool, covering the queries
// the module issues. Rows are plain objects keyed by table.
function fakePool() {
  const tables = { slurm_user_block: new Map(), slurm_config_change: [], slurm_admin_audit: [], slurm_group_account: new Map(), slurm_allocation_settings: null, slurm_allocation_run: [], slurm_submitted_job: [], slurm_project_folder: [], slurm_report_accepted: new Map(), now: () => new Date() };
  const conn = {
    release() {},
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO slurm_user_block/.test(s)) {
        tables.slurm_user_block.set(params[0], { previousState: params[1], by: params[3] });
        return { affectedRows: 1 };
      }
      if (/^SELECT previous_state AS previousState FROM slurm_user_block/.test(s)) {
        const row = tables.slurm_user_block.get(params[0]);
        return row ? [{ previousState: row.previousState }] : [];
      }
      if (/^DELETE FROM slurm_user_block/.test(s)) { tables.slurm_user_block.delete(params[0]); return { affectedRows: 1 }; }
      if (/^INSERT INTO slurm_config_change/.test(s)) {
        const row = { id: tables.slurm_config_change.length + 1, file: params[0], action: params[1], user: params[3], before: params[4], after: params[5], status: 'applying', steps: null, detail: null };
        tables.slurm_config_change.push(row);
        return { insertId: BigInt(row.id) };
      }
      if (/^UPDATE slurm_config_change SET status/.test(s)) {
        const row = tables.slurm_config_change.find(r => r.id === params[3]);
        Object.assign(row, { status: params[0], steps: params[1], detail: params[2] });
        return { affectedRows: 1 };
      }
      if (/^INSERT INTO slurm_admin_audit/.test(s)) { tables.slurm_admin_audit.push(params); return { affectedRows: 1 }; }
      if (/^SELECT group_id AS groupId, group_name AS groupName, account, ignored FROM slurm_group_account/.test(s)) {
        return [...tables.slurm_group_account.values()];
      }
      if (/^INSERT INTO slurm_group_account/.test(s)) {
        tables.slurm_group_account.set(params[0], { groupId: params[0], groupName: params[1], account: params[2], ignored: params[3] });
        return { affectedRows: 1 };
      }
      if (/^DELETE FROM slurm_group_account WHERE group_id/.test(s)) { tables.slurm_group_account.delete(params[0]); return { affectedRows: 1 }; }
      if (/^SELECT auto_enabled AS autoEnabled/.test(s)) return tables.slurm_allocation_settings ? [tables.slurm_allocation_settings] : [];
      if (/^INSERT INTO slurm_allocation_settings/.test(s)) {
        tables.slurm_allocation_settings = { autoEnabled: params[0], syncHour: params[1], actorUserId: params[2] };
        return { affectedRows: 1 };
      }
      if (/^INSERT INTO slurm_allocation_run/.test(s)) {
        tables.slurm_allocation_run.push({ id: tables.slurm_allocation_run.length + 1, triggerType: params[0], runDate: params[1], status: params[2], summary: params[3], changed: params[4], errors: params[5], username: params[6], createdAt: tables.now() });
        return { affectedRows: 1 };
      }
      if (/^SELECT id, trigger_type AS triggerType/.test(s)) return [...tables.slurm_allocation_run].reverse().slice(0, params[0]);
      if (/^SELECT job_id AS jobId, submitted_by_user_id AS userId, run_as AS runAs FROM slurm_submitted_job WHERE job_id IN/.test(s)) {
        return tables.slurm_submitted_job.filter(r => params.includes(r.jobId));
      }
      if (/^SELECT submitted_by_user_id AS submittedByUserId, run_as AS runAs, kind FROM slurm_submitted_job/.test(s)) {
        return tables.slurm_submitted_job.filter(r => r.jobId === params[0]).map(r => ({ submittedByUserId: r.userId, runAs: r.runAs, kind: r.kind }));
      }
      if (/^INSERT INTO slurm_project_folder/.test(s)) {
        const [projectId, userId, folder, uid, workspace, memberRoot] = params;
        const row = tables.slurm_project_folder.find(r => r.projectId === projectId && r.userId === userId && r.folder === folder);
        if (row) Object.assign(row, { uid, workspace, memberRoot, access: 'write' });
        else tables.slurm_project_folder.push({ projectId, userId, folder, uid, workspace, memberRoot, access: 'write' });
        return { affectedRows: 1 };
      }
      if (/^SELECT project_id AS projectId, user_id AS userId, folder, .* FROM slurm_project_folder WHERE user_id/.test(s)) {
        return tables.slurm_project_folder.filter(r => r.userId === params[0]).map(r => ({ ...r }));
      }
      if (/^SELECT DISTINCT project_id AS projectId, user_id AS userId, access FROM slurm_project_folder/.test(s)) {
        return tables.slurm_project_folder.map(r => ({ projectId: r.projectId, userId: r.userId, access: r.access }));
      }
      if (/^UPDATE slurm_project_folder SET access/.test(s)) {
        const [access, projectId, userId, memberRoot] = params;
        for (const r of tables.slurm_project_folder) if (r.projectId === projectId && r.userId === userId && r.memberRoot === memberRoot) r.access = access;
        return { affectedRows: 1 };
      }
      if (/^SELECT submitted_by_user_id AS userId, submitted_by_username AS username, work_dir AS workDir, run_as AS runAs FROM slurm_submitted_job WHERE kind IS NULL/.test(s)) {
        const prefix = params[0].slice(0, -1).replace(/\\(.)/g, '$1');
        return tables.slurm_submitted_job.filter(r => !r.kind && String(r.workDir).startsWith(prefix))
          .sort((a, b) => b.jobId - a.jobId)
          .map(r => ({ userId: r.userId, username: r.username, workDir: r.workDir, runAs: r.runAs }));
      }
      if (/^INSERT INTO slurm_submitted_job \(/.test(s)) {
        const [jobId, userId, username, jobName, workDir, runAs, kind] = params;
        tables.slurm_submitted_job.push({ jobId, userId, username, jobName, workDir, runAs, ...(kind ? { kind } : {}) });
        return { affectedRows: 1 };
      }
      if (/^SELECT node_name AS node, fault, reason FROM slurm_report_accepted/.test(s)) return [...tables.slurm_report_accepted.values()].map(r => ({ ...r }));
      if (/^INSERT INTO slurm_report_accepted/.test(s)) {
        const [node, fault, reason, by] = params;
        tables.slurm_report_accepted.set(node, { node, fault, reason, by });
        return { affectedRows: 1 };
      }
      if (/^DELETE FROM slurm_report_accepted/.test(s)) { tables.slurm_report_accepted.delete(params[0]); return { affectedRows: 1 }; }
      throw new Error(`fakePool: unhandled query: ${s}`);
    }
  };
  return { tables, async getConnection() { return conn; } };
}

// Core's page access as core decides it: developers and administrators hold
// every page, anyone else only what was granted to them (user.pages).
// pages: the user may change them; readPages: they may only look.
const holds = (user, key, level) => (user.roles || []).some(r => r === 'developer' || r === 'administrator')
  || (user.pages || []).includes(key) || (level !== 'write' && (user.readPages || []).includes(key));
const corePages = {
  requirePage: keys => (req, res, next) => {
    const looks = req.method === 'GET' || (req.method === 'POST' && req.path === '/config/preview');
    const ok = req.delegatedFrom || [].concat(keys).some(k => holds(req.user, k, looks ? 'read' : 'write'));
    return ok ? next() : res.status(403).json({ error: 'forbidden' });
  },
  hasPage: async (user, key, options) => holds(user, key, options && options.level),
  getModulesForUser: async () => [{ id: 'slurm' }]
};

// Core's staff checks (core 0.1.394), as core defines them.
const STAFF_ROLES = ['developer', 'administrator', 'facility_manager', 'facility_staff'];
const coreRoles = {
  staffRoles: STAFF_ROLES,
  isStaff: user => ((user && user.roles) || []).some(r => STAFF_ROLES.includes(r)),
  isAdministrator: user => ((user && user.roles) || []).some(r => r === 'developer' || r === 'administrator')
};

module.exports = { coreRoles, corePages, setupStubs, fakePool, FIXTURE, NODES, PARTITIONS, assoc, wrap, qos, user };
