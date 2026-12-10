import { describe, expect, it } from 'vitest';
import { fixed, minus, noMinusZero, showsZero, signOf, signedFixed } from './numberText';

describe('numberText', () => {
  it('drops the minus from a figure that rounds to zero', () => {
    expect(fixed(-0.24, 0)).toBe('0');
    expect(fixed(-0.04, 1)).toBe('0.0');
    expect(fixed(-5e-17, 2)).toBe('0.00');
    expect(fixed(-0.06, 1)).toBe('-0.1');
    expect(fixed(12.345, 1)).toBe('12.3');
  });

  it('signs a change by what is written', () => {
    expect(signedFixed(-0.04, 1)).toBe('0.0');
    expect(signedFixed(0.04, 1)).toBe('0.0');
    expect(signedFixed(0.06, 1)).toBe('+0.1');
    expect(signedFixed(-2.5, 1)).toBe('-2.5');
    expect(signOf(-0.004, 2)).toBe('');
    expect(signOf(-0.006, 2)).toBe('-');
  });

  it('puts a minus only in front of a figure that is not zero', () => {
    expect(minus(-0.001, '0.00')).toBe('');
    expect(minus(-3, '3.00')).toBe('-');
    expect(minus(3, '3.00')).toBe('');
    expect(showsZero('$0.00')).toBe(true);
    expect(showsZero('$0.01')).toBe(false);
    expect(noMinusZero('-$0.00')).toBe('$0.00');
    expect(noMinusZero('-0%')).toBe('0%');
    expect(noMinusZero('-$1.00')).toBe('-$1.00');
  });
});
