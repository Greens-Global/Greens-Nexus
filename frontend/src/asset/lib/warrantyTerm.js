// Derives a warranty's term length (in whole months) from its start/expiration dates.
// Used by RecordModal to auto-populate the read-only "Term (Months, Auto)" field whenever
// either date changes, and again on save so the persisted value always matches the dates.

/** [year, month, day] from the words themselves: `new Date('2026-01-01')` is midnight UTC, which is
 *  the day before in every US time zone and made a term starting on the 1st a month short. */
function ymd(v) {
  const t = String(v).trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (iso) return iso.slice(1, 4).map(Number);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  return us ? [Number(us[3]), Number(us[1]), Number(us[2])] : null;
}

/** Whole months between `start` and `end` (calendar-aware, not just days/30). '' if either date is missing/invalid, or the range is negative. */
export function warrantyTermMonths(start, end) {
  if (!start || !end) return '';
  const s = ymd(start);
  const e = ymd(end);
  if (!s || !e) return '';
  let months = (e[0] - s[0]) * 12 + (e[1] - s[1]);
  if (e[2] < s[2]) months--;
  return months < 0 ? '' : String(months);
}
