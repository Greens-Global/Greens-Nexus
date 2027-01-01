import { describe, it, expect } from 'vitest';
import {
  nextDue, nextScheduled, sameRule, ruleAfterEdit, clampInterval, upcomingDates, firstDueOnOrAfter, ruleFromDate, recurrenceLabel, monthRuleOf, yearRuleOf, clampDays,
} from './recurrence';

// The editors preview a rule's dates with nextDue, so it must agree with the
// server's _next_due. These are the SAME cases as backend
// test_task_recurrence.py's NextDueTests - change one, change both.
describe('nextDue matches the server', () => {
  const cases = [
    ['2026-08-27', { freq: 'daily' }, '2026-08-28'],
    ['2026-08-27', { freq: 'monthly', dayOfMonth: 5 }, '2026-09-05'],
    ['2026-08-27', { freq: 'yearly' }, '2027-08-27'],
    ['2026-08-27', { freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1, 3] }, '2026-09-07'],
    ['2026-08-27', { freq: 'custom', unit: 'month', interval: 3, dayOfMonth: 1 }, '2026-11-01'],
    ['2026-08-27', { freq: 'custom', unit: 'year', interval: 2 }, '2028-08-27'],
    ['2026-10-01', { freq: 'monthly', weekOfMonth: 4, weekday: 5 }, '2026-10-23'],
    ['2026-10-23', { freq: 'monthly', weekOfMonth: 4, weekday: 5 }, '2026-11-27'],
    ['2026-10-23', { freq: 'monthly', weekOfMonth: 3, weekday: 3 }, '2026-11-18'],
    ['2026-10-23', { freq: 'monthly', weekOfMonth: -1, weekday: 5 }, '2026-10-30'],
    ['2026-10-30', { freq: 'monthly', weekOfMonth: -1, weekday: 5 }, '2026-11-27'],
    ['2026-10-30', { freq: 'monthly', weekOfMonth: 5, weekday: 5 }, '2026-11-27'],
    ['2026-10-13', { freq: 'custom', unit: 'month', interval: 2, weekOfMonth: 2, weekday: 2 }, '2026-12-08'],
    ['2026-01-31', { freq: 'monthly', dayOfMonth: -1 }, '2026-02-28'],
    ['2026-02-28', { freq: 'monthly', dayOfMonth: -1 }, '2026-03-31'],
    ['2026-03-01', { freq: 'yearly', weekOfMonth: 4, weekday: 4, monthOfYear: 11 }, '2026-11-26'],
    ['2026-11-26', { freq: 'yearly', weekOfMonth: 4, weekday: 4, monthOfYear: 11 }, '2027-11-25'],
    // Every 2 weeks on Monday and Thursday (Oct 13 2026) - same cases as the
    // server's test_every_2_weeks_on_monday_and_thursday.
    ['2026-10-19', { freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1, 4] }, '2026-10-22'],
    ['2026-10-22', { freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1, 4] }, '2026-11-02'],
    ['2026-11-05', { freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1, 4] }, '2026-11-16'],
    ['2026-10-14', { freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1] }, '2026-10-26'],
    ['2026-10-23', { freq: 'weekly', daysOfWeek: [1, 3, 5] }, '2026-10-26'],
  ];
  it.each(cases)('after %s, %j -> %s', (from, rule, want) => {
    expect(nextDue(from, rule)).toBe(want);
  });

  it('has no calendar date for Periodically', () => {
    expect(nextDue('2026-10-01', { freq: 'periodic', daysAfterCompletion: 30 })).toBe('');
  });
});

describe('upcomingDates', () => {
  it('lists the next few 4th Fridays', () => {
    expect(upcomingDates({ freq: 'monthly', weekOfMonth: 4, weekday: 5 }, '2026-10-23', 3))
      .toEqual(['2026-11-27', '2026-12-25', '2027-01-22']);
  });

  it('stops at the end date and the occurrence count', () => {
    const r = { freq: 'monthly', weekOfMonth: 4, weekday: 5 };
    expect(upcomingDates({ ...r, until: '2026-12-01' }, '2026-10-23', 3)).toEqual(['2026-11-27']);
    expect(upcomingDates({ ...r, count: 2 }, '2026-10-23', 3)).toEqual(['2026-11-27']);
  });
});

describe('firstDueOnOrAfter - filling in an empty Due Date', () => {
  it('lands on the first matching day, today included', () => {
    expect(firstDueOnOrAfter({ freq: 'monthly', weekOfMonth: 4, weekday: 5 }, '2026-10-13')).toBe('2026-10-23');
    expect(firstDueOnOrAfter({ freq: 'monthly', weekOfMonth: 2, weekday: 2 }, '2026-10-13')).toBe('2026-10-13');
    expect(firstDueOnOrAfter({ freq: 'monthly', dayOfMonth: 5 }, '2026-10-13')).toBe('2026-11-05');
    expect(firstDueOnOrAfter({ freq: 'monthly', dayOfMonth: -1 }, '2026-10-13')).toBe('2026-10-31');
    expect(firstDueOnOrAfter({ freq: 'weekly', daysOfWeek: [1] }, '2026-10-13')).toBe('2026-10-19');
  });

  it('leaves it alone for a rule that names no day', () => {
    expect(firstDueOnOrAfter({ freq: 'daily' }, '2026-10-13')).toBe('');
    expect(firstDueOnOrAfter({ freq: 'periodic', daysAfterCompletion: 7 }, '2026-10-13')).toBe('');
    expect(firstDueOnOrAfter({ freq: 'yearly' }, '2026-10-13')).toBe('');
  });
});

describe('ruleFromDate', () => {
  it('reads a due date as the day it is', () => {
    expect(ruleFromDate('2026-10-23')).toEqual({ dayOfMonth: 23, weekOfMonth: 4, weekday: 5, monthOfYear: 10 });
    // A 5th weekday reads as the last one - a 5th only exists some months.
    expect(ruleFromDate('2026-10-30').weekOfMonth).toBe(-1);
  });
});

describe('recurrenceLabel', () => {
  it('says the day a rule names', () => {
    expect(recurrenceLabel({ freq: 'monthly', weekOfMonth: 4, weekday: 5 })).toBe('Every month on the 4th Friday');
    expect(recurrenceLabel({ freq: 'monthly', weekOfMonth: -1, weekday: 3 })).toBe('Every month on the last Wednesday');
    expect(recurrenceLabel({ freq: 'monthly', dayOfMonth: -1 })).toBe('Every month on the last day');
    expect(recurrenceLabel({ freq: 'monthly', dayOfMonth: 15 })).toBe('Every month on day 15');
    expect(recurrenceLabel({ freq: 'yearly', weekOfMonth: 4, weekday: 4, monthOfYear: 11 }))
      .toBe('Every year on the 4th Thursday of November');
    expect(recurrenceLabel({ freq: 'custom', unit: 'month', interval: 2, weekOfMonth: 2, weekday: 2 }))
      .toBe('Every 2 months on the 2nd Tuesday');
    expect(recurrenceLabel({ freq: 'periodic', daysAfterCompletion: 240 })).toBe('240 days after completion');
  });

  it('shows an end date in US format', () => {
    expect(recurrenceLabel({ freq: 'daily', until: '2026-12-31' })).toBe('Every day until 12/31/2026');
  });
});

describe('editor helpers', () => {
  it('splits a rule into the parts the controls hold', () => {
    expect(monthRuleOf({ freq: 'monthly', weekOfMonth: 4, weekday: 5 })).toEqual({ weekOfMonth: 4, weekday: 5 });
    expect(monthRuleOf({ freq: 'monthly', dayOfMonth: 9 })).toEqual({ dayOfMonth: 9 });
    expect(monthRuleOf(null)).toEqual({ dayOfMonth: 1 });
    expect(yearRuleOf({ freq: 'yearly' })).toEqual({});
    expect(yearRuleOf({ freq: 'yearly', weekOfMonth: 4, weekday: 4, monthOfYear: 11 }))
      .toEqual({ weekOfMonth: 4, weekday: 4, monthOfYear: 11 });
  });

  it('keeps a typed day count whole and in range', () => {
    expect(clampDays('240')).toBe(240);
    expect(clampDays('0')).toBe(1);
    expect(clampDays('99999')).toBe(3650);
    expect(clampDays('')).toBe(1);
  });
});

// The SAME cases as backend test_task_schedule_kept.py (12/31/2026).
describe('a moved date never moves the schedule', () => {
  const FRI = { freq: 'weekly', daysOfWeek: [5] };
  it.each([
    [FRI, '2026-10-23', '2026-10-22', '2026-10-30'],
    [FRI, '2026-10-23', '2026-10-27', '2026-10-30'],
    [FRI, '2026-10-23', '2026-10-30', '2026-11-06'],
    [FRI, '2026-10-23', '2026-11-02', '2026-11-06'],
    [FRI, '2026-10-23', '2026-10-05', '2026-10-09'],
    [{ freq: 'monthly', dayOfMonth: 15 }, '2026-10-15', '2026-11-02', '2026-11-15'],
    [{ freq: 'monthly', weekOfMonth: 4, weekday: 5 }, '2026-10-23', '2026-10-22', '2026-11-27'],
    [{ freq: 'daily' }, '2026-10-23', '2026-10-22', '2026-10-24'],
    [{ freq: 'custom', unit: 'week', interval: 2, daysOfWeek: [1] }, '2026-10-19', '2026-10-16', '2026-11-02'],
    [{ freq: 'custom', unit: 'day', interval: 90 }, '2026-10-23', '2026-10-30', '2027-01-21'],
    [{ freq: 'yearly' }, '2026-03-15', '2026-04-02', '2027-03-15'],
  ])('%j scheduled %s, moved to %s -> %s', (rule, was, due, want) => {
    expect(nextScheduled(due, { ...rule, scheduledOn: was })[0]).toBe(want);
  });

  it('comes back to 02/29 and the 31st', () => {
    expect(upcomingDates({ freq: 'yearly' }, '2028-02-29', 4)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
    expect(upcomingDates({ freq: 'yearly', anchorDay: 29 }, '2031-02-28', 1)).toEqual(['2032-02-29']);
    expect(upcomingDates({ freq: 'monthly' }, '2026-01-31', 3)).toEqual(['2026-02-28', '2026-03-31', '2026-04-30']);
  });

  it('previews an edit as the server will store it', () => {
    const saved = { freq: 'weekly', dayOfWeek: 5, seriesId: 's' };
    const form = { freq: 'weekly', daysOfWeek: [5], interval: 1 };
    expect(ruleAfterEdit(saved, '2026-10-23', form, '2026-10-22').scheduledOn).toBe('2026-10-23');
    expect(ruleAfterEdit({ ...saved, scheduledOn: '2026-10-16' }, '2026-10-23', form, '2026-10-23').scheduledOn).toBe('2026-10-16');
    expect(ruleAfterEdit(saved, '2026-10-23', { ...form, daysOfWeek: [1] }, '2026-10-22').scheduledOn).toBeUndefined();
    expect(ruleAfterEdit(undefined, undefined, form, '2026-10-22')).toEqual(form);
    expect(sameRule({ freq: 'daily' }, { freq: 'daily', interval: 1, until: '2026-12-31', count: 3 })).toBe(true);
  });

  it('keeps "every N" whole and within a year', () => {
    expect([clampInterval('1000'), clampInterval('0'), clampInterval(''), clampInterval('2.4')]).toEqual([365, 1, 1, 2]);
  });
});
