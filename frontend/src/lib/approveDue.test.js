import { describe, it, expect } from 'vitest';
import { approveDueState, approveDueShort, dueWeekdayAfterSaturday } from './approveDue';

// When a Time Sheet must be approved by (Neil, 12/02/2026): the server sends
// the instant; these words are the viewer's own clock. Built from local
// dates so the test reads the same in every time zone.
const due = { dueAt: new Date(2026, 10, 30, 17, 0).toISOString() };   // Monday 11/30/2026 5:00 PM local
const on = (d, h = 9, m = 0) => new Date(2026, 10, d, h, m);

describe('approveDueState', () => {
  it('counts the days left before the due day', () => {
    expect(approveDueState(due, on(27))).toEqual({ tone: 'ahead', when: 'Monday, 11/30/2026 at 5:00 PM', time: '5:00 PM', left: '3 days left' });
    expect(approveDueState(due, on(29, 23, 59)).left).toBe('1 day left');
  });

  it('says due today on the day itself, until the time passes', () => {
    expect(approveDueState(due, on(30, 6)).tone).toBe('today');
    expect(approveDueState(due, on(30, 16, 59)).left).toBe('Due today');
    expect(approveDueState(due, on(30, 17, 0))).toMatchObject({ tone: 'overdue', left: 'overdue' });
  });

  it('counts the days overdue in calendar days', () => {
    expect(approveDueState(due, new Date(2026, 11, 1, 8)).left).toBe('1 day overdue');
    expect(approveDueState(due, new Date(2026, 11, 2, 22)).left).toBe('2 days overdue');
  });

  it('is nothing without a deadline', () => {
    expect(approveDueState(null)).toBeNull();
    expect(approveDueState({ dueAt: 'not a date' })).toBeNull();
    expect(approveDueShort(undefined)).toBeNull();
  });
});

describe('approveDueShort', () => {
  it('is one phrase for a list row or the approve bar', () => {
    expect(approveDueShort(due, on(27))).toEqual({ tone: 'ahead', text: 'Approve by 11/30/2026' });
    expect(approveDueShort(due, on(30, 8))).toEqual({ tone: 'today', text: 'Due today at 5:00 PM' });
    expect(approveDueShort(due, on(30, 18))).toEqual({ tone: 'overdue', text: 'Overdue for approval' });
    expect(approveDueShort(due, new Date(2026, 11, 2, 9))).toEqual({ tone: 'overdue', text: '2 days overdue' });
  });
});

describe('dueWeekdayAfterSaturday', () => {
  it('follows the server: a weekend moves to Monday', () => {
    expect(dueWeekdayAfterSaturday(2)).toBe('Monday');
    expect(dueWeekdayAfterSaturday(3)).toBe('Tuesday');
    expect(dueWeekdayAfterSaturday(0)).toBe('Monday');
    expect(dueWeekdayAfterSaturday(1)).toBe('Monday');
    expect(dueWeekdayAfterSaturday(7)).toBe('Monday');
    expect(dueWeekdayAfterSaturday(6)).toBe('Friday');
  });
});
