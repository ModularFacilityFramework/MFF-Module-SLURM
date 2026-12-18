// Core's user help: the "?" beside a title and the tip on a field or column.
// The texts live in MFF-Module-Help-Documentation, docs/help/slurm/: a page
// per tab (named after its key), tips in tips.md. These two only add this
// module's id to core's HelpIcon and HelpTip.
//
//   <HelpIcon coreApi={coreApi} page="stats" anchor="stats-columns" label="Stats" />
//   <HelpTip coreApi={coreApi} tab="stats" tipKey="occupancy">Node occupancy</HelpTip>
import React from 'react';
import manifest from '../../module.manifest.json';

export function HelpIcon({ coreApi, page, anchor, label }) {
  const Core = coreApi.ui.HelpIcon;
  return <Core module={manifest.id} page={page} anchor={anchor} label={label} />;
}

export function HelpTip({ coreApi, tab, tipKey, anchor, children }) {
  const Core = coreApi.ui.HelpTip;
  return <Core module={manifest.id} tab={tab} tipKey={tipKey} anchor={anchor}>{children}</Core>;
}
