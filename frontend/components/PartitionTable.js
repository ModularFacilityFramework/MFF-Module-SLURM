import React from 'react';
import { useTable, Th } from './sortableTable';
import styles from '../styles/Slurm.module.css';

function PartitionTable({ partitions, coreApi }) {
  const table = useTable(coreApi, partitions, {
    name: p => p.name,
    state: p => p.state,
    nodes: { value: p => p.nodesIdle, type: 'number' },
    cpus: { value: p => p.cpusAllocated, type: 'number' }
  }, 'monitor.partitions');
  if (partitions.length === 0) return <p className={styles.empty}>No partitions reported by Slurm.</p>;

  return (
    <div className={styles.tableWrapper}>
      <table className={styles.table}>
        <thead>
          <tr>
            <Th coreApi={coreApi} table={table} column="name">Partition</Th>
            <Th coreApi={coreApi} table={table} column="state">State</Th>
            <Th coreApi={coreApi} table={table} column="nodes">Nodes (idle/alloc/down/other)</Th>
            <Th coreApi={coreApi} table={table} column="cpus">CPUs in use (this partition)</Th>
          </tr>
        </thead>
        <tbody>
          {table.rows.map(p => (
            <tr key={p.name}>
              <td>{p.name}</td>
              <td>
                <span className={`${styles.chip} ${p.state === 'UP' ? styles.chipGreen : styles.chipRed}`}>
                  {p.state}
                </span>
              </td>
              <td>{p.nodesIdle} / {p.nodesAlloc} / {p.nodesDown} / {p.nodesOther} (of {p.totalNodes})</td>
              <td>{p.cpusAllocated} / {p.totalCpus} ({p.cpuOccupancyPct}%)</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default PartitionTable;
