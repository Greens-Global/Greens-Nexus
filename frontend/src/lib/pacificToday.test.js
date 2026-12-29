import { describe, it, expect } from 'vitest';
import { pacificToday } from './pacificToday';

describe('pacificToday', () => {
  it('is California\'s day, not UTC\'s', () => {
    expect(pacificToday('2026-12-29T01:30:00Z')).toBe('2026-12-28');     // 5:30 PM Pacific
    expect(pacificToday('2026-12-29T08:30:00Z')).toBe('2026-12-29');
    expect(pacificToday('2026-07-01T06:59:00Z')).toBe('2026-06-30');     // daylight time
  });
});
