const test = require('node:test');
const assert = require('node:assert');
const V = require('../backend/services/slurmValidate');

test('names: accepts real-world logins and rejects anything option- or token-shaped', () => {
  for (const ok of ['jbloggs', 'ab123', 'smith-jones', 'a.b_c', 'NODE2']) assert.strictEqual(V.name(ok, 'x'), ok);
  for (const bad of ['', '-rf', '--help', 'a b', 'a=b', 'a,b', 'a;b', '$(id)', 'a/b', '.hidden', 'x'.repeat(65), null, 5, ['a']]) {
    assert.throws(() => V.name(bad, 'x'), V.ValidationError, JSON.stringify(bad));
  }
});

test('TRES strings: valid entries parse, anything else is refused', () => {
  const m = V.parseTres('gres/gpu=4,cpu=64,mem=128G', 'grpTres');
  assert.deepStrictEqual([...m.entries()], [['gres/gpu', '4'], ['cpu', '64'], ['mem', '128G']]);
  assert.strictEqual(V.parseTres('gres/gpu=-1', 't').get('gres/gpu'), '-1');
  for (const bad of ['', 'gpu=4', 'gres/gpu', 'gres/gpu=four', 'cpu=1;rm', 'cpu=1 mem=2', 'gres/=1', 'cpu=1,,mem=2', '-i=1']) {
    assert.throws(() => V.parseTres(bad, 't'), V.ValidationError, bad);
  }
});

test('integer limits and time limits', () => {
  assert.strictEqual(V.intLimit(5, 'x'), '5');
  assert.strictEqual(V.intLimit('0', 'x'), '0');
  for (const unl of [null, 'unlimited', -1, '-1']) assert.strictEqual(V.intLimit(unl, 'x'), '-1');
  for (const bad of ['', 1.5, -2, 'abc', true, 1e12, '5;x']) assert.throws(() => V.intLimit(bad, 'x'), V.ValidationError);
  for (const ok of ['INFINITE', 'infinite', '60', '12:00:00', '7-00:00:00', '1-12']) assert.ok(V.timeLimit(ok));
  for (const bad of ['', 'garbage', '1 day', '5;6', '-1']) assert.throws(() => V.timeLimit(bad), V.ValidationError);
});

test('drain reason: one argv element, restricted charset', () => {
  assert.strictEqual(V.reason('  GPU fell off the bus  '), 'GPU fell off the bus');
  for (const bad of ['', 'ab', '=x=y', 'a"b"c', 'x'.repeat(101), '`id`', 'a\nb']) assert.throws(() => V.reason(bad), V.ValidationError);
});

test('mem TRES compare in MB', () => {
  assert.strictEqual(V.tresNumber('mem', '128G'), 128 * 1024);
  assert.strictEqual(V.tresNumber('mem', '131072'), 131072);
  assert.strictEqual(V.tresNumber('cpu', '64'), 64);
});
