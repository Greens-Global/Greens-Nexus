import { describe, it, expect } from 'vitest';
import { shortAmount } from './flowModel';

describe('shortAmount', () => {
  it('shortens the amount beside a node', () => {
    expect(shortAmount(940.4)).toBe('940');
    expect(shortAmount(9400)).toBe('9,400');
    expect(shortAmount(48210)).toBe('48.2K');
    expect(shortAmount(260400)).toBe('260K');
    expect(shortAmount(1912340)).toBe('1.91M');
    expect(shortAmount(12500000)).toBe('12.5M');
    expect(shortAmount(2300000000)).toBe('2.3B');
    expect(shortAmount(-48210)).toBe('-48.2K');
  });
});
