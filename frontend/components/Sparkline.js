import React from 'react';

// Tiny, dependency-free, axis-less trend line - the normal convention for a
// compact inline sparkline, as opposed to HistoryChart.js's full chart
// (which does have labeled axes).
function Sparkline({ values, width = 120, height = 32, color = 'var(--brand)' }) {
  if (!values || values.length === 0) {
    return <svg width={width} height={height} />;
  }
  const pad = 2;
  const max = Math.max(1, ...values);
  const stepX = values.length > 1 ? (width - 2 * pad) / (values.length - 1) : 0;
  const path = values
    .map((v, i) => {
      const x = pad + i * stepX;
      const y = pad + (height - 2 * pad) - (max > 0 ? (v / max) * (height - 2 * pad) : 0);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="24h trend">
      <path d={path} fill="none" style={{ stroke: color }} strokeWidth="1.5" />
    </svg>
  );
}

export default Sparkline;
