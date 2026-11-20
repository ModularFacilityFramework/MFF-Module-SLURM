// Backs the external API's access gate (backend/routes/slurmApiRoutes.js) -
// whether the calling app-user is an actual registered Slurm user, per
// Slurm's own accounting database. Not an mff-core role check: an
// mff-core role says nothing about whether that person has ever been
// provisioned a real cluster account, and vice versa. sacctmgr is the
// authoritative source - confirmed directly against the real cluster.
//
// The check itself lives in slurmAccounting.getSlurmAccess(), which also
// says WHY a user was refused (not a Slurm user / no association /
// blocked) so the 403 can name the user it checked.
const { getUsers, getSlurmAccess } = require('./slurmAccounting');

async function getSlurmUsernames() {
  return (await getUsers()).map(u => u.name.toLowerCase());
}

module.exports = { getSlurmUsernames, getSlurmAccess };
