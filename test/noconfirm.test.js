// User's rule: no "are you sure" popups. An ordinary action runs on click;
// only a permanent delete may ask.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'frontend');
const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return sources(p);
  return p.endsWith('.js') ? [p] : [];
});

test('nothing in the web page asks to confirm an action', () => {
  for (const file of sources(root)) {
    const text = fs.readFileSync(file, 'utf8');
    const name = path.relative(root, file);
    assert.ok(!/\bconfirm\(|are you sure|setConfirming|Apply this change|Review change'/i.test(text), name);
  }
});
