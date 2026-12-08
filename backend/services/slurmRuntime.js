// Runtime (non-persistent) partition and node changes via `scontrol update`,
// run as the configured admin identity. Same plan shape as
// slurmAccounting.js: each planner validates against the LIVE partition /
// node list, returns the exact command(s) plus the "before" state, and the
// caller shows it (dryRun) or runs it (slurmAccounting.executePlan).
//
// These changes live only in slurmctld's memory - a slurmctld restart
// returns partitions to whatever slurm.conf says. The Config tab is the
// persistent counterpart.
const config = require('../config/slurmConfig');
const slurmCli = require('./slurmCli');
const V = require('./slurmValidate');
const holds = require('./slurmHolds');

const PARTITION_STATES = ['UP', 'DOWN', 'DRAIN', 'INACTIVE'];

function cmd(...args) {
  return { bin: config.scontrolBin, args: ['update', ...args] };
}

async function getRawPartitions() {
  const data = await slurmCli.runJson(config.scontrolBin, ['show', 'partition', '--json']);
  if (!Array.isArray(data.partitions)) {
    throw new Error(`unexpected 'scontrol show partition --json' shape - no 'partitions' array`);
  }
  return data.partitions;
}

function minutesToTime(wrapped) {
  if (!wrapped || wrapped.infinite || !wrapped.set) return 'INFINITE';
  return String(wrapped.number);
}

// Current editable fields of each partition, for the Runtime tab: raw
// configured state (not the synthetic "all nodes down" one getPartitions()
// reports), MaxTime in minutes, and the member node names.
async function listPartitionsEditable() {
  const [raw, nodes] = await Promise.all([getRawPartitions(), slurmCli.getNodes()]);
  return raw.map(p => ({
    name: p.name,
    state: Array.isArray(p.partition && p.partition.state) ? p.partition.state.join('+') : 'UNKNOWN',
    maxTime: minutesToTime(p.maximums && p.maximums.time),
    nodes: nodes.filter(n => n.partitions.includes(p.name)).map(n => n.name)
  })).sort((a, b) => a.name.localeCompare(b.name));
}

async function planPartitionUpdate({ partition, state, maxTime, nodes }) {
  const name = V.name(partition, 'partition');
  const all = await listPartitionsEditable();
  const current = all.find(p => p.name === name);
  if (!current) throw new V.ValidationError(`unknown partition '${name}'`);
  const liveNodes = await slurmCli.getNodes();
  const tokens = [];
  const changes = [];
  const warnings = ['Runtime change only: slurmctld forgets it on restart unless slurm.conf is changed too (Config tab).'];

  if (state !== undefined) {
    const s = V.oneOf(String(state).toUpperCase(), PARTITION_STATES, 'state');
    if (s !== current.state) {
      tokens.push(`State=${s}`);
      changes.push({ field: 'state', from: current.state, to: s });
    }
  }
  if (maxTime !== undefined) {
    const t = V.timeLimit(String(maxTime));
    if (t !== current.maxTime) {
      tokens.push(`MaxTime=${t}`);
      changes.push({ field: 'maxTime', from: current.maxTime, to: t });
    }
  }
  if (nodes !== undefined) {
    if (!Array.isArray(nodes) || nodes.length === 0) throw new V.ValidationError('nodes must be a non-empty list of node names');
    const wanted = [...new Set(nodes.map(n => V.name(n, 'node name')))];
    for (const n of wanted) {
      if (!liveNodes.some(l => l.name === n)) throw new V.ValidationError(`unknown node '${n}' - not in the current Slurm node list`);
    }
    const same = wanted.length === current.nodes.length && wanted.every(n => current.nodes.includes(n));
    if (!same) {
      tokens.push(`Nodes=${wanted.join(',')}`);
      changes.push({ field: 'nodes', from: current.nodes.join(','), to: wanted.join(',') });
    }
  }
  if (!tokens.length) throw new V.ValidationError('nothing to change - every requested value already matches');
  return {
    action: 'partition_update',
    target: name,
    summary: `Change partition '${name}' at runtime`,
    changes,
    warnings,
    before: { state: current.state, maxTime: current.maxTime, nodes: current.nodes },
    commands: [cmd(`PartitionName=${name}`, ...tokens)]
  };
}

async function requireNode(nodeName) {
  const n = V.name(nodeName, 'node name');
  const nodes = await slurmCli.getNodes();
  const match = nodes.find(x => x.name === n);
  if (!match) throw new V.ValidationError(`unknown node '${n}' - not in the current Slurm node list`);
  return match;
}

async function planNodeDrain({ node, reason }) {
  const n = await requireNode(node);
  const why = V.reason(reason);
  if (/^mff\(/i.test(why)) throw new V.ValidationError("a reason cannot start with 'mff(' - that marks the drains MFF makes itself");
  if (n.state.includes('DRAIN')) throw new V.ValidationError(`node '${n.name}' is already draining/drained (${n.state})`);
  return {
    action: 'node_drain',
    target: n.name,
    summary: `Drain node '${n.name}' (running jobs finish, no new jobs start)`,
    before: { state: n.state, reason: n.stateReason },
    commands: [cmd(`NodeName=${n.name}`, 'State=DRAIN', `Reason=${why}`)]
  };
}

// overrideHold: the "Resume anyway" button, for a node MFF itself holds.
async function planNodeResume({ node, overrideHold }) {
  const n = await requireNode(node);
  if (!slurmCli.isProblemState(n.state)) throw new V.ValidationError(`node '${n.name}' is not down/drained (${n.state})`);
  const held = holds.holders(n.stateReason);
  if (held.length && overrideHold !== true) {
    throw new V.ValidationError(`node '${n.name}' is held out of service by ${held.join(', ')}: use "Resume anyway" to override`);
  }
  return {
    action: 'node_resume',
    target: n.name,
    summary: `Resume node '${n.name}' (${n.state}) back into service`,
    before: { state: n.state, reason: n.stateReason },
    commands: [cmd(`NodeName=${n.name}`, 'State=RESUME')]
  };
}

module.exports = { listPartitionsEditable, planPartitionUpdate, planNodeDrain, planNodeResume, PARTITION_STATES };
