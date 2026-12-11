import { describe, it, expect, vi } from 'vitest';
import { mortgagePlan, planImpact } from './loanMath';

// Loan Planning's DSCR Check (12/10/2026, Neil: "see how these numbers are
// calculated"): every figure opens how it is worked out, and each explanation
// adds up to the figure on screen.

vi.mock('./drill', () => ({ requestStatement: vi.fn(), requestReportDrill: vi.fn() }));
const { requestStatement } = await import('./drill');
const { dscrExplain } = await import('./LoanPlanning');

const plan = mortgagePlan({ amount: 1000000, ratePct: 6.5, amortYears: 25, termYears: 10, frequency: 'monthly' });
const impact = planImpact({ plan, noi: 260000, existingDebtService: 48000, dscrTarget: 1.25, ratePct: plan.rate, amortYears: 25, frequency: 'monthly' });
const ev = { plan, impact, debt: { debtService: 48000, loans: 2 }, noiTyped: false };
const args = { ev, noiInfo: { basis: 't12', base: 250000, addback: 10000, note: 'One-time roof repair' }, code: '67000', entityName: 'Greens Austin, LLC', to: '2026-10-31' };
const rowsSum = (s) => s.rows.reduce((t, r) => t + (r.amount || 0), 0);

describe('dscrExplain', () => {
  it('NOI is the base plus the addback, and the base opens its Income Statement', () => {
    const ex = dscrExplain('noi', args);
    expect(rowsSum(ex.sections[0])).toBe(260000);
    ex.sections[0].rows[0].open.run();
    expect(requestStatement).toHaveBeenCalledWith({ entities: ['67000'], from: '2025-11-01', to: '2026-10-31' });
  });

  it('total debt service, cushion and the max loan room add up', () => {
    expect(rowsSum(dscrExplain('total', args).sections[0])).toBeCloseTo(impact.totalDebtService, 2);
    const cushion = dscrExplain('cushion', args);
    expect(rowsSum(cushion.sections[0])).toBeCloseTo(impact.cushion, 2);
    const max = dscrExplain('max', args);
    expect(rowsSum(max.sections[0])).toBeCloseTo(max.sections[0].total.amount, 2);
    expect(max.result.amount).toBe(impact.maxLoan);
    expect(dscrExplain('dscr', args).result.text).toBe(`${impact.dscrAfter.toFixed(2)}x`);
  });

  it('a typed NOI says so and opens nothing on the books', () => {
    const ex = dscrExplain('noi', { ...args, ev: { ...ev, noiTyped: true } });
    expect(ex.sections[0].rows).toHaveLength(1);
    expect(ex.sections[0].rows[0].open).toBeUndefined();
  });
});
