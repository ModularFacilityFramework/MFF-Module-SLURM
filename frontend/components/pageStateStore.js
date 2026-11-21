// Pure storage side of the page-state helper (no React), so it can be tested
// with node:test. usePageState.js is the React side.
const PREFIX = 'mff:slurm:';

export function browserStorage() {
  try { return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null; } catch { return null; }
}

// In-memory fallback when localStorage is blocked: still survives leaving a
// tab (the module stays loaded), just not a reload.
const memory = new Map();

export function storageKey(userId, key) {
  return `${PREFIX}${userId === undefined || userId === null || userId === '' ? 'anon' : userId}:${key}`;
}

export function readState(storage, fullKey, fallback, isValid) {
  let raw;
  try { raw = storage ? storage.getItem(fullKey) : memory.get(fullKey); } catch { raw = memory.get(fullKey); }
  if (raw === null || raw === undefined) return fallback;
  try {
    const value = JSON.parse(raw);
    if (isValid && !isValid(value)) return fallback;
    return value;
  } catch { return fallback; }
}

export function writeState(storage, fullKey, value) {
  const raw = JSON.stringify(value);
  memory.set(fullKey, raw);
  try { if (storage) storage.setItem(fullKey, raw); } catch { /* storage full or blocked: memory copy remains */ }
}

export function clearState(storage, fullKey) {
  memory.delete(fullKey);
  try { if (storage) storage.removeItem(fullKey); } catch { /* ignore */ }
}

export function _resetMemory() { memory.clear(); }


// Key for mff-core's page-state helper (coreApi.usePageState): must start with
// the module id and may only hold A-Za-z0-9 _ . : - (max 120 characters).
// Anything else (a user or account name with other characters) becomes "_";
// an over-long key is cut and ends with a short hash of the whole so two long
// keys never collide.
export function coreKey(key) {
  const full = `slurm.${String(key).replace(/[^A-Za-z0-9_.:-]/g, '_')}`;
  if (full.length <= 120) return full;
  let h = 5381;
  for (let i = 0; i < full.length; i++) h = ((h * 33) ^ full.charCodeAt(i)) >>> 0;
  return `${full.slice(0, 109)}-${h.toString(36).padStart(7, '0').slice(0, 7)}`;
}
