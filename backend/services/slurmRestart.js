// Restarts Slurm daemons (slurmd on compute nodes, slurmctld on the
// controller) over SSH. This module never provisions the SSH key or the
// sudoers rule that lets the restart command run without a password - that's
// the sysadmin's responsibility (see docs/slurm-config.md). All this file
// does is: validate the target is a real, currently-known host, then run one
// fixed command over SSH.
//
// Every host/command passed to execFile is an argv item, never concatenated
// into a shell string, so there is no command-injection surface even though
// the node name ultimately comes from an HTTP request path param.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');
const { getNodes } = require('./slurmCli');

const MAX_PARALLEL_RESTARTS = 5;

function requireSshConfig() {
  if (!config.sshKeyPath) {
    throw new Error('SLURM_SSH_KEY_PATH is not set - see docs/slurm-config.md');
  }
}

function sshExec(host, command) {
  return new Promise((resolve) => {
    execFile(
      'ssh',
      [
        '-i', config.sshKeyPath,
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=10',
        `${config.sshUser}@${host}`,
        '--',
        command
      ],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ host, success: false, detail: (stderr || err.message).trim() });
        } else {
          resolve({ host, success: true, detail: stdout.trim() });
        }
      }
    );
  });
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
    throw new Error('SLURM_CONTROLLER_HOST is not set - see docs/slurm-config.md');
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
