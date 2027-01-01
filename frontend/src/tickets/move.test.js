import { describe, it, expect } from 'vitest';
import {
  MOVES, MOVE_LABEL, moveOf, followUpDue, isUnread, moveReason, moveClock,
  groupByMove, moveSummary, ticketSentence,
} from './move';

// Whose move is it? (Neil, 12/05/2026). One derived rule, read by the Mine
// list, the ticket's header sentence and the phone rows. These pin the rule,
// its words and the working order of each group.

const NOW = Date.parse('2026-12-04T16:37:00Z');
const ME = 'avery@example.com';
const REQ = 'elena@example.com';
const NAMES = { [ME]: 'Avery Cole', [REQ]: 'Elena Ruiz', 'boss@example.com': 'Rachel Stone' };
const ctx = { me: ME, now: NOW, nameOf: (e) => NAMES[e] || '' };
const h = (n) => new Date(NOW + n * 3600 * 1000).toISOString();
const base = (over = {}) => ({
  id: 't', subject: 'Printer', status: 'in_progress', priority: 'medium', approvalStatus: 'none',
  requesterId: REQ, assigneeId: ME, createdById: REQ, createdAt: h(-72),
  firstResponseAt: h(-70), needsReply: false, latestComment: null, ...over,
});
const said = (authorId, hoursAgo, preview = 'Hello', internal = false) => ({ authorId, preview, createdAt: h(-hoursAgo), internal });

describe('moveOf', () => {
  it('names three live groups in Title Case', () => {
    expect(MOVES).toEqual(['yours', 'progress', 'waiting']);
    expect(MOVE_LABEL).toMatchObject({ yours: 'Your Move', progress: 'In Progress', waiting: 'Waiting' });
  });
  it('is yours when the desk owes an answer, by the server flag', () => {
    expect(moveOf(base({ needsReply: true }), ctx)).toBe('yours');
    expect(moveOf(base({ needsReply: false }), ctx)).toBe('progress');
  });
  it('is yours when reopened, whatever the flag says', () => {
    expect(moveOf(base({ status: 'reopened', needsReply: false }), ctx)).toBe('yours');
  });
  it('is waiting on every waiting status and on a pending approval', () => {
    for (const status of ['waiting_user', 'waiting_vendor', 'on_hold']) expect(moveOf(base({ status }), ctx)).toBe('waiting');
    expect(moveOf(base({ status: 'open', approvalStatus: 'pending', needsReply: true }), ctx)).toBe('waiting');
  });
  it('comes back to yours when the follow-up day has come', () => {
    expect(moveOf(base({ status: 'waiting_user', followUpAt: h(-1) }), ctx)).toBe('yours');
    expect(moveOf(base({ status: 'waiting_user', followUpAt: h(24) }), ctx)).toBe('waiting');
    expect(moveOf(base({ status: 'waiting_user', followUpAt: h(24), followUpDue: true }), ctx)).toBe('yours');
  });
  it('is done when resolved or closed', () => {
    expect(moveOf(base({ status: 'resolved' }), ctx)).toBe('done');
    expect(moveOf(base({ status: 'closed', needsReply: true }), ctx)).toBe('done');
  });
  it('is yours again when the requester writes after it was resolved (Neil, 12/31/2026)', () => {
    const t = base({ status: 'resolved', resolvedAt: h(-30), needsReply: true, slaDueAt: h(-40), latestComment: said(REQ, 2, 'It is still broken.') });
    expect(moveOf(t, ctx)).toBe('yours');
    expect(moveReason(t, ctx)).toMatchObject({ who: REQ, lead: 'replied 2h ago, after it was resolved', text: 'It is still broken.' });
    expect(moveClock(t, ctx).label).toBe('');
    expect(ticketSentence(t, ctx)).toEqual({ strong: 'Elena replied 2h ago, after it was resolved.', rest: '', tone: 'yours' });
    // A desk note written since does not answer it, and is not quoted as the requester's words.
    expect(moveReason({ ...t, latestComment: said(ME, 1, 'Looking.', true) }, ctx)).toMatchObject({ who: REQ, lead: 'replied after it was resolved', text: '' });
    const g = groupByMove([t], ctx);
    expect(moveSummary(g, ctx)).toMatchObject({ yours: 1, overdue: 0 });
  });
  it('a follow-up day means nothing on a ticket that is not waiting', () => {
    expect(followUpDue(base({ followUpAt: h(-5) }), NOW)).toBe(false);
  });
});

describe('isUnread', () => {
  it('marks a reply from someone else newer than the last open', () => {
    expect(isUnread(base({ seenAt: h(-5), latestComment: said(REQ, 2) }), ctx)).toBe(true);
    expect(isUnread(base({ seenAt: h(-1), latestComment: said(REQ, 2) }), ctx)).toBe(false);
  });
  it('never marks your own reply, and marks a ticket never opened', () => {
    expect(isUnread(base({ seenAt: h(-5), latestComment: said(ME, 2) }), ctx)).toBe(false);
    expect(isUnread(base({ seenAt: '', latestComment: null }), ctx)).toBe(true);
  });
  it('stays quiet on a row from an API without the field', () => {
    expect(isUnread(base({ latestComment: said(REQ, 2) }), ctx)).toBe(false);
  });
});

describe('moveReason', () => {
  it('a new ticket leads with the requester and the start of the request', () => {
    const r = moveReason(base({ status: 'open', needsReply: true, firstResponseAt: '', createdAt: h(-5), description: '<p>The gate keypad beeps.</p>' }), ctx);
    expect(r).toMatchObject({ kind: 'new', who: REQ, lead: 'opened this 5h ago', text: 'The gate keypad beeps.' });
  });
  it("a requester's reply says so, with its first words", () => {
    const r = moveReason(base({ needsReply: true, latestComment: said(REQ, 26, 'Still locked out.') }), ctx);
    expect(r).toMatchObject({ kind: 'replied', who: REQ, lead: 'replied 1d ago', text: 'Still locked out.' });
  });
  it('a reopened ticket says reopened', () => {
    expect(moveReason(base({ status: 'reopened', latestComment: said(REQ, 20, 'It stopped again.') }), ctx))
      .toMatchObject({ kind: 'reopened', lead: 'reopened this 20h ago' });
  });
  it('your own reply reads as yours, a note as a note', () => {
    expect(moveReason(base({ latestComment: said(ME, 2, 'On it.') }), ctx)).toMatchObject({ kind: 'mine', who: '', lead: 'You replied 2h ago' });
    expect(moveReason(base({ latestComment: said(ME, 48, 'Imaging it.', true) }), ctx)).toMatchObject({ lead: 'You noted 2d ago' });
  });
  it('a waiting ticket names who it waits for and for how long', () => {
    const r = moveReason(base({ status: 'waiting_user', slaPausedAt: h(-72), followUpAt: h(24), latestComment: said(ME, 72, 'Can you send a photo?') }), ctx);
    expect(r).toMatchObject({ kind: 'waiting', lead: 'Waiting for Elena, 3d' });
    expect(moveReason(base({ status: 'waiting_vendor' }), ctx).lead).toBe('Waiting for the vendor');
    expect(moveReason(base({ status: 'on_hold' }), ctx).lead).toBe('On hold');
  });
  it('a follow-up that came due says nobody answered, and what you asked', () => {
    const r = moveReason(base({ status: 'waiting_user', slaPausedAt: h(-144), followUpAt: h(-1), latestComment: said(ME, 144, 'Can you send a photo?') }), ctx);
    expect(r).toMatchObject({ kind: 'followup', who: REQ, lead: 'has not answered in 6 days', text: 'You asked: Can you send a photo?' });
  });
  it('a pending approval names the approver', () => {
    expect(moveReason(base({ approvalStatus: 'pending', approverId: 'boss@example.com' }), ctx).lead).toBe('Waiting for approval from Rachel Stone');
  });
});

describe('moveClock', () => {
  it('uses the Next Clock words, red only when late', () => {
    expect(moveClock(base({ slaDueAt: h(-96) }), ctx)).toMatchObject({ label: 'Overdue 4d', tone: 'late' });
    expect(moveClock(base({ slaDueAt: h(2), priority: 'high' }), ctx)).toMatchObject({ label: 'Due in 2h', tone: 'soon' });
    expect(moveClock(base({ slaDueAt: h(24 * 5) }), ctx).tone).toBe('quiet');
  });
  it('a waiting ticket shows the day it comes back, in US format', () => {
    expect(moveClock(base({ status: 'waiting_user', slaPaused: true, slaPausedAt: h(-2), followUpAt: '2026-12-08T17:00:00Z' }), ctx).label).toBe('Back 12/08/2026');
  });
});

describe('groupByMove', () => {
  const rows = [
    base({ id: 'late', needsReply: true, slaDueAt: h(-96), latestComment: said(REQ, 20) }),
    base({ id: 'soon', needsReply: true, slaDueAt: h(2), latestComment: said(REQ, 26) }),
    base({ id: 'came-back', status: 'waiting_user', slaPaused: true, slaPausedAt: h(-144), followUpAt: h(-1) }),
    base({ id: 'working', slaDueAt: h(30), latestComment: said(ME, 2) }),
    base({ id: 'working-late', slaDueAt: h(-24), latestComment: said(ME, 48) }),
    base({ id: 'wait-later', status: 'on_hold', followUpAt: h(24 * 8) }),
    base({ id: 'wait-sooner', status: 'waiting_vendor', followUpAt: h(24 * 3) }),
    base({ id: 'closed', status: 'resolved' }),
  ];
  const g = groupByMove(rows, ctx);
  it('puts each ticket in one group and leaves done out', () => {
    expect(g.yours.map((t) => t.id)).toEqual(['late', 'soon', 'came-back']);
    expect(g.progress.map((t) => t.id)).toEqual(['working-late', 'working']);
    expect(g.waiting.map((t) => t.id)).toEqual(['wait-sooner', 'wait-later']);
  });
  it('counts what the sentence says', () => {
    expect(moveSummary(g, ctx)).toEqual({ yours: 3, overdue: 1, progress: 2, waiting: 2 });
  });
});

describe('ticketSentence', () => {
  it('says who is waiting on you', () => {
    const s = ticketSentence(base({ needsReply: true, slaDueAt: h(2), priority: 'high', latestComment: said(REQ, 26) }), ctx);
    expect(s).toEqual({ strong: 'Elena replied 1d ago and is waiting on you.', rest: 'Due in 2h.', tone: 'yours' });
  });
  it('names the assignee for anyone else looking', () => {
    const s = ticketSentence(base({ needsReply: true, latestComment: said(REQ, 26) }), { ...ctx, me: 'boss@example.com' });
    expect(s.strong).toBe('Elena replied 1d ago and is waiting on Avery.');
  });
  it('says the clock is paused while waiting, and the day it comes back', () => {
    const s = ticketSentence(base({ status: 'waiting_user', slaPaused: true, slaPausedAt: h(-1), followUpAt: '2026-12-08T17:00:00Z', latestComment: said(ME, 1) }), ctx);
    expect(s).toMatchObject({ strong: 'Waiting for Elena, 1h.', rest: 'The clock is paused. It comes back 12/08/2026.', tone: 'waiting' });
  });
  it('says nobody answered when the follow-up came due', () => {
    const s = ticketSentence(base({ status: 'waiting_user', slaPausedAt: h(-144), followUpAt: h(-1) }), ctx);
    expect(s.strong).toBe('No answer from Elena in 6 days.');
  });
});

describe('the list helpers', () => {
  it('moveOrder is the order on screen, and one group when narrowed', async () => {
    const { moveOrder } = await import('./move');
    const groups = { yours: [{ id: 'a' }, { id: 'b' }], progress: [{ id: 'c' }], waiting: [{ id: 'd' }] };
    expect(moveOrder(groups)).toEqual(['a', 'b', 'c', 'd']);
    expect(moveOrder(groups, 'waiting')).toEqual(['d']);
  });

  it('ownerlessSummary counts the late and the urgent and says how long the oldest has waited', async () => {
    const { ownerlessSummary, byUrgency } = await import('./move');
    const now = Date.parse('2026-12-05T18:00:00Z');
    const rows = [
      { id: 'x', status: 'open', priority: 'urgent', createdAt: '2026-12-05T17:00:00Z', firstResponseDueAt: '2026-12-05T21:00:00Z' },
      { id: 'y', status: 'open', priority: 'medium', createdAt: '2026-12-03T18:00:00Z', firstResponseDueAt: '2026-12-04T18:00:00Z' },
    ];
    expect(ownerlessSummary(rows, { now })).toEqual({ count: 2, overdue: 1, urgent: 1, oldest: '2d' });
    expect(byUrgency(rows, { now }).map((t) => t.id)).toEqual(['y', 'x']);   // the late one first
  });

  it('weekLine says what was done this week, a middle value for the first reply, and nothing when there is nothing', async () => {
    const { weekLine } = await import('./move');
    const now = new Date(2026, 11, 4, 15, 0, 0).getTime();   // a Friday
    const at = (d, h, m = 0) => new Date(2026, 11, d, h, m, 0).toISOString();
    const me = 'me@example.com';
    const mine = (over) => ({ assigneeId: me, status: 'in_progress', ...over });
    const rows = [
      mine({ status: 'resolved', resolvedAt: at(1, 10), createdAt: at(1, 9), firstResponseAt: at(1, 9, 20) }),
      mine({ status: 'closed', resolvedAt: at(3, 10), createdAt: at(3, 9), firstResponseAt: at(3, 9, 40) }),
      mine({ createdAt: at(2, 9), firstResponseAt: at(2, 12) }),
      mine({ status: 'resolved', resolvedAt: new Date(2026, 10, 20, 10).toISOString(), createdAt: new Date(2026, 10, 20, 9).toISOString() }),   // an earlier week
      { assigneeId: 'other@example.com', status: 'resolved', resolvedAt: at(2, 10), createdAt: at(2, 9), firstResponseAt: at(2, 9, 5) },
    ];
    expect(weekLine(rows, { me, now })).toBe('This week: 2 resolved, first reply in 40m.');
    // The week starts on Monday, as Reports' This Week does.
    const sunday = mine({ status: 'resolved', resolvedAt: new Date(2026, 10, 29, 10).toISOString(), createdAt: new Date(2026, 10, 29, 9).toISOString() });
    expect(weekLine([...rows, sunday], { me, now })).toBe('This week: 2 resolved, first reply in 40m.');
    expect(weekLine([], { me, now })).toBe('');
    expect(weekLine(rows, { me: '', now })).toBe('');
  });
});
