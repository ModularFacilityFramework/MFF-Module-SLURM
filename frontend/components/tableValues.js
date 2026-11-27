// Raw sort values for table columns whose shown text would sort wrongly.
// No React here, so the tests can load it directly.

export const LARGEST = Number.MAX_SAFE_INTEGER;

// A Slurm time limit in minutes: INFINITE/UNLIMITED, "M", "M:S", "H:M:S",
// "D-H", "D-H:M", "D-H:M:S". null (sorts last) for anything else.
export function slurmMinutes(text) {
  const s = String(text === null || text === undefined ? '' : text).trim().toUpperCase();
  if (s === 'INFINITE' || s === 'UNLIMITED') return LARGEST;
  const m = s.match(/^(?:(\d+)-)?(\d+)(?::(\d+))?(?::(\d+))?$/);
  if (!m) return null;
  const [, days, a, b, c] = m;
  const n = v => Number(v || 0);
  if (days !== undefined) return n(days) * 1440 + n(a) * 60 + n(b) + n(c) / 60;
  if (c !== undefined) return n(a) * 60 + n(b) + n(c) / 60;
  if (b !== undefined) return n(a) + n(b) / 60;
  return n(a);
}

// A Slurm memory size ("4000M", "32G", "500") in MB.
export function memoryMb(text) {
  const m = String(text === null || text === undefined ? '' : text).trim().toUpperCase().match(/^(\d+(?:\.\d+)?)([KMGT])?B?$/);
  if (!m) return null;
  return Number(m[1]) * { K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 }[m[2] || 'M'];
}

// A number for a numeric column; empty (sorts last) when there is none.
export function numberOrEmpty(v) {
  return v === null || v === undefined || v === '' ? null : Number(v);
}

// Core's saved-state keys allow only these characters.
export function tableKey(id) {
  return `slurm.${String(id).replace(/[^A-Za-z0-9_.:-]/g, '_')}`.slice(0, 120);
}
