// Every table in this module sorts through core's shared helper (user's
// rule: two buttons per column, natural order, choice saved per user):
// coreApi.useSortedRows + coreApi.ui.SortHeader. This module has no sorting
// code of its own; these two only give core's helper this module's table key.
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
  return coreApi.useSortedRows(rows, columns, { rememberAs: tableKey(id) });
}

export function Th({ coreApi, table, column, label, tip, children, ...rest }) {
  const shown = tip ? <HelpTip coreApi={coreApi} {...tip}>{children}</HelpTip> : children;
  const { SortHeader } = coreApi.ui;
  return (
    <SortHeader {...rest} table={table} column={column} label={label || (typeof children === 'string' ? children : column)}>
      {shown}
    </SortHeader>
  );
}
