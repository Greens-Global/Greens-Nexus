// The "-0%" on the Accounting Dashboard (12/10/2026): a -0.24% refund share
// read "-0%". These are the formatters that wrote a minus (or a plus) on a
// figure that rounds to zero - each now follows the digits it shows.
import { describe, expect, it } from 'vitest';
import { money as dashMoney, pct as dashPct, pctTxt } from '../accounting/dashboard/model/money';
import { pctText as budgetPct } from '../components/accounting/budgetModel';
import { money as reportMoney, share } from '../components/accounting/reportModel';
import { fmtValue } from '../operations/opsBudgetFormat';
import { money as opsMoney, pct as opsPct } from '../operations/model';
import { formatPercent } from '../investor/lib/format';
import { money as uwMoney, pct as uwPct } from '../underwriting/lib';
import { formatNumberAs } from '../tasks/formula';

describe('no minus on a figure that rounds to zero', () => {
  it('Accounting Dashboard', () => {
    expect(pctTxt(-3200 / 1307600, 0)).toBe('0%');
    expect(pctTxt(-0.03, 0)).toBe('-3%');
    expect(dashPct(-0.0001)).toBe('0.0%');
    expect(dashMoney(-0.3)).toBe('$0');
  });

  it('Accounting reports and budgets', () => {
    expect(reportMoney(-1e-11)).toBe('0.00');
    expect(reportMoney(-12.5)).toBe('(12.50)');
    expect(share(-0.0001)).toBe('0.0%');
    expect(share(-0.02)).toBe('(2.0%)');
    expect(budgetPct(-0.04)).toBe('0.0%');
    expect(budgetPct(-4)).toBe('(4.0%)');
  });

  it('Operations, Investor Relations, Underwriting and Tasks', () => {
    expect(fmtValue('pct', -0.0001)).toBe('0.0%');
    expect(fmtValue('money', -0.3)).toBe('$0');
    expect(fmtValue('count', -0.3)).toBe('0');
    expect(opsMoney(-30)).toBe('$0');
    expect(opsPct(-1, 10000)).toBe('0.0%');
    expect(formatPercent(-0.01)).toBe('0.0%');
    expect(uwMoney(-0.3)).toBe('$0');
    expect(uwPct(-0.0001)).toBe('0.0%');
    expect(formatNumberAs(-0.001, { format: 'percent', decimals: 0 })).toBe('0%');
  });
});
