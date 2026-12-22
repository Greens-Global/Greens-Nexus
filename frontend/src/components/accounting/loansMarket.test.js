import { describe, it, expect } from 'vitest';
import { marketLine, underIndex, summaryParts } from './loansView';
import { spreadWords } from '../../lib/marketRates';

// Today's rates on Accounting > Loans (Neil, 12/21/2026).
const RATES = { sofr: { pct: 4.18 }, prime: { pct: 7.25 }, t10: { pct: 5.02 } };
const L = (over = {}) => ({ id: 'x', kind: 'external', closed: false, rateType: 'fixed', ratePct: 4, owed: 1000000, maturity: '2031-01-01', ...over });

describe('market checks on loans', () => {
  it('a variable rate under SOFR alone is flagged; fixed, closed or above are not', () => {
    expect(underIndex(L({ rateType: 'variable', ratePct: 3.4 }), RATES)).toBe(true);
    expect(underIndex(L({ rateType: 'variable', ratePct: 0 }), RATES)).toBe(true);
    expect(underIndex(L({ rateType: 'variable', ratePct: 6 }), RATES)).toBe(false);
    expect(underIndex(L({ rateType: 'fixed', ratePct: 3.4 }), RATES)).toBe(false);
    expect(underIndex(L({ rateType: 'variable', ratePct: 3.4, closed: true }), RATES)).toBe(false);
    expect(underIndex(L({ rateType: 'variable', ratePct: 3.4 }), null)).toBe(false);
  });

  it('prices only loans due in the next 24 months, skipping a 0% rate, given loans and closed ones', () => {
    const rows = [
      L({ id: 'a', ratePct: 3.575, owed: 3900000, maturity: '2027-01-04' }),
      L({ id: 'b', ratePct: 0, owed: 222998, maturity: '2028-10-29' }),
      L({ id: 'c', ratePct: 3, owed: 500000, maturity: '2028-12-22' }),   // one day past 24 months
      L({ id: 'd', ratePct: 3, owed: 500000, maturity: '2027-06-01', kind: 'given' }),
      L({ id: 'e', ratePct: 3, owed: 500000, maturity: '2027-06-01', closed: true }),
    ];
    const line = marketLine(rows, RATES, { asOf: '2026-12-21' });
    expect(line).toContain('SOFR 4.18%, Prime 7.25%, 10-Year 5.02%');
    expect(line).toContain('10-Year + 2.00% (7.02%), the 1 loan due');
    expect(line).toContain('134,355');
  });

  it('the 24 months end on the same day two years on, and the saved spread is used', () => {
    const rows = [L({ ratePct: 4, owed: 100000, maturity: '2028-12-21' })];
    expect(marketLine(rows, { ...RATES, refiSpreadPct: 1.5 }, { asOf: '2026-12-21' })).toContain('10-Year + 1.50% (6.52%), the 1 loan');
    expect(marketLine(rows, RATES, { asOf: '2026-12-21', months: 12 })).not.toContain('loan due');
  });

  it('no rates, no line', () => {
    expect(marketLine([L()], null, { asOf: '2026-12-21' })).toBe('');
  });

  it('the sentence names the loans under SOFR', () => {
    const parts = summaryParts([L({ underIndex: true }), L({ underIndex: true })], { asOf: '2026-12-21' });
    expect(parts.map((p) => p.text || p).join(' ')).toMatch(/2 variable rates under today's SOFR/);
  });

  it('spread words', () => {
    expect(spreadWords(6.5, { pct: 5.02 }, '10-Year')).toBe("148 bp over today's 10-Year (5.02%)");
    expect(spreadWords(4.5, { pct: 5.02 }, '10-Year')).toBe("52 bp under today's 10-Year (5.02%)");
    expect(spreadWords('', { pct: 5.02 }, '10-Year')).toBe('');
  });
});
