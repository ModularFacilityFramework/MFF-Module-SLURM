// Persistent Slurm config editor: slurm.conf / gres.conf are read from the
// controller, validated, diffed, backed up (in this module's database),
// distributed to the controller and every compute node over SSH, made
// effective (scontrol reconfigure, or a rolling restart of slurmctld then
// slurmd), health-checked, and rolled back automatically if anything fails
// or the cluster does not look healthy again.
//
// Boundaries (see docs/MFF-Module-SLURM_slurm-config.md):
//  - Only the files in SLURM_CONF_FILES (default slurm.conf, gres.conf) in
//    SLURM_CONF_DIR are editable. slurmdbd.conf holds the accounting
//    database password and is deliberately not touchable from here, which
//    is also why slurmdbd is never restarted: nothing in slurm.conf or
//    gres.conf is read by it.
//  - Files are written with SLURM_CONF_WRITE_CMD over SSH as SLURM_SSH_USER
//    (default `sudo -n /usr/bin/install -m 0644 /dev/stdin {path}`), content
//    on stdin - no temp files on the hosts, and a sudoers rule that names
//    the exact target path. This module never provisions that sudoers rule.
//  - Dependencies (ssh, local process runner, node list, sleeping) are
//    injectable so the whole flow, including rollback, is unit-testable
//    without a cluster (test/configApply.test.js).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config/slurmConfig');
const parser = require('./slurmConfigParser');
const slurmCli = require('./slurmCli');
const { runFile, runAdmin } = require('./slurmExec');
const { sshExec } = require('./sshExec');

const MAX_PARALLEL = 5;
const FILE_RE = /^[A-Za-z0-9_.-]{1,64}\.conf$/;
const DIR_RE = /^\/[A-Za-z0-9_./-]{1,200}$/;

const defaultDeps = {
  sshExec,
  runFile,
  runAdmin,
  getNodes: () => slurmCli.getNodes(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
};

let busy = false;

class ConfigError extends Error {
  constructor(message, statusCode = 400, extra = {}) {
    super(message);
    this.name = 'ConfigError';
    this.statusCode = statusCode;
    Object.assign(this, extra);
  }
}

function sha(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function confPath(file) {
  if (!config.confFiles.includes(file) || !FILE_RE.test(file)) {
    throw new ConfigError(`'${file}' is not an editable config file (allowed: ${config.confFiles.join(', ')})`);
  }
  if (!DIR_RE.test(config.confDir)) throw new ConfigError('SLURM_CONF_DIR is not a plain absolute path');
  return `${config.confDir.replace(/\/+$/, '')}/${file}`;
}

function remoteCommand(template, file) {
  return template.split('{path}').join(confPath(file));
}

function requireSsh() {
  if (!config.sshKeyPath) throw new ConfigError('SLURM_SSH_KEY_PATH is not set - see docs/MFF-Module-SLURM_slurm-config.md', 503);
  if (!config.controllerHost) throw new ConfigError('SLURM_CONTROLLER_HOST is not set - see docs/MFF-Module-SLURM_slurm-config.md', 503);
}

async function readRemote(d, host, file) {
  const res = await d.sshExec(host, remoteCommand(config.confReadCmd, file), { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
  if (res.success) return { host, success: true, exists: true, content: res.stdout };
  if (/No such file/i.test(res.detail)) return { host, success: true, exists: false, content: '' };
  return { host, success: false, exists: false, content: '', detail: res.detail };
}

async function writeRemote(d, host, file, text) {
  const res = await d.sshExec(host, remoteCommand(config.confWriteCmd, file), { timeout: 30000, input: text });
  if (!res.success) return { host, success: false, touched: false, detail: res.detail };
  const back = await readRemote(d, host, file);
  if (!back.success || sha(back.content) !== sha(text)) {
    return { host, success: false, touched: true, detail: `written, but reading it back did not match${back.detail ? `: ${back.detail}` : ''}` };
  }
  return { host, success: true, touched: true, detail: 'written and verified' };
}

async function inBatches(items, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += MAX_PARALLEL) {
    out.push(...await Promise.all(items.slice(i, i + MAX_PARALLEL).map(fn)));
  }
  return out;
}

// Slurm's own parser on the candidate, in a scratch directory. Catches
// bad numbers/values/unknown keys that parser.validateFile() cannot know.
async function nativeCheck(d, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mff-slurmconf-'));
  const file = path.join(dir, 'slurm.conf');
  try {
    fs.writeFileSync(file, text, { mode: 0o600 });
    const res = await d.runFile(config.scontrolBin, ['show', 'config'], { env: { SLURM_CONF: file }, timeout: 20000 });
    if (res.success) return { errors: [], warnings: [] };
    const lines = (res.stderr || res.detail).split('\n').map(l => l.replace(/^scontrol: /, '').trim()).filter(Boolean);
    const parseProblem = lines.filter(l => /(Parse error|not a valid|Bad value|unrecognized key|Unable to process configuration|invalid|Invalid)/i.test(l));
    if (parseProblem.length) return { errors: parseProblem.slice(0, 8).map(l => `Slurm rejected the file: ${l}`), warnings: [] };
    return { errors: [], warnings: [`Slurm's own syntax check could not complete: ${lines.slice(0, 2).join(' | ') || 'no output'}`] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function readController(d, file) {
  requireSsh();
  const cur = await readRemote(d, config.controllerHost, file);
  if (!cur.success) throw new ConfigError(`could not read ${file} from the controller '${config.controllerHost}': ${cur.detail}`, 502);
  return cur;
}

async function listFiles(deps = {}) {
  const d = { ...defaultDeps, ...deps };
  requireSsh();
  const files = [];
  for (const file of config.confFiles) {
    const cur = await readRemote(d, config.controllerHost, file);
    files.push({
      file,
      exists: cur.exists,
      content: cur.content,
      sha: sha(cur.content),
      error: cur.success ? null : cur.detail
    });
  }
  return { controllerHost: config.controllerHost, confDir: config.confDir, files };
}

function describeAction(action) {
  return {
    none: 'No daemon action needed (only comments/whitespace changed): the files are just distributed.',
    reconfigure: 'scontrol reconfigure on the controller.',
    restart: 'Restart slurmctld on the controller, wait for it, then restart slurmd on every node (rolling, 5 at a time).'
  }[action];
}

async function previewChange({ file, content }, deps = {}) {
  const d = { ...defaultDeps, ...deps };
  confPath(file);
  if (typeof content !== 'string') throw new ConfigError('content must be a string');
  const cur = await readController(d, file);
  const text = parser.normaliseText(content);
  const check = parser.validateFile(file, text);
  const errors = [...check.errors, ...parser.checkProgramKeys(cur.content, text)];
  const warnings = [...check.warnings];
  if (errors.length === 0 && file === 'slurm.conf' && !/^\s*include\s/im.test(text)) {
    const native = await nativeCheck(d, text);
    errors.push(...native.errors);
    warnings.push(...native.warnings);
  }
  const classification = parser.classifyChange(file, cur.content, text);
  const diff = parser.diffLines(cur.content, text);
  return {
    file,
    baseSha: sha(cur.content),
    newSha: sha(text),
    exists: cur.exists,
    diff,
    errors,
    warnings,
    action: diff.changed ? classification.action : 'none',
    actionDescription: describeAction(diff.changed ? classification.action : 'none'),
    reasons: classification.reasons,
    canApply: errors.length === 0 && diff.changed
  };
}

function isUnhealthy(node) {
  return slurmCli.isProblemState(node.state) || node.state.includes('NOT_RESPONDING');
}

async function waitForController(d, attempts) {
  for (let i = 0; i < attempts; i++) {
    const res = await d.runFile(config.scontrolBin, ['ping'], { timeout: 15000 });
    if (res.success && /\bUP\b/.test(res.stdout || res.detail)) return true;
    await d.sleep(config.healthPollMs);
  }
  return false;
}

// Controller answers and every node that was healthy before (and is still
// defined) is healthy again. Returns { ok, problems }.
async function waitForHealth(d, baselineHealthy, stillDefined, attempts) {
  let problems = ['no health check ran'];
  for (let i = 0; i < attempts; i++) {
    problems = [];
    const ping = await d.runFile(config.scontrolBin, ['ping'], { timeout: 15000 });
    if (!(ping.success && /\bUP\b/.test(ping.stdout || ping.detail))) {
      problems.push('slurmctld does not answer `scontrol ping`');
    } else {
      try {
        const nodes = await d.getNodes();
        const byName = new Map(nodes.map(n => [n.name, n]));
        for (const name of baselineHealthy) {
          const n = byName.get(name);
          if (!n) { if (stillDefined(name)) problems.push(`node ${name} is missing from slurmctld`); }
          else if (isUnhealthy(n)) problems.push(`node ${name} is ${n.state}`);
        }
      } catch (err) {
        problems.push(`could not list nodes: ${err.message}`);
      }
    }
    if (problems.length === 0) return { ok: true, problems };
    await d.sleep(config.healthPollMs);
  }
  return { ok: false, problems };
}

function newHostNames(text) {
  const names = [];
  for (const { pairs } of parser.parse(text).entries) {
    if (pairs[0].key.toLowerCase() === 'nodename') {
      try { names.push(...parser.expandHostlist(pairs[0].value)); } catch (err) { /* validated earlier */ }
    }
  }
  return names;
}

async function insertChange(pool, row) {
  const conn = await pool.getConnection();
  try {
    const res = await conn.query(
      `INSERT INTO slurm_config_change
       (file_name, status, action, user_id, username, before_content, after_content, before_sha, after_sha, diff_text, parent_change_id)
       VALUES (?, 'applying', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.file, row.action, row.user.id, row.user.username, row.before, row.after, sha(row.before), sha(row.after), row.diffText, row.parentChangeId || null]
    );
    return Number(res.insertId);
  } finally {
    conn.release();
  }
}

async function finishChange(pool, id, status, steps, detail) {
  try {
    const conn = await pool.getConnection();
    try {
      await conn.query(
        'UPDATE slurm_config_change SET status = ?, steps = ?, detail = ?, finished_at = NOW() WHERE id = ?',
        [status, JSON.stringify(steps), detail, id]
      );
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error(`[slurm] failed to update config change ${id}: ${err.message}`);
  }
}

function diffToText(diff) {
  return diff.hunks.map(h => h.lines.map(l => `${l.t}${l.text}`).join('\n')).join('\n...\n');
}

// Applies one file change end to end. Returns { status, changeId, action,
// steps, detail, skippedHosts } where status is 'applied', 'rolled_back' or
// 'rollback_failed'. Throws ConfigError (HTTP 4xx/5xx) only for problems
// found BEFORE anything on the cluster was touched.
async function applyChange({ file, content, baseSha, mode = 'auto', user, pool, parentChangeId }, deps = {}) {
  const d = { ...defaultDeps, ...deps };
  confPath(file);
  if (!['auto', 'reconfigure', 'restart'].includes(mode)) throw new ConfigError(`mode must be auto, reconfigure or restart`);
  if (busy) throw new ConfigError('another config change is already in progress', 409);
  busy = true;
  const steps = [];
  const step = (name, ok, detail = '') => steps.push({ step: name, ok, detail, at: new Date().toISOString() });
  let changeId = null;
  try {
    requireSsh();
    const text = parser.normaliseText(content);
    const cur = await readController(d, file);
    if (baseSha && baseSha !== sha(cur.content)) {
      throw new ConfigError(`${file} on the controller changed after you opened it - reload it and redo your edit.`, 409);
    }
    const check = parser.validateFile(file, text);
    const errors = [...check.errors, ...parser.checkProgramKeys(cur.content, text)];
    if (!errors.length && file === 'slurm.conf' && !/^\s*include\s/im.test(text)) errors.push(...(await nativeCheck(d, text)).errors);
    if (errors.length) throw new ConfigError(`validation failed: ${errors.join('; ')}`, 400, { errors });
    const diff = parser.diffLines(cur.content, text);
    if (!diff.changed) throw new ConfigError('no changes to apply');
    const classification = parser.classifyChange(file, cur.content, text);
    let action = classification.action;
    if (mode === 'restart') action = 'restart';
    else if (mode === 'reconfigure' && action === 'restart') {
      throw new ConfigError(`this change needs a restart (${classification.reasons.join('; ')}) - a plain reconfigure would leave it half-applied`);
    } else if (mode === 'reconfigure' && action === 'none') action = 'reconfigure';

    // Baseline + reachability BEFORE touching anything.
    const live = await d.getNodes();
    const baselineHealthy = new Set(live.filter(n => !isUnhealthy(n)).map(n => n.name));
    const liveByName = new Map(live.map(n => [n.name, n]));
    const nodeNames = [...new Set([...live.map(n => n.name), ...newHostNames(text)])];
    const allHosts = [...new Set([config.controllerHost, ...nodeNames])];
    const snapshot = new Map();
    const unreachableHealthy = [];
    const skipped = [];
    const reads = await inBatches(allHosts, host => readRemote(d, host, file));
    for (const r of reads) {
      if (r.success) { snapshot.set(r.host, r); continue; }
      const known = liveByName.get(r.host);
      if (r.host !== config.controllerHost && known && isUnhealthy(known)) skipped.push({ host: r.host, detail: r.detail });
      else unreachableHealthy.push(`${r.host}: ${r.detail}`);
    }
    if (unreachableHealthy.length) {
      throw new ConfigError(`cannot reach host(s) over SSH, nothing was changed: ${unreachableHealthy.join('; ')}`, 502);
    }
    step('preflight', true, `${snapshot.size} host(s) reachable${skipped.length ? `, ${skipped.length} down node(s) skipped (they keep the old file until fixed by hand): ${skipped.map(s => s.host).join(', ')}` : ''}`);

    changeId = await insertChange(pool, { file, action, user, before: cur.content, after: text, diffText: diffToText(diff), parentChangeId });
    step('backup', true, `previous ${file} saved in the module database as change #${changeId}`);

    const targets = [...snapshot.keys()];
    const written = [];
    let phase = 'write';
    const restoreFiles = async () => {
      const results = await inBatches(written, async host => {
        const before = snapshot.get(host);
        return writeRemote(d, host, file, before.content);
      });
      for (const r of results) step(`restore ${r.host}`, r.success, r.detail);
      return results.every(r => r.success);
    };

    const failAndRollback = async reason => {
      step('failure', false, reason);
      let restored = true;
      let healthy = false;
      let detail = '';
      try {
        restored = await restoreFiles();
        if (restored && phase !== 'write') {
          if (action === 'restart') {
            const r = await d.sshExec(config.controllerHost, config.restartMasterCmd, { timeout: 60000 });
            step('rollback: restart slurmctld', r.success, r.detail);
            await waitForController(d, Math.ceil(config.healthTimeoutMs / config.healthPollMs));
            const nodeHosts = targets.filter(h => h !== config.controllerHost && nodeNames.includes(h));
            const rr = await inBatches(nodeHosts, h => d.sshExec(h, config.restartNodeCmd, { timeout: 60000 }));
            for (const x of rr) step(`rollback: restart slurmd ${x.host}`, x.success, x.detail);
          } else {
            const r = await d.runAdmin(config.scontrolBin, ['reconfigure'], { timeout: 60000 });
            step('rollback: scontrol reconfigure', r.success, r.detail);
          }
        }
        const oldDefined = new Set(newHostNames(cur.content));
        const health = await waitForHealth(d, baselineHealthy, name => (file === 'slurm.conf' ? oldDefined.has(name) : true), Math.ceil(config.healthTimeoutMs / config.healthPollMs));
        healthy = health.ok;
        step('rollback: health check', health.ok, health.ok ? 'cluster healthy again' : health.problems.join('; '));
      } catch (err) {
        step('rollback error', false, err.message);
        detail = err.message;
      }
      const status = restored && healthy ? 'rolled_back' : 'rollback_failed';
      const finalDetail = status === 'rolled_back'
        ? `Change failed and was rolled back automatically: ${reason}`
        : `CHANGE FAILED AND ROLLBACK DID NOT FULLY SUCCEED - check the cluster by hand. The previous ${file} is stored as change #${changeId} in the Config tab history. Original failure: ${reason}${detail ? `; rollback error: ${detail}` : ''}`;
      await finishChange(pool, changeId, status, steps, finalDetail);
      return { status, changeId, action, steps, detail: finalDetail, skippedHosts: skipped };
    };

    // 1. distribute (controller first, then nodes)
    const order = [config.controllerHost, ...targets.filter(h => h !== config.controllerHost)];
    for (let i = 0; i < order.length; i += i === 0 ? 1 : MAX_PARALLEL) {
      const batch = order.slice(i, i + (i === 0 ? 1 : MAX_PARALLEL));
      const res = await Promise.all(batch.map(h => writeRemote(d, h, file, text)));
      for (const r of res) {
        step(`write ${r.host}`, r.success, r.detail);
        if (r.touched) written.push(r.host);
      }
      const bad = res.filter(r => !r.success);
      if (bad.length) return await failAndRollback(`could not write ${file} on ${bad.map(b => b.host).join(', ')}: ${bad.map(b => b.detail).join('; ')}`);
    }

    // 2. make it effective
    phase = 'apply';
    if (action === 'reconfigure') {
      const r = await d.runAdmin(config.scontrolBin, ['reconfigure'], { timeout: 60000 });
      step('scontrol reconfigure', r.success, r.detail);
      if (!r.success) return await failAndRollback(`scontrol reconfigure failed: ${r.detail}`);
    } else if (action === 'restart') {
      const r = await d.sshExec(config.controllerHost, config.restartMasterCmd, { timeout: 60000 });
      step('restart slurmctld', r.success, r.detail);
      if (!r.success) return await failAndRollback(`restarting slurmctld failed: ${r.detail}`);
      const up = await waitForController(d, Math.ceil(config.healthTimeoutMs / config.healthPollMs));
      step('wait for slurmctld', up, up ? 'answering' : 'did not answer in time');
      if (!up) return await failAndRollback('slurmctld did not come back after the restart');
      const nodeHosts = targets.filter(h => h !== config.controllerHost && nodeNames.includes(h));
      const rr = await inBatches(nodeHosts, h => d.sshExec(h, config.restartNodeCmd, { timeout: 60000 }));
      for (const x of rr) step(`restart slurmd ${x.host}`, x.success, x.detail);
      const failedNodes = rr.filter(x => !x.success);
      if (failedNodes.length) return await failAndRollback(`slurmd restart failed on ${failedNodes.map(x => x.host).join(', ')}`);
    } else {
      step('no daemon action', true, 'only comments/whitespace changed');
    }

    // 3. health
    const defined = new Set(newHostNames(text));
    const health = await waitForHealth(d, baselineHealthy, name => (file === 'slurm.conf' ? defined.has(name) : true), Math.ceil(config.healthTimeoutMs / config.healthPollMs));
    step('health check', health.ok, health.ok ? 'slurmctld answers and every previously-healthy node is healthy' : health.problems.join('; '));
    if (!health.ok) return await failAndRollback(`cluster not healthy after the change: ${health.problems.join('; ')}`);

    const okDetail = `Applied ${file} (${action === 'none' ? 'no daemon action' : action}) on ${targets.length} host(s)${skipped.length ? `; ${skipped.length} down node(s) skipped` : ''}.`;
    await finishChange(pool, changeId, 'applied', steps, okDetail);
    return { status: 'applied', changeId, action, steps, detail: okDetail, skippedHosts: skipped };
  } catch (err) {
    if (changeId !== null && !(err instanceof ConfigError)) {
      step('error', false, err.message);
      await finishChange(pool, changeId, 'rollback_failed', steps, `unexpected error after changes started: ${err.message} - check the cluster by hand; previous file is stored as change #${changeId}`);
    }
    throw err;
  } finally {
    busy = false;
  }
}

async function markInterrupted(pool) {
  try {
    const conn = await pool.getConnection();
    try {
      await conn.query(
        `UPDATE slurm_config_change SET status = 'interrupted', finished_at = NOW(),
           detail = 'The backend stopped while this change was being applied - check the cluster and the file on every host by hand.'
         WHERE status = 'applying'`
      );
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error(`[slurm] could not mark interrupted config changes: ${err.message}`);
  }
}

async function listChanges(pool, limit = 50) {
  const conn = await pool.getConnection();
  try {
    return await conn.query(
      `SELECT id, file_name AS fileName, status, action, username, detail, created_at AS createdAt, finished_at AS finishedAt,
              parent_change_id AS parentChangeId
       FROM slurm_config_change ORDER BY id DESC LIMIT ?`,
      [Math.min(Math.max(Number(limit) || 50, 1), 200)]
    );
  } finally {
    conn.release();
  }
}

async function getChange(pool, id) {
  const conn = await pool.getConnection();
  try {
    const rows = await conn.query(
      `SELECT id, file_name AS fileName, status, action, user_id AS userId, username, before_content AS beforeContent,
              after_content AS afterContent, before_sha AS beforeSha, after_sha AS afterSha, diff_text AS diffText,
              steps, detail, created_at AS createdAt, finished_at AS finishedAt, parent_change_id AS parentChangeId
       FROM slurm_config_change WHERE id = ?`,
      [id]
    );
    if (!rows[0]) return null;
    const row = rows[0];
    try { row.steps = row.steps ? JSON.parse(row.steps) : []; } catch (e) { row.steps = []; }
    return row;
  } finally {
    conn.release();
  }
}

module.exports = {
  ConfigError, listFiles, previewChange, applyChange, markInterrupted, listChanges, getChange, sha, describeAction,
  // used by slurmRecover.js to bring one node's copy back in line
  readRemote, writeRemote
};
