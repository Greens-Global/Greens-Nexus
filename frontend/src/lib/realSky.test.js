import { describe, it, expect } from 'vitest';
import { sunTimes, moonPhase, isFullMoon, skyAt } from './realSky';

const LA = 'America/Los_Angeles';
const near = (d, iso, min = 6) => expect(Math.abs(d - new Date(iso)) / 60000, `${d.toISOString()} vs ${iso}`).toBeLessThan(min);

// Published times (timeanddate.com / the Naval Observatory's tables).
describe('the real sky', () => {
  it('Los Angeles sunrise and sunset, winter and summer', () => {
    const w = sunTimes(new Date('2026-12-21T20:00:00Z'), LA), s = sunTimes(new Date('2026-06-21T20:00:00Z'), LA);
    near(w.rise, '2026-12-21T06:55:00-08:00'); near(w.set, '2026-12-21T16:48:00-08:00');
    near(s.rise, '2026-06-21T05:42:00-07:00'); near(s.set, '2026-06-21T20:08:00-07:00');
  });

  it('is dark at 5:30 PM in December and light in June', () => {
    expect(skyAt(new Date('2026-12-21T17:30:00-08:00'), LA).night).toBe(true);
    expect(skyAt(new Date('2026-06-21T17:30:00-07:00'), LA).night).toBe(false);
    expect(skyAt(new Date('2026-12-21T11:50:00-08:00'), LA).p).toBeCloseTo(0.5, 1);
  });

  it('knows the moon', () => {
    expect(isFullMoon(new Date('2026-12-24T01:28:00Z'))).toBe(true);
    expect(isFullMoon(new Date('2026-12-28T05:00:00Z'))).toBe(false);
    const fromNew = moonPhase(new Date('2027-01-07T20:24:00Z'));
    expect(Math.min(fromNew, 1 - fromNew)).toBeLessThan(0.02);
  });

  it('falls back to a plain day for a zone it does not list', () => {
    expect(sunTimes(new Date(), 'Antarctica/Troll')).toBeNull();
    const noon = new Date(); noon.setHours(12, 30, 0, 0);
    expect(skyAt(noon, 'Antarctica/Troll').night).toBe(false);
  });
});
