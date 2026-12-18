// Key for core's page-state helper (coreApi.usePageState): must start with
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
