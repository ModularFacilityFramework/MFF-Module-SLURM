// User's rule: every date on screen (and in exports) is day month year -
// dd/MM/yyyy, dd/MM/yyyy HH:mm or dd MMM yyyy. Never year-first, month-first
// or the browser's locale default. All date display goes through this file,
// which uses core's shared formatter (coreApi.dates, core >= 0.1.247) and only
// on an older core formats by itself. ISO stays for storage, the API and
// values used to sort.
// No React and no imports, so the tests can load it.

let core = null;
// Called once from register(); an older core passes nothing.
export function setCoreDates(dates) {
  core = dates || null;
}
const coreFn = name => (core && typeof core[name] === 'function' ? core[name] : null);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = n => String(n).padStart(2, '0');

// A date with no time zone is read by its own digits, so a calendar day never
// moves; anything with a zone is shown in the browser's local time.
const PLAIN_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/;

function parts(value) {
  if (value === null || value === undefined || value === '') return null;
  const plain = typeof value === 'string' ? PLAIN_RE.exec(value) : null;
  if (plain) {
    return { y: plain[1], m: Number(plain[2]), d: Number(plain[3]), hh: plain[4] || '00', mm: plain[5] || '00' };
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return { y: String(date.getFullYear()), m: date.getMonth() + 1, d: date.getDate(), hh: two(date.getHours()), mm: two(date.getMinutes()) };
}

// What cannot be read as a date is shown as it came; no value shows nothing.
const shown = (value, format) => {
  const p = parts(value);
  if (p) return format(p);
  return value === null || value === undefined ? '' : String(value);
};

const viaCore = (name, own) => value => {
  const fn = coreFn(name);
  return fn ? fn(value) : shown(value, own);
};

// 30/11/2026
export const formatDate = viaCore('formatDate', p => `${two(p.d)}/${two(p.m)}/${p.y}`);
// 30/11/2026 14:05
export const formatDateTime = viaCore('formatDateTime', p => `${two(p.d)}/${two(p.m)}/${p.y} ${p.hh}:${p.mm}`);
// 30 Nov 2026
export const formatDayName = viaCore('formatDateShort', p => `${two(p.d)} ${MONTHS[p.m - 1]} ${p.y}`);
// 14:05 (24-hour, whatever the browser's locale; core has no time-only form)
export const formatTime = value => shown(value, p => `${p.hh}:${p.mm}`);

// '2026-11' -> Nov 2026
export function formatMonth(value) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(value));
  const names = (core && core.MONTHS_SHORT) || MONTHS;
  return m && names[Number(m[2]) - 1] ? `${names[Number(m[2]) - 1]} ${m[1]}` : String(value);
}

// Log files, command output and stored messages carry their own dates. Both
// patterns skip anything that is part of a file name or path, which must stay
// exactly as it is.
const ISO_IN_TEXT = /(?<![\w./\\-])((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2}(?!\d))?)?(?![\w/\\-]|\.\w)/g;
// 'Nov 30 12:00:01' (syslog, journalctl), optionally with zone and year (ctime)
const MONTH_FIRST = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}(\d{1,2}) (\d{2}:\d{2}(?::\d{2})?)( [A-Z]{2,5}\b)?( (?:19|20)\d{2}\b)?/g;

// Rewrites every date inside free text to day month year. Times keep their
// seconds (they matter in logs). A UTC time ('...Z') is turned into local
// time; any other time keeps the clock reading it was written with.
export function dayFirstText(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(ISO_IN_TEXT, (all, y, m, d, time, zone) => {
      if (zone === 'Z') {
        const local = new Date(all);
        if (!Number.isNaN(local.getTime())) {
          const seconds = time.length > 5 ? `:${two(local.getSeconds())}` : '';
          return `${formatDateTime(local)}${seconds}`;
        }
      }
      return `${d}/${m}/${y}${time ? ` ${time}` : ''}`;
    })
    .replace(MONTH_FIRST, (all, month, day, time, zone, year) =>
      `${two(day)} ${month}${year || ''} ${time}${zone || ''}`);
}

// For download names: 30-11-2026_14-05
export const fileStamp = (date = new Date()) => formatDateTime(date).replace(/\//g, '-').replace(' ', '_').replace(':', '-');
