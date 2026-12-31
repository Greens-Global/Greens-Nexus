import { describe, it, expect } from 'vitest';
import { moonPhase, isFullMoon } from './realSky';

// Published times (the Naval Observatory's tables).
describe('the real sky', () => {
  it('knows the moon', () => {
    expect(isFullMoon(new Date('2026-12-24T01:28:00Z'))).toBe(true);
    expect(isFullMoon(new Date('2026-12-28T05:00:00Z'))).toBe(false);
    const fromNew = moonPhase(new Date('2027-01-07T20:24:00Z'));
    expect(Math.min(fromNew, 1 - fromNew)).toBeLessThan(0.02);
  });
});
