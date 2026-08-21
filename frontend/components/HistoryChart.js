import React from 'react';
import styles from '../styles/Slurm.module.css';

// Small dependency-free SVG line chart for the job queue history
// (slurm_job_queue_snapshot, one row per poll - see backend/services/slurmPoller.js).
// Deliberately not pulling in a charting library for two lines.
const WIDTH = 600;
const HEIGHT = 160;
const PADDING = 24;

function buildPath(values, maxValue) {
  if (values.length === 0) return '';
  const stepX = values.length > 1 ? (WIDTH - 2 * PADDING) / (values.length - 1) : 0;
  return values
    .map((v, i) => {
      const x = PADDING + i * stepX;
      const y = HEIGHT - PADDING - (maxValue > 0 ? (v / maxValue) * (HEIGHT - 2 * PADDING) : 0);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

function HistoryChart({ queueHistory }) {
  if (queueHistory.length === 0) {
    return <p className={styles.empty}>No history recorded yet - check back after the first poll interval.</p>;
  }

  const running = queueHistory.map(q => q.jobs_running || 0);
  const pending = queueHistory.map(q => q.jobs_pending || 0);
  const maxValue = Math.max(1, ...running, ...pending);

  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} width="100%" height={HEIGHT} role="img" aria-label="Job queue history">
      <line x1={PADDING} y1={HEIGHT - PADDING} x2={WIDTH - PADDING} y2={HEIGHT - PADDING} stroke="#ccc" />
      <path d={buildPath(running, maxValue)} fill="none" stroke="#007bff" strokeWidth="2" />
      <path d={buildPath(pending, maxValue)} fill="none" stroke="#ffc107" strokeWidth="2" />
      <text x={PADDING} y={16} fontSize="12" fill="#007bff">running</text>
      <text x={PADDING + 70} y={16} fontSize="12" fill="#ffc107">pending</text>
    </svg>
  );
}

export default HistoryChart;
