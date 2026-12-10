// How each Budget vs Actual figure is worked out (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"). Explanations for ExplainPanel.jsx, from budgetModel.js's own
// figures - nothing is worked out a second way:
//   Actual      POSTED - opens its ledger lines (the year start through the
//               month picked, this entity, accrual book).
//   Budget      ENTERED - the months typed (or copied) on the Budget grid,
//               January through the month picked; not a ledger figure, so it
//               has no lines.
//   Variance $  Actual less Budget.   Variance %  Variance $ over the budget.
// Every explanation adds up to the figure it stands behind.

import { MONTHS, pctText } from './budgetModel';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Where the lines are read and what the screen is showing: { year, through, location, entityName }. */
const spanOf = ({ year, through }) => ({ from: `${year}-01-01`, to: `${year}-${String(through).padStart(2, '0')}-${String(new Date(year, through, 0).getDate()).padStart(2, '0')}` });
const caption = (ctx) => `${ctx.entityName} · Jan - ${MONTHS[ctx.through - 1]} ${ctx.year}`;

/** The ledger lines behind an Actual (one account, or several for a total). */
export function actualLines(accounts, title, ctx, accountNo = '') {
  const span = spanOf(ctx);
  return {
    kind: 'lines',
    title,
    caption: caption(ctx),
    queries: accounts.map((account) => ({ account, from: span.from, to: span.to, book: 'accrual', location: ctx.location })),
    report: accountNo ? { account: accountNo, accountName: title, from: span.from, to: span.to, book: 'accrual', entity: ctx.location } : null,
  };
}

/** An account's Budget: the months entered, January through the month picked. */
export function budgetExplain(row, budgetRow, ctx) {
  const months = (budgetRow?.months || []).slice(0, ctx.through);
  return {
    title: `${row.accountNo} ${row.title} - Budget`,
    caption: caption(ctx),
    lead: 'Entered, not posted: the months typed or copied on the Budget grid for this account, January through the month picked. A budget has no ledger lines.',
    sections: [{
      key: 'm',
      rows: months.map((v, i) => ({ key: MONTHS[i], label: `${MONTHS[i]} ${ctx.year}`, amount: r2(v) })),
      total: { label: 'Budget', amount: r2(row.budget) },
    }],
  };
}

/** An account's Variance $: Actual less Budget. */
export function varianceExplain(row, budgetRow, ctx) {
  return {
    title: `${row.accountNo} ${row.title} - Variance`,
    caption: caption(ctx),
    lead: 'Actual (posted, as the income statement reads it: revenue as credits less debits, costs as debits less credits) less Budget (entered).',
    sections: [{
      key: 'v',
      rows: [
        { key: 'a', label: 'Actual', sub: 'Posted', amount: r2(row.actual), open: row.actual ? actualLines([row.accountNo], `${row.accountNo} ${row.title}`, ctx, row.accountNo) : undefined },
        { key: 'b', label: 'Less Budget', sub: 'Entered', amount: -r2(row.budget), open: { kind: 'explain', build: () => budgetExplain(row, budgetRow, ctx) } },
      ],
      total: { label: 'Variance $', amount: r2(row.variance) },
    }],
  };
}

/** Variance %: Variance $ over the budget (its size, so a cost budget reads the same way). */
export function pctExplain(row, budgetRow, ctx) {
  return {
    title: `${row.accountNo || ''} ${row.title} - Variance %`.trim(),
    caption: caption(ctx),
    lead: 'Worked out: Variance $ divided by the budget (its size), times 100. Blank when nothing is budgeted.',
    sections: [{
      key: 'p',
      rows: [
        { key: 'v', label: 'Variance $', amount: r2(row.variance), open: budgetRow === undefined ? undefined : { kind: 'explain', build: () => varianceExplain(row, budgetRow, ctx) } },
        { key: 'b', label: 'Divided by the budget', amount: Math.abs(r2(row.budget)) },
      ],
    }],
    result: { label: 'Variance %', text: pctText(row.pct) || '-' },
  };
}

/** The totals line: Budget or Variance, account by account. */
export function bvaTotalExplain(bva, budgetRows, which, ctx) {
  const find = (code) => budgetRows.find((x) => x.accountNo === code);
  const field = which === 'budget' ? 'budget' : 'variance';
  const rows = bva.rows.filter((r) => Math.abs(r[field]) > 0.005).map((r) => ({
    key: r.accountNo, label: `${r.accountNo} ${r.title}`, amount: r[field],
    open: { kind: 'explain', build: () => (which === 'budget' ? budgetExplain(r, find(r.accountNo), ctx) : varianceExplain(r, find(r.accountNo), ctx)) },
  }));
  return {
    title: `${which === 'budget' ? 'Budget' : 'Variance $'} - Total`,
    caption: caption(ctx),
    lead: which === 'budget' ? 'Entered: every account\'s budget, January through the month picked.' : 'Actual less Budget, account by account.',
    sections: [{ key: 'rows', rows, total: { label: which === 'budget' ? 'Budget' : 'Variance $', amount: bva.totals[field] } }],
  };
}
