// Dates inside free text (log files, command output, stored messages): core
// formats single dates (coreApi.dates) but has no function for a date inside a
// text, so this file rewrites those to day month year. A time with a zone is
// shown through core's formatter. No React, so the tests can load it.
let dates = null;
// Called once from register().
export function setCoreDates(coreDates) {
  dates = coreDates;
}
const two = n => String(n).padStart(2, '0');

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
          return `${dates.formatDateTime(local)}${seconds}`;
        }
      }
      return `${d}/${m}/${y}${time ? ` ${time}` : ''}`;
    })
    .replace(MONTH_FIRST, (all, month, day, time, zone, year) =>
      `${two(day)} ${month}${year || ''} ${time}${zone || ''}`);
}

// For download names: 30-11-2026_14-05
export const fileStamp = (date = new Date()) => dates.formatDateTime(date).replace(/\//g, '-').replace(' ', '_').replace(':', '-');
