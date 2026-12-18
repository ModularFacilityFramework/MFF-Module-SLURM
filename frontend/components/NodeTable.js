import React from 'react';
import NodeRecovery from './NodeRecovery';
import { useSearchTable, TableSearch, Th } from './sortableTable';
import { dayFirstText } from './dateText';

// Mirrors backend/services/slurmCli.js's isProblemState plus NOT_RESPONDING
// (backend/services/slurmRecover.js's isUnhealthy) - kept as a small,
// independent copy since the frontend never imports backend code (only
// coreApi crosses that boundary). If the backend's definition changes,
// update this one too. A node that is IDLE but NOT_RESPONDING is not
// usable, so it is a problem state here too (red chip, Recover offered).
export function isProblemState(state) {
  return state.includes('DOWN') || state.includes('DRAIN') || state.includes('UNK') || state.includes('NOT_RESPONDING');
}

function chipClass(state) {
  if (state === 'IDLE') return 'mff-chip-ok';
  if (state.includes('ALLOC') || state.includes('MIXED')) return 'mff-chip-info';
  if (isProblemState(state)) return 'mff-chip-danger';
  return 'mff-chip-muted';
}

function NodeTable({ nodes, coreApi, canChangeNodes, onChanged, tableId }) {
  const [table, search] = useSearchTable(coreApi, nodes, {
    name: n => n.name,
    state: n => n.state,
    partitions: n => n.partitions.join(', '),
    cpus: { value: n => n.cpusAlloc, type: 'number' },
    gpus: { value: n => n.gpusAlloc, type: 'number' },
    memory: { value: n => n.memAllocMb, type: 'number' },
    reason: n => n.stateReason || ''
  }, tableId, { text: n => [n.name, n.state, n.partitions.join(' '), n.stateReason || ''].join(' ') });
  if (nodes.length === 0) return <p className="mff-empty">No nodes reported by Slurm.</p>;

  return (
    <>
    {nodes.length > 8 && <TableSearch coreApi={coreApi} search={search} placeholder="Search nodes" />}
    <div className="mff-table-wrap">
      <table className="mff-table">
        <thead>
          <tr>
            <Th coreApi={coreApi} table={table} column="name">Node</Th>
            <Th coreApi={coreApi} table={table} column="state" tip={{ tab: 'monitor', tipKey: 'state', anchor: 'monitor-tables' }}>State</Th>
            <Th coreApi={coreApi} table={table} column="partitions">Partitions</Th>
            <Th coreApi={coreApi} table={table} column="cpus" tip={{ tab: 'monitor', tipKey: 'cpus', anchor: 'monitor-tables' }}>CPUs (alloc/total)</Th>
            <Th coreApi={coreApi} table={table} column="gpus" tip={{ tab: 'monitor', tipKey: 'gpus', anchor: 'monitor-tables' }}>GPUs (alloc/total)</Th>
            <Th coreApi={coreApi} table={table} column="memory" tip={{ tab: 'monitor', tipKey: 'memory', anchor: 'monitor-tables' }}>Memory MB (alloc/total)</Th>
            <Th coreApi={coreApi} table={table} column="reason" tip={{ tab: 'monitor', tipKey: 'reason', anchor: 'monitor-tables' }}>Reason</Th>
            {canChangeNodes && <th>Actions</th>}
          </tr>
        </thead>
        <tbody>
          {table.rows.map(n => (
            <tr key={n.name}>
              <td>{n.name}</td>
              <td><span className={`mff-chip ${chipClass(n.state)}`}>{n.state}</span></td>
              <td>{n.partitions.join(', ')}</td>
              <td>{n.cpusAlloc} / {n.cpusTotal}</td>
              <td>{n.gpusAlloc} / {n.gpusTotal}</td>
              <td>{n.memAllocMb} / {n.memTotalMb}</td>
              <td>{dayFirstText(n.stateReason || '')}</td>
              {canChangeNodes && (
                <td>
                  {isProblemState(n.state) && (
                    <NodeRecovery coreApi={coreApi} node={n} onChanged={onChanged} />
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </>
  );
}

export default NodeTable;
