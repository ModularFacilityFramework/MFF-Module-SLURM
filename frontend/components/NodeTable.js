import React from 'react';
import NodeRecovery from './NodeRecovery';
import styles from '../styles/Slurm.module.css';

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
  if (state === 'IDLE') return styles.chipGreen;
  if (state.includes('ALLOC') || state.includes('MIXED')) return styles.chipBlue;
  if (isProblemState(state)) return styles.chipRed;
  return styles.chipGray;
}

function NodeTable({ nodes, coreApi, isAdmin, onChanged }) {
  if (nodes.length === 0) return <p className={styles.empty}>No nodes reported by Slurm.</p>;

  return (
    <div className={styles.tableWrapper}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Node</th>
            <th>State</th>
            <th>Partitions</th>
            <th>CPUs (alloc/total)</th>
            <th>GPUs (alloc/total)</th>
            <th>Memory MB (alloc/total)</th>
            <th>Reason</th>
            {isAdmin && <th>Actions</th>}
          </tr>
        </thead>
        <tbody>
          {nodes.map(n => (
            <tr key={n.name}>
              <td>{n.name}</td>
              <td><span className={`${styles.chip} ${chipClass(n.state)}`}>{n.state}</span></td>
              <td>{n.partitions.join(', ')}</td>
              <td>{n.cpusAlloc} / {n.cpusTotal}</td>
              <td>{n.gpusAlloc} / {n.gpusTotal}</td>
              <td>{n.memAllocMb} / {n.memTotalMb}</td>
              <td>{n.stateReason || ''}</td>
              {isAdmin && (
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
  );
}

export default NodeTable;
