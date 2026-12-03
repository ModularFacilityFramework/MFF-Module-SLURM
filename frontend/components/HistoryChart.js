import React from 'react';
import styles from '../styles/Slurm.module.css';
import { formatTime, formatDayName } from './dates';

// Small dependency-free SVG line chart for the job queue history
// (slurm_job_queue_snapshot, one row per poll - see backend/services/slurmPoller.js).
// Deliberately not pulling in a charting library for two lines + axes.
const WIDTH = 640;
const HEIGHT = 200;
const PAD_LEFT = 40;
const PAD_RIGHT = 16;
const PAD_TOP = 24;
const PAD_BOTTOM = 42;
const PLOT_WIDTH = WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_HEIGHT = HEIGHT - PAD_TOP - PAD_BOTTOM;
const Y_TICKS = 4;
const X_TICKS = 5;

function niceMax(value) {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / magnitude) * magnitude;
}

function buildPath(values, maxValue) {
  if (values.length === 0) return '';
  const stepX = values.length > 1 ? PLOT_WIDTH / (values.length - 1) : 0;
  return values
    .map((v, i) => {
      const x = PAD_LEFT + i * stepX;
      const y = PAD_TOP + PLOT_HEIGHT - (maxValue > 0 ? (v / maxValue) * PLOT_HEIGHT : 0);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

function xForIndex(index, length) {
  return PAD_LEFT + (length > 1 ? (index * PLOT_WIDTH) / (length - 1) : 0);
}

function HistoryChart({ queueHistory }) {
  if (queueHistory.length === 0) {
    return <p className={styles.empty}>No history recorded yet - check back after the first poll interval.</p>;
  }

  const running = queueHistory.map(q => q.jobs_running || 0);
  const pending = queueHistory.map(q => q.jobs_pending || 0);
  const maxValue = niceMax(Math.max(...running, ...pending));

  const yTicks = Array.from({ length: Y_TICKS + 1 }, (_, i) => {
    const value = Math.round((maxValue / Y_TICKS) * i);
    const y = PAD_TOP + PLOT_HEIGHT - (value / maxValue) * PLOT_HEIGHT;
    return { value, y };
  });

  const xTickCount = Math.min(X_TICKS, queueHistory.length);
  const xTicks = Array.from({ length: xTickCount }, (_, i) => {
    const idx = xTickCount > 1 ? Math.round((i * (queueHistory.length - 1)) / (xTickCount - 1)) : 0;
    return { x: xForIndex(idx, queueHistory.length), label: formatTime(queueHistory[idx].captured_at) };
  });

  // Date shown only where the calendar date actually changes between
  // consecutive snapshots (i.e. at midnight) - not on every tick, and not
  // at all if the visible window never crosses one.
  const dateTicks = [];
  for (let i = 1; i < queueHistory.length; i++) {
    const prevDate = new Date(queueHistory[i - 1].captured_at).toDateString();
    const currDate = new Date(queueHistory[i].captured_at).toDateString();
    if (prevDate !== currDate) {
      dateTicks.push({ x: xForIndex(i, queueHistory.length), label: formatDayName(queueHistory[i].captured_at) });
    }
  }

  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} width="100%" height={HEIGHT} role="img" aria-label="Job queue history">
      {yTicks.map(({ value, y }) => (
        <g key={value}>
          <line x1={PAD_LEFT} y1={y} x2={WIDTH - PAD_RIGHT} y2={y} style={{ stroke: 'var(--line)' }} />
          <text x={PAD_LEFT - 8} y={y + 4} fontSize="11" style={{ fill: 'var(--ink-muted)' }} textAnchor="end">{value}</text>
        </g>
      ))}
      <text x={12} y={PAD_TOP - 8} fontSize="11" style={{ fill: 'var(--ink-muted)' }}>jobs</text>

      {xTicks.map(({ x, label }) => (
        <text key={x} x={x} y={HEIGHT - PAD_BOTTOM + 16} fontSize="11" style={{ fill: 'var(--ink-muted)' }} textAnchor="middle">{label}</text>
      ))}
      {dateTicks.map(({ x, label }) => (
        <text key={x} x={x} y={HEIGHT - PAD_BOTTOM + 32} fontSize="11" style={{ fill: 'var(--ink)' }} fontWeight="600" textAnchor="middle">{label}</text>
      ))}

      <line x1={PAD_LEFT} y1={PAD_TOP + PLOT_HEIGHT} x2={WIDTH - PAD_RIGHT} y2={PAD_TOP + PLOT_HEIGHT} style={{ stroke: 'var(--ink-muted)' }} />
      <line x1={PAD_LEFT} y1={PAD_TOP} x2={PAD_LEFT} y2={PAD_TOP + PLOT_HEIGHT} style={{ stroke: 'var(--ink-muted)' }} />

      <path d={buildPath(running, maxValue)} fill="none" style={{ stroke: 'var(--brand)' }} strokeWidth="2" />
      <path d={buildPath(pending, maxValue)} fill="none" style={{ stroke: 'var(--status-warn)' }} strokeWidth="2" />
      <text x={PAD_LEFT} y={14} fontSize="12" style={{ fill: 'var(--brand)' }}>running</text>
      <text x={PAD_LEFT + 70} y={14} fontSize="12" style={{ fill: 'var(--status-warn)' }}>pending</text>
    </svg>
  );
}

export default HistoryChart;
