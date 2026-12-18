// User's rule: every table sorts through core's shared helper (useTable/Th in
// frontend/components/sortableTable.js), never a home-made sort. This checks
// the raw values given to core, and that no table is left out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

let V;
test.before(async () => { V = await import('../frontend/components/tableValues.js'); });

test('Slurm time limits become minutes, in every written form', () => {
  const cases = { 45: 45, '30:30': 30.5, '12:00:00': 720, '1-0': 1440, '1-02:30': 1590, '7-00:00:00': 10080 };
  for (const [text, minutes] of Object.entries(cases)) assert.strictEqual(V.slurmMinutes(text), minutes, text);
  assert.strictEqual(V.slurmMinutes('INFINITE'), V.LARGEST);
  assert.strictEqual(V.slurmMinutes('unlimited'), V.LARGEST);
  for (const none of ['', null, undefined, 'soon']) assert.strictEqual(V.slurmMinutes(none), null);
});

test('memory sizes become MB; numbers keep their value; no value is empty', () => {
  assert.strictEqual(V.memoryMb('500'), 500);
  assert.strictEqual(V.memoryMb('4000M'), 4000);
  assert.strictEqual(V.memoryMb('32G'), 32768);
  assert.strictEqual(V.memoryMb('1T'), 1048576);
  assert.strictEqual(V.memoryMb('lots'), null);
  assert.strictEqual(V.numberOrEmpty('12.5'), 12.5);
  assert.strictEqual(V.numberOrEmpty(0), 0);
  for (const none of ['', null, undefined]) assert.strictEqual(V.numberOrEmpty(none), null);
});

test('saved-sort keys only use characters core accepts', () => {
  assert.strictEqual(V.tableKey('stats.usage.gpu'), 'slurm.stats.usage.gpu');
  assert.strictEqual(V.tableKey('stats.usage.a b/c'), 'slurm.stats.usage.a_b_c');
  assert.strictEqual(V.tableKey('x'.repeat(300)).length, 120);
});

const root = path.join(__dirname, '..', 'frontend');
const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return sources(p);
  return p.endsWith('.js') ? [p] : [];
});

test('every table is sortable: one useTable per <table>, no plain data header, no home-made sort', () => {
  let tables = 0;
  for (const file of sources(root)) {
    const name = path.relative(root, file);
    if (name.endsWith('sortableTable.js')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const found = (text.match(/<table\b/g) || []).length;
    tables += found;
    assert.strictEqual((text.match(/\buse(?:Search)?Table\(/g) || []).length, found, `${name}: tables without useTable`);
    // only empty headers and the buttons column may stay plain
    for (const [, inner] of text.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)) {
      assert.ok(['', 'Actions'].includes(inner.trim()), `${name}: header '${inner.trim()}' cannot be sorted`);
    }
    assert.ok(!/aria-sort|sortDirection|setSort\b/.test(text), `${name}: home-made table sorting`);
  }
  assert.ok(tables >= 15, `expected the module's tables, found ${tables}`);
});
