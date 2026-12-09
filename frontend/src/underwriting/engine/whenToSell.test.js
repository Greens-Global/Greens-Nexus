import { describe, expect, it } from 'vitest';
import { normalizeModel } from './defaults.js';
import { runModel } from './run.js';
import { STARTERS, buildStarter } from './starters.js';
import { sellYearRange, whenToSell, whenToSellRead } from './whenToSell.js';

// 100 units at $100, flat at 90%: $108,000 a year, bought for $1.2M with no debt, sold at a 9% cap.
const unit = { id: 'u1', label: '10x10', count: 100, sf: 100, occupied: 90, inPlaceRate: 100, streetRate: 100 };
const storage = (rentGrowthPct) => ({
  id: 'k1', type: 'self_storage', stabilizedOccPct: 90, existingRampMonths: 0, rentGrowthPct, concessionPct: 0, badDebtPct: 0, markToMarketMonths: 0, units: [unit],
});
const flat = (over = {}) => normalizeModel({
  general: { holdYears: 5, costInflationPct: 0 },
  purchase: { price: 1200000, closingPct: 0 },
  components: [storage(0)],
  expenses: [], otherIncome: [], loans: [], criteria: [],
  exit: { capRatePct: 9, sellingCostPct: 0 }, equity: { lpPct: 90, assetMgmtPctEgi: 0 },
  ...over,
});

describe('when to sell', () => {
  it('shows year 1 through a few past the plan, fifteen years at most', () => {
    expect(sellYearRange(5)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(sellYearRange(10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(sellYearRange(20)[0]).toBe(9);
    expect(sellYearRange(20).length).toBe(15);
    expect(sellYearRange(30).slice(-1)[0]).toBe(30);
  });

  it('is the model run again with the hold set to each year - the plan row is the run on screen', () => {
    const model = flat();
    const out = whenToSell(model);
    const base = runModel(model, { normalized: true });
    const plan = out.rows.find((r) => r.plan);
    expect(out.plan).toBe(5);
    expect(plan.y).toBe(5);
    expect(plan.irr).toBeCloseTo(base.metrics.levered_irr, 9);
    expect(plan.profit).toBeCloseTo(base.metrics.profit, 4);
    expect(plan.value).toBeCloseTo(base.exit.value, 4);
    // Flat income sold at the cap it was bought at: every year earns the same (9% a year, paid monthly) and no year beats another.
    out.rows.forEach((r) => expect(r.irr).toBeCloseTo(plan.irr, 6));
    expect(out.rows.every((r) => r.passes === null)).toBe(true);           // no must-have rule, nothing judged
    expect(model.general.holdYears).toBe(5);                              // the model is left alone
    expect(whenToSellRead(out)).toEqual([`Selling at the end of year 5, as planned, is the best year for the equity: ${(plan.irr * 100).toFixed(1)}% a year.`]);
  });

  it('finds the year the equity earns most and says what the plan gives up or gains', () => {
    // Rents grow 6% a year but the exit cap is far above the going-in cap: an early sale loses, a late one wins.
    const model = flat({
      components: [storage(6)],
      general: { holdYears: 3, costInflationPct: 0 }, exit: { capRatePct: 11, sellingCostPct: 2 },
      criteria: [{ id: 'c1', metric: 'levered_irr', op: '>=', value: 9, must: true }],
    });
    const out = whenToSell(model);
    expect(out.best.y).toBeGreaterThan(3);
    const irrs = out.rows.map((r) => r.irr);
    expect(Math.max(...irrs)).toBeCloseTo(out.best.irr, 9);
    expect(out.rows[0].passes).toBe(false);
    expect(out.rows[out.rows.length - 1].passes).toBe(true);
    const read = whenToSellRead(out);
    expect(read[0]).toMatch(new RegExp(`^The equity earns the most a year if we sell at the end of year ${out.best.y} \\(\\d+\\.\\d%\\)\\. The plan, year 3, earns -?\\d+\\.\\d% a year and \\$[\\d.,]+[MK] less profit\\.$`));
    expect(read[1]).toMatch(/^The must-have rules pass from year \d+ on\.$/);
    expect(read.join(' ')).not.toMatch(/[–—]/);
  });

  it('says a short hold as a trade, never as a better plan, when the return only falls with time', () => {
    // Bought at a 9% cap and sold at 6%: the gain is there on day one, so every year held thins the yearly return.
    const out = whenToSell(flat({ exit: { capRatePct: 6, sellingCostPct: 0 } }));
    expect(out.best.y).toBe(1);
    expect(out.shortest).toBe(true);
    const read = whenToSellRead(out);
    expect(read[0]).toMatch(/^The yearly return is highest for the shortest hold and falls from there: \d+\.\d% selling at the end of year 1, \d+\.\d% at year 5, the plan\.$/);
    expect(read[1]).toMatch(/^Profit runs the other way: \$[\d.,]+[MK] at year 1 against \$[\d.,]+[MK] at year 5\.$/);
    // Planned for year 1 already, it is simply the best year.
    const one = whenToSell(flat({ general: { holdYears: 1, costInflationPct: 0 }, exit: { capRatePct: 6, sellingCostPct: 0 } }));
    expect(one.shortest).toBe(false);
    expect(whenToSellRead(one)[0]).toMatch(/^Selling at the end of year 1, as planned/);
  });

  it('runs on every starter without throwing, and a blank deal says nothing', () => {
    STARTERS.forEach((s) => {
      const out = whenToSell(buildStarter(s.key, { price: 5000000 }));
      expect(out.rows.length).toBeGreaterThan(5);
      expect(out.rows.filter((r) => r.plan).length).toBe(1);
    });
    expect(whenToSellRead(whenToSell(normalizeModel({})))).toEqual([]);
    expect(whenToSellRead(null)).toEqual([]);
  });
});
