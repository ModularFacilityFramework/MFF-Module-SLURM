// Dates must order by the real date, never by their dd/MM/yyyy text. Core's
// sorter does the ordering of every table: this checks each date column hands
// it the raw value with type 'date', and that the module's own lists (server
// ORDER BY, allocation lines) are in date order too.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const A = require('../backend/services/slurmAllocations');

const DAYS = ['2025-12-31', '2026-11-10', '2026-12-05', '2026-12-09T09:00:00', '2026-12-09T14:59:00'];

test('allocation lines come out in date order whatever order they arrive in', () => {
  const lines = [3, 1, 4, 0, 2].map(i => ({ id: i + 1, groupId: 1, groupName: 'g', gpus: 1, startDate: DAYS[i].slice(0, 10), endDate: null }));
  const parsed = A.parseLines({ lines });
  const view = A.computeView({ ...parsed, mappings: [], accounts: [{ name: 'g', grpTres: '' }], today: '2026-12-09' });
  const starts = view.groups[0].lines.map(l => l.startDate);
  assert.deepStrictEqual(starts, ['2025-12-31', '2026-11-10', '2026-12-05', '2026-12-09', '2026-12-09']);
  // same day: by line number, 10 after 9
  const same = A.parseLines({ lines: [10, 9, 2].map(id => ({ id, groupId: 1, groupName: 'g', gpus: 1, startDate: '2026-12-09', endDate: null })) });
  const v2 = A.computeView({ ...same, mappings: [], accounts: [{ name: 'g', grpTres: '' }], today: '2026-12-09' });
  assert.deepStrictEqual(v2.groups[0].lines.map(l => l.id), [2, 9, 10]);
});

test('every list read from the database is ordered by its date column, not by text or id alone', () => {
  const files = ['backend/services/slurmAudit.js', 'backend/services/slurmAllocations.js', 'backend/services/slurmConfigApply.js'];
  for (const f of files) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const [, order] of text.matchAll(/ORDER BY ([^`]*)/g)) {
      assert.ok(!/^id\b/.test(order.trim()), `${f}: ORDER BY ${order.trim()} (a date list must lead with created_at)`);
    }
  }
  const routes = fs.readFileSync(path.join(__dirname, '..', 'backend/routes/slurmRoutes.js'), 'utf8');
  assert.ok(!/ORDER BY\s+\w*date_text|DATE_FORMAT\([^)]*\)\s*(ASC|DESC)/i.test(routes));
});

// Every date column of every table: raw value, type 'date' (or number for a year).
const root = path.join(__dirname, '..', 'frontend');
const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? sources(p) : p.endsWith('.js') ? [p] : [];
});

test('date columns give core the raw value with type date, never formatted text', () => {
  const found = [];
  for (const file of sources(root)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [line] of text.matchAll(/^.*\btype: 'date'.*$/gm)) {
      found.push(`${path.basename(file)}: ${line.trim()}`);
      assert.ok(!/format(Date|DateTime|Month|DayName)\(/.test(line), `${file}: sorts by formatted text: ${line.trim()}`);
    }
    // a column named like a date must not stay a text column
    for (const [, key, def] of text.matchAll(/^\s*(when|from|to|next|period|date|created|started|finished)\s*:\s*(.*(?:\n.*){0,2})/gm)) {
      assert.ok(/type: '(date|number)'/.test(def), `${path.basename(file)}: column ${key} is not typed as a date: ${def}`);
    }
  }
  assert.ok(found.length >= 5, `expected the module's date columns, found ${found.length}: ${found.join(' | ')}`);
});

test('raw date shapes this module sends order chronologically as core reads them', () => {
  const raw = ['2026-12-09T14:59:00', '2025-12-31', '2026-12-09T09:00:00', '2026-11-10T00:00:00.000Z', '2026-12-05'];
  const asc = [...raw].sort((a, b) => Date.parse(a) - Date.parse(b));
  assert.deepStrictEqual(asc.map(v => v.slice(0, 10)), ['2025-12-31', '2026-11-10', '2026-12-05', '2026-12-09', '2026-12-09']);
  assert.deepStrictEqual(asc.slice(3), ['2026-12-09T09:00:00', '2026-12-09T14:59:00']);
  // the month column sends 'yyyy-MM-01', which also reads as a date
  assert.ok(Date.parse('2025-12-01') < Date.parse('2026-02-01') && Date.parse('2026-02-01') < Date.parse('2026-11-01'));
});
