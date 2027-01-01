// Whose move is it? (Neil, 12/05/2026, plan
// https://claude.ai/artifact/CRsnsLqUareskwDQJKTinx)
//
// ONE derived rule - no new status, nothing stored - that says where a live
// ticket stands for the person working it: it is their move, it is in
// progress, or it is waiting on someone else. The Mine list groups by it, the
// ticket's header sentence says it, the phone rows read it. Never write a
// second "does this need me" test: add a case here.
//
//   yours    - the desk owes an answer (the server's needsReply), the ticket
//              was reopened, a waiting ticket's follow-up day has come, or the
//              requester wrote again after it was Resolved (Neil, 12/31/2026)
//   waiting  - Waiting for User / Vendor, On Hold, or an approval pending
//   progress - everything else that is live
//   done     - resolved or closed
//
// The words are built here too, so the list and the ticket never disagree.
// The clock words stay nextClock's - the ONE SLA wording (ticketMeta.js).
import { formatDate } from '../lib/datetime';
import { CLOSED_STATES, nextClock, spanWords, richToPlain } from './ticketMeta';
import { queueMatches, repliedAfterResolve } from './queues';

export const MOVES = ['yours', 'progress', 'waiting'];
export const MOVE_LABEL = { yours: 'Your Move', progress: 'In Progress', waiting: 'Waiting', done: 'Done' };
export const MOVE_HINT = { yours: 'most urgent first', progress: '', waiting: 'each comes back on its day' };
const WAITING_STATES = ['waiting_user', 'waiting_vendor', 'on_hold', 'waiting'];

const lower = (s) => (s || '').toLowerCase();
const asUtc = (iso) => (/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
const msOf = (iso) => (iso ? new Date(asUtc(iso)).getTime() : NaN);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const ago = (ms, now) => (Number.isNaN(ms) ? '' : `${spanWords(now - ms)} ago`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const daysSince = (ms, now) => (Number.isNaN(ms) ? 0 : Math.max(0, Math.floor((now - ms) / 86400000)));

/** A waiting ticket whose follow-up day has come: the server's answer
 *  (`followUpDue`), the browser's clock only for a row without it. */
export function followUpDue(t, now = Date.now()) {
  if (!t || !WAITING_STATES.includes(t.status)) return false;
  if (typeof t.followUpDue === 'boolean') return t.followUpDue;
  const at = msOf(t.followUpAt);
  return !Number.isNaN(at) && at <= now;
}

/** yours | progress | waiting | done */
export function moveOf(t, ctx = {}) {
  const now = ctx.now ?? Date.now();
  if (!t || CLOSED_STATES.includes(t.status)) return repliedAfterResolve(t) ? 'yours' : 'done';
  if (t.approvalStatus === 'pending') return 'waiting';
  if (WAITING_STATES.includes(t.status)) return followUpDue(t, now) ? 'yours' : 'waiting';
  if (t.status === 'reopened') return 'yours';
  return queueMatches('needs_reply', t, ctx) ? 'yours' : 'progress';
}

/** Changed since the caller last opened it: somebody else's comment (or the
 *  ticket itself) is newer than `seenAt`. A row with no `seenAt` field at all
 *  (an older API) is never marked - an honest blank beats a dot on every row. */
export function isUnread(t, ctx = {}) {
  if (!t || !('seenAt' in t)) return false;
  const me = lower(ctx.me);
  const c = t.latestComment;
  const other = c && lower(c.authorId) !== me ? msOf(c.createdAt) : NaN;
  const born = lower(t.createdById || t.requesterId) !== me ? msOf(t.createdAt) : NaN;
  const newest = Math.max(Number.isNaN(other) ? 0 : other, Number.isNaN(born) ? 0 : born);
  if (!newest) return false;
  const seen = msOf(t.seenAt);
  return Number.isNaN(seen) || newest > seen;
}

/** Why the ticket stands where it does, in the row's own line.
 *  -> { kind, who, lead, text }: `who` is the email whose name leads the line
 *  ('' = the caller, or nobody), `lead` the words after the name, `text` the
 *  start of what was said. ctx = { me, now, nameOf(email) }. */
export function moveReason(t, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const me = lower(ctx.me);
  const req = lower(t.requesterId);
  const c = t.latestComment || null;
  const author = lower(c?.authorId);
  const said = c?.preview || '';
  const at = msOf(c?.createdAt);
  const move = moveOf(t, ctx);
  const theirs = (email) => (ctx.nameOf ? ctx.nameOf(email) : '') || email || 'The requester';

  if (move === 'done') {
    return { kind: 'done', who: '', lead: t.resolvedAt ? `Resolved ${formatDate(asUtc(t.resolvedAt))}` : 'Resolved', text: t.resolutionNote ? richToPlain(t.resolutionNote) : '' };
  }
  if (t.status === 'resolved') {
    // The reply's own words, unless a note of the desk's is newer than it.
    const reply = author && author === req;
    return { kind: 'afterResolve', who: req, lead: reply ? `replied ${ago(at, now)}, after it was resolved` : 'replied after it was resolved', text: reply ? said : '' };
  }
  if (t.approvalStatus === 'pending') {
    return { kind: 'approval', who: '', lead: t.approverId ? `Waiting for approval from ${theirs(t.approverId)}` : 'Waiting for an approver', text: '' };
  }
  if (WAITING_STATES.includes(t.status)) {
    const since = msOf(t.slaPausedAt || c?.createdAt);
    const span = Number.isNaN(since) ? '' : spanWords(now - since);
    if (move === 'yours') {
      const days = plural(Math.max(1, daysSince(since, now)), 'day');
      const asked = author === me && said ? `You asked: ${said}` : said;
      if (t.status === 'waiting_vendor') return { kind: 'followup', who: '', lead: `No word from the vendor in ${days}`, text: asked };
      if (t.status === 'on_hold') return { kind: 'followup', who: '', lead: 'On hold until today', text: asked };
      return { kind: 'followup', who: req, lead: `has not answered in ${days}`, text: asked };
    }
    const tail = span ? `, ${span}` : '';
    if (t.status === 'waiting_vendor') return { kind: 'waiting', who: '', lead: `Waiting for the vendor${tail}`, text: said };
    if (t.status === 'on_hold') return { kind: 'waiting', who: '', lead: `On hold${tail}`, text: said };
    return { kind: 'waiting', who: '', lead: `Waiting for ${firstName(theirs(req)) || 'the requester'}${tail}`, text: said };
  }
  if (c && author && author === req) {
    return { kind: t.status === 'reopened' ? 'reopened' : 'replied', who: req, lead: `${t.status === 'reopened' ? 'reopened this' : 'replied'} ${ago(at, now)}`.trim(), text: said };
  }
  if (!c) {
    const born = msOf(t.createdAt);
    const lead = t.status === 'reopened' ? 'reopened this' : `opened this ${ago(born, now)}`.trim();
    return { kind: t.status === 'reopened' ? 'reopened' : 'new', who: req, lead, text: richToPlain(t.description || '').slice(0, 200) };
  }
  if (author === me) return { kind: 'mine', who: '', lead: `You ${c.internal ? 'noted' : 'replied'} ${ago(at, now)}`.trim(), text: said };
  return { kind: 'other', who: author, lead: `${c.internal ? 'noted' : 'replied'} ${ago(at, now)}`.trim(), text: said };
}

/** The row's right-hand words. -> { label, tone: 'late' | 'soon' | 'quiet', title } */
export function moveClock(t, ctx = {}) {
  const now = ctx.now ?? Date.now();
  if (WAITING_STATES.includes(t.status) && t.followUpAt && !followUpDue(t, now)) {
    return { label: `Back ${formatDate(asUtc(t.followUpAt))}`, tone: 'quiet', title: 'The day this ticket comes back to Your Move' };
  }
  const nc = nextClock(t, now);
  if (nc.kind === 'none' || nc.kind === 'paused') return { label: '', tone: 'quiet', title: nc.title || '' };
  return { label: nc.label, tone: nc.state === 'overdue' ? 'late' : nc.state === 'at_risk' ? 'soon' : 'quiet', title: nc.title };
}

const clockAt = (t, now) => { const nc = nextClock(t, now); return Number.isFinite(nc.at) ? nc.at : Number.MAX_SAFE_INTEGER; };

/** The caller's live tickets in their three groups, each in working order:
 *  Your Move and In Progress by the next clock (the most overdue first),
 *  Waiting by the day it comes back. */
export function groupByMove(tickets, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const out = { yours: [], progress: [], waiting: [] };
  for (const t of tickets || []) {
    const m = moveOf(t, ctx);
    if (out[m]) out[m].push(t);
  }
  const byClock = (a, b) => clockAt(a, now) - clockAt(b, now) || msOf(a.createdAt) - msOf(b.createdAt);
  out.yours.sort(byClock);
  out.progress.sort(byClock);
  const back = (t) => { const at = msOf(t.followUpAt); return Number.isNaN(at) ? Number.MAX_SAFE_INTEGER : at; };
  out.waiting.sort((a, b) => back(a) - back(b));
  return out;
}

/** The numbers behind the sentence over the list. */
export function moveSummary(groups, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const late = (t) => nextClock(t, now).state === 'overdue';
  return {
    yours: groups.yours.length,
    overdue: groups.yours.filter(late).length,
    progress: groups.progress.length,
    waiting: groups.waiting.length,
  };
}

/** The sentence under an open ticket's title.
 *  -> { strong, rest, tone: 'yours' | 'progress' | 'waiting' | 'done' } */
export function ticketSentence(t, ctx = {}) {
  const me = lower(ctx.me);
  const move = moveOf(t, ctx);
  const r = moveReason(t, ctx);
  const mine = !!me && lower(t.assigneeId) === me;
  const name = (email) => firstName((ctx.nameOf ? ctx.nameOf(email) : '') || '') || 'The requester';
  const owner = mine ? 'you' : (t.assigneeId ? name(t.assigneeId) : 'the desk');
  const clock = moveClock(t, ctx);
  const rest = clock.label && move !== 'waiting' ? `${clock.label}.` : '';
  if (move === 'done') return { strong: `${r.lead}.`, rest: '', tone: 'done' };
  if (move === 'waiting') {
    const back = t.followUpAt ? ` It comes back ${formatDate(asUtc(t.followUpAt))}.` : '';
    return { strong: `${r.lead}.`, rest: `${t.status === 'waiting_user' ? 'The clock is paused.' : ''}${back}`.trim(), tone: 'waiting' };
  }
  if (move === 'yours') {
    if (r.kind === 'followup') return { strong: r.who ? `No answer from ${name(r.who)} ${r.lead.replace(/^has not answered /, '')}.` : `${r.lead}.`, rest, tone: 'yours' };
    if (r.kind === 'afterResolve') return { strong: `${name(r.who)} ${r.lead}.`, rest: '', tone: 'yours' };
    if (r.kind === 'reopened') return { strong: `${name(r.who)} ${r.lead}.`, rest, tone: 'yours' };
    if (r.kind === 'new') return { strong: `${name(r.who)} ${r.lead} and has no reply yet.`, rest, tone: 'yours' };
    if (r.kind === 'replied') return { strong: `${name(r.who)} ${r.lead} and is waiting on ${owner}.`, rest, tone: 'yours' };
    return { strong: `Waiting on ${owner}.`, rest, tone: 'yours' };
  }
  if (r.kind === 'mine') return { strong: `${r.lead}.`, rest, tone: 'progress' };
  if (r.kind === 'other') return { strong: `${name(r.who)} ${r.lead}.`, rest, tone: 'progress' };
  return { strong: 'In Progress.', rest, tone: 'progress' };
}

/** The ids in the order the grouped list shows them - the keyboard's order.
 *  `only` narrows it to one group (the sentence's phrases are filters). */
export function moveOrder(groups, only = null) {
  return MOVES.filter((m) => !only || m === only).flatMap((m) => groups[m].map((t) => t.id));
}

/** A queue with no owner yet, most urgent first (the next clock, then age). */
export function byUrgency(tickets, ctx = {}) {
  const now = ctx.now ?? Date.now();
  return [...(tickets || [])].sort((a, b) => clockAt(a, now) - clockAt(b, now) || msOf(a.createdAt) - msOf(b.createdAt));
}

/** The numbers behind the Unassigned sentence: how many, how many are late,
 *  how many are urgent, and how long the oldest has waited. */
export function ownerlessSummary(tickets, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const rows = tickets || [];
  const born = rows.map((t) => msOf(t.createdAt)).filter((n) => !Number.isNaN(n));
  return {
    count: rows.length,
    overdue: rows.filter((t) => nextClock(t, now).state === 'overdue').length,
    urgent: rows.filter((t) => t.priority === 'urgent').length,
    oldest: born.length ? spanWords(now - Math.min(...born)) : '',
  };
}

// Monday 12:00 AM of the caller's own week - Reports' This Week (ticketReportRange).
function weekStart(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** What the caller got done this week, as one quiet line under the list:
 *  "This week: 6 resolved, first reply in 42m." A middle value, not an
 *  average, so one ticket left over a weekend does not speak for the week.
 *  '' when there is nothing to say - never a zero, never a score. */
export function weekLine(tickets, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const me = lower(ctx.me);
  if (!me) return '';
  const from = weekStart(now);
  let resolved = 0;
  const replies = [];
  for (const t of tickets || []) {
    if (lower(t.assigneeId) !== me) continue;
    const done = msOf(t.resolvedAt);
    if (CLOSED_STATES.includes(t.status) && !Number.isNaN(done) && done >= from) resolved += 1;
    const first = msOf(t.firstResponseAt);
    const born = msOf(t.createdAt);
    if (!Number.isNaN(first) && !Number.isNaN(born) && first >= from && first >= born) replies.push(first - born);
  }
  if (!resolved && !replies.length) return '';
  replies.sort((a, b) => a - b);
  const mid = replies.length ? replies[Math.floor((replies.length - 1) / 2)] : null;
  const parts = [];
  if (resolved) parts.push(`${resolved} resolved`);
  if (mid != null) parts.push(`first reply in ${spanWords(Math.max(60000, mid))}`);
  return `This week: ${parts.join(', ')}.`;
}
