// Every table in this module sorts through core's shared helper (user's
// rule: two buttons per column, natural order, choice saved per user):
// coreApi.useSortedRows + coreApi.ui.SortHeader. This module has no sorting
// code of its own; these two only give core's helper this module's table key.
//
//   const table = useTable(coreApi, rows, { name: r => r.name }, 'page.table');
//   <Th coreApi={coreApi} table={table} column="name">Name</Th>
//   table.rows.map(...)
//
// A longer table also gets core's search box (coreApi.useSearchedRows +
// coreApi.ui.SearchBox, text kept per user):
//
//   const [table, search] = useSearchTable(coreApi, rows, columns, 'page.table', { text: r => '...' });
//   <TableSearch coreApi={coreApi} search={search} placeholder="Search nodes" />
//
// tip={{ tab, tipKey, anchor }} puts core's help tip on the header text.
import React from 'react';
import { tableKey } from './tableValues';
import { HelpTip } from './help';

export function useTable(coreApi, rows, columns, id) {
  return coreApi.useSortedRows(rows, columns, { rememberAs: tableKey(id) });
}

// Search first, then sort what is left. `options` is core's `fields` / `text(row)`.
export function useSearchTable(coreApi, rows, columns, id, options) {
  const search = coreApi.useSearchedRows(rows, { rememberAs: `${tableKey(id)}.find`, ...options });
  const table = useTable(coreApi, search.rows, columns, id);
  return [table, search];
}

export function TableSearch({ coreApi, search, placeholder }) {
  const { SearchBox } = coreApi.ui;
  return <SearchBox search={search} placeholder={placeholder} />;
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
