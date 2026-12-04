// Every table in this module sorts through core's shared helper (user's
// rule: two buttons per column, natural order, choice saved per user):
// coreApi.useSortedRows + coreApi.ui.SortHeader, core 0.1.223 or newer.
// This module has no sorting code of its own. On an older core the tables
// show plain headers in the order the data arrives.
//
//   const table = useTable(coreApi, rows, { name: r => r.name }, 'page.table');
//   <Th coreApi={coreApi} table={table} column="name">Name</Th>
//   table.rows.map(...)
//
// tip={{ tab, tipKey, anchor }} puts core's help tip on the header text.
import React from 'react';
import { tableKey } from './tableValues';
import { HelpTip } from './help';

export function useTable(coreApi, rows, columns, id) {
  // Which of the two is used never changes while the app runs, so the hook
  // order is stable.
  const coreHook = coreApi && typeof coreApi.useSortedRows === 'function' && coreApi.ui && coreApi.ui.SortHeader
    ? coreApi.useSortedRows : null;
  if (!coreHook) return { rows, plain: true };
  return coreHook(rows, columns, { rememberAs: tableKey(id) });
}

export function Th({ coreApi, table, column, label, tip, children, ...rest }) {
  const shown = tip ? <HelpTip coreApi={coreApi} {...tip}>{children}</HelpTip> : children;
  if (table.plain) return <th {...rest}>{shown}</th>;
  const { SortHeader } = coreApi.ui;
  return (
    <SortHeader {...rest} table={table} column={column} label={label || (typeof children === 'string' ? children : column)}>
      {shown}
    </SortHeader>
  );
}
