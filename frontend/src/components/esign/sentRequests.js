// Sent Requests you can work from (Neil, 12/01/2026): whose turn it is and for
// how long, an order that puts the longest wait first, and a CSV of what is
// on screen. One place for the rules, so the row, the sort and the file agree.
import { formatPacificDate } from '../../lib/datetime';

const SIGNING = ['signer', 'countersigner', 'witness', 'approver', 'certified_delivery'];
const acts = (p) => SIGNING.includes(p.partyRole || 'signer');
const DONE = ['signed', 'approved', 'acknowledged'];
const DAY = 86400000;

export const signersOf = (r) => (r?.parties || []).filter(p => (p.partyRole || 'signer') !== 'cc');
export const signedCount = (r) => signersOf(r).filter(p => DONE.includes(p.status)).length;

// Who an envelope that is still out is waiting on, and since when: in order,
// the first person who has not acted; all at once, everyone who has not. The
// wait runs from the last signature before them, else from the send.
// -> { names: [..], days, since } | null
export function waitingOn(r, now = Date.now()) {
  if (!r || r.status !== 'pending') return null;
  const acting = (r.parties || []).filter(acts).sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));
  const open = acting.filter(p => !DONE.includes(p.status) && p.status !== 'declined');
  if (!open.length) return null;
  const who = r.routing === 'parallel' ? open : [open[0]];
  const stamps = acting.map(p => Date.parse(p.signedAt || '')).filter(Number.isFinite);
  const since = Math.max(Date.parse(r.createdAt || '') || 0, ...stamps);
  const days = since ? Math.max(0, Math.floor((now - since) / DAY)) : 0;
  return { names: who.map(p => p.name || p.email || 'a signer'), days, since };
}

const people = (names) => (names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.length} people`);
const dayWords = (w, anySigned) => (w.days === 0 ? (anySigned ? 'since today' : 'sent today') : `${w.days} day${w.days === 1 ? '' : 's'}`);

// The row's own line, in words: "Waiting on Jordan Avery, 4 days".
export function stateLine(r, now = Date.now()) {
  const w = waitingOn(r, now);
  if (w) return `Waiting on ${people(w.names)}, ${dayWords(w, signedCount(r) > 0)}`;
  if (r.status === 'completed') return `Fully Executed${r.completedAt ? ` ${formatPacificDate(r.completedAt)}` : ''}`;
  if (r.status === 'declined') {
    const by = (r.parties || []).find(p => p.status === 'declined');
    return by ? `Declined by ${by.name || by.email}` : 'Declined';
  }
  if (r.status === 'voided') return 'Voided';
  if (r.status === 'expired') return 'Expired';
  return 'Awaiting Signatures';
}

export const SORTS = [['waiting', 'Longest Waiting'], ['newest', 'Newest First'], ['oldest', 'Oldest First']];

// Longest Waiting: what is still out first, the longest wait on top; then the
// rest, newest first. The two date orders are by the day it was sent.
export function sortRequests(list, mode = 'waiting', now = Date.now()) {
  const sent = (r) => Date.parse(r.createdAt || '') || 0;
  const rows = [...(list || [])];
  if (mode === 'oldest') return rows.sort((a, b) => sent(a) - sent(b));
  if (mode === 'newest') return rows.sort((a, b) => sent(b) - sent(a));
  return rows.sort((a, b) => {
    const wa = waitingOn(a, now), wb = waitingOn(b, now);
    if (!!wa !== !!wb) return wa ? -1 : 1;
    if (wa && wb && wa.since !== wb.since) return wa.since - wb.since;
    return sent(b) - sent(a);
  });
}

const cell = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const usDay = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${m[2]}/${m[3]}/${m[1]}` : ''; };
const STATUS = { pending: 'Awaiting Signatures', completed: 'Fully Executed', declined: 'Declined', voided: 'Voided', expired: 'Expired' };

// The rows on screen as a spreadsheet: one line an envelope.
export function requestsCsv(list, now = Date.now()) {
  const head = ['Document', 'Status', 'Waiting On', 'Days Waiting', 'Signed', 'Signers', 'Recipients', 'Sent', 'Expires', 'Completed', 'Sent By'];
  const rows = (list || []).map((r) => {
    const w = waitingOn(r, now);
    const partial = r.status === 'pending' && signedCount(r) > 0;
    return [r.title || '', partial ? 'Partially Executed' : STATUS[r.status] || r.status || '', w ? w.names.join('; ') : '', w ? w.days : '',
      signedCount(r), signersOf(r).length, signersOf(r).map(p => `${p.name || ''} <${p.email || ''}>`).join('; '),
      r.createdAt ? formatPacificDate(r.createdAt) : '', usDay(r.expiresOn), r.completedAt ? formatPacificDate(r.completedAt) : '', r.createdBy || ''];
  });
  return [head, ...rows].map(row => row.map(cell).join(',')).join('\r\n');
}

export function downloadCsv(name, text) {
  const url = URL.createObjectURL(new Blob([String.fromCharCode(0xfeff) + text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* already gone */ } }, 30000);
}
