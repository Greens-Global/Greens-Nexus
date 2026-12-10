// Corrective Action (Neil, 12/07/2026): small shared helpers for the HR >
// Incidents screens. The rules live on the server (backend/hr_incidents.py);
// nothing here decides anything.
import { formatDate, formatDateTime } from '../lib/datetime';
import { FS } from '../lib/typeScale';

// A state is words in the row's own line (the 11/17 rule): red only when it
// is late, green when it is done, quiet when it is over.
export const TONE = {
  late: 'hsl(var(--color-red))',
  warn: 'var(--ink)',
  done: 'var(--wk-brand-ink, #15803d)',
  neutral: 'var(--muted)',
};

export const day = (iso) => (iso ? formatDate(`${String(iso).slice(0, 10)}T12:00:00`) : '');
// Server stamps are UTC without a zone mark.
export const when = (iso) => (iso ? formatDateTime(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`) : '');

export const first = (name) => String(name || '').split(' ')[0] || name || '';

// "09:20" as the server keeps it -> "9:20 AM" (12-hour everywhere a person reads a time).
export const clock = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  if (!m) return '';
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};

// Where a case stands, as the stages it passes through - drawn as the ladder on
// the case sheet. Display only: the server's `status` is the fact, this just
// names the path. HR Review shows only on a case that went to HR first.
export function stagesOf(c) {
  const s = c.status;
  if (s === 'voided' || s === 'draft') return [];
  const viaHr = ['submitted', 'hold'].includes(s) || (c.trail || []).some((t) => ['sent_to_hr', 'hold'].includes(t.action));
  const noNotice = s === 'closed' && !c.notice;
  const names = ['Reported', ...(viaHr ? ['HR Review'] : []), ...(noNotice ? [] : ['Notice Ready', 'Delivered',
    s === 'refused' || c.notice?.refused ? 'Refused to Sign' : 'Signed', ...(c.notice?.followUpDate || s !== 'closed' ? ['Follow-Up'] : [])]), 'Closed'];
  const at = { submitted: 'HR Review', hold: 'HR Review', decided: 'Notice Ready', issued: 'Delivered',
    acknowledged: 'Follow-Up', refused: 'Follow-Up', closed: '' }[s];
  const now = at === 'Follow-Up' && !names.includes('Follow-Up') ? 'Closed' : at;
  const i = s === 'closed' ? names.length : Math.max(0, names.indexOf(now));
  return names.map((name, k) => ({ name, state: k < i ? 'done' : k === i ? (name === 'Refused to Sign' ? 'stop' : 'now') : 'todo' }));
}

// Which section of the New Incident sheet a problem's field sits in.
export const SECTION_OF = {
  employee: 'who', incidentDate: 'who', discoveredDate: 'who',
  item: 'what', facts: 'facts', evidence: 'facts',
  employeeAsked: 'side', discussedDate: 'side', screenAnswer: 'side',
  level: 'action', levelReason: 'action', expectations: 'action', followUpDate: 'action',
};
export const sectionOf = (field) => (String(field).startsWith('details:') ? 'what' : SECTION_OF[field] || '');

/** A 422 from Continue: { field: message } for the fields the sheet knows,
 * and the rest (a problem with no field of its own) as plain lines. */
export function fieldProblemsOf(e) {
  const rows = e?.detail && typeof e.detail === 'object' && Array.isArray(e.detail.fields) ? e.detail.fields : null;
  if (!rows) return { fields: {}, other: problemsOf(e) };
  const fields = {};
  const other = [];
  rows.forEach((r) => { if (r.field && sectionOf(r.field) && !fields[r.field]) fields[r.field] = r.message; else other.push(r.message); });
  return { fields, other };
}

// The queues the list offers, in order. `drafts` and `closed` stand apart.
export const QUEUES = [
  { key: 'open', label: 'All Open' },
  { key: 'mine', label: 'Waiting on Me' },
  { key: 'hold', label: 'With HR First' },
  { key: 'review', label: 'Needs Review' },
  { key: 'ready', label: 'Ready to Issue' },
  { key: 'out', label: 'Out for Signature' },
  { key: 'followup', label: 'Follow-Up Due' },
  { key: 'drafts', label: 'Drafts' },
  { key: 'closed', label: 'Closed' },
];

export function inQueue(row, q) {
  if (q === 'open') return !['closed', 'drafts'].includes(row.queue);
  if (q === 'mine') return !!row.waitsOnMe;
  return row.queue === q;
}

/** "3 need HR review - 1 on hold - 2 follow-ups due" - only what is there. */
export function summarySentence(rows) {
  const n = (q) => rows.filter((r) => r.queue === q).length;
  const parts = [];
  const add = (count, one, many) => { if (count) parts.push(`${count} ${count === 1 ? one : many}`); };
  add(n('hold'), 'with HR first', 'with HR first');
  add(n('review'), 'needs HR review', 'need HR review');
  add(n('ready'), 'ready to issue', 'ready to issue');
  add(n('out'), 'out for signature', 'out for signature');
  add(n('followup'), 'follow-up due', 'follow-ups due');
  return parts.join(' - ');
}

export const H2 = { fontSize: FS.title, fontWeight: 700, color: 'var(--ink)', margin: '22px 0 8px' };
export const LABEL = { fontSize: FS.label, fontWeight: 600, color: 'var(--ink)', marginBottom: 4, display: 'block' };
export const HINT = { fontSize: FS.label, color: 'var(--muted)', lineHeight: 1.45 };
export const BODY = { fontSize: FS.body, color: 'var(--ink)', lineHeight: 1.5 };
export const HAIR = { borderTop: '1px solid var(--line)' };
export const ERR = { fontSize: FS.body, color: 'hsl(var(--color-red))' };

/** A server refusal in words. A 422 from Submit carries every problem. */
export function problemsOf(e) {
  const d = e?.detail;
  if (d && typeof d === 'object' && Array.isArray(d.problems)) return d.problems;
  return [e?.message || 'Something went wrong. Try again.'];
}
