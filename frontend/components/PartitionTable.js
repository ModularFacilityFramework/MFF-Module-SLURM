import React from 'react';
import styles from '../styles/Slurm.module.css';

function PartitionTable({ partitions }) {
  if (partitions.length === 0) return <p className={styles.empty}>No partitions reported by Slurm.</p>;

  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th>Partition</th>
          <th>State</th>
          <th>Nodes (idle/alloc/down/other)</th>
          <th>Total CPUs</th>
        </tr>
      </thead>
      <tbody>
        {partitions.map(p => (
          <tr key={p.name}>
            <td>{p.name}</td>
            <td>
              <span className={`${styles.badge} ${p.state === 'UP' ? styles.badgeUp : styles.badgeDown}`}>
                {p.state}
              </span>
            </td>
            <td>{p.nodesIdle} / {p.nodesAlloc} / {p.nodesDown} / {p.nodesOther} (of {p.totalNodes})</td>
            <td>{p.totalCpus}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default PartitionTable;
