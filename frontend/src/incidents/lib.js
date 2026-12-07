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
