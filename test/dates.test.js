// User's rule: every date on screen or in an export is day month year. This
// checks the one helper all of them go through, and that nothing else in the
// frontend formats a date.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

let D;
test.before(async () => {
  process.env.TZ = 'Europe/London';
  D = await import('../frontend/components/dateText.js');
  // a stand-in for core's formatter (core's own is not in this repo)
  const two = n => String(n).padStart(2, '0');
  D.setCoreDates({ formatDateTime: d => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}` });
});

test('dates inside logs, command output and messages are rewritten', () => {
  const cases = {
    '[2026-11-30T12:00:00.123] error: x': '[30/11/2026 12:00:00.123] error: x',
    'Reason=Not responding [slurm@2026-11-30T09:15:00]': 'Reason=Not responding [slurm@30/11/2026 09:15:00]',
    '2026-11-30T12:00:01+0000 node2 slurmd[12]: started': '30/11/2026 12:00:01 node2 slurmd[12]: started',
    'finance reports 2 GPUs for 2026-11-30.': 'finance reports 2 GPUs for 30/11/2026.',
    'from 2026-04-01 to 2027-03-31': 'from 01/04/2026 to 31/03/2027',
    '"startedAt": "2026-07-01T23:30:05.000Z",': '"startedAt": "02/07/2026 00:30:05",',
    'Active: failed since Mon 2026-11-30 12:00:00 GMT; 2min ago': 'Active: failed since Mon 30/11/2026 12:00:00 GMT; 2min ago',
    'Nov 30 12:00:01 node2 slurmd[12]: started': '30 Nov 12:00:01 node2 slurmd[12]: started',
    'Dec  3 02:00:00 node2 kernel: x': '03 Dec 02:00:00 node2 kernel: x',
    'Mon Nov 30 12:00:00 2026': 'Mon 30 Nov 2026 12:00:00'
  };
  for (const [from, to] of Object.entries(cases)) {
    assert.strictEqual(D.dayFirstText(from), to, from);
    assert.strictEqual(D.dayFirstText(to), to, `second pass: ${to}`);
  }
});

test('file names, paths, year ranges and versions are left exactly as they are', () => {
  for (const same of [
    '/etc/slurm/slurm.conf.bak-2026-11-30',
    '/var/backups/2026-11-30/gres.conf',
    'report-2026-11-30T1200.txt',
    '2026-11-30.log',
    'financial year 2026-2027',
    'slurm 25.11.6, job 1538_2, port 6817-6818',
    'backup gres.conf.mff-20261130-120000'
  ]) assert.strictEqual(D.dayFirstText(same), same);
  assert.strictEqual(D.dayFirstText(undefined), undefined);
  assert.strictEqual(D.dayFirstText(null), null);
});

test('download names carry the date day month year', () => {
  assert.strictEqual(D.fileStamp(new Date(2026, 10, 30, 14, 5)), '30-11-2026_14-05');
});

test("a time with a zone goes through core's formatter; the entry point hands it over", () => {
  const entry = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'index.js'), 'utf8');
  assert.match(entry, /setCoreDates\(coreApi\.dates\)/);
});

const root = path.join(__dirname, '..', 'frontend');
const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return sources(p);
  return p.endsWith('.js') ? [p] : [];
});

test('only core formats dates; no locale default, no browser date input', () => {
  for (const file of sources(root)) {
    const name = path.relative(root, file);
    if (name === path.join('components', 'dateText.js')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const banned = /toLocale\w*String|toISOString|toDateString\(\)\}|toTimeString|toUTCString|DateTimeFormat|type=.{0,3}(date|datetime-local|month|week)\b/.exec(text);
    assert.ok(!banned, `${name}: ${banned && banned[0]}`);
    // a raw date field straight into the page
    const raw = />\{[\w.]*\.(createdAt|updatedAt|startDate|endDate|startedAt|finishedAt|captured_at|date)\}/.exec(text);
    assert.ok(!raw, `${name}: raw date ${raw && raw[0]}`);
  }
});
