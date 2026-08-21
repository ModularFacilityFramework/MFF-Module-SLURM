import React from 'react';
import styles from '../styles/Slurm.module.css';

function badgeClass(state) {
  if (state === 'IDLE') return styles.badgeIdle;
  if (state.includes('ALLOC') || state.includes('MIXED')) return styles.badgeAlloc;
  if (state.includes('DOWN') || state.includes('DRAIN')) return styles.badgeDown;
  return styles.badgeOther;
}

function NodeTable({ nodes }) {
  if (nodes.length === 0) return <p className={styles.empty}>No nodes reported by Slurm.</p>;

  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th>Node</th>
          <th>State</th>
          <th>Partitions</th>
          <th>CPUs (alloc/total)</th>
          <th>Memory MB (alloc/total)</th>
          <th>Reason</th>
        </tr>
      </thead>
      <tbody>
        {nodes.map(n => (
          <tr key={n.name}>
            <td>{n.name}</td>
            <td><span className={`${styles.badge} ${badgeClass(n.state)}`}>{n.state}</span></td>
            <td>{n.partitions.join(', ')}</td>
            <td>{n.cpusAlloc} / {n.cpusTotal}</td>
            <td>{n.memAllocMb} / {n.memTotalMb}</td>
            <td>{n.stateReason || ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default NodeTable;
