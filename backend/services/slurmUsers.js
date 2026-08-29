// Backs the external API's access gate (backend/routes/slurmApiRoutes.js) -
// whether the calling app-user is an actual registered Slurm user, per
// Slurm's own accounting database. Not an mff-core role check: an
// mff-core role says nothing about whether that person has ever been
// provisioned a real cluster account, and vice versa. sacctmgr is the
// authoritative source - confirmed directly against the real cluster.
const { execFile } = require('child_process');
const config = require('../config/slurmConfig');

function getSlurmUsernames() {
  return new Promise((resolve, reject) => {
    execFile(config.sacctmgrBin, ['show', 'user', '--json'], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') {
          return reject(new Error(`Slurm CLI not found: '${config.sacctmgrBin}' is not on PATH`));
        }
        return reject(new Error(`'${config.sacctmgrBin} show user --json' failed: ${stderr || err.message}`));
      }
      try {
        const data = JSON.parse(stdout);
        if (!Array.isArray(data.users)) {
          throw new Error(`unexpected 'sacctmgr show user --json' shape - no 'users' array`);
        }
        resolve(data.users.map(u => String(u.name || '').toLowerCase()).filter(Boolean));
      } catch (parseErr) {
        reject(new Error(`'${config.sacctmgrBin} show user --json' returned unexpected output: ${parseErr.message}`));
      }
    });
  });
}

module.exports = { getSlurmUsernames };
