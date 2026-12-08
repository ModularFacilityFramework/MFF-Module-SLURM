// Wraps the Slurm CLI (sinfo/scontrol/squeue) so routes/poller never shell
// out directly. Uses execFile (argv array, never a shell string) - there is
// no user-controlled input in any of these calls, but the pattern is kept
// consistent with slurmRestart.js where user input (a node name) does flow
// into an argv, so injection is never possible either way.
//
// JSON shapes below were captured from `scontrol show node --json` /
// `scontrol show partition --json` / `squeue --json` on Slurm 25.11 (see
// docs/MFF-Module-SLURM_slurm-config.md). Slurm's CLI --json output has used this
// data_parser-based schema since 21.08; field names have stayed stable
// across releases, but a future Slurm major version could change them - if
// parsing ever throws "unexpected ... JSON shape", check the actual output
// of the underlying command against what's parsed here.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

function runJson(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') {
          return reject(new Error(`Slurm CLI not found: '${bin}' is not on PATH`));
        }
        return reject(new Error(`'${bin} ${args.join(' ')}' failed: ${stderr || err.message}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (parseErr) {
        reject(new Error(`'${bin} ${args.join(' ')}' returned non-JSON output: ${parseErr.message}`));
      }
    });
  });
}

// The cluster's default partition(s). `scontrol show partition --json` does
// not carry the flag (checked on 25.11.6), so it is read from the text form,
// one partition per line with Default=YES|NO. Resolves to a Set of names, or
// null when that cannot be read - "unknown" is not "no default".
function getDefaultPartitions() {
  return new Promise(resolve => {
    execFile(config.scontrolBin, ['show', 'partition', '--oneliner'], { maxBuffer: 4 * 1024 * 1024, timeout: 20000 }, (err, stdout) => {
      if (err) {
        console.error(`[slurm] cannot read the default partition: ${err.message}`);
        return resolve(null);
      }
      const rows = String(stdout).split('\n')
        .map(line => /^PartitionName=(\S+).*?\sDefault=(YES|NO)(?=\s|$)/.exec(line))
        .filter(Boolean);
      resolve(rows.length ? new Set(rows.filter(r => r[2] === 'YES').map(r => r[1])) : null);
    });
  });
}

// A node (or partition, by extension - see getPartitions()) in any of these
// states needs operator attention: DOWN/DRAIN(ED/ING) are self-explanatory,
// UNK covers Slurm's UNKNOWN state (typically a node slurmctld hasn't heard
// a registration from yet, e.g. right after a controller restart).
function isProblemState(state) {
  return state.includes('DOWN') || state.includes('DRAIN') || state.includes('UNK');
}

// Slurm's data_parser wraps optional numeric fields (partition limits, etc.)
// as { set, infinite, number } - infinite or unset both mean "no limit
// configured", not 0.
function unwrapNumber(wrapped) {
  if (!wrapped || wrapped.infinite || !wrapped.set) return null;
  return wrapped.number;
}

// Parses a node's gres/gres_used string into per-model counts, e.g.
// 'gpu:quadro_rtx_5000:8(S:0-1)' or 'gpu:rtxpro6000:8' (no socket suffix)
// or '' (no GPUs) -> [{model: 'quadro_rtx_5000', count: 8}]. A node can
// list multiple GRES types comma-separated (mixed-generation cards, or
// non-GPU GRES like licenses) - only entries starting with 'gpu:' count.
function parseGpuModels(gresString) {
  if (!gresString) return [];
  return gresString
    .split(',')
    .map(entry => entry.trim().match(/^gpu:([^:]+):(\d+)/))
    .filter(Boolean)
    .map(m => ({ model: m[1], count: Number(m[2]) }));
}

function sumGpuCount(gresString) {
  return parseGpuModels(gresString).reduce((total, g) => total + g.count, 0);
}

// Number of GPUs in a node's GRES string: every 'gpu:<model>:<n>' and plain
// 'gpu:<n>' entry counts, with or without a '(S:0-1)' suffix; other GRES
// (aicard, license, ...) do not.
function gpuCountFromGres(gresString) {
  if (!gresString) return 0;
  let total = 0;
  for (const entry of String(gresString).split(',')) {
    const parts = entry.trim().replace(/\(.*\)$/, '').split(':');
    if (parts[0] !== 'gpu') continue;
    const n = Number(parts[parts.length - 1]);
    if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) total += n;
  }
  return total;
}

// How many GPUs the cluster has: every node Slurm defines (`totalGpus`) and,
// of those, the ones on nodes that are not down/drained/unknown/not
// responding (`availableGpus`).
async function getGpuCapacity() {
  const data = await runJson(config.scontrolBin, ['show', 'node', '--json']);
  if (!Array.isArray(data.nodes)) throw new Error(`unexpected 'scontrol show node --json' shape - no 'nodes' array`);
  let total = 0;
  let available = 0;
  let nodesWithGpus = 0;
  for (const n of data.nodes) {
    const gpus = gpuCountFromGres(n.gres);
    if (gpus === 0) continue;
    nodesWithGpus++;
    total += gpus;
    const state = Array.isArray(n.state) ? n.state.join('+') : String(n.state || 'UNKNOWN');
    if (!isProblemState(state) && !state.includes('NOT_RESPONDING')) available += gpus;
  }
  return { totalGpus: total, availableGpus: available, nodes: data.nodes.length, nodesWithGpus };
}

async function getNodes() {
  const data = await runJson(config.scontrolBin, ['show', 'node', '--json']);
  if (!Array.isArray(data.nodes)) {
    throw new Error(`unexpected 'scontrol show node --json' shape - no 'nodes' array`);
  }
  return data.nodes.map(n => ({
    name: n.name,
    state: Array.isArray(n.state) ? n.state.join('+') : String(n.state || 'UNKNOWN'),
    stateReason: n.reason || null,
    partitions: Array.isArray(n.partitions) ? n.partitions : [],
    cpusTotal: n.cpus ?? null,
    cpusAlloc: n.alloc_cpus ?? null,
    memTotalMb: n.real_memory ?? null,
    memAllocMb: n.alloc_memory ?? null,
    gres: n.gres || '',
    gpusTotal: sumGpuCount(n.gres),
    gpusAlloc: sumGpuCount(n.gres_used),
    // epoch seconds, when slurmd there last started
    slurmdStartTime: (typeof n.slurmd_start_time === 'number' ? n.slurmd_start_time : unwrapNumber(n.slurmd_start_time)) || null
  }));
}

async function getPartitions() {
  const [partitionData, nodes, queue] = await Promise.all([
    runJson(config.scontrolBin, ['show', 'partition', '--json']),
    getNodes(),
    getJobQueueSummary()
  ]);
  if (!Array.isArray(partitionData.partitions)) {
    throw new Error(`unexpected 'scontrol show partition --json' shape - no 'partitions' array`);
  }
  return partitionData.partitions.map(p => {
    const memberNodes = nodes.filter(n => n.partitions.includes(p.name));
    // Mutually-exclusive buckets, checked in this order, so every node
    // lands in exactly one of the four counts below. Note this describes
    // the physical nodes' overall state - on a cluster where two
    // partitions share the same nodes (e.g. "cpu" and "gpu" covering an
    // identical pool), a node busy with a job from the *other* partition
    // still counts as alloc/mixed here. That's correct for "is this
    // hardware healthy/busy", but NOT the same question as "how much of
    // *this partition's own* work is actually running" - see
    // cpusAllocated below for that.
    const isDown = n => isProblemState(n.state);
    const isIdle = n => n.state === 'IDLE';
    const isAlloc = n => n.state.includes('ALLOC') || n.state.includes('MIXED');
    const nodesDown = memberNodes.filter(isDown).length;
    const rawState = Array.isArray(p.partition?.state) ? p.partition.state.join('+') : 'UNKNOWN';
    // scontrol reports the partition's configured up/down flag, which says
    // nothing about whether any of its nodes actually work - a partition
    // whose only node is DOWN is not usable no matter what that flag says.
    const allNodesDown = memberNodes.length > 0 && nodesDown === memberNodes.length;
    const maximums = p.maximums || {};
    const totalCpus = p.cpus?.total ?? null;
    // CPUs actually allocated by jobs submitted *to this partition*
    // specifically (from squeue, not from node state) - the metric that
    // correctly differs between partitions sharing the same node pool,
    // since it's tied to which partition a job went through, not to
    // whether the underlying hardware happens to be busy with someone
    // else's job.
    const cpusAllocated = queue.byPartition[p.name]?.cpusAllocated ?? 0;
    return {
      name: p.name,
      state: allNodesDown ? 'DOWN' : rawState,
      totalNodes: p.nodes?.total ?? memberNodes.length,
      totalCpus,
      cpusAllocated,
      cpuOccupancyPct: totalCpus ? Math.round((cpusAllocated / totalCpus) * 1000) / 10 : 0,
      nodesDown,
      nodesIdle: memberNodes.filter(n => !isDown(n) && isIdle(n)).length,
      nodesAlloc: memberNodes.filter(n => !isDown(n) && isAlloc(n)).length,
      nodesOther: memberNodes.filter(n => !isDown(n) && !isIdle(n) && !isAlloc(n)).length,
      limits: {
        maxWallTimeMinutes: unwrapNumber(maximums.time),
        maxNodesPerJob: unwrapNumber(maximums.nodes),
        oversubscribe: maximums.oversubscribe
          ? (maximums.oversubscribe.jobs > 1 || (maximums.oversubscribe.flags || []).includes('FORCE'))
          : false,
        defaultMemPerCpuMb: p.defaults?.memory_per_cpu || null,
        priorityTier: p.priority?.tier ?? null
      }
    };
  });
}

async function getJobQueueSummary() {
  const data = await runJson(config.squeueBin, ['--json']);
  if (!Array.isArray(data.jobs)) {
    throw new Error(`unexpected 'squeue --json' shape - no 'jobs' array`);
  }
  let running = 0;
  let pending = 0;
  let other = 0;
  const byPartition = {};
  for (const job of data.jobs) {
    const states = Array.isArray(job.job_state) ? job.job_state : [];
    const bucket = states.includes('RUNNING') ? 'running' : states.includes('PENDING') ? 'pending' : 'other';
    if (bucket === 'running') running++;
    else if (bucket === 'pending') pending++;
    else other++;

    const partitionName = job.partition || '';
    if (!byPartition[partitionName]) byPartition[partitionName] = { running: 0, pending: 0, other: 0, cpusAllocated: 0 };
    byPartition[partitionName][bucket]++;
    // Only a RUNNING job actually holds CPU allocation - a pending job's
    // requested cpus.number isn't allocated to anything yet.
    if (bucket === 'running') {
      byPartition[partitionName].cpusAllocated += job.cpus?.number ?? 0;
    }
  }
  return { running, pending, other, byPartition };
}

// GPU-aware partition list for the external API (backend/routes/
// slurmApiRoutes.js) - other modules (e.g. ABCFold) need to know which
// partitions actually have GPUs and what they are, to pick where to submit
// a job. Slurm's own data has no GPU memory size anywhere (confirmed
// directly - gres/gres_used only ever give model name + count), so that
// piece comes from the admin-entered slurm_gpu_model table (Job Profiles
// tab) instead - joined in here, `null` for any model with no row yet.
async function getGpuPartitions(pool) {
  const [partitions, nodes] = await Promise.all([getPartitions(), getNodes()]);
  const conn = await pool.getConnection();
  let gpuModelRows;
  try {
    gpuModelRows = await conn.query('SELECT model, memory_gb AS memoryGb FROM slurm_gpu_model');
  } finally {
    conn.release();
  }
  const memoryByModel = new Map(gpuModelRows.map(r => [r.model, r.memoryGb]));

  return partitions
    .map(p => {
      const gpuNodes = nodes.filter(n => n.partitions.includes(p.name) && n.gpusTotal > 0);
      if (gpuNodes.length === 0) return null;
      // Dominant GPU model across this partition's nodes, by total count -
      // the representative model/gres string handed back to a caller that
      // just wants "the" GPU type for this partition. A partition mixing
      // GPU generations across nodes is unusual but not impossible; ties
      // break by whichever model was encountered first.
      const modelCounts = new Map();
      for (const n of gpuNodes) {
        for (const { model, count } of parseGpuModels(n.gres)) {
          modelCounts.set(model, (modelCounts.get(model) || 0) + count);
        }
      }
      const ranked = [...modelCounts.entries()].sort((a, b) => b[1] - a[1]);
      const dominantModel = ranked.length ? ranked[0][0] : null;
      return {
        name: p.name,
        // Node count for this GPU partition specifically (getGpuPartitions
        // already only returns partitions that have GPU nodes at all) -
        // named 'nodes' to match ABCFold's coreApi.slurm.listPartitions()
        // contract exactly, so core's wrapper can pass this through with
        // no reshaping.
        nodes: gpuNodes.length,
        gpusPerNode: Math.max(...gpuNodes.map(n => n.gpusTotal)),
        gpuModel: dominantModel,
        gres: dominantModel ? `gpu:${dominantModel}:1` : null,
        gpuMemoryGB: dominantModel ? (memoryByModel.get(dominantModel) ?? null) : null
      };
    })
    .filter(Boolean);
}

// Clears a DOWN/DRAIN/UNKNOWN node back into service - a normal
// control-plane update, still no SSH/daemon restart involved. Node name is
// validated against the live node list by the caller
// (slurmRecover.startRecovery) before this runs.
//
// Unlike reads (sinfo/squeue/scontrol show), this is a Slurm *write* -
// Slurm enforces its own operator/admin authorization for it, independent
// of anything at the OS level. If the backend's own OS user isn't a
// registered Slurm operator, this fails with "Invalid user id" regardless
// of file permissions - confirmed directly. config.adminUser
// (SLURM_ADMIN_USER, defaults to 'root' - see docs/MFF-Module-SLURM_slurm-config.md) names
// the OS user this runs as instead, via a local `sudo -u`: root needs no
// sacctmgr registration at all, Slurm always trusts uid 0. The backend's
// own OS user needs passwordless sudo rights to run scontrol as that user
// (see docs/MFF-Module-SLURM_slurm-config.md), same shape as the SSH restart commands'
// sudoers requirement, just local instead of remote.
function resumeNode(nodeName) {
  const args = ['update', `NodeName=${nodeName}`, 'State=RESUME'];
  const [bin, fullArgs] = config.adminUser
    ? ['sudo', ['-n', '-u', config.adminUser, config.scontrolBin, ...args]]
    : [config.scontrolBin, args];
  return new Promise(resolve => {
    execFile(bin, fullArgs, (err, stdout, stderr) => {
      if (err) resolve({ success: false, detail: (stderr || err.message).trim() });
      else resolve({ success: true, detail: stdout.trim() || 'resumed' });
    });
  });
}

module.exports = { getNodes, getPartitions, getJobQueueSummary, getGpuPartitions, isProblemState, resumeNode, runJson, gpuCountFromGres, getGpuCapacity, getDefaultPartitions };
