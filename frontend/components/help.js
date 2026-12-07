// Core's user help (core >= 0.1.303): the "?" beside a title and the tip on a
// field or column. The texts live in MFF-Module-Help-Documentation,
// docs/help/slurm/: a page per tab (named after its key), tips in tips.md. On
// an older core nothing is added: no icon, and a tip's children are shown
// unchanged.
//
//   <HelpIcon coreApi={coreApi} page="stats" anchor="stats-columns" label="Stats" />
//   <HelpTip coreApi={coreApi} tab="stats" tipKey="occupancy">Node occupancy</HelpTip>
import React from 'react';
import manifest from '../../module.manifest.json';

export function HelpIcon({ coreApi, page, anchor, label }) {
  const Core = coreApi && coreApi.ui && coreApi.ui.HelpIcon;
  return Core ? <Core module={manifest.id} page={page} anchor={anchor} label={label} /> : null;
}

export function HelpTip({ coreApi, tab, tipKey, anchor, children }) {
  const Core = coreApi && coreApi.ui && coreApi.ui.HelpTip;
  if (!Core) return children || null;
  return <Core module={manifest.id} tab={tab} tipKey={tipKey} anchor={anchor}>{children}</Core>;
}
