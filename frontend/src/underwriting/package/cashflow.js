// The annual cash flow as rows - one list read by the Returns tab, the
// package preview, the PDF and the Excel file, so the four never disagree.
import { count, money, mult, pct } from '../lib';

/** A cell as words. `kind`: money | pct0 | pct | x | num. */
export function cellText(kind, v) {
  if (v === null || v === undefined) return '';
  if (kind === 'pct0') return pct(v, 0);
  if (kind === 'pct') return pct(v);
  if (kind === 'x') return mult(v);
  if (kind === 'num') return count(v);
  return Math.abs(v) < 0.5 ? '-' : money(v);
}

/**
 * { cols: [{ y, forward, label }], rows: [{ label, indent, total, quiet, neg, kind, cells } | { gap: true }] }
 * The first column is the day of closing (the equity that goes in then), the
 * last is the year after the sale (what the buyer is paying for); figures
 * that only exist while we own it are blank there. The sale is in the last
 * year we own it.
 */
export function cashFlowRows(result) {
  const fwd = result.years.find((y) => y.forward);
  const owned = fwd ? [...result.holdYears, fwd] : result.holdYears;
  const years = [{ closing: true, y: 0 }, ...owned];
  const cols = years.map((y) => ({ y: y.y, forward: !!y.forward, closing: !!y.closing, label: y.closing ? 'Closing' : y.forward ? "Buyer's Year" : `Year ${y.y}` }));
  const any = (get) => owned.some((y) => get(y));
  // `close` is what the line is on the day of closing (most lines have nothing then).
  const line = (label, get, o = {}) => ({
    label, indent: !!o.indent, total: !!o.total, quiet: !!o.quiet, neg: !!o.neg, kind: o.kind || 'money',
    cells: years.map((y) => (y.closing ? (o.close ?? null) : o.hold && y.forward ? null : get(y))),
  });
  const M = result.months;
  const comps = result.lines.components;
  const rows = [
    line('Potential Rent', (y) => y.gpr),
    line('Empty Units and Vacancy', (y) => -y.vacancy, { quiet: true }),
    any((y) => y.ltl) && line('In-Place Rents Against Street', (y) => -y.ltl, { quiet: true }),
    any((y) => y.concessions) && line('Concessions', (y) => -y.concessions, { quiet: true }),
    any((y) => y.badDebt) && line('Bad Debt', (y) => -y.badDebt, { quiet: true }),
    line('Rent Collected', (y) => y.netRent, { total: true }),
    ...(comps.length > 1 ? comps.map((c) => line(c.name, (y) => y.comp[c.id] || 0, { quiet: true, indent: true })) : []),
    any((y) => y.recoveries) && line('Recoveries From Tenants', (y) => y.recoveries, { quiet: true }),
    ...result.lines.income.map((l) => line(l.label || 'Other Income', (y) => y.income[l.id] || 0, { quiet: true })),
    line('Income', (y) => y.egi, { total: true }),
    { gap: true },
    ...result.lines.expense.filter((l) => !l.belowNoi).map((l) => line(l.label || 'Expense', (y) => -(y.expense[l.id] || 0), { quiet: true })),
    line('Operating Expenses', (y) => -y.opex, { total: true }),
    line('Net Operating Income', (y) => y.noi, { total: true }),
    { gap: true },
    any((y) => y.reserves) && line('Reserves', (y) => -y.reserves, { quiet: true }),
    any((y) => y.amFee) && line('Asset Management Fee', (y) => -y.amFee, { quiet: true, hold: true }),
    any((y) => y.debtService) && line('Debt Service', (y) => -y.debtService, { quiet: true, hold: true }),
    line('Cash Flow After Debt', (y) => y.cfOps, { total: true, hold: true, neg: true }),
    { gap: true },
    (any((y) => y.cons) || M.cons[0] > 0) && line('Construction', (y) => -y.cons, { quiet: true, hold: true, close: -M.cons[0] }),
    (any((y) => y.capex) || M.capex[0] > 0) && line('Scheduled Capital', (y) => -y.capex, { quiet: true, hold: true, close: -M.capex[0] }),
    line('Cash to and From Equity', (y) => y.lev, { total: true, hold: true, neg: true, close: M.lev[0] }),
    { gap: true },
    line('Occupancy', (y) => y.occPct, { quiet: true, kind: 'pct0' }),
    any((y) => y.dscr !== null) && line('DSCR', (y) => y.dscr, { quiet: true, hold: true, kind: 'x' }),
    any((y) => y.coc !== null) && line('Cash on Cash', (y) => y.coc, { quiet: true, hold: true, kind: 'pct' }),
    any((y) => y.debtBal) && line('Loan Balance, Year End', (y) => y.debtBal, { quiet: true, hold: true }),
  ].filter(Boolean);
  return { cols, rows };
}
