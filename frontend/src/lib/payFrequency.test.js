import { describe, it, expect } from 'vitest';
import { payFrequencyLabel, payFrequencyOptions } from './payFrequency';

describe('payFrequency', () => {
  it('offers Bi-Weekly then Per Month, and keeps an older choice someone already has', () => {
    expect(payFrequencyOptions('monthly').map(o => o[1])).toEqual(['Bi-Weekly', 'Per Month']);
    expect(payFrequencyOptions('annual').map(o => o[0])).toEqual(['biweekly', 'monthly', 'annual']);
    expect(payFrequencyOptions('nonsense')).toHaveLength(2);
    expect(payFrequencyLabel('semimonthly')).toBe('Twice A Month');
  });
});
