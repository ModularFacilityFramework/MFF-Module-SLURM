// Wraps the Slurm CLI (sinfo/scontrol/squeue) so routes/poller never shell
// out directly. Uses execFile (argv array, never a shell string) - there is
// no user-controlled input in any of these calls, but the pattern is kept
// consistent with slurmRestart.js where user input (a node name) does flow
// into an argv, so injection is never possible either way.
//
// JSON shapes below were captured from `scontrol show node --json` /
// `scontrol show partition --json` / `squeue --json` on Slurm 25.11 (see
// docs/slurm-config.md). Slurm's CLI --json output has used this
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
    memAllocMb: n.alloc_memory ?? null
  }));
}

async function getPartitions() {
  const [partitionData, nodes] = await Promise.all([
    runJson(config.scontrolBin, ['show', 'partition', '--json']),
    getNodes()
  ]);
  if (!Array.isArray(partitionData.partitions)) {
    throw new Error(`unexpected 'scontrol show partition --json' shape - no 'partitions' array`);
  }
  return partitionData.partitions.map(p => {
    const memberNodes = nodes.filter(n => n.partitions.includes(p.name));
    // Mutually-exclusive buckets, checked in this order, so every node
    // lands in exactly one of the four counts below.
    const isDown = n => n.state.includes('DOWN') || n.state.includes('DRAIN');
    const isIdle = n => n.state === 'IDLE';
    const isAlloc = n => n.state.includes('ALLOC') || n.state.includes('MIXED');
    return {
      name: p.name,
      state: Array.isArray(p.partition?.state) ? p.partition.state.join('+') : 'UNKNOWN',
      totalNodes: p.nodes?.total ?? memberNodes.length,
      totalCpus: p.cpus?.total ?? null,
      nodesDown: memberNodes.filter(isDown).length,
      nodesIdle: memberNodes.filter(n => !isDown(n) && isIdle(n)).length,
      nodesAlloc: memberNodes.filter(n => !isDown(n) && isAlloc(n)).length,
      nodesOther: memberNodes.filter(n => !isDown(n) && !isIdle(n) && !isAlloc(n)).length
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
  for (const job of data.jobs) {
    const states = Array.isArray(job.job_state) ? job.job_state : [];
    if (states.includes('RUNNING')) running++;
    else if (states.includes('PENDING')) pending++;
    else other++;
  }
  return { running, pending, other };
}

module.exports = { getNodes, getPartitions, getJobQueueSummary };
