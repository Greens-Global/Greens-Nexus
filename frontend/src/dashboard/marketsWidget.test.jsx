import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const DATA = {
  asOf: { rates: '2026-12-21' },
  rates: { fedFunds: { low: 4, high: 4.25, effective: 4.14 }, sofr: { pct: 4.18, prev: 4.17, avg30: 4.03 }, prime: { pct: 7.25 },
    t2: { pct: 4.86, prev: 4.81 }, t5: { pct: 4.86 }, t10: { pct: 5.02, prev: 4.98 }, mortgage30: { pct: 7.15, prev: 7.23, asOf: '2026-12-17' } },
  markets: { enabled: true, asOf: '2026-12-18', quotes: [{ symbol: 'SP500', name: 'S&P 500', price: 7301.33, changePct: 1.46 }, { symbol: 'VIXCLS', name: 'VIX (Volatility)', price: 17.39, changePct: -14.67 }] },
};
vi.mock('../api', () => ({ api: { markets: vi.fn(() => Promise.resolve(DATA)) } }));

import MarketsWidget, { marketRows } from './marketsWidget';
import { cleanMarkets, spreadWords } from '../lib/marketRates';
import { marketLine, underIndex } from '../components/accounting/loansView';
import { ratesFigures } from '../underwriting/engine/run';

describe('Markets & Rates', () => {
  it('rows and the yield curve sentence', () => {
    const v = marketRows(DATA);
    expect(v.rates.map((r) => r.label)).toEqual(['Fed Funds Target', 'SOFR', 'Prime', '2-Year Treasury', '5-Year Treasury', '10-Year Treasury', '30-Year Mortgage']);
    expect(v.curve).toBe('The yield curve is normal: the 10-Year is 16 bp over the 2-Year.');
    expect(v.markets.map((r) => [r.label, r.change])).toEqual([['S&P 500', '+1.46%'], ['VIX (Volatility)', '-14.67%']]);
    expect(marketRows({ ...DATA, rates: { ...DATA.rates, t2: { pct: 5.2 } } }).curve).toMatch(/inverted: the 10-Year is 18 bp under/);
  });

  it('renders the rates and the index closes with their day', async () => {
    render(<MarketsWidget />);
    expect(await screen.findByText('SOFR')).toBeTruthy();
    expect(screen.getByText('S&P 500')).toBeTruthy();
    expect(screen.getByText(/Index closes 12\/18\/2026/)).toBeTruthy();
  });

  it('junk from the server means fewer rows, never a crash', () => {
    for (const junk of [null, undefined, 'oops', 42, [], {}, { rates: 'x' }, { rates: { sofr: { pct: 'NaN' }, t10: { pct: null }, fedFunds: { low: 4 } }, markets: { quotes: [{ price: 'x' }, null] } }]) {
      const c = cleanMarkets(junk);
      expect(c.rates).toEqual({});
      expect(c.markets.quotes).toEqual([]);
      expect(c.refiSpreadPct).toBe(2);
      const v = marketRows(junk);
      expect(v.rates).toEqual([]);
      expect(marketLine([{ ratePct: 4, owed: 1, maturity: '2027-01-01' }], c.rates.t10 ? c.rates : null, { asOf: '2026-12-21' })).toBe('');
      expect(underIndex({ rateType: 'variable', ratePct: 1 }, c.rates)).toBe(false);
      expect(ratesFigures(c.rates, { loans: [], exit: {} })).toEqual({ t10_today: null, sofr_today: null, exit_cap_over_t10: null, loan_over_t10: null });
    }
    expect(spreadWords(6, { pct: Number.NaN }, '10-Year')).toBe('');
    expect(spreadWords('abc', { pct: 5 }, '10-Year')).toBe('');
  });

  it('says which sources did not answer', () => {
    expect(marketRows({ ...DATA, missing: ['Mortgage'] }).missing).toBe('Not read just now: Mortgage.');
    expect(marketRows({ ...DATA, stale: true }).missing).toMatch(/last rates read/);
  });
});
