// The key given to core's page-state helper (frontend/components/pageKey.js):
// the module prefix, allowed characters only, a length core accepts.
const test = require('node:test');
const assert = require('node:assert');

let S;
test.before(async () => { S = await import('../frontend/components/pageKey.js'); });

test('keys for core\'s page-state helper: slurm. prefix, allowed characters only, at most 120, long keys stay distinct', () => {
  assert.strictEqual(S.coreKey('tab'), 'slurm.tab');
  assert.strictEqual(S.coreKey('users.add.o\'brien@lab x.name'), 'slurm.users.add.o_brien_lab_x.name');
  const long1 = S.coreKey(`config.${'a'.repeat(200)}1`);
  const long2 = S.coreKey(`config.${'a'.repeat(200)}2`);
  for (const k of [long1, long2, S.coreKey('x'.repeat(500))]) { assert.ok(k.length <= 120, k.length); assert.match(k, /^slurm\.[A-Za-z0-9_.:-]+$/); }
  assert.notStrictEqual(long1, long2);
  assert.strictEqual(S.coreKey('x'.repeat(500)), S.coreKey('x'.repeat(500)), 'stable');
});
