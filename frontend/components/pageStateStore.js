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

