import { describe, it, expect, beforeEach } from 'vitest';
import { homeMoment, headline, headlineFit, openVisit, clearedJustNow } from './homeGreeting';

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
    expect(homeMoment({ now: at(29, 23), status: EXEMPT, visit: { daysAway: 9 }, occasion })).toMatchObject({ lines: ['Happy birthday'], mark: 'cake', festive: true });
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
    expect(why({ now: at(29, 10), status: EXEMPT, visit: { daysAway: 9 } })).toBe('back');
    expect(why({ now: at(29, 10), status: EXEMPT, visit: { daysAway: 4 } })).toBe('morning');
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

});

describe('what Nexus knows about their day', () => {
  const occ = (o) => ({ kind: '', words: '', done: 0, quiet: false, off: null, ...o });

  it('time off: the day before, the day itself, the day back - each with its reason', () => {
    const soon = homeMoment({ now: at(29, 10), status: EXEMPT, occasion: occ({ off: { state: 'soon', day: 'tomorrow' } }) });
    expect(soon).toMatchObject({ why: 'off-soon', note: 'Your time off starts tomorrow.', mark: 'palm' });
    expect(why({ now: at(29, 22), status: EXEMPT, occasion: occ({ off: { state: 'now', day: '' } }) })).toBe('off');
    expect(headline(homeMoment({ now: at(29, 11), occasion: occ({ off: { state: 'now', day: '' } }) })).hush).toBe(true);   // "need your attention today" - not today
    expect(homeMoment({ now: at(29, 10), occasion: occ({ off: { state: 'back', day: '' } }) }).lines).toContain("Look who's back");
  });

  it('is only warm, never playful, about an absence nobody explained', () => {
    expect(homeMoment({ now: at(29, 10), visit: { daysAway: 20 } }).lines).toEqual(['Welcome back']);
  });

  it('says nothing clever at all while quiet', () => {
    for (let d = 0; d < 7; d += 1) for (let h = 0; h < 24; h += 1) {
      const m = homeMoment({ now: at(28 + d, h), status: EXEMPT, visit: { daysAway: 9, trip: 'away' }, desk: { waiting: 0, openTasks: 0, cleared: true }, occasion: occ({ quiet: true, done: 9 }) });
      expect(m.why).toBe('quiet');
      expect(m.lines).toHaveLength(1);
      expect(m.lines[0]).toMatch(/^Good (morning|afternoon|evening)$/);
    }
  });

  it('a good day is said with its count, and the count rides along at its end', () => {
    expect(homeMoment({ now: at(29, 14), occasion: occ({ done: 6 }) })).toMatchObject({ why: 'good-day', note: '6 of your tasks done today.' });
    expect(why({ now: at(29, 14), occasion: occ({ done: 4 }) })).toBe('afternoon');
    expect(homeMoment({ now: at(29, 21), status: EXEMPT, occasion: occ({ done: 4 }) })).toMatchObject({ why: 'late', note: '4 of your tasks done today.' });
    expect(homeMoment({ now: at(29, 21), status: EXEMPT, occasion: occ({ done: 2 }) }).note).toBe('');
  });

  it('a weekend birthday is told on Monday only to someone who was not here', () => {
    const occasion = occ({ kind: 'birthday', words: 'Happy belated birthday', since: 2 });
    expect(why({ now: at(28, 10), visit: { daysAway: 3 }, occasion })).toBe('birthday');   // last here Friday
    expect(why({ now: at(28, 10), visit: { daysAway: 2 }, occasion })).toBe('monday');     // here on Saturday, and told then
  });

  it('the small days never beat the day\'s own news, and leave room for a plain hello', () => {
    const occasion = occ({ kind: 'wink', words: 'Happy Pi Day', mark: 'pi' });
    const m = homeMoment({ now: at(29, 10), occasion });
    expect(headline(m, 0)).toMatchObject({ phrase: 'Happy Pi Day', mark: 'pi', festive: true });
    expect(headline(m, 1)).toMatchObject({ phrase: 'Good morning', mark: '', festive: false });
    expect(why({ now: at(29, 21), status: EXEMPT, occasion })).toBe('late');
  });

  it('the full moon is said on the night of one', () => {
    expect(homeMoment({ now: at(23, 21), status: EXEMPT }).lines).toContain('Full moon tonight');
    expect(homeMoment({ now: at(28, 21), status: EXEMPT }).lines).not.toContain('Full moon tonight');
  });
});

describe('the last thing waiting', () => {
  it('is worth a word when it goes, for a while, and only if there was one', () => {
    expect(clearedJustNow('z@x.com', 0, at(29, 10))).toBe(false);
    expect(clearedJustNow('z@x.com', 3, at(29, 10))).toBe(false);
    expect(clearedJustNow('z@x.com', 0, at(29, 11))).toBe(true);
    expect(clearedJustNow('z@x.com', 0, at(29, 11, 10))).toBe(true);
    expect(clearedJustNow('z@x.com', 0, at(29, 11, 30))).toBe(false);
    expect(homeMoment({ now: at(29, 11), desk: { waiting: 0, openTasks: 2, cleared: true } })).toMatchObject({ why: 'cleared', mark: 'check' });
  });
});

describe('openVisit', () => {
  const CA = 'America/Los_Angeles', TX = 'America/Chicago', IN = 'Asia/Kolkata';
  it('knows a trip from living somewhere else', () => {
    const go = (d, zone, home = CA) => openVisit('t@x.com', at(d, 9), { zone, home }).trip;
    expect([go(10, CA), go(11, TX), go(12, TX), go(14, TX), go(15, CA), go(16, CA)]).toEqual(['', 'away', 'away', '', 'home', '']);
    expect([openVisit('i@x.com', at(10, 9), { zone: IN, home: CA }).trip, openVisit('i@x.com', at(11, 9), { zone: IN, home: CA }).trip]).toEqual(['', '']);
  });
  beforeEach(() => localStorage.clear());
  it('a new line on a new opening, the same one between tabs', () => {
    const a = openVisit('a@x.com', at(29, 21)).turn;
    expect(openVisit('a@x.com', at(29, 21, 5)).turn).toBe(a);
    const b = openVisit('a@x.com', at(29, 22)).turn;
    const m = homeMoment({ now: at(29, 22), status: EXEMPT });
    expect(headline(m, b).phrase).not.toBe(headline(m, a).phrase);
  });
  it('counts the days away, all through the day they come back', () => {
    expect(openVisit('a@x.com', at(10, 9)).daysAway).toBe(0);
    expect(openVisit('a@x.com', at(20, 9)).daysAway).toBe(10);
    expect(openVisit('a@x.com', at(20, 15)).daysAway).toBe(10);
    expect(openVisit('a@x.com', at(21, 9)).daysAway).toBe(1);
    expect(openVisit('', at(21, 9))).toEqual({ turn: 0, daysAway: 0, trip: '' });
  });
});

// Neil, 12/31/2026: "make the greeting fit on that line correctly always".
describe('the headline on a phone', () => {
  it('keeps its size when there is room, and steps down just enough when there is not', () => {
    expect(headlineFit({ room: 260, needs: 215, px: 24 })).toEqual({ scale: 1, lines: 1 });
    const tight = headlineFit({ room: 248, needs: 290, px: 24 });
    expect(tight.lines).toBe(1);
    expect(tight.scale * 290).toBeLessThan(248);
  });
  it('gives the name its own line rather than cutting it or going too small to read', () => {
    expect(headlineFit({ room: 190, needs: 380, px: 20 })).toEqual({ scale: 1, lines: 2 });
  });
  it('waits when nothing is measured yet', () => {
    expect(headlineFit({ room: 0, needs: 0, px: 0 })).toEqual({ scale: 1, lines: 1 });
  });
});
