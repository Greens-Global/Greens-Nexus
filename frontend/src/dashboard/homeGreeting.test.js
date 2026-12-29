import { describe, it, expect, beforeEach } from 'vitest';
import { homeMoment, lineFor, openVisit, skyFor } from './homeGreeting';

// Local times throughout: the greeting reads the viewer's own clock.
// 12/28/2026 is a Monday.
const at = (day, h, m = 0) => new Date(2026, 11, day, h, m);
const iso = (d) => d.toISOString().slice(0, 19);            // as the server writes it: UTC, no zone
const shift = (from, to) => ({ startUtc: `${iso(from)}Z`, endUtc: `${iso(to)}Z` });
const punched = (kind, when, extra = {}) => ({ lastPunch: { kind, at: iso(when) }, days: { d: { punches: [{ kind: 'in', at: iso(when) }] } }, ...extra });
const EXEMPT = { timeTrackingExempt: true };
const why = (o) => homeMoment(o).why;

describe('working late', () => {
  it('goes by the hour only for someone who keeps no time clock', () => {
    expect(homeMoment({ now: at(29, 21), status: EXEMPT }).lines[0]).toBe('Working late');
    expect(why({ now: at(29, 1), status: EXEMPT })).toBe('midnight');
    expect(why({ now: at(29, 18), status: EXEMPT })).toBe('evening');
  });

  it('is past THEIR shift for everyone else', () => {
    const status = punched('in', at(29, 9), { todayShifts: [shift(at(29, 9), at(29, 17))] });
    expect(why({ now: at(29, 17, 10), status })).toBe('evening');       // ten minutes over is not late
    expect(why({ now: at(29, 17, 45), status })).toBe('late');
  });

  it('is never said in the middle of an evening shift', () => {
    const night = shift(at(29, 19), at(30, 3));
    const status = punched('in', at(29, 19), { todayShifts: [night] });
    for (const now of [at(29, 21), at(29, 23, 30), at(30, 1)]) expect(homeMoment({ now, status }).lines).toEqual(['Good evening']);
    expect(why({ now: at(30, 2, 30), status })).toBe('last-hour');
    expect(why({ now: at(30, 3, 45), status })).toBe('midnight');
    expect(why({ now: at(29, 21), status: { ...EXEMPT, todayShifts: [night] } })).toBe('evening');
  });

  it('with no shift to go by, takes a long day on the clock', () => {
    const status = punched('in', at(29, 20));
    expect(why({ now: at(29, 23), status })).toBe('evening');
    expect(why({ now: at(30, 6), status })).toBe('over');
  });

  it('never tells someone off the clock that they are working', () => {
    expect(why({ now: at(29, 22), status: punched('out', at(29, 12)) })).toBe('evening');
    expect(why({ now: at(29, 22), status: null })).toBe('evening');
    expect(why({ now: at(29, 22), status: punched('in', at(28, 8), { staleOpenShift: true }) })).toBe('evening');
  });
});

describe('the rest of the day', () => {
  it('a break and a finished day come from the clock', () => {
    expect(homeMoment({ now: at(29, 12), status: punched('break_start', at(29, 11, 50)) }).lines).toEqual(['Enjoy your break']);
    const todayShifts = [shift(at(29, 9), at(29, 17))];
    expect(why({ now: at(29, 17, 5), status: punched('out', at(29, 17), { todayShifts }) })).toBe('done');
    expect(why({ now: at(29, 12, 5), status: punched('out', at(29, 12), { todayShifts }) })).toBe('afternoon');   // lunch
  });

  it('a birthday or a holiday comes before everything but a break', () => {
    const occasion = { kind: 'birthday', words: 'Happy birthday', mark: 'cake' };
    expect(homeMoment({ now: at(29, 23), status: EXEMPT, daysAway: 9, occasion })).toMatchObject({ lines: ['Happy birthday'], mark: 'cake', festive: true });
    expect(why({ now: at(29, 12), status: punched('break_start', at(29, 11, 50)), occasion })).toBe('break');
    expect(why({ now: at(29, 10), occasion: { kind: '', words: '' } })).toBe('morning');
  });

  it('an ordinary hour is plain', () => {
    expect(homeMoment({ now: at(29, 10), status: EXEMPT }).lines).toEqual(['Good morning']);
    expect(homeMoment({ now: at(29, 14), status: EXEMPT }).lines).toEqual(['Good afternoon']);
  });

  it('knows the week, an absence and the desk', () => {
    expect(homeMoment({ now: at(28, 10), status: EXEMPT }).lines).toContain('Fresh week');
    expect(why({ now: new Date(2027, 0, 8, 14), status: EXEMPT })).toBe('friday-afternoon');
    expect(why({ now: at(29, 10), status: EXEMPT, daysAway: 9 })).toBe('back');
    expect(why({ now: at(29, 10), status: EXEMPT, daysAway: 4 })).toBe('morning');
    expect(why({ now: at(29, 10), desk: { waiting: 0, openTasks: 0 } })).toBe('clear');
    expect(why({ now: at(29, 10), desk: { waiting: 0, openTasks: 3 } })).toBe('morning');
    expect(why({ now: at(29, 10), desk: {} })).toBe('morning');     // not known is not empty
  });

  it('every line at every hour of a week is short, plain hyphens and no closing mark of its own', () => {
    for (let d = 0; d < 7; d += 1) for (let h = 0; h < 24; h += 1) {
      for (const status of [null, EXEMPT, punched('in', at(28 + d, h - 1))]) {
        for (const line of homeMoment({ now: at(28 + d, h), status }).lines) {
          expect(line.length, line).toBeLessThanOrEqual(18);
          expect(line).not.toMatch(/[.,!?—]$/);
        }
      }
    }
  });

  it('draws the sky of the hour', () => {
    expect([6, 12, 18, 22].map((h) => skyFor(at(29, h)))).toEqual(['dawn', 'day', 'dusk', 'night']);
  });
});

describe('openVisit', () => {
  beforeEach(() => localStorage.clear());
  it('a new line on a new opening, the same one between tabs', () => {
    const a = openVisit('a@x.com', at(29, 21)).turn;
    expect(openVisit('a@x.com', at(29, 21, 5)).turn).toBe(a);
    const b = openVisit('a@x.com', at(29, 22)).turn;
    const m = homeMoment({ now: at(29, 22), status: EXEMPT });
    expect(lineFor(m, b)).not.toBe(lineFor(m, a));
  });
  it('counts the days away, all through the day they come back', () => {
    expect(openVisit('a@x.com', at(10, 9)).daysAway).toBe(0);
    expect(openVisit('a@x.com', at(20, 9)).daysAway).toBe(10);
    expect(openVisit('a@x.com', at(20, 15)).daysAway).toBe(10);
    expect(openVisit('a@x.com', at(21, 9)).daysAway).toBe(1);
    expect(openVisit('', at(21, 9))).toEqual({ turn: 0, daysAway: 0 });
  });
});
