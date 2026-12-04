import { describe, it, expect } from 'vitest';
import {
  buildExceptions, exceptionsSentence, exceptionsTable, fixBody, fixButton, fixText, insight, isReviewed, itemText, lineItems, mergeMonthNotes, monthNotesText,
  monthsText, noteLine, reasonHeadline, reasonOf, suggestFix, summarizeNotes, taskDefaults, taskText, waitingText, withMonthNotes,
} from './mreExceptionsModel';

// MRE > Exceptions, the rules (Neil, 12/02/2026): the months that are off,
// sorted by what there is to do - Fix The Line, Needs A Look, Waiting On The
// Books - with the month notes summarized by rules. No AI anywhere.

const key = (i, y = 2026) => `${y}-${String(i + 1).padStart(2, '0')}`;
const line = (over = {}) => ({ id: 'L1', entityCode: '15000', entityName: 'Greens Escondido, LLC.', vendorId: 'V-1', vendorName: 'So Cal Gas', frequency: 'monthly', frequencyMonths: 0,
  expectedAmount: 100, variancePct: 5, status: 'active', ...over });
/** A monthly row from what posted each month; a number is the amount, a string the status with nothing posted. */
const monthly = (l, cells) => ({ line: l, months: cells.map((c, i) => {
  if (typeof c === 'string') return { month: key(i), due: c !== 'none', expected: c === 'none' ? 0 : l.expectedAmount, paid: 0, status: c };
  const tol = Math.max(0.01, l.expectedAmount * (l.variancePct || 0) / 100);
  const status = Math.abs(c - l.expectedAmount) <= tol ? 'paid' : c > l.expectedAmount ? 'over' : 'short';
  return { month: key(i), due: true, expected: l.expectedAmount, paid: c, status };
}) });
const UP = ['upcoming'];

describe('the months that are off', () => {
  it('Over, Short and Missed are listed with their figures; Paid, Covered and ended lines are not', () => {
    const r = monthly(line(), [100, 150, 60, 'missed', 100, 'covered', ...Array(6).fill('upcoming')]);
    const items = lineItems(r, { thisMonth: '2026-07' });
    expect(items.map((i) => [i.month, i.kind, i.gap])).toEqual([['2026-02', 'over', 50], ['2026-03', 'short', -40], ['2026-04', 'missed', -100]]);
    expect(itemText(items[0])).toBe('Feb 2026 over by 50.00 (150.00 against 100.00)');
    expect(itemText(items[2])).toBe('Apr 2026 missed: 100.00 expected, nothing posted');
    expect(lineItems({ ...r, line: line({ status: 'ended' }) }, { thisMonth: '2026-07' })).toEqual([]);
    // Only the months shown.
    expect(lineItems(r, { span: [2, 2], thisMonth: '2026-07' }).map((i) => i.month)).toEqual(['2026-03']);
  });

  it('an annual amount still open after its month, with nothing posted, reads Overdue; a monthly one never', () => {
    const annual = { line: line({ frequency: 'annual', expectedAmount: 1200 }), months: Array.from({ length: 12 }, (_v, i) => ({ month: key(i), due: i === 4, expected: i === 4 ? 1200 : 0, paid: 0, status: i === 4 ? 'upcoming' : 'none' })) };
    expect(lineItems(annual, { thisMonth: '2026-05' })).toEqual([]);                 // its own month is still open
    const late = lineItems(annual, { thisMonth: '2026-08' });
    expect(late.map((i) => i.kind)).toEqual(['overdue']);
    expect(itemText(late[0])).toBe('1,200.00 expected since May 2026, nothing posted');
    expect(lineItems(monthly(line(), [100, ...Array(11).fill('upcoming')]), { thisMonth: '2026-08' })).toEqual([]);
  });

  it('a period judged as a whole reads its period figures', () => {
    const q = { line: line({ frequency: 'quarterly', expectedAmount: 300 }), months: [{ month: '2026-03', due: true, expected: 300, paid: 420, status: 'over', period: { from: '2026-01', to: '2026-03', expected: 300, paid: 420 } }] };
    expect(lineItems(q, { thisMonth: '2026-06' })[0]).toMatchObject({ kind: 'over', expected: 300, paid: 420, gap: 120, posted: 420 });
  });

  it('months read as people say them', () => {
    expect(monthsText(['2026-06', '2026-07', '2026-08'])).toBe('Jun to Aug 2026');
    expect(monthsText(['2026-08', '2026-10'])).toBe('Aug, Oct 2026');
    expect(monthsText(['2025-12', '2026-02'])).toBe('Dec 2025, Feb 2026');
    expect(monthsText(['2026-02', '2026-01', '2026-02'])).toBe('Jan, Feb 2026');
  });
});

describe('Fix The Line: the one change that would make the months read Paid', () => {
  it('a line that varies more than it is allowed: the smallest variance that clears three in four', () => {
    // 5% allowed; the months run up to 18% off. 15% clears five of seven
    // (under three in four), so 20% is the smallest that does.
    const r = monthly(line(), [100, 112, 88, 115, 100, 118, 84, 110, 90, ...UP, ...UP, ...UP]);
    const items = lineItems(r, { thisMonth: '2026-10' });
    expect(items).toHaveLength(7);
    const fix = suggestFix(r, items);
    expect(fix).toMatchObject({ kind: 'variance', variancePct: 20, clears: 7, of: 7 });
    expect(fixText(fix, r.line)).toBe('Allow 20% instead of 5%: 7 of 7 months would read Paid.');
    expect(fixButton(fix)).toBe('Allow 20%');
    expect(fixBody(fix)).toEqual({ variancePct: 20 });
  });

  it('the latest payments all post one new amount: the amount, from the month it started', () => {
    const r = monthly(line({ variancePct: 0 }), [100, 100, 100, 100, 100, 100, 120, 120, 120, ...UP, ...UP, ...UP]);
    const fix = suggestFix(r, lineItems(r, { thisMonth: '2026-10' }));
    expect(fix).toMatchObject({ kind: 'amount', amount: 120, from: '2026-07', clears: 3, of: 3 });
    expect(fixText(fix, r.line)).toBe('Amount 120.00 from Jul 2026: 3 of 3 months would read Paid.');
    expect(fixButton(fix)).toBe('Update Amount');
    expect(fixBody(fix)).toEqual({ amount: 120, amountFrom: '2026-07-01' });
    // Two the same is not enough on a monthly line...
    const two = monthly(line({ variancePct: 0 }), [100, 100, 100, 100, 100, 100, 100, 120, 120, ...UP, ...UP, ...UP]);
    expect(suggestFix(two, lineItems(two, { thisMonth: '2026-10' }))).toBeNull();
  });

  it('what the server already saw on the line leads', () => {
    const r = { ...monthly(line({ variancePct: 0 }), [100, 100, 100, 100, 100, 100, 80.25, 80.25, ...Array(4).fill('upcoming')]), drift: { amount: 80.25, from: '2026-07' } };
    expect(suggestFix(r, lineItems(r, { thisMonth: '2026-09' }))).toMatchObject({ kind: 'amount', amount: 80.25, from: '2026-07', clears: 2, of: 2 });
  });

  it('a line no one setting fits is still named, with Edit Line and no button that guesses', () => {
    const r = monthly(line(), [100, 320, 20, 510, 45, 260, 12, 400, 30, ...UP, ...UP, ...UP]);
    const fix = suggestFix(r, lineItems(r, { thisMonth: '2026-10' }));
    expect(fix.kind).toBe('edit');
    expect(fixText(fix, r.line)).toBe('No one amount fits these months. Open the line to set the amount and variance.');
    expect(fixButton(fix)).toBe('Edit Line');
    expect(fixBody(fix)).toBeNull();
  });

  it('a one-off is not a setting, and a Missed month never is', () => {
    const one = monthly(line(), [100, 100, 100, 100, 150, 100, 100, 100, 100, ...UP, ...UP, ...UP]);
    expect(suggestFix(one, lineItems(one, { thisMonth: '2026-10' }))).toBeNull();
    const gone = monthly(line(), [100, 100, 'missed', 'missed', 'missed', 'missed', 'missed', ...Array(5).fill('upcoming')]);
    expect(suggestFix(gone, lineItems(gone, { thisMonth: '2026-08' }))).toBeNull();
  });
});

describe('the list', () => {
  const chronic = monthly(line({ id: 'FIX' }), [100, 112, 88, 115, 100, 118, 84, 110, 90, 100, 100, ...UP]);
  const oneOff = monthly(line({ id: 'ONE', vendorName: 'Spectrum' }), [100, 100, 100, 100, 150, 100, 100, 100, 100, 100, 100, ...UP]);
  const waiting = monthly(line({ id: 'WAIT', vendorName: 'Waste Management' }), [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 'missed', ...UP]);
  const both = monthly(line({ id: 'BOTH', vendorName: 'AT&T' }), [100, 100, 'missed', 100, 100, 100, 100, 100, 100, 100, 'missed', ...UP]);
  const rows = [chronic, oneOff, waiting, both];

  it('three groups by what there is to do; the count is the months that need a person', () => {
    const ex = buildExceptions(rows, { asOf: '2026-12-02' });
    expect(ex.fix.map((e) => e.id)).toEqual(['FIX']);
    expect(ex.look.map((e) => e.id)).toEqual(['BOTH', 'ONE']);                       // furthest from its amount first
    expect(ex.waiting.map((e) => e.id)).toEqual(['WAIT', 'BOTH']);
    expect(ex.toReview).toBe(2);
    expect(ex.counts).toEqual({ fix: 1, fixMonths: 7, look: 2, lookLines: 2, waiting: 2, reviewed: 0 });
    expect(exceptionsSentence(ex)).toBe('2 months to review on 2 lines - 1 line to fix - 2 waiting on the books.');
    expect(waitingText(ex)).toBe('Nov 2026 just ended and the books may still be open. These count from the 15th.');
  });

  it('the month just ended counts from the 15th', () => {
    const ex = buildExceptions(rows, { asOf: '2026-12-15' });
    expect(ex.waiting).toEqual([]);
    expect(ex.toReview).toBe(4);
    expect(waitingText(ex)).toBe('');
    expect(ex.look.find((e) => e.id === 'BOTH').items.map((i) => i.month)).toEqual(['2026-03', '2026-11']);
  });

  it('a month before the one just ended never waits', () => {
    const ex = buildExceptions([both], { asOf: '2026-12-02' });
    expect(ex.look[0].items.map((i) => i.month)).toEqual(['2026-03']);
    expect(ex.waiting[0].items.map((i) => i.month)).toEqual(['2026-11']);
  });

  it('nothing off says so', () => {
    const ex = buildExceptions([monthly(line(), Array(11).fill(100).concat(UP))], { asOf: '2026-12-02' });
    expect(ex.toReview).toBe(0);
    expect(exceptionsSentence(ex)).toBe('Nothing is off for the entities and period picked.');
  });

  it('a reviewed month leaves the list, and comes back when the ledger figure changes', () => {
    const note = { lineId: 'ONE', month: '2026-05', reason: '', note: '', reviewedBy: 'Charmi Patel', reviewedAt: '2026-12-02T18:00:00+00:00', reviewedPaid: 150 };
    const seen = withMonthNotes({ rows: [oneOff] }, [note]).rows;
    const ex = buildExceptions(seen, { asOf: '2026-12-02' });
    expect(ex.toReview).toBe(0);
    expect(ex.counts.reviewed).toBe(1);
    expect(ex.reviewed[0].items[0]).toMatchObject({ month: '2026-05', reviewed: true });
    // The books changed after the review: 150.00 is now 175.00.
    const moved = { ...oneOff, months: oneOff.months.map((c) => (c.month === '2026-05' ? { ...c, paid: 175 } : c)) };
    const again = buildExceptions(withMonthNotes({ rows: [moved] }, [note]).rows, { asOf: '2026-12-02' });
    expect(again.toReview).toBe(1);
    expect(again.counts.reviewed).toBe(0);
    expect(isReviewed(note, 150)).toBe(true);
    expect(isReviewed(note, 175)).toBe(false);
    expect(isReviewed({ ...note, reviewedAt: null }, 150)).toBe(false);
  });
});

describe('what Nexus says about a line', () => {
  it('a payment a whole multiple of the amount asks whether it is a catch-up', () => {
    const r = monthly(line(), [100, 100, 100, 'missed', 200, 100, ...Array(6).fill('upcoming')]);
    expect(insight(r, lineItems(r, { thisMonth: '2026-07' }))).toBe('May paid 200.00, 2 times the amount - a catch-up for other months?');
  });

  it('nothing posted since the last payment, only when every missed month is after it', () => {
    const r = monthly(line(), [100, 100, 100, 'missed', 'missed', 'missed', ...Array(6).fill('upcoming')]);
    expect(insight(r, lineItems(r, { thisMonth: '2026-07' }))).toBe('Nothing has posted since Mar 2026.');
    const gap = monthly(line(), [100, 'missed', 100, 'missed', 'missed', ...Array(7).fill('upcoming')]);
    expect(insight(gap, lineItems(gap, { thisMonth: '2026-06' }))).toBe('');
  });

  it('a line that runs under most months says its average', () => {
    const r = monthly(line(), [80, 82, 78, 81, 79, 80, ...Array(6).fill('upcoming')]);
    expect(insight(r, lineItems(r, { thisMonth: '2026-07' }))).toBe('Runs under most months: average 80.00 against 100.00 with 5% allowed.');
  });
});

describe('what the notes say', () => {
  it('the reason picked leads; else it is read from the words; else Other', () => {
    expect(reasonOf({ reason: 'timing', note: 'rate went up' })).toBe('timing');
    expect(reasonOf({ note: 'Rate increase from the city' })).toBe('rate_change');
    expect(reasonOf({ note: 'Modem replaced' })).toBe('one_time');
    expect(reasonOf({ note: 'Double billed, credit requested' })).toBe('billing_error');
    expect(reasonOf({ note: 'Hot summer, more irrigation' })).toBe('usage');
    expect(reasonOf({ note: 'Asked Urmi' })).toBe('other');
    expect(noteLine({ reason: 'one_time', note: ' Modem replaced ' })).toBe('One-Time Charge: Modem replaced');
    expect(noteLine({ reason: 'timing', note: '' })).toBe('Timing');
    expect(noteLine(null)).toBe('');
  });

  it('grouped by reason, the same words on several months said once, with the dollars', () => {
    const a = monthly(line({ id: 'A', vendorName: 'Spectrum' }), [100, 100, 100, 100, 150, 160, 170, 100, 100, 100, 100, ...UP]);
    const b = monthly(line({ id: 'B', vendorName: 'CR&R' }), [100, 100, 100, 100, 100, 100, 100, 100, 60, 100, 100, ...UP]);
    const n = (lineId, m, note, reason = '') => ({ lineId, month: key(m), note, reason, noteBy: 'Charmi Patel', noteAt: '2026-12-02T18:00:00+00:00' });
    const list = [n('A', 4, 'Extra service calls'), n('A', 5, 'extra service calls '), n('A', 6, 'Extra service calls'), n('B', 8, 'Credit for a missed pickup', 'billing_error')];
    const rows = withMonthNotes({ rows: [a, b] }, list).rows;
    const ex = buildExceptions(rows, { asOf: '2026-12-02' });
    const s = summarizeNotes(rows, { exceptions: ex });
    expect(s.noted).toBe(4);
    expect(s.groups.map((g) => g.key)).toEqual(['one_time', 'billing_error']);
    expect(reasonHeadline(s.groups[0])).toBe('One-Time Charge: 3 months on 1 line, 180.00 over.');
    expect(s.groups[0].entries).toEqual([{ id: 'A', vendor: 'Spectrum', entity: 'Greens Escondido, LLC.', months: 'May to Jul 2026', text: 'Extra service calls', by: 'Charmi Patel', net: 180 }]);
    expect(reasonHeadline(s.groups[1])).toBe('Billing Error: 1 month on 1 line, 40.00 under.');
    expect(s.unexplained).toBe(0);
    // A month off with no note is counted, never invented.
    const bare = buildExceptions([a], { asOf: '2026-12-02' });
    expect(summarizeNotes([a], { exceptions: bare })).toMatchObject({ groups: [], noted: 0, unexplained: 3 });
    // A month under Fix The Line wants a setting, not a note: it is never counted as missing one.
    const chronic = monthly(line({ id: 'FIX' }), [100, 112, 88, 115, 100, 118, 84, 110, 90, 100, 100, ...UP]);
    const fixOnly = buildExceptions([chronic], { asOf: '2026-12-02' });
    expect(fixOnly.counts.fixMonths).toBe(7);
    expect(summarizeNotes([chronic], { exceptions: fixOnly }).unexplained).toBe(0);
  });

  it('the notes ride on the grid cells and a save replaces only the months asked', () => {
    const data = { rows: [monthly(line(), [100, 150, ...Array(10).fill('upcoming')])] };
    expect(withMonthNotes(data, [])).toBe(data);
    expect(withMonthNotes(data, [{ lineId: 'ZZ', month: '2026-02', note: 'x' }])).toBe(data);
    const noted = withMonthNotes(data, [{ lineId: 'L1', month: '2026-02', note: 'Modem replaced', reason: 'one_time' }]);
    expect(noted.rows[0].months[1].note.note).toBe('Modem replaced');
    expect(noted.rows[0].months[0].note).toBeUndefined();
    expect(monthNotesText(noted.rows[0])).toBe('Feb 2026 - One-Time Charge: Modem replaced');
    const list = [{ lineId: 'L1', month: '2026-02', note: 'old' }, { lineId: 'L1', month: '2026-03', note: 'stays' }, { lineId: 'L2', month: '2026-02', note: 'other line' }];
    // Saved on Feb; the note on Apr was removed (asked, nothing kept).
    const next = mergeMonthNotes(list, { lineId: 'L1', asked: ['2026-02', '2026-04'], months: [{ lineId: 'L1', month: '2026-02', note: 'new' }] });
    expect(next.map((x) => `${x.lineId} ${x.month} ${x.note}`).sort()).toEqual(['L1 2026-02 new', 'L1 2026-03 stays', 'L2 2026-02 other line']);
    expect(mergeMonthNotes(list, null)).toBe(list);
  });
});

describe('the task and the export', () => {
  const r = monthly(line({ vendorName: 'Spectrum', vendorId: 'V-SPEC' }), [100, 100, 100, 100, 150, ...Array(7).fill('upcoming')]);
  const noted = withMonthNotes({ rows: [r] }, [{ lineId: 'L1', month: '2026-05', note: 'Modem replaced', reason: 'one_time', noteBy: 'Charmi Patel', noteAt: '2026-06-03T18:00:00+00:00',
    task: { id: 't1', code: 'TSK-1042', done: false, dueOn: '2026-06-10' } }]).rows;

  it('New Task is filled in: the line, each month, due in a week, the accountants suggested', () => {
    const ex = buildExceptions(noted, { asOf: '2026-06-20' });
    const d = taskDefaults(ex.look[0], { today: new Date(2026, 5, 20), assignees: ['a@greensglobal.com'] });
    expect(d.title).toBe('MRE: Spectrum - Over May 2026');
    expect(d.dueOn).toBe('2026-06-27');
    expect(d.assigneeIds).toEqual(['a@greensglobal.com']);
    expect(d.priority).toBe('medium');
    expect(d.description.split('\n')).toEqual([
      'Monthly Recurring Expenses: Spectrum (V-SPEC) at Greens Escondido, LLC. (15000).',
      'May 2026 over by 50.00 (150.00 against 100.00). Note: Modem replaced',
      'Find out why, then add a note on the month and mark it Reviewed in Accounting > Trackers > Monthly Recurring Expenses > Exceptions.',
    ]);
    expect(taskDefaults(ex.look[0], { today: new Date(2026, 11, 28) })).toMatchObject({ dueOn: '2027-01-04' });
    expect(taskDefaults(ex.look[0], { today: new Date(2026, 5, 20) }).assigneeIds).toBeUndefined();
  });

  it('a task on a month is a fact, said in words', () => {
    expect(taskText({ task: { id: 't', done: false, dueOn: '2026-06-10' } }, () => '06/10/2026')).toBe('Task open, due 06/10/2026');
    expect(taskText({ task: { id: 't', done: true } })).toBe('Task done');
    expect(taskText({ task: null })).toBe('');
  });

  it('the export is one row per month, as the list stands, dates the US way', () => {
    const us = (d) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
    const t = exceptionsTable(buildExceptions(noted, { asOf: '2026-06-20' }), { period: 'Jan - Dec 2026', formatDate: us, frequencyLabel: () => 'Monthly' });
    expect(t.title).toBe('MRE Exceptions');
    const at = (label) => t.columns.findIndex((c) => c.label === label);
    expect(t.rows).toHaveLength(1);
    const row = t.rows[0];
    expect(row[at('Group')]).toBe('Needs A Look');
    expect(row[at('Vendor')]).toBe('Spectrum');
    expect(row[at('Month')]).toBe('May 2026');
    expect(row[at('Reads')]).toBe('Over');
    expect([row[at('Expected')], row[at('Paid')], row[at('Difference')]]).toEqual([100, 150, 50]);
    expect(row[at('Reason')]).toBe('One-Time Charge');
    expect(row[at('Note')]).toBe('Modem replaced');
    expect(row[at('Note By')]).toBe('Charmi Patel');
    expect(row[at('Note Date')]).toBe('06/03/2026');
    expect(row[at('State')]).toBe('To Review');
    expect(row[at('Task')]).toBe('TSK-1042 - Task open, due 06/10/2026');
  });
});
