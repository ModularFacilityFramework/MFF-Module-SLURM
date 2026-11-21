// The storage side of the page-state helper (frontend/components/pageStateStore.js):
// per-user keys, invalid saved values fall back, blocked storage is survivable.
const test = require('node:test');
const assert = require('node:assert');

let S;
test.before(async () => { S = await import('../frontend/components/pageStateStore.js'); });

function mem() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), m };
}

test('keys are per user and per module', () => {
  assert.strictEqual(S.storageKey(7, 'tab'), 'mff:slurm:7:tab');
  assert.notStrictEqual(S.storageKey(7, 'tab'), S.storageKey(8, 'tab'));
  assert.strictEqual(S.storageKey(undefined, 'tab'), 'mff:slurm:anon:tab');
});

test('round trip, default when nothing saved, invalid saved value falls back, clear', () => {
  const st = mem();
  const k = S.storageKey(1, 'x');
  assert.strictEqual(S.readState(st, k, 'dflt'), 'dflt');
  S.writeState(st, k, { a: [1, 2] });
  assert.deepStrictEqual(S.readState(st, k, null), { a: [1, 2] });
  assert.strictEqual(S.readState(st, k, 'dflt', v => typeof v === 'string'), 'dflt', 'validator says no');
  st.setItem(k, '{not json');
  assert.strictEqual(S.readState(st, k, 'dflt'), 'dflt', 'corrupt value');
  S.clearState(st, k);
  assert.strictEqual(S.readState(st, k, 'dflt'), 'dflt');
  assert.strictEqual(st.m.size, 0);
});

test('blocked storage: reads and writes never throw, the in-memory copy still works', () => {
  const bad = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  const k = S.storageKey(1, 'blocked');
  S.writeState(bad, k, 'kept');
  assert.strictEqual(S.readState(bad, k, 'dflt'), 'kept');
  S.clearState(bad, k);
  assert.strictEqual(S.readState(bad, k, 'dflt'), 'dflt');
  S.writeState(null, k, 5);
  assert.strictEqual(S.readState(null, k, 0), 5);
  S._resetMemory();
  assert.strictEqual(S.readState(null, k, 0), 0);
});
