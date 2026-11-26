// Guard for the routes that give out server information to the module's own
// pages (/nodes, /partitions, /stats, /stats/history, /stats/usage). Only
// staff/developers, or a user who holds the slurm module grant themselves,
// may read them.
//
// Core's access gate is not enough: a delegated or background call from a
// module that "requires" slurm is let through for a user with no slurm grant
// (docs/MFF-Core_module-access.md). So the user's OWN access is asked for
// here, on every request, however it arrived.
const manifest = require('../../module.manifest.json');
const { isStaff } = require('./slurmReadonly');

const REFUSAL = {
  error: 'Not allowed',
  reason: 'no_slurm_module_access',
  message: 'Server information needs access to the SLURM module, or a facility staff, administrator or developer role.'
};

module.exports = function requireServerInfoAccess(coreApi) {
  return async function serverInfoAccess(req, res, next) {
    if (isStaff(req.user)) return next();
    try {
      if (typeof coreApi.getModulesForUser === 'function') {
        const modules = await coreApi.getModulesForUser(req.user);
        if (Array.isArray(modules) && modules.some(m => m && m.id === manifest.id)) return next();
      } else if (!req.delegatedFrom && !(req.user && req.user.backgroundBy)) {
        // A core without getModulesForUser (before 0.1.211): a direct
        // request has already passed core's own module gate; one made
        // through another module cannot be checked, so it is refused.
        return next();
      }
      return res.status(403).json(REFUSAL);
    } catch (err) {
      console.error(`[slurm] could not check module access: ${err.message}`);
      return res.status(503).json({ error: 'Access check failed', message: 'Could not check your access to the SLURM module. Try again.' });
    }
  };
};
