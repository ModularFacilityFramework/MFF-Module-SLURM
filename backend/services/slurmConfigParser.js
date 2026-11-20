// Parsing, validating, diffing and classifying Slurm config files
// (slurm.conf, gres.conf) for the Config tab. Pure functions - no I/O -
// so every rule here is unit-testable (test/configParser.test.js).
//
// What this does NOT replace: Slurm's own parser. slurmConfigApply.js also
// runs `scontrol show config` against the candidate file (SLURM_CONF=...)
// which catches syntax/value errors this file can't know about (bad
// numbers, unknown keys). What THIS file adds are the semantic checks that
// Slurm's parser lets through but that take a cluster down at restart:
// partitions naming nodes that don't exist, GRES used but not declared,
// two default partitions, and so on.
const MAX_BYTES = 256 * 1024;
const MAX_LINES = 5000;

// Keys whose value is a program or plugin that slurmctld/slurmd run as
// root. Editing them from a web page would make "administrator role in the
// app" equal "arbitrary code as root on every node", so a change to any of
// them is refused here (they stay editable on the hosts themselves).
const PROGRAM_KEYS = new Set([
  'prolog', 'epilog', 'prologslurmctld', 'epilogslurmctld', 'taskprolog', 'taskepilog',
  'srunprolog', 'srunepilog', 'healthcheckprogram', 'resumeprogram', 'suspendprogram',
  'resumefailprogram', 'mailprog', 'rebootprogram', 'unkillablestepprogram',
  'slurmctldprimaryonprog', 'slurmctldprimaryoffprog', 'jobsubmitplugins', 'cliplugins',
  'plugstackconfig', 'jobcompscript', 'resvprologslurmctld', 'resvepilogslurmctld',
  'burstbuffertype', 'include'
]);

// Changing any of these needs a daemon restart; `scontrol reconfigure`
// does not apply them (or applies them unreliably).
const RESTART_KEYS = new Set([
  'grestypes', 'selecttype', 'selecttypeparameters', 'taskplugin', 'taskpluginparam',
  'proctracktype', 'authtype', 'authalttypes', 'cryptotype', 'slurmctldhost',
  'controlmachine', 'controladdr', 'backupcontroller', 'slurmctldport', 'slurmdport',
  'clustername', 'slurmuser', 'slurmduser', 'statesavelocation', 'slurmdspooldir',
  'accountingstoragetype', 'accountingstoragehost', 'accountingstorageport',
  'accountingstoragetres', 'schedulertype', 'switchtype', 'topologyplugin',
  'jobacctgathertype', 'mpidefault', 'launchparameters'
]);

const STRUCT_KEYS = new Set(['nodename', 'partitionname', 'nodeset']);

function normaliseText(text) {
  let out = String(text).replace(/\r\n?/g, '\n');
  if (!out.endsWith('\n')) out += '\n';
  return out;
}

function stripComment(line) {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === '#' && !inQuote) return line.slice(0, i);
  }
  return line;
}

// Joins backslash continuations, strips comments, drops blank lines.
function logicalLines(text) {
  const raw = String(text).split('\n');
  const out = [];
  let buffer = null;
  let startLine = 0;
  raw.forEach((original, idx) => {
    let line = stripComment(original).replace(/\s+$/, '');
    const continues = line.endsWith('\\');
    if (continues) line = line.slice(0, -1);
    if (buffer === null) { buffer = ''; startLine = idx + 1; }
    buffer += (buffer ? ' ' : '') + line.trim();
    if (!continues) {
      if (buffer.trim()) out.push({ lineNo: startLine, text: buffer.trim() });
      buffer = null;
    }
  });
  if (buffer && buffer.trim()) out.push({ lineNo: startLine, text: buffer.trim() });
  return out;
}

const PAIR_RE = /([A-Za-z][A-Za-z0-9_]*)=("[^"]*"|\S*)/g;

function tokenize(text) {
  const pairs = [];
  let consumed = 0;
  let m;
  PAIR_RE.lastIndex = 0;
  while ((m = PAIR_RE.exec(text)) !== null) {
    const gap = text.slice(consumed, m.index).trim();
    if (gap) return { pairs, bad: gap };
    pairs.push({ key: m[1], value: m[2].replace(/^"|"$/g, '') });
    consumed = m.index + m[0].length;
  }
  const tail = text.slice(consumed).trim();
  return { pairs, bad: tail || null };
}

// -> { entries: [{lineNo, pairs}], errors: [string] }
function parse(text) {
  const entries = [];
  const errors = [];
  for (const { lineNo, text: line } of logicalLines(text)) {
    if (/^include\s/i.test(line)) {
      entries.push({ lineNo, pairs: [{ key: 'Include', value: line.replace(/^include\s+/i, '') }] });
      continue;
    }
    const { pairs, bad } = tokenize(line);
    if (bad || pairs.length === 0) {
      errors.push(`line ${lineNo}: cannot parse '${(bad || line).slice(0, 60)}' - expected Key=Value`);
      continue;
    }
    entries.push({ lineNo, pairs });
  }
  return { entries, errors };
}

// Slurm hostlist expression -> array of names. 'a[1-3,7],b' -> a1 a2 a3 a7 b
function expandHostlist(expr) {
  const limit = 100000;
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const c of expr) {
    if (c === '[') depth++;
    if (c === ']') depth--;
    if (depth < 0) throw new Error(`unbalanced ']' in '${expr}'`);
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += c;
  }
  if (depth !== 0) throw new Error(`unbalanced '[' in '${expr}'`);
  parts.push(cur);
  const out = [];
  const expandOne = token => {
    const open = token.indexOf('[');
    if (open < 0) return [token];
    const close = token.indexOf(']', open);
    const prefix = token.slice(0, open);
    const body = token.slice(open + 1, close);
    if (close < 0) throw new Error(`unbalanced '[' in '${expr}'`);
    const suffixes = expandOne(token.slice(close + 1));
    const names = [];
    for (const item of body.split(',')) {
      const range = /^(\d+)-(\d+)$/.exec(item);
      const single = /^\d+$/.test(item);
      if (!range && !single) throw new Error(`bad range '${item}' in '${expr}'`);
      const from = range ? range[1] : item;
      const to = range ? range[2] : item;
      if (Number(to) < Number(from)) throw new Error(`descending range '${item}' in '${expr}'`);
      for (let n = Number(from); n <= Number(to); n++) {
        const label = String(n).padStart(from.length, '0');
        for (const s of suffixes) {
          names.push(prefix + label + s);
          if (names.length > limit) throw new Error(`host list '${expr}' is too large`);
        }
      }
    }
    return names;
  };
  for (const p of parts) {
    if (p === '') throw new Error(`empty host name in '${expr}'`);
    out.push(...expandOne(p));
    if (out.length > limit) throw new Error(`host list '${expr}' is too large`);
  }
  return out;
}

function pairMap(entry) {
  const map = new Map();
  for (const { key, value } of entry.pairs) map.set(key.toLowerCase(), value);
  return map;
}

function validateSlurmConf(text) {
  const errors = [];
  const warnings = [];
  const { entries, errors: parseErrors } = parse(text);
  errors.push(...parseErrors);

  const nodeNames = new Set();
  const nodeSets = new Set();
  const partitions = [];
  const scalars = new Map();
  const gresTypes = [];
  const nodeGres = [];

  for (const entry of entries) {
    const first = entry.pairs[0].key.toLowerCase();
    const map = pairMap(entry);
    if (first === 'include') {
      warnings.push(`line ${entry.lineNo}: Include is used - Slurm's own syntax check is skipped for this file`);
    } else if (first === 'nodename') {
      let names;
      try { names = expandHostlist(entry.pairs[0].value); } catch (err) {
        errors.push(`line ${entry.lineNo}: NodeName: ${err.message}`);
        continue;
      }
      for (const n of names) {
        if (nodeNames.has(n)) errors.push(`line ${entry.lineNo}: node '${n}' is defined more than once`);
        nodeNames.add(n);
      }
      if (map.has('gres')) nodeGres.push({ lineNo: entry.lineNo, value: map.get('gres'), node: entry.pairs[0].value });
    } else if (first === 'nodeset') {
      nodeSets.add(entry.pairs[0].value);
    } else if (first === 'partitionname') {
      partitions.push({ lineNo: entry.lineNo, name: entry.pairs[0].value, map });
    } else {
      for (const { key, value } of entry.pairs) scalars.set(key.toLowerCase(), value);
      if (map.has('grestypes')) gresTypes.push(...map.get('grestypes').split(',').map(s => s.trim()).filter(Boolean));
    }
  }

  if (!scalars.has('slurmctldhost') && !scalars.has('controlmachine')) {
    errors.push('SlurmctldHost is not set');
  }
  if (nodeNames.size === 0) errors.push('no NodeName line defines any node');

  const seenPartitions = new Set();
  let defaults = 0;
  for (const p of partitions) {
    if (seenPartitions.has(p.name)) errors.push(`line ${p.lineNo}: partition '${p.name}' is defined more than once`);
    seenPartitions.add(p.name);
    if (/^yes$/i.test(p.map.get('default') || '')) defaults++;
    const nodes = p.map.get('nodes');
    if (!nodes) {
      errors.push(`line ${p.lineNo}: partition '${p.name}' has no Nodes=`);
      continue;
    }
    if (nodes.toUpperCase() === 'ALL') continue;
    let members;
    try { members = expandHostlist(nodes); } catch (err) {
      errors.push(`line ${p.lineNo}: partition '${p.name}' Nodes: ${err.message}`);
      continue;
    }
    for (const m of members) {
      if (!nodeNames.has(m) && !nodeSets.has(m)) {
        errors.push(`line ${p.lineNo}: partition '${p.name}' lists node '${m}', which no NodeName line defines`);
      }
    }
  }
  if (defaults > 1) errors.push('more than one partition has Default=YES');
  if (partitions.length === 0) warnings.push('no PartitionName line - jobs have nowhere to run');

  if (nodeGres.length) {
    const declared = new Set(gresTypes);
    for (const g of nodeGres) {
      for (const item of g.value.split(',')) {
        const kind = item.split(':')[0].trim();
        if (kind && !declared.has(kind)) {
          errors.push(`line ${g.lineNo}: node ${g.node} uses Gres '${kind}' but GresTypes does not list it`);
        }
      }
    }
  }
  return { errors, warnings };
}

const GRES_ALLOWED_KEYS = new Set([
  'name', 'type', 'file', 'files', 'count', 'cores', 'flags', 'links', 'multiplecount',
  'nodename', 'autodetect', 'multiplefiles'
]);

function validateGresConf(text) {
  const errors = [];
  const warnings = [];
  const { entries, errors: parseErrors } = parse(text);
  errors.push(...parseErrors);
  for (const entry of entries) {
    const map = pairMap(entry);
    for (const { key } of entry.pairs) {
      if (!GRES_ALLOWED_KEYS.has(key.toLowerCase())) errors.push(`line ${entry.lineNo}: unknown gres.conf key '${key}'`);
    }
    const onlyAutoDetect = entry.pairs.length === 1 && map.has('autodetect');
    if (!onlyAutoDetect && !map.has('name')) errors.push(`line ${entry.lineNo}: missing Name=`);
    for (const k of ['file', 'files']) {
      if (map.has(k) && !map.get(k).startsWith('/dev/')) errors.push(`line ${entry.lineNo}: ${k === 'file' ? 'File' : 'Files'} must be a /dev/ path`);
    }
    if (map.has('count') && !/^\d+[KMGT]?$/i.test(map.get('count'))) errors.push(`line ${entry.lineNo}: Count must be a number`);
    if (map.has('nodename')) {
      try { expandHostlist(map.get('nodename')); } catch (err) { errors.push(`line ${entry.lineNo}: NodeName: ${err.message}`); }
    }
  }
  return { errors, warnings };
}

function validateFile(fileName, text) {
  const errors = [];
  const warnings = [];
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) errors.push(`file is larger than ${MAX_BYTES / 1024} KB`);
  if (text.split('\n').length > MAX_LINES) errors.push(`file has more than ${MAX_LINES} lines`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) errors.push('file contains control characters');
  if (errors.length) return { errors, warnings };
  const result = fileName === 'gres.conf' ? validateGresConf(text) : validateSlurmConf(text);
  return { errors: result.errors, warnings: result.warnings };
}

// Program/plugin keys must not differ between the live file and the
// candidate (see PROGRAM_KEYS). Compared on the logical value of every such
// key, not on text, so reordering or comments never trigger it.
function checkProgramKeys(oldText, newText) {
  const collect = text => {
    const map = new Map();
    for (const { pairs } of parse(text).entries) {
      for (const { key, value } of pairs) {
        if (PROGRAM_KEYS.has(key.toLowerCase())) map.set(key.toLowerCase(), value);
      }
    }
    return map;
  };
  const before = collect(oldText || '');
  const after = collect(newText);
  const errors = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(key) !== after.get(key)) {
      errors.push(`'${key}' runs a program or plugin as root and cannot be changed from the app - edit it directly on the hosts`);
    }
  }
  return errors;
}

function canonicalEntries(text) {
  const nodes = new Map();
  const parts = new Map();
  const sets = new Map();
  const scalars = new Map();
  for (const entry of parse(text).entries) {
    const first = entry.pairs[0].key.toLowerCase();
    const canon = entry.pairs.map(p => `${p.key.toLowerCase()}=${p.value}`).join(' ');
    if (first === 'nodename') nodes.set(entry.pairs[0].value, canon);
    else if (first === 'partitionname') parts.set(entry.pairs[0].value, canon);
    else if (first === 'nodeset') sets.set(entry.pairs[0].value, canon);
    else for (const p of entry.pairs) scalars.set(p.key.toLowerCase(), p.value);
  }
  return { nodes, parts, sets, scalars };
}

function mapDiff(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter(k => a.get(k) !== b.get(k)).sort();
}

// What it takes to make a change take effect: nothing (comments only),
// `scontrol reconfigure`, or a restart of slurmctld and every slurmd.
function classifyChange(fileName, oldText, newText) {
  if (fileName === 'gres.conf') {
    const a = logicalLines(oldText || '').map(l => l.text).join('\n');
    const b = logicalLines(newText).map(l => l.text).join('\n');
    return a === b
      ? { action: 'none', reasons: ['only comments or whitespace changed'] }
      : { action: 'restart', reasons: ['gres.conf changed: slurmd must be restarted to re-read GRES definitions'] };
  }
  const before = canonicalEntries(oldText || '');
  const after = canonicalEntries(newText);
  const reasons = [];
  let action = 'none';
  const raise = (level, reason) => {
    const rank = { none: 0, reconfigure: 1, restart: 2 };
    if (rank[level] > rank[action]) action = level;
    reasons.push(reason);
  };
  const nodeDiff = mapDiff(before.nodes, after.nodes);
  if (nodeDiff.length) raise('restart', `node definition changed: ${nodeDiff.join(', ')} (restart slurmctld and slurmd)`);
  const setDiff = mapDiff(before.sets, after.sets);
  if (setDiff.length) raise('restart', `NodeSet changed: ${setDiff.join(', ')}`);
  const partDiff = mapDiff(before.parts, after.parts);
  if (partDiff.length) raise('reconfigure', `partition changed: ${partDiff.join(', ')}`);
  for (const key of mapDiff(before.scalars, after.scalars)) {
    raise(RESTART_KEYS.has(key) ? 'restart' : 'reconfigure', `${key} changed${RESTART_KEYS.has(key) ? ' (needs a restart)' : ''}`);
  }
  if (action === 'none') reasons.push('only comments or whitespace changed');
  return { action, reasons };
}

// Line diff (LCS) -> hunks with 3 lines of context.
function diffLines(oldText, newText, context = 3) {
  const a = (oldText || '').split('\n');
  const b = newText.split('\n');
  if (a[a.length - 1] === '') a.pop();
  if (b[b.length - 1] === '') b.pop();
  const n = a.length;
  const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', text: a[i], a: i + 1, b: j + 1 }); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) { ops.push({ t: '-', text: a[i], a: i + 1, b: null }); i++; }
    else { ops.push({ t: '+', text: b[j], a: null, b: j + 1 }); j++; }
  }
  while (i < n) { ops.push({ t: '-', text: a[i], a: i + 1, b: null }); i++; }
  while (j < m) { ops.push({ t: '+', text: b[j], a: null, b: j + 1 }); j++; }

  const changedIdx = ops.map((o, idx) => (o.t === ' ' ? -1 : idx)).filter(idx => idx >= 0);
  const hunks = [];
  let current = null;
  for (const idx of changedIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    if (current && start <= current.end + 1) current.end = end;
    else { current = { start, end }; hunks.push(current); }
  }
  return {
    changed: changedIdx.length > 0,
    added: ops.filter(o => o.t === '+').length,
    removed: ops.filter(o => o.t === '-').length,
    hunks: hunks.map(h => ({ lines: ops.slice(h.start, h.end + 1) }))
  };
}

module.exports = {
  MAX_BYTES, PROGRAM_KEYS, RESTART_KEYS, STRUCT_KEYS,
  normaliseText, logicalLines, parse, expandHostlist, validateFile, validateSlurmConf,
  validateGresConf, checkProgramKeys, classifyChange, diffLines
};
