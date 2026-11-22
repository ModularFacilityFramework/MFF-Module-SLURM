// gres.conf on a node against the GPUs the node really has (the device files
// /dev/nvidiaN and nvidia-smi's names). A gres.conf that names a device that
// does not exist (a GPU that moved after a driver/kernel change, a card
// removed) makes slurmd die at start with "fatal: can't stat gres.conf file
// /dev/nvidia7", and a node whose slurmd cannot start stays DOWN/not
// responding forever. This file only works on text: parsing, comparing and
// building the corrected file; reading the node and writing it back is
// slurmRecover.js (same SSH/sudo path as the rest of Recover).
//
// Nothing is guessed: a corrected file is only marked auto-applicable when
//   - the lines to change are lines for exactly this node (not a shared
//     NodeName pattern or a line for all nodes),
//   - the GPU names are known (nvidia-smi answered) and agree with the Type
//     of every line that moves to another device, or the regenerated file
//     gives exactly the per-type counts slurm.conf declares for the node.
// Anything else comes back as a proposal only.

function parseKeyValues(line) {
  const out = {};
  for (const token of line.trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq > 0) out[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return out;
}

// "gpu[1-3,5]x" -> every name it stands for; plain names pass through.
function expandHostlist(spec) {
  const names = [];
  for (const part of String(spec).match(/[^,[]+(?:\[[^\]]*\][^,[]*)?/g) || []) {
    const m = part.match(/^([^[]*)\[([^\]]*)\](.*)$/);
    if (!m) { names.push(part); continue; }
    for (const range of m[2].split(',')) {
      const r = range.match(/^(\d+)-(\d+)$/);
      if (r) {
        const width = r[1].length;
        for (let i = Number(r[1]); i <= Number(r[2]) && i < Number(r[1]) + 5000; i++) names.push(`${m[1]}${String(i).padStart(width, '0')}${m[3]}`);
      } else names.push(`${m[1]}${range}${m[3]}`);
    }
  }
  return names;
}

function nodeMatches(spec, node) {
  return expandHostlist(spec).some(n => n.toLowerCase() === String(node).toLowerCase());
}

// "/dev/nvidia0", "/dev/nvidia[0-3]", "/dev/nvidia0,/dev/nvidia2" -> [0,2]...
function expandDevices(fileSpec) {
  const nums = [];
  for (const name of expandHostlist(fileSpec)) {
    const m = name.match(/^\/dev\/nvidia(\d+)$/);
    if (m) nums.push(Number(m[1]));
  }
  return nums;
}

// Lines of the file that configure GPUs for this node.
function parseGresConf(text, node) {
  const lines = String(text || '').split('\n');
  const entries = [];
  let autodetect = false;
  lines.forEach((raw, index) => {
    const body = raw.replace(/#.*/, '').trim();
    if (!body) return;
    const kv = parseKeyValues(body);
    if (kv.AutoDetect && !kv.Name) { autodetect = kv.AutoDetect !== 'off'; return; }
    if (kv.NodeName && !nodeMatches(kv.NodeName, node)) return;
    if (kv.Name !== 'gpu' || !kv.File) return;
    entries.push({
      index, raw, nodeName: kv.NodeName || '', type: kv.Type || '', fileSpec: kv.File,
      devices: expandDevices(kv.File),
      exactNode: !!kv.NodeName && kv.NodeName.toLowerCase() === String(node).toLowerCase() && !/[[,]/.test(kv.NodeName),
      other: Object.keys(kv).filter(k => !['NodeName', 'Name', 'Type', 'File'].includes(k))
    });
  });
  return { lines, entries, autodetect };
}

// "NVIDIA GeForce RTX 3090" -> rtx_3090; "NVIDIA RTX A5000" -> rtx_a5000;
// a configured type "nvidia_rtx_a5000" -> rtx_a5000 (same way).
function normaliseType(name) {
  return String(name || '').toLowerCase()
    .replace(/\bnvidia\b/g, ' ').replace(/\bgeforce\b/g, ' ').replace(/nvidia_/g, ' ')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function typeMatchesName(type, gpuName) {
  const t = normaliseType(type);
  const n = normaliseType(gpuName);
  return !!t && !!n && (t === n || n.includes(t) || t.includes(n));
}

// 'gpu:rtx_a5000:3,gpu:rtx_3090:4' -> { rtx_a5000: 3, rtx_3090: 4 }; 'gpu:7' -> { '': 7 }
function parseGresCounts(gres) {
  const counts = {};
  for (const entry of String(gres || '').split(',')) {
    const parts = entry.replace(/\(.*?\)/g, '').trim().split(':');
    if (parts[0] !== 'gpu') continue;
    const last = parts[parts.length - 1];
    const count = /^\d+$/.test(last) && parts.length > 1 ? Number(last) : 1;
    const type = parts.length >= 3 ? parts.slice(1, -1).join(':') : '';
    counts[type] = (counts[type] || 0) + count;
  }
  return counts;
}

function sameCounts(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

// The Gres= value the node should declare for the GPUs it really has: models
// from nvidia-smi, spelled like slurm.conf already spells them when it is the
// same model, e.g. "gpu:rtx_a5000:3,gpu:rtx_3090:4".
function gresFromDevices(present, names, expectedGres) {
  const known = Object.keys(parseGresCounts(expectedGres)).filter(Boolean);
  const order = [];
  const counts = {};
  present.forEach(n => {
    const norm = normaliseType(names.get(n));
    const spelled = known.find(k => normaliseType(k) === norm) || norm;
    if (!(spelled in counts)) { counts[spelled] = 0; order.push(spelled); }
    counts[spelled] += 1;
  });
  return order.map(t => `gpu:${t}:${counts[t]}`).join(',');
}

// The node's NodeName line in slurm.conf with Gres= replaced. null when there
// is no single line just for this node (a shared pattern is not edited).
function replaceNodeGres(confText, node, newGres) {
  const lines = String(confText || '').split('\n');
  const hits = lines.map((raw, i) => ({ raw, i })).filter(({ raw }) => {
    const m = raw.match(/^\s*NodeName=(\S+)/);
    return m && m[1].toLowerCase() === String(node).toLowerCase();
  });
  if (hits.length !== 1) return null;
  const { raw, i } = hits[0];
  const oldGres = (raw.match(/\bGres=(\S+)/) || [])[1] || '';
  const newLine = oldGres ? raw.replace(/\bGres=\S+/, `Gres=${newGres}`) : raw.replace(/\s*$/, ` Gres=${newGres}`);
  const out = lines.slice();
  out[i] = newLine;
  return { oldLine: raw, newLine, oldGres, newGres, content: out.join('\n') };
}

const dev = n => `/dev/nvidia${n}`;
const list = nums => nums.map(dev).join(', ');

// present: sorted device numbers found under /dev; names: Map(index -> GPU
// name from nvidia-smi, may be empty); slurmGres: the node's Gres string from
// slurm.conf / scontrol.
function analyse({ text, node, present, names, slurmGres }) {
  const parsed = parseGresConf(text, node);
  const result = { status: 'ok', missing: [], unconfigured: [], configured: 0, present: present.length, expectedTotal: 0, countChange: false, summary: '', proposal: null, autoApply: false, notes: [], parsed };
  if (parsed.autodetect) {
    result.summary = 'gres.conf uses AutoDetect, so the devices are found by Slurm itself';
    return result;
  }
  const configured = parsed.entries.flatMap(e => e.devices);
  result.configured = configured.length;
  result.missing = configured.filter(n => !present.includes(n));
  result.unconfigured = present.filter(n => !configured.includes(n));
  const expected = parseGresCounts(slurmGres);
  const expectedTotal = Object.values(expected).reduce((a, b) => a + b, 0);
  result.expectedTotal = expectedTotal;
  // The card count itself changed (a card removed for repair, or back again):
  // slurm.conf's Gres= and gres.conf must then change together.
  result.countChange = expectedTotal > 0 && present.length !== expectedTotal;
  const countProblem = expectedTotal > 0 && configured.length !== expectedTotal && present.length === expectedTotal;
  if (!result.missing.length && !result.unconfigured.length && !countProblem) {
    result.summary = `gres.conf lists ${configured.length} GPU device(s) and all of them exist (${list(configured)})`;
    result.consistent = `slurm.conf declares ${expectedTotal} GPU(s) (${slurmGres}), gres.conf lists ${configured.length}, the node has ${present.length}`;
    return result;
  }
  result.status = 'mismatch';
  result.summary = [
    result.missing.length ? `gres.conf names device(s) that do not exist on the node: ${list(result.missing)}` : '',
    result.unconfigured.length ? `GPU device(s) present but not in gres.conf: ${list(result.unconfigured)}` : '',
    countProblem ? `gres.conf has ${configured.length} GPU(s), slurm.conf expects ${expectedTotal}, the node has ${present.length}` : ''
  ].filter(Boolean).join('; ');

  // (a) smallest change: a line whose device is gone moves to the device that
  // is present but unused. Only for single-device lines, same count both ways.
  const movable = parsed.entries.filter(e => e.devices.length === 1 && result.missing.includes(e.devices[0]));
  if (!result.countChange && result.missing.length && result.missing.length === result.unconfigured.length && movable.length === result.missing.length) {
    const lines = parsed.lines.slice();
    const reasons = [];
    let verified = names.size > 0;
    let exact = true;
    movable.forEach((entry, i) => {
      const target = result.unconfigured[i];
      const gpuName = names.get(target);
      if (!gpuName || !entry.type) verified = false;
      else if (!typeMatchesName(entry.type, gpuName)) verified = false;
      if (!entry.exactNode) exact = false;
      lines[entry.index] = entry.raw.replace(/File=\S+/, `File=${dev(target)}`);
      reasons.push(`${dev(entry.devices[0])} -> ${dev(target)}${gpuName ? ` (${gpuName})` : ''}`);
    });
    result.proposal = { how: 'replace', content: lines.join('\n'), reasons };
    result.autoApply = verified && exact;
    if (!verified) result.notes.push('the GPU name of a moved device does not match the Type of its line (or nvidia-smi gave no names), so this is only a proposal');
    if (!exact) result.notes.push('a changed line is not for this node alone, so this is only a proposal');
    return result;
  }

  // (b) rebuild the GPU lines from the devices that exist, types from nvidia-smi.
  if (names.size && present.every(n => names.has(n))) {
    const generated = present.map(n => `NodeName=${node} Name=gpu Type=${normaliseType(names.get(n))} File=${dev(n)}`);
    const keep = parsed.lines.map((l, i) => ({ l, i })).filter(({ i }) => !parsed.entries.some(e => e.index === i));
    const firstAt = parsed.entries.length ? parsed.entries[0].index : parsed.lines.length;
    const out = [];
    let inserted = false;
    keep.forEach(({ l, i }) => {
      if (!inserted && i > firstAt) { out.push(...generated); inserted = true; }
      out.push(l);
    });
    if (!inserted) {
      while (out.length && out[out.length - 1] === '') out.pop();
      out.push(...generated, '');
    }
    const counts = {};
    present.forEach(n => { const t = normaliseType(names.get(n)); counts[t] = (counts[t] || 0) + 1; });
    const normExpected = {};
    Object.entries(expected).forEach(([t, c]) => { const k = normaliseType(t); normExpected[k] = (normExpected[k] || 0) + c; });
    const countsAgree = sameCounts(counts, normExpected);
    // the generated Type must be exactly what slurm.conf calls the model
    const typesExact = Object.keys(counts).every(t => Object.keys(expected).includes(t));
    result.proposal = { how: 'regenerate', content: out.join('\n'), reasons: [`one line per existing device (${list(present)}) with the Type taken from nvidia-smi`] };
    result.autoApply = countsAgree && typesExact && parsed.entries.every(e => e.exactNode) && present.length > 0;
    if (!countsAgree) result.notes.push(`the GPUs found (${Object.entries(counts).map(([t, c]) => `${t}:${c}`).join(', ') || 'none'}) differ from what slurm.conf declares (${slurmGres || 'no gpu'}) - slurm.conf's Gres line for this node needs changing too (Config tab), so this is only a proposal`);
    else if (!typesExact) result.notes.push('the GPU model names from nvidia-smi are not spelled like the Types in slurm.conf, so this is only a proposal');
    if (!parsed.entries.every(e => e.exactNode)) result.notes.push('some GPU lines are shared with other nodes, so this is only a proposal');
    return result;
  }

  result.notes.push('nvidia-smi gave no GPU list, so no corrected file can be built');
  return result;
}

// Alternative without any device list.
const AUTODETECT_ALTERNATIVE = 'Alternative that never goes stale: replace the GPU lines with a single line "AutoDetect=nvidia" (or "AutoDetect=nvml" where slurmd was built with NVML) - slurmd then finds the GPUs itself (slurm.conf still needs the Gres= counts).';

module.exports = {
  parseGresConf, expandHostlist, nodeMatches, expandDevices, normaliseType, typeMatchesName,
  parseGresCounts, gresFromDevices, replaceNodeGres, analyse, AUTODETECT_ALTERNATIVE
};
