import { describe, expect, it } from 'vitest';
import { ACT_AS_ENDED, isActAsEnded, leftWords, nextChange, timeLeft } from './actAsEnd';

const now = Date.parse('2026-12-30T20:00:00Z');
const at = (s) => new Date(now + s * 1000).toISOString();

describe('the end of an Act As session', () => {
  it('says nothing until the last five minutes, then counts them down', () => {
    expect(timeLeft(at(301), now)).toEqual({ over: false, minutes: null });
    expect(timeLeft(at(300), now)).toEqual({ over: false, minutes: 5 });
    expect(timeLeft(at(61), now).minutes).toBe(2);
    expect(timeLeft(at(1), now).minutes).toBe(1);
    expect(timeLeft(at(0), now).over).toBe(true);
    expect([leftWords(4), leftWords(1)]).toEqual(['Ends in 4 minutes', 'Ends in 1 minute']);
  });
  it('wakes only when the words change', () => {
    expect(nextChange(at(3600), now)).toBe(3300_000);
    expect(nextChange(at(250), now)).toBe(10_000);
    expect(nextChange(at(240), now)).toBe(60_000);
    expect(nextChange(at(-5), now)).toBe(0);
  });
  it('an unknown end time is never over', () => {
    expect(timeLeft('', now)).toEqual({ over: false, minutes: null });
  });
  it('only the server\'s own words are the end, never another 403', () => {
    expect(isActAsEnded(403, ACT_AS_ENDED)).toBe(true);
    expect(isActAsEnded(403, 'Insufficient permissions')).toBe(false);
    expect(isActAsEnded(401, ACT_AS_ENDED)).toBe(false);
  });
});
