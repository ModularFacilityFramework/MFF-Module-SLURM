// Restarts Slurm daemons (slurmd on compute nodes, slurmctld on the
// controller) over SSH. The node "Recover" flow lives in slurmRecover.js. This
// module never provisions the SSH key or the sudoers rule that lets the
// restart command run without a password - that's the sysadmin's
// responsibility (see docs/MFF-Module-SLURM_slurm-config.md). All this file does is:
// validate the target is a real, currently-known host, then run one fixed
// command over SSH (via sshExec.js, shared with slurmLogs.js).
const config = require('../config/slurmConfig');
const { sshExec } = require('./sshExec');
const slurmCli = require('./slurmCli');
const { getNodes } = slurmCli;

const MAX_PARALLEL_RESTARTS = 5;

function requireSshConfig() {
  if (!config.sshKeyPath) {
    throw new Error('SLURM_SSH_KEY_PATH is not set - see docs/MFF-Module-SLURM_slurm-config.md');
  }
}

async function restartInBatches(hosts, command) {
  const results = [];
  for (let i = 0; i < hosts.length; i += MAX_PARALLEL_RESTARTS) {
    const batch = hosts.slice(i, i + MAX_PARALLEL_RESTARTS);
    const batchResults = await Promise.all(batch.map(host => sshExec(host, command)));
    results.push(...batchResults);
  }
  return results;
}

async function restartNode(nodeName) {
  requireSshConfig();
  const nodes = await getNodes();
  const match = nodes.find(n => n.name === nodeName);
  if (!match) {
    throw new Error(`unknown node '${nodeName}' - not in the current Slurm node list`);
  }
  return sshExec(match.name, config.restartNodeCmd);
}

async function restartAllNodes() {
  requireSshConfig();
  const nodes = await getNodes();
  return restartInBatches(nodes.map(n => n.name), config.restartNodeCmd);
}

async function restartMaster() {
  requireSshConfig();
  if (!config.controllerHost) {
    throw new Error('SLURM_CONTROLLER_HOST is not set - see docs/MFF-Module-SLURM_slurm-config.md');
  }
  return sshExec(config.controllerHost, config.restartMasterCmd);
}

async function restartAll() {
  // Nodes first, so the controller comes back up last against an already
  // -settled fleet rather than nodes reconnecting mid-restart of slurmctld.
  const nodeResults = await restartAllNodes();
  const masterResult = await restartMaster();
  return { nodes: nodeResults, master: masterResult };
}

module.exports = { restartNode, restartAllNodes, restartMaster, restartAll };
