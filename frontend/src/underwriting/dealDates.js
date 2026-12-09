// A deal's key dates - offers due, the LOI, the contract, the end of due
// diligence, the day the deposit goes hard, financing, closing. They are the
// DEAL's (uw_deals.dates, saved with the deal's own rev), not a scenario's,
// and they move no number. This file is the ONE place the words for a date
// are written: the Deals list, the Summary and the package read it.
//
// The keys are the server's too (routers/underwriting.py DATE_KINDS;
// test_underwriting.py keeps them equal).
import { day, plural } from './lib';

export const DATE_KINDS = [
  { key: 'offers_due', label: 'Offers Due' },
  { key: 'loi', label: 'LOI Sent' },
  { key: 'psa', label: 'Contract Signed' },
  { key: 'dd_end', label: 'Due Diligence Ends' },
  { key: 'deposit_hard', label: 'Deposit Goes Hard' },
  { key: 'financing', label: 'Financing Deadline' },
  { key: 'closing', label: 'Closing' },
  { key: 'other', label: 'Other' },
];
const KIND = Object.fromEntries(DATE_KINDS.map((k) => [k.key, k]));

/** What a row is called: its own words for "Other", the kind's otherwise. */
export const dateLabel = (r) => (r?.kind === 'other' || !KIND[r?.kind] ? (r?.label || 'Other') : KIND[r.kind].label);

export const dateRow = (r = {}) => ({
  id: typeof r.id === 'string' && r.id ? r.id : `dt-${Math.random().toString(36).slice(2, 10)}`,
  kind: KIND[r.kind] ? r.kind : 'other', label: typeof r.label === 'string' ? r.label : '',
  on: /^\d{4}-\d{2}-\d{2}$/.test(r.on || '') ? r.on : '', note: typeof r.note === 'string' ? r.note : '', done: !!r.done,
});
export const cleanDates = (list) => (Array.isArray(list) ? list : []).map(dateRow);

/** Today as the person's own computer reads it (yyyy-mm-dd) - a deadline is a day, not an instant. */
export function todayIso(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Whole days from `today` to `iso` (negative = past). */
export function daysUntil(iso, today = todayIso()) {
  const at = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((at(iso) - at(today)) / 86400000);
}

/** The rows that carry a day, soonest first, each with how far off it is. */
export function datedRows(dates, today = todayIso()) {
  return cleanDates(dates).filter((r) => r.on).map((r) => ({ ...r, days: daysUntil(r.on, today) })).sort((a, b) => a.on.localeCompare(b.on));
}

/**
 * What needs watching next: the earliest date not marked done - one already
 * past counts (it is late until someone ticks it). Null when nothing is open.
 */
export function nextDate(dates, today = todayIso()) {
  const open = datedRows(dates, today).filter((r) => !r.done);
  return open[0] || null;
}

/** "Due Diligence Ends in 12 days" / "tomorrow" / "today" / "Closing was 3 days ago". */
export function dateWords(r) {
  const what = dateLabel(r);
  if (r.days > 1) return `${what} in ${plural(r.days, 'day')}`;
  if (r.days === 1) return `${what} tomorrow`;
  if (r.days === 0) return `${what} today`;
  return `${what} was ${r.days === -1 ? 'yesterday' : `${plural(-r.days, 'day')} ago`}`;
}
/** Late = past its day and nobody ticked it. The one test for red. */
export const isLate = (r) => !!r && !r.done && r.days < 0;

/**
 * The dates in sentences, for the Summary and the package: what is late, what
 * is next, what follows. Each sentence is { text, late }.
 */
export function datesRead(dates, today = todayIso()) {
  const rows = datedRows(dates, today);
  if (!rows.length) return [];
  const open = rows.filter((r) => !r.done);
  const late = open.filter(isLate);
  const ahead = open.filter((r) => r.days >= 0);
  const out = [];
  late.forEach((r) => out.push({ text: `${dateWords(r)} (${day(r.on)}) and is not marked done.`, late: true }));
  if (ahead[0]) out.push({ text: `${late.length ? 'Next' : 'Next up'}: ${dateWords(ahead[0])}, on ${day(ahead[0].on)}.`, late: false });
  if (ahead.length > 1) {
    const rest = ahead.slice(1, 4).map((r) => `${dateLabel(r)} on ${day(r.on)}`);
    out.push({ text: `Then ${rest.length > 1 ? `${rest.slice(0, -1).join(', ')} and ${rest[rest.length - 1]}` : rest[0]}${ahead.length > 4 ? `, and ${plural(ahead.length - 4, 'more date')}` : ''}.`, late: false });
  }
  if (!open.length) out.push({ text: `Every date on file is done - the last was ${dateLabel(rows[rows.length - 1])} on ${day(rows[rows.length - 1].on)}.`, late: false });
  return out;
}
