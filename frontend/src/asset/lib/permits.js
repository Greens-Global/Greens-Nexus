// A property's permits, read one way everywhere (12/27/2026): the Permits table, the dates
// scanner, Development, the Overview and the counts.
//
// One permit, one row. The permit matrix brought in years ago and a Construction job's own
// permit (id "cx-...") can both carry the same permit number: Temecula listed eight permits
// twice, and the old copies read "188 days overdue" beside the job's 2027 dates. Rows with the
// same number are read as ONE permit: the job's entry leads (else the later one), and what it
// leaves blank comes from the other. Reading only - both rows stay on file, and `index` /
// `entries` say which ones they are.
import { permitValue, PERMIT_KEYS } from './permitKeys.js';
import { formatDate } from './format.js';

const text = (v) => String(v ?? '').trim();
const blank = (v) => !text(v) || /^n\/?a$/i.test(text(v));
const fromJob = (row) => /^cx-/.test(text(row?.id));

/** "bpt 1900678" and "BPT1900678" are one permit; no number = never matched. */
export function permitNumberKey(row) {
  return numberKey(permitValue(row, PERMIT_KEYS.number));
}
/** The number itself as it is compared - the server's rule too (construction_permits.number_key). */
export function numberKey(v) {
  const k = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /\d/.test(k) ? k : '';
}

/** One permit in words: "South Patio, Issued, expires 02/02/2027". */
export function permitWords(row) {
  const end = permitDay(permitValue(row, PERMIT_KEYS.expiration));
  return [permitValue(row, PERMIT_KEYS.type) || 'Permit', permitValue(row, PERMIT_KEYS.status), end && `expires ${formatDate(end)}`].filter(Boolean).join(', ');
}

/** The permit already on file under `number`, or null: { row, index }. `editing` is the row being
 *  changed - it, and any second entry of the same permit, is not "another" one. */
export function permitOnFile(permits, number, editing = null) {
  const key = numberKey(number);
  if (!key) return null;
  if (editing != null && permitNumberKey((permits || [])[editing]) === key) return null;
  return mergedPermits(permits).find(({ row }) => permitNumberKey(row) === key) || null;
}

/** [{ row, index, entries: [index], fromJob }] in the order the permits first appear. */
export function mergedPermits(permits) {
  const out = [];
  const byNo = new Map();
  (permits || []).forEach((row, index) => {
    if (!row) return;
    const key = permitNumberKey(row);
    const had = key && byNo.get(key);
    if (!had) {
      const item = { row, index, entries: [index], fromJob: fromJob(row) };
      out.push(item);
      if (key) byNo.set(key, item);
      return;
    }
    const newLeads = fromJob(row) || !had.fromJob;
    const lead = newLeads ? row : had.row;
    const rest = newLeads ? had.row : row;
    const merged = { ...rest };
    Object.keys(lead).forEach((k) => { if (!blank(lead[k]) || !(k in merged)) merged[k] = lead[k]; });
    had.row = merged;
    had.entries.push(index);
    if (newLeads) had.index = index;
    had.fromJob = had.fromJob || fromJob(row);
  });
  return out;
}

const CLOSED = /^(closed|approved|permitted|issued|finaled|completed?|legacy closed|n\/a|na)\b/i;
/** A permit is open unless its status says it is done (closed, approved, issued...). */
export const permitOpen = (row) => !CLOSED.test(permitValue(row, PERMIT_KEYS.status));
/** The ball is in our court: "Our", "Us", or our own name ("Greens Global"). */
export const permitOurs = (row) => /^(ours?|us|we)\b|\bgreens\b|\bggcon\b/i.test(permitValue(row, PERMIT_KEYS.court));

/** A date on a permit as YYYY-MM-DD ("2026-04-24 00:00:00" was a spreadsheet's), else ''. */
export function permitDay(v) {
  const s = text(v);
  const iso = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(s);
  if (iso) return iso[1];
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return us ? `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}` : '';
}
/** Is this permit column a day? */
export const isPermitDateKey = (key) => /\bdate\b|^initial submitt/i.test(key);

// The order a person reads a permit in: what it is, where it stands, who has it, when, then notes.
const ORDER = [/^permit\s*\/\s*approval|^permit type|^type$/i, /^permit\s*(no|number|#)/i, /status/i, /^phase$/i, /jurisdiction|^agency$/i, /ball in/i,
  /internal owner/i, /agency contact/i, /e-?mail/i, /initial submit/i, /re-?submittal/i, /issuance|issued/i, /expir/i, /note/i];
const rank = (key) => { const i = ORDER.findIndex((re) => re.test(key)); return i < 0 ? ORDER.length - 1.5 : i; };
export const inPermitOrder = (keys) => keys.map((k, i) => [k, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([k]) => k);
