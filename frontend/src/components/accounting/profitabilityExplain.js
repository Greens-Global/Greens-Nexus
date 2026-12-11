// How the Profitability Sheet's Change $ and Change % are worked out (Neil,
// 12/10/2026: "It's critical we can drill down everything and see how these
// numbers are calculated"). Explanations for ExplainPanel.jsx, built from the
// sheet's own figures (routers/accounting_profitability.py) - nothing is
// worked out a second way:
//   Change $   this period's figure less the prior year's (the figure
//              picked under Compare On).
//   Change %   Change $ over the prior year's figure (its size).
// Each side opens how its figure is made - Revenue, Operating Expenses,
// Interest, Depreciation & Amortization - and each of those its accounts,
// each account its ledger lines. Debt Service is not posted: it is the loan
// payments set up under Loans & Financing, so it opens nothing.

import { formatDate } from '../../lib/datetime';
import { COMPARE_ON, GROUP_LABEL, pctText, PROFIT_COLUMNS, TOTAL_CODE, totalRow } from './profitabilityModel';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// A cost lowers NOI / Net Income.
const SIGN = { revenue: 1, opex: -1, interest: -1, da: -1 };

/** ctx = { rows, totals, from, to, priorFrom, priorTo, book, entityLabel } (the sheet, as on screen). */
const spanOf = (ctx, period) => (period === 'prior' ? [ctx.priorFrom, ctx.priorTo] : [ctx.from, ctx.to]);
const bookWord = (ctx) => (ctx.book === 'cash' ? 'Cash' : 'Accrual');
const captionOf = (row, ctx, period) => {
  const [f, t] = spanOf(ctx, period);
  return `${row.name}, ${formatDate(f)} - ${formatDate(t)}, ${bookWord(ctx)}`;
};
const nameOf = (row, ctx) => (row.code === TOTAL_CODE ? ctx.entityLabel || 'Total' : row.name);

/** The figures and accounts of one row for one period (the Total row merges the entities' accounts). */
function sideOf(row, ctx, period) {
  if (row.code === TOTAL_CODE) {
    const t = totalRow(ctx.rows, ctx.totals, period, nameOf(row, ctx));
    return { fig: t.current || {}, accounts: t.current?.accounts || null, entities: t.entities };
  }
  const fig = row[period] || {};
  return { fig, accounts: fig.accounts || null, entities: null };
}

/** The ledger lines behind one account of one row for one period. */
export function accountLines(row, ctx, period, a) {
  const [from, to] = spanOf(ctx, period);
  const side = sideOf(row, ctx, period);
  const where = side.entities ? { locations: side.entities.join(',') } : { location: row.code };
  const reportWhere = side.entities ? { entities: side.entities } : { entity: row.code };
  return {
    kind: 'lines',
    title: `${a.account} ${a.title}`,
    caption: captionOf({ name: nameOf(row, ctx) }, ctx, period),
    queries: [{ account: a.account, ...where, from, to, book: ctx.book }],
    report: { account: a.account, accountName: a.title, from, to, ...reportWhere, book: ctx.book },
  };
}

/** One group (Revenue, Operating Expenses...) of one row and period: its accounts. */
export function groupExplain(row, ctx, period, group) {
  const side = sideOf(row, ctx, period);
  const list = side.accounts?.[group] || [];
  return {
    title: `${GROUP_LABEL[group]} - ${nameOf(row, ctx)}`,
    caption: captionOf({ name: nameOf(row, ctx) }, ctx, period),
    lead: 'Posted: each account as the income statement reads it. An account opens its ledger lines.',
    sections: [{
      key: group,
      rows: list.map((a) => ({ key: a.account, label: `${a.account} ${a.title}`, amount: r2(a.amount), open: Math.abs(Number(a.amount) || 0) >= 0.005 ? accountLines(row, ctx, period, a) : undefined })),
      total: { label: GROUP_LABEL[group], amount: r2(side.fig[group]) },
    }],
  };
}

const groupRow = (row, ctx, period, g, side, less) => ({
  key: g,
  label: `${less ? 'Less ' : ''}${GROUP_LABEL[g]}`,
  amount: r2((side.fig[g] || 0) * (less ? -1 : 1)),
  open: side.accounts ? { kind: 'explain', build: () => groupExplain(row, ctx, period, g) } : undefined,
});

/** How one side's figure (Revenue, NOI, Net Income or Cash Flow After Debt Service) is made. */
export function sideExplain(row, ctx, period, key) {
  const side = sideOf(row, ctx, period);
  const col = PROFIT_COLUMNS.find((c) => c.key === key);
  const when = period === 'prior' ? 'Prior year' : 'This period';
  const base = { title: `${when} ${col.label} - ${nameOf(row, ctx)}`, caption: captionOf({ name: nameOf(row, ctx) }, ctx, period) };
  if (key === 'cashFlowAfterDebt') {
    return {
      ...base,
      lead: 'NOI less Debt Service. Debt Service is not posted: it is the monthly payment of each loan set up under Loans & Financing, times the months in the period.',
      sections: [{
        key: 'c',
        rows: [
          { key: 'noi', label: 'NOI', amount: r2(side.fig.noi), open: { kind: 'explain', build: () => sideExplain(row, ctx, period, 'noi') } },
          { key: 'ds', label: 'Less Debt Service', sub: 'Loans & Financing, not posted', amount: -r2(side.fig.debtService) },
        ],
        total: { label: col.label, amount: r2(side.fig.cashFlowAfterDebt) },
      }],
    };
  }
  const groups = col.groups || [];
  const net = groups.length > 1;
  return {
    ...base,
    lead: key === 'revenue'
      ? 'Posted: the income accounts for the period.'
      : key === 'noi'
        ? 'Revenue less Operating Expenses. Interest and Depreciation & Amortization come off below NOI.'
        : 'Revenue less Operating Expenses, Interest Expense and Depreciation & Amortization.',
    sections: [{
      key: 's',
      rows: groups.map((g) => groupRow(row, ctx, period, g, side, net && SIGN[g] < 0)),
      total: { label: col.label, amount: r2(side.fig[key]) },
    }],
  };
}

/** Change $: this period less the prior year (the same period a year earlier), for the Compare On figure. */
export function changeExplain(row, ctx, key) {
  const cmp = COMPARE_ON.find((c) => c.key === key) || COMPARE_ON[0];
  const cur = sideOf(row, ctx, 'current').fig[key];
  const prior = sideOf(row, ctx, 'prior').fig[key];
  const ch = (row.code === TOTAL_CODE ? ctx.totals?.change : row.change)?.[key] || {};
  return {
    title: `Change in ${cmp.label} - ${nameOf(row, ctx)}`,
    caption: `${formatDate(ctx.from)} - ${formatDate(ctx.to)} compared with ${formatDate(ctx.priorFrom)} - ${formatDate(ctx.priorTo)}, ${bookWord(ctx)}`,
    lead: `Worked out: this period's ${cmp.label} less the prior year's. Each side opens how it is made.`,
    sections: [{
      key: 'c',
      rows: [
        { key: 'cur', label: `This period ${cmp.label}`, sub: `${formatDate(ctx.from)} - ${formatDate(ctx.to)}`, amount: r2(cur), open: { kind: 'explain', build: () => sideExplain(row, ctx, 'current', cmp.key) } },
        { key: 'prior', label: `Less prior year ${cmp.label}`, sub: `${formatDate(ctx.priorFrom)} - ${formatDate(ctx.priorTo)}`, amount: -r2(prior), open: { kind: 'explain', build: () => sideExplain(row, ctx, 'prior', cmp.key) } },
      ],
      total: { label: 'Change $', amount: r2(ch.amount) },
    }],
  };
}

/** Change %: Change $ over the prior year's figure (its size). */
export function changePctExplain(row, ctx, key) {
  const cmp = COMPARE_ON.find((c) => c.key === key) || COMPARE_ON[0];
  const prior = sideOf(row, ctx, 'prior').fig[key];
  const ch = (row.code === TOTAL_CODE ? ctx.totals?.change : row.change)?.[key] || {};
  return {
    title: `Change % in ${cmp.label} - ${nameOf(row, ctx)}`,
    caption: `${formatDate(ctx.from)} - ${formatDate(ctx.to)} compared with ${formatDate(ctx.priorFrom)} - ${formatDate(ctx.priorTo)}`,
    lead: `Worked out: Change $ divided by the prior year's ${cmp.label} (its size), times 100. Blank when the prior year is zero.`,
    sections: [{
      key: 'p',
      rows: [
        { key: 'ch', label: 'Change $', amount: r2(ch.amount), open: { kind: 'explain', build: () => changeExplain(row, ctx, key) } },
        { key: 'prior', label: `Divided by prior year ${cmp.label}`, amount: Math.abs(r2(prior)), open: { kind: 'explain', build: () => sideExplain(row, ctx, 'prior', cmp.key) } },
      ],
    }],
    result: { label: 'Change %', text: pctText(ch.pct) || '-' },
  };
}
