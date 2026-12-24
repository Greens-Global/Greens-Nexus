import { describe, it, expect } from 'vitest';
import { analyze } from './analyze';
import { ratesFigures } from './run';
import { buildDemo } from './demos';
import { ratesLine } from '../package/build';

// Today's rates as Underwriting figures (Neil, 12/21/2026).
const RATES = { t10: { pct: 5.02 }, sofr: { pct: 4.18 }, asOf: '2026-12-21' };
const model = () => buildDemo('acquisition', '2026-12-21').model;

describe('rates figures', () => {
  it('reads the spreads over the 10-Year from the first loan and the exit cap', () => {
    const f = ratesFigures(RATES, { loans: [{ ratePct: 0 }, { ratePct: 6.5 }], exit: { capRatePct: 6 } });
    expect(f.t10_today).toBeCloseTo(0.0502, 9);
    expect(f.loan_over_t10).toBeCloseTo(0.0148, 9);
    expect(f.exit_cap_over_t10).toBeCloseTo(0.0098, 9);
  });

  it('no rates, no figure - and a rule on one does not pass', () => {
    const m = model();
    m.criteria = [{ id: 'r', metric: 'exit_cap_over_t10', op: '>=', value: 0.5, must: true }];
    expect(analyze(m).metrics.exit_cap_over_t10).toBeNull();
    const withRates = analyze(m, { rates: RATES });
    expect(withRates.metrics.exit_cap_over_t10).not.toBeNull();
    expect(withRates.ratesAsOf).toBe('2026-12-21');
  });

  it('a formula can read today\'s 10-Year', () => {
    const m = model();
    m.metrics = [{ id: 'x', label: 'Cap less 10-Year', fmt: 'pct', formula: 'exit_cap - t10_today' }];
    const c = analyze(m, { rates: RATES }).custom.find((x) => x.id === 'x');
    expect(c.value).toBeCloseTo(m.exit.capRatePct / 100 - 0.0502, 9);
  });

  it('the package says the rates and their date', () => {
    const r = analyze(model(), { rates: RATES });
    expect(ratesLine(r)[0].text).toMatch(/^Rates on 12\/21\/2026: 10-Year Treasury 5\.02%, SOFR 4\.18% - the loan rate is \d+ bp (over|under) it and the exit cap rate \d+ bp (over|under) it\.$/);
    expect(ratesLine(analyze(model()))).toEqual([]);
  });
});
