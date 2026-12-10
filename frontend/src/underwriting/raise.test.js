import { describe, expect, it } from 'vitest';
import { analyze } from './engine/analyze';
import { planOf, raiseLines, waterfallOf, waterfallWords } from './raise';

describe('Start the Raise', () => {
  it('words the waterfall the way the engine pays it', () => {
    const w = { lpPct: 90, tiers: [{ hurdlePct: 8, promotePct: 0 }, { hurdlePct: 15, promotePct: 20 }, { hurdlePct: null, promotePct: 35 }] };
    expect(waterfallWords(w)).toBe('Investors put in 90% and the sponsor 10%. Investors get their money back with an 8% return first, '
      + "then the sponsor's promote is 20% until investors reach a 15% return, then 35% from there on.");
    expect(waterfallWords({ lpPct: 100, tiers: [{ hurdlePct: null, promotePct: 0 }] })).toBe('Investors put in 100% and the sponsor 0%. The rest is shared by ownership.');
    expect(waterfallWords(null)).toBe('');
  });

  it('keeps the engine\'s own figures and nothing worked out twice', () => {
    const model = { purchase: { price: 5_000_000 }, general: { holdYears: 5 } };
    const result = analyze(model);
    const plan = planOf(result);
    expect(plan.years.map((y) => y.y)).toEqual([1, 2, 3, 4, 5]);
    expect(plan.years[0].noi).toBeCloseTo(result.holdYears[0].noi, 1);
    expect(plan.years[0].debtService).toBeCloseTo(result.holdYears[0].debtService, 1);
    const toInvestors = plan.years.reduce((s, y) => s + y.toInvestors, 0);
    expect(toInvestors).toBeCloseTo(result.waterfall.lpOut, -1);           // every dollar to investors, the sale in the last year
    const lines = Object.fromEntries(raiseLines({}, model, result).map((l) => [l.key, l.value]));
    expect(lines.targetRaise).toBe(plan.lpEquity);
    expect(lines.preferredReturnPct).toBe(8);
    expect(lines.gpPromotePct).toBe(20);
    expect(lines.holdPeriodYears).toBe(5);
    expect(waterfallOf(model).tiers.map((t) => t.hurdlePct)).toEqual([8, 15, null]);
  });
});
