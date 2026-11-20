// Argument validation for every Slurm write this module performs. Every
// value that reaches a sacctmgr/scontrol argv - and, because sacctmgr
// itself parses `Key=Value` tokens out of argv, even values that can never
// reach a shell - goes through one of these allowlist checks first. A
// failure throws ValidationError (statusCode 400); nothing is ever
// "sanitised" into something else.
class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

// User / account / QOS / partition / node names: Slurm itself accepts more,
// but no real name here needs more than this, and this can never start
// with '-' (option injection) or contain '=', ',', whitespace or quotes.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function name(value, label) {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    throw new ValidationError(`${label} must be 1-64 characters: letters, digits, '_', '.', '-' (not starting with '-' or '.')`);
  }
  return value;
}

// Free-text-ish fields (account description/organization). No spaces on
// purpose: sacctmgr re-tokenises its arguments.
const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
function word(value, label) {
  if (typeof value !== 'string' || !WORD_RE.test(value)) {
    throw new ValidationError(`${label} must be 1-100 characters: letters, digits, '_', '.', '-' (no spaces)`);
  }
  return value;
}

// Node drain reason: one argv element, so spaces are fine, but nothing that
// could confuse scontrol's own Key=Value parsing.
const REASON_RE = /^[A-Za-z0-9][A-Za-z0-9 _.,:;()/#@+-]{2,99}$/;
function reason(value) {
  if (typeof value !== 'string' || !REASON_RE.test(value.trim())) {
    throw new ValidationError(`reason is required: 3-100 characters (letters, digits, spaces and _ . , : ; ( ) / # @ + -)`);
  }
  return value.trim();
}

const TRES_KEY_RE = /^(cpu|mem|node|billing|energy|gres\/[A-Za-z0-9_.:-]{1,60}|license\/[A-Za-z0-9_.:-]{1,60})$/;
const TRES_VAL_RE = /^(-1|\d{1,12}[KkMmGgTt]?)$/;

// "gres/gpu=4,cpu=64" -> normalised string; '-1' as a value clears that
// one TRES entry. Returns a Map in input order.
function parseTres(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${label} must be like gres/gpu=4,cpu=64 (use =-1 to clear an entry)`);
  }
  const out = new Map();
  for (const part of value.split(',')) {
    const idx = part.indexOf('=');
    const key = idx < 0 ? '' : part.slice(0, idx).trim();
    const val = idx < 0 ? '' : part.slice(idx + 1).trim();
    if (!TRES_KEY_RE.test(key) || !TRES_VAL_RE.test(val)) {
      throw new ValidationError(`${label}: invalid entry '${part}' - expected key=value, key one of cpu, mem, node, billing, energy, gres/<name>, license/<name>`);
    }
    out.set(key, val);
  }
  return out;
}

// Integer job limits: undefined = leave alone; null / 'unlimited' / -1 =
// clear (-1 for sacctmgr); otherwise a non-negative integer.
function intLimit(value, label) {
  if (value === null || value === 'unlimited' || value === -1 || value === '-1') return '-1';
  const n = Number(value);
  if (typeof value === 'boolean' || value === '' || !Number.isInteger(n) || n < 0 || n > 1e9) {
    throw new ValidationError(`${label} must be a non-negative integer, or unlimited`);
  }
  return String(n);
}

// MaxTime for partitions: Slurm time formats, or INFINITE.
const TIME_RE = /^(INFINITE|UNLIMITED|\d{1,6}|\d{1,6}:\d{1,2}|\d{1,6}:\d{1,2}:\d{1,2}|\d{1,4}-\d{1,2}(:\d{1,2}(:\d{1,2})?)?)$/i;
function timeLimit(value) {
  if (typeof value !== 'string' || !TIME_RE.test(value.trim())) {
    throw new ValidationError(`maxTime must be INFINITE or a Slurm time like 60, 12:00:00 or 7-00:00:00`);
  }
  return value.trim().toUpperCase();
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new ValidationError(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

// Canonical compare form for a TRES string: Map(key -> MB-or-count number).
function tresNumber(key, val) {
  const m = /^(-1|\d+)([KkMmGgTt]?)$/.exec(val);
  if (!m) return NaN;
  if (m[1] === '-1') return -1;
  const n = Number(m[1]);
  if (key !== 'mem') return n;
  const unit = (m[2] || 'M').toUpperCase();
  return n * ({ K: 1 / 1024, M: 1, G: 1024, T: 1024 * 1024 }[unit]);
}

module.exports = {
  ValidationError, name, word, reason, parseTres, intLimit, timeLimit, oneOf, tresNumber, NAME_RE
};
