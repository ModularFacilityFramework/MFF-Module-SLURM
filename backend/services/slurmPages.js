// Who may use which of this module's pages is core's decision alone (its Access
// page; the keys are the manifest's "pages"). Nothing is decided here.
//
// requirePage lets a call that another module makes for a user pass without a
// page grant. The routes behind this module's pages are not an API for other
// modules, so such a call also asks core about the user themselves: whether
// they may open the page to look, and may change it for anything else (the same
// rule requirePage applies to a direct call, "readRoutes" included).
const manifest = require('../../module.manifest.json');

const REFUSAL = {
  error: 'Not allowed',
  reason: 'no_page_access',
  message: 'You do not have access to this page of the SLURM module.'
};

const onlyLooks = req => ['GET', 'HEAD'].includes(req.method)
  || (manifest.readRoutes || []).some(r => r.method === req.method && r.path === req.path);

// page('monitor', 'partitions') -> middleware; any one of the pages is enough.
module.exports = function pageGate(coreApi) {
  return (...keys) => {
    async function ownAccess(req, res, next) {
      if (!req.delegatedFrom && !(req.user && req.user.backgroundBy)) return next();
      try {
        const modules = await coreApi.getModulesForUser(req.user);
        if (modules.some(m => m && m.id === manifest.id)) {
          const wanted = onlyLooks(req) ? undefined : { level: 'write' };
          for (const key of keys) {
            if (await coreApi.hasPage(req.user, key, wanted)) return next();
          }
        }
        return res.status(403).json(REFUSAL);
      } catch (err) {
        console.error(`[slurm] could not check page access: ${err.message}`);
        return res.status(503).json({ error: 'Access check failed', message: 'Could not check your access to the SLURM module. Try again.' });
      }
    }
    return [coreApi.requirePage(keys), ownAccess];
  };
};
