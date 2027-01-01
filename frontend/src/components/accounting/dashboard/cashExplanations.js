import { CASH_CATS } from '../../../accounting/dashboard/model/cash-plan';
import { signedBudget,
  balancesAt, cashAt, incomeStatement, isCapitalAsset, isConstruction, isDepreciation, isDistribution,
  isInsurance, isInterest, isPayroll, isPl, isRevenue, isTax, isWorkingCapitalAsset, plGroup,
} from '../../../accounting/dashboard/model/ledger';
import { holdingClass } from '../../../accounting/dashboard/model/capital';
import { fmtMDY, mEnd, mShort, mStart, monthLong, parts, seasonal, shiftKey } from '../../../accounting/dashboard/model/months';

// How every figure on Dashboard > Cash is worked out (Neil, 12/10/2026: "none
// of these numbers are clickable ... It's critical we can drill down everything
// and see how these numbers are calculated"). Pure, so the tests hold each
// explanation to the figure it explains.
//
// An explanation is what the side panel draws (CashExplain.jsx):
//   { key, title, caption, lead, sections: [{ title, rows, total }], result, notes }
// a row: { key, label, sub, amount, open, muted } - `open` is what a click on
// its amount does:
//   { kind: 'lines', title, gls, from, to, entities, figure }  the ledger lines
//       (`figure` in the ledger's sign, debit less credit, so the panel can say
//       whether the lines add up to it)
//   { kind: 'explain', build }  another explanation, built when opened
//   { kind: 'go', sub, label }  the screen the figure is kept on (Financing >
//       Loans, Investments, Trackers > Budgets)
//   { kind: 'run', run, label }  open another screen with the figure picked
//       (`run` is called after the panel closes - an Income Statement on Reports)
// Amounts carry the Cash Plan's own signs: money in positive, money out
// negative.
//
// The category tests below are the Cash Plan's (cash-plan.js `categorize`,
// compiled from the accounting app, where its line tests are not exported):
// cashExplanations.test.js holds them to `categorize` on a ledger, so they cannot
// drift apart unnoticed.

const isCost = (a) => !isRevenue(a);
/** Which income statement lines make each ledger-based Cash Plan category. */
export const CATEGORY_LINES = {
  rent: (l) => isRevenue(l.account) && !isConstruction(l.account),
  con: (l) => isRevenue(l.account) && isConstruction(l.account),
  pay: (l) => isCost(l.account) && isPayroll(l.account),
  vend: (l) => isCost(l.account) && l.group !== 'Other' && !isPayroll(l.account) && !isTax(l.account) && !isInsurance(l.account) && !isDepreciation(l.account) && !isInterest(l.account),
  // Payroll taxes are payroll: a line stands in one category.
  tax: (l) => isCost(l.account) && !isPayroll(l.account) && (isTax(l.account) || isInsurance(l.account)),
};
/** The fixed monthly obligations' ledger lines (cash-plan.js `fixedMonthly`). */
export const FIXED_LINES = (l) => isCost(l.account) && (isPayroll(l.account) || isTax(l.account) || isInsurance(l.account) || isInterest(l.account));
/** The principal share of debt service `fixedMonthly` counts. */
export const PRINCIPAL_SHARE = 0.35;

const capitalAccount = (a) => a.section === 'asset' && !a.cash && isCapitalAsset(a) && !isWorkingCapitalAsset(a);
const distributionAccount = (a) => a.section === 'equity' && isDistribution(a);
const CAT = Object.fromEntries(CASH_CATS.map((c) => [c.id, c]));
const SMALL = new Set(['and', 'of', 'to', 'in', 'vs.', 'the', 'a', 'for', 'or']);
/** "Rent and operating receipts" -> "Rent and Operating Receipts" (panel titles are Title Case). */
export const titleCase = (s) => String(s || '').split(' ').map((w, i) => (i && SMALL.has(w.toLowerCase()) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
const round = (v) => Math.round(v);
const sumOf = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const byGl = (x, y) => String(x.gl || '').localeCompare(String(y.gl || ''), 'en-US', { numeric: true });
const acctLabel = (a) => `${a.gl ? `${a.gl} ` : ''}${a.name || ''}`.trim();
const explain = (build) => ({ kind: 'explain', build });
const monthLines = (ctx, k, a, figure) => ({ kind: 'lines', title: `${acctLabel(a)} - ${mShort(k)}`, gls: [a.gl], from: mStart(k), to: mEnd(k), entities: ctx.scopeEntities, figure });
const balanceLines = (ctx, k, a, figure, entities = ctx.scopeEntities) => ({ kind: 'lines', title: acctLabel(a), gls: [a.gl], from: '', to: mEnd(k), entities, figure });

// ---------------------------------------------------------------- cash itself

/** Month-end cash: every cash account in scope, read from the ledger (the Cash Plan's Opening / Ending Cash). */
export function cashAtExplain(ctx, k) {
  const { L } = ctx;
  const bal = balancesAt(L, k);
  const rows = [...L.accounts.values()].filter((a) => a.cash && Math.abs(bal.get(a.id) ?? 0) >= 0.005)
    .sort(byGl)
    .map((a) => ({ key: a.id, label: acctLabel(a), amount: bal.get(a.id), open: balanceLines(ctx, k, a, bal.get(a.id)) }));
  return {
    key: `cash-at:${k}`,
    title: `Cash at ${fmtMDY(mEnd(k))}`,
    lead: 'The balance of every cash account in this scope at the month end, from the ledger - controllable and partner entities alike, as the Cash Plan counts it.',
    sections: [{ rows, total: { label: 'Cash', amount: round(cashAt(L, k)) } }],
    notes: rows.length ? [] : ['No cash account carries a balance in this scope at that date.'],
  };
}

/** Cash on hand (the tile, the Kpi, the entity rows): the cash-entities read, each entity's bank accounts under it. */
/** `onlyCode`: one entity; `set`: 'ctl' or 'nc' for that side alone (the entity widget's two totals). */
export function cashOnHandExplain(ctx, onlyCode = null, set = null) {
  const { cashSplit, reconAccounts = [], ix, period, L } = ctx;
  const all = [...(cashSplit.ctlEntities || []), ...(cashSplit.ncEntities || [])];
  const entities = onlyCode ? all.filter((e) => e.code === onlyCode) : set === 'ctl' ? cashSplit.ctlEntities : set === 'nc' ? cashSplit.ncEntities : cashSplit.onHandEntities;
  const rootOf = (code) => (ix?.rootOf ? ix.rootOf(code) : code);
  const bankGls = new Set(reconAccounts.map((r) => String(r.gl_code || '')));
  // Cash accounts that are not bank records at all (petty cash, undeposited funds):
  // what is left of an entity's figure is looked for in them.
  const otherCash = L ? [...L.accounts.values()].filter((a) => a.cash && !bankGls.has(String(a.gl || ''))).sort(byGl) : [];
  const sections = [...entities].sort((x, y) => y.balance - x.balance).map((e) => {
    const accts = reconAccounts.filter((r) => r.kind !== 'card' && rootOf(r.entity) === e.code && Math.abs(r.balance) >= 0.005)
      .sort((x, y) => y.balance - x.balance);
    const rows = accts.map((r) => ({
      key: `${r.account_id}@${r.entity}`,
      label: `${r.gl_code ? `${r.gl_code} ` : ''}${r.name || ''}`.trim(),
      sub: r.entity && r.entity !== e.code ? (r.entity_name || r.entity) : '',
      amount: r.balance,
      open: { kind: 'lines', title: `${r.gl_code} ${r.name} - ${r.entity_name || r.entity}`, gls: [r.gl_code], from: '', to: mEnd(period), entities: [r.entity], figure: r.balance },
    }));
    const left = Math.round((e.balance - sumOf(rows)) * 100) / 100;
    if (Math.abs(left) >= 1) {
      rows.push({
        key: 'other', muted: true, label: rows.length ? 'Other cash accounts' : 'Cash accounts',
        sub: otherCash.length ? 'Cash accounts with no bank record' : 'Not on the bank account list',
        amount: left,
        open: otherCash.length ? { kind: 'lines', title: `Other cash accounts - ${e.name || e.code}`, gls: otherCash.map((a) => a.gl), from: '', to: mEnd(period), entities: [e.code], figure: left } : null,
      });
    }
    return { key: e.code, title: e.name || ix?.byCode?.get(e.code)?.name || e.code || 'No entity', rows, total: { label: 'Entity cash', amount: e.balance } };
  });
  const nc = !onlyCode && !set && !cashSplit.ncOnly && cashSplit.nc ? [`${cashSplit.ncEntities.length} partner ${cashSplit.ncEntities.length === 1 ? 'entity holds' : 'entities hold'} ${ctx.m ? ctx.m(cashSplit.nc) : cashSplit.nc} more, left out: non-controllable cash is not available for general use.`] : [];
  const one = onlyCode && entities[0];
  return {
    key: `on-hand:${onlyCode || ''}`,
    title: one ? `Cash - ${one.name || one.code}` : set === 'ctl' ? 'Controllable Cash' : set === 'nc' ? 'Non-Controllable Cash' : 'Cash on Hand',
    caption: `At ${fmtMDY(mEnd(period))}`,
    lead: one ? 'This entity\'s cash at the month end, by bank account.'
      : set === 'nc' ? 'Cash in the partner entities at the month end, by entity and bank account - not available for general use.'
      : cashSplit.ncOnly ? 'The partner entities\' own cash at the month end, by entity and bank account - in this scope there is no controllable cash.'
        : 'The controllable entities\' cash at the month end, by entity and bank account. Each balance opens its ledger lines.',
    sections,
    result: one ? null : { label: set === 'ctl' ? 'Controllable cash' : set === 'nc' ? 'Non-controllable cash' : 'Cash on hand', amount: set === 'ctl' ? cashSplit.ctl : set === 'nc' ? cashSplit.nc : cashSplit.onHand },
    notes: [...nc, 'A line marked "Other cash accounts" is the part of an entity\'s cash that is not in one of its bank accounts.'],
  };
}

// ---------------------------------------------------------- investments, debt

/** `cls`: Stocks or Bonds alone (holdingClass), as the Investments widget groups them. */
export function investmentsExplain(ctx, cls = null) {
  const { L, period } = ctx;
  const holdings = (ctx.holdings || []).filter((h) => !cls || holdingClass(h.asset_class) === cls);
  const mv = cls ? holdings.reduce((t, h) => t + h.market_value, 0) : ctx.mv;
  const rows = [...holdings].sort((x, y) => y.market_value - x.market_value).map((h, i) => ({
    key: `${h.account_label}|${h.symbol}|${i}`,
    label: [h.account_label, h.symbol].filter(Boolean).join(' - ') || 'Holding',
    sub: [h.asset_class, h.quantity ? `${h.quantity.toLocaleString('en-US')} units` : ''].filter(Boolean).join(' - '),
    amount: h.market_value,
    open: { kind: 'go', sub: 'investments', label: 'Financing > Investments' },
  }));
  const bal = L ? balancesAt(L, period) : new Map();
  const glIds = [...new Set(holdings.map((h) => h.gl_account_id).filter(Boolean))];
  const ledgerRows = glIds.map((id) => L?.accounts.get(id)).filter(Boolean).sort(byGl)
    .map((a) => ({ key: a.id, label: acctLabel(a), amount: bal.get(a.id) ?? 0, open: balanceLines(ctx, period, a, bal.get(a.id) ?? 0) }));
  return {
    key: `investments:${cls || ''}`,
    title: cls ? `Investments - ${cls}` : 'Investments',
    caption: `At ${fmtMDY(mEnd(period))}`,
    lead: cls === 'Bonds' ? 'The market value of every bond, Treasury fund and money market holding in this scope, as kept under Financing > Investments.'
      : cls ? 'The market value of every stock holding in this scope, as kept under Financing > Investments.'
        : 'The market value of every brokerage and money market holding in this scope, as kept under Financing > Investments.',
    sections: [
      { title: 'Holdings', rows, total: { label: 'Market value', amount: mv } },
      ...(ledgerRows.length ? [{ title: 'Book Value in the Ledger', rows: ledgerRows }] : []),
    ],
    notes: ['Market values come from the brokerage. The ledger carries book value until the month-end adjustment, so the two differ until then.'],
  };
}

/** Unrealized gain: each holding's market value less what it cost. */
export function unrealizedExplain(ctx, cls = null) {
  const holdings = (ctx.holdings || []).filter((h) => !cls || holdingClass(h.asset_class) === cls);
  const rows = holdings.map((h, i) => ({
    key: `${h.account_label}|${h.symbol}|${i}`,
    label: [h.account_label, h.symbol].filter(Boolean).join(' - ') || 'Holding',
    sub: `${ctx.m ? ctx.m(h.market_value, { report: true }) : h.market_value} market value less ${ctx.m ? ctx.m(h.cost, { report: true }) : h.cost} cost`,
    amount: h.market_value - h.cost,
    open: { kind: 'go', sub: 'investments', label: 'Financing > Investments' },
  })).sort((x, y) => y.amount - x.amount);
  return {
    key: `unrealized:${cls || ''}`, title: cls ? `Unrealized Gain - ${cls}` : 'Unrealized Gain',
    lead: 'What each holding is worth today less what was paid for it. Nothing is realized until it is sold.',
    sections: [{ rows, total: { label: 'Unrealized gain', amount: sumOf(rows) } }], notes: [],
  };
}

/** Cash on hand plus investments (the Investments widget's last figure, and runway's liquid). */
export function liquidExplain(ctx) {
  const cash = ctx.cashSplit.onHand;
  return {
    key: 'liquid', title: ctx.cashSplit.ncOnly ? 'Non-Controllable Cash and Investments' : 'Controllable Cash and Investments',
    caption: `At ${fmtMDY(mEnd(ctx.period))}`,
    lead: 'Cash on hand plus the market value of the investments.',
    sections: [{ rows: [
      { key: 'cash', label: 'Cash on hand', amount: cash, open: explain(() => cashOnHandExplain(ctx)) },
      { key: 'inv', label: 'Investments', amount: ctx.mv, open: explain(() => investmentsExplain(ctx)) },
    ] }],
    result: { label: 'Liquid', amount: cash + ctx.mv }, notes: [],
  };
}

export function debtExplain(ctx) {
  const { loans = [], ix, period } = ctx;
  const rows = [...loans].sort((x, y) => y.balance - x.balance).map((l) => ({
    key: String(l.id),
    label: l.lender || 'Loan',
    sub: [ix?.byCode?.get(l.entity_code)?.name || l.entity_code, l.gl_account ? `GL ${l.gl_account}` : ''].filter(Boolean).join(' - '),
    amount: l.balance,
    // A loan's balance is the one kept on it; its GL account carries the ledger's side.
    open: l.gl_account
      ? { kind: 'lines', title: `${l.gl_account} ${l.lender}`, gls: [String(l.gl_account)], from: '', to: mEnd(period), entities: l.entity_code ? [l.entity_code] : ctx.scopeEntities, figure: -l.balance }
      : { kind: 'go', sub: 'loans', label: 'Financing > Loans' },
  }));
  return {
    key: 'debt',
    title: 'Debt',
    caption: `At ${fmtMDY(mEnd(period))}`,
    lead: 'Every loan and credit line in this scope, at the balance kept on it under Financing > Loans. A loan with its GL account set opens that account\'s ledger lines.',
    sections: [{ rows, total: { label: 'Debt', amount: sumOf(rows) } }],
    notes: [],
  };
}

export function netDebtExplain(ctx) {
  const debt = (ctx.loans || []).reduce((t, l) => t + l.balance, 0);
  const cash = ctx.cashSplit.onHand;
  return {
    key: 'net-debt',
    title: 'Net Debt',
    caption: `At ${fmtMDY(mEnd(ctx.period))}`,
    lead: 'Debt less cash on hand and investments.',
    sections: [{ rows: [
      { key: 'debt', label: 'Debt', amount: debt, open: explain(() => debtExplain(ctx)) },
      { key: 'cash', label: 'Less cash on hand', amount: -cash, open: explain(() => cashOnHandExplain(ctx)) },
      { key: 'inv', label: 'Less investments', amount: -ctx.mv, open: explain(() => investmentsExplain(ctx)) },
    ] }],
    result: { label: 'Net debt', amount: debt - cash - ctx.mv },
    notes: [],
  };
}

/** Monthly loan payments (the Cash Plan's debt service, and the share runway counts). */
/** `months: 12, every: true` is the Maturities widget's annual debt service (every loan, as maturitySummary counts it). */
export function debtServiceExplain(ctx, { share = 1, title = 'Debt Service', lead, months = 1, every = false } = {}) {
  const active = (ctx.loans || []).filter((l) => every || l.is_active);
  const rows = active.filter((l) => Math.abs(l.monthly_pi) >= 0.005).sort((x, y) => y.monthly_pi - x.monthly_pi).map((l) => ({
    key: String(l.id),
    label: l.lender || 'Loan',
    sub: months === 1 ? (ctx.ix?.byCode?.get(l.entity_code)?.name || l.entity_code || '') : `${ctx.m ? ctx.m(l.monthly_pi, { report: true }) : l.monthly_pi} a month × ${months}`,
    amount: months === 1 ? -l.monthly_pi * share : l.monthly_pi * months,
    open: { kind: 'go', sub: 'loans', label: 'Financing > Loans' },
  }));
  return {
    key: `debt-service:${share}:${months}`,
    title,
    lead: lead || 'The monthly principal and interest payment kept on each active loan under Financing > Loans - the loan schedule, not the ledger.',
    sections: [{ rows, total: { label: months === 12 ? 'A year of payments' : share === 1 ? 'Monthly payments' : `${Math.round(share * 100)}% of monthly payments`, amount: sumOf(rows) } }],
    notes: rows.length ? [] : ['No active loan has a monthly payment set.'],
  };
}

// ---------------------------------------------------------------- runway

/** Runway: liquid (cash on hand + investments) over the fixed monthly obligations. */
export function runwayExplain(ctx) {
  const n = Math.max(1, ctx.windowMonths || 1);
  const fixedRows = (ctx.windowLines || []).filter(FIXED_LINES).sort(byGl).map((l) => ({
    key: l.id,
    label: acctLabel(l),
    sub: n > 1 ? `${ctx.m ? ctx.m(-l.actual) : -l.actual} over ${n} months, a month` : '',
    amount: -l.actual / n,
    open: { kind: 'lines', title: acctLabel(l), gls: [l.gl], from: mStart(ctx.fromKey), to: mEnd(ctx.period), entities: ctx.scopeEntities, figure: -l.actual },
  }));
  const pi = (ctx.loans || []).filter((l) => l.is_active).reduce((t, l) => t + l.monthly_pi, 0);
  const principal = pi * PRINCIPAL_SHARE;
  const fixed = sumOf(fixedRows) + principal;
  const liquid = ctx.cashSplit.onHand + ctx.mv;
  return {
    key: 'runway',
    title: 'Liquidity Runway',
    caption: n > 1 ? `Fixed costs averaged over ${mShort(ctx.fromKey)} - ${mShort(ctx.period)}` : `Fixed costs for ${monthLong(ctx.period)}`,
    lead: 'How many months cash on hand and investments cover the fixed monthly obligations: payroll, taxes, insurance and interest from the ledger, plus the principal share of the loan payments.',
    sections: [
      { title: 'Liquid', rows: [
        { key: 'cash', label: 'Cash on hand', amount: ctx.cashSplit.onHand, open: explain(() => cashOnHandExplain(ctx)) },
        { key: 'inv', label: 'Investments', amount: ctx.mv, open: explain(() => investmentsExplain(ctx)) },
      ], total: { label: 'Liquid', amount: liquid } },
      { title: 'Fixed Monthly Obligations', rows: [
        ...fixedRows,
        { key: 'principal', label: `Principal share of loan payments (${Math.round(PRINCIPAL_SHARE * 100)}%)`, amount: principal,
          open: explain(() => debtServiceExplain(ctx, { share: PRINCIPAL_SHARE, title: 'Principal Share of Loan Payments', lead: `${Math.round(PRINCIPAL_SHARE * 100)}% of each active loan's monthly payment, counted as its principal (interest is already in the ledger lines above).` })) },
      ], total: { label: 'Fixed a month', amount: fixed } },
    ],
    result: { label: 'Runway', text: fixed > 0 ? `${(liquid / fixed).toFixed(1)} months` : 'No fixed obligations recorded' },
    notes: [fixed > 0 ? `${ctx.m ? ctx.m(liquid) : liquid} ÷ ${ctx.m ? ctx.m(fixed) : fixed} a month = ${(liquid / fixed).toFixed(1)} months.` : ''].filter(Boolean),
  };
}

// --------------------------------------------------------- the Cash Plan, actual

/** One Cash Plan category in an actual month: the lines, accounts or loans it adds up. */
export function categoryExplain(ctx, k, id) {
  const { L } = ctx;
  const c = CAT[id];
  const month = ctx.plan?.hist?.find((h) => h.k === k);
  const figure = month ? month.v[id] : null;
  const base = { key: `cat:${id}:${k}`, title: `${titleCase(c.label)} - ${mShort(k)}`, caption: monthLong(k), notes: [] };
  if (CATEGORY_LINES[id]) {
    const rows = incomeStatement(L, k).filter(CATEGORY_LINES[id]).sort(byGl)
      .map((l) => ({ key: l.id, label: acctLabel(l), amount: l.actual, open: monthLines(ctx, k, l, -l.actual) }));
    return {
      ...base,
      lead: CATEGORY_LEAD[id],
      sections: [{ rows, total: { label: c.label, amount: figure ?? round(sumOf(rows)) } }],
      notes: rows.length ? [] : ['Nothing posted to these accounts this month.'],
    };
  }
  if (id === 'debt') return { ...debtServiceExplain(ctx), ...base, lead: 'The monthly principal and interest payment kept on each active loan under Financing > Loans - the loan schedule, not the ledger, so the same every month.' };
  const pk = shiftKey(k, 1);
  const hasPrior = L.months.includes(pk);
  const now = balancesAt(L, k);
  const prev = hasPrior ? balancesAt(L, pk) : now;
  const test = id === 'capex' ? capitalAccount : distributionAccount;
  const rows = [...L.accounts.values()].filter(test)
    .map((a) => ({ a, change: (now.get(a.id) ?? 0) - (prev.get(a.id) ?? 0) }))
    .filter((x) => Math.abs(x.change) >= 0.005).sort((x, y) => byGl(x.a, y.a))
    .map(({ a, change }) => ({ key: a.id, label: acctLabel(a), sub: `${mShort(pk)} to ${mShort(k)}`, amount: -change, open: monthLines(ctx, k, a, change) }));
  if (id === 'capex') {
    return {
      ...base,
      lead: 'Money put into buildings, improvements, equipment, construction in progress and investments: how much the balance of each of those asset accounts went up this month (a balance that went down - a sale, depreciation booked there - brings money back).',
      sections: [{ rows, total: { label: c.label, amount: figure ?? round(sumOf(rows)) } }],
      notes: hasPrior ? [] : ['The month before is not loaded, so there is no change to count.'],
    };
  }
  const grew = -sumOf(rows);
  return {
    ...base,
    lead: 'What was paid to owners: how much the distribution and draw accounts went up this month.',
    sections: [{ rows, total: { label: c.label, amount: figure ?? round(-Math.max(0, grew)) } }],
    notes: grew < 0 ? ['The distribution accounts went down this month overall, which the Cash Plan counts as no distribution.'] : [],
  };
}

const CATEGORY_LEAD = {
  rent: 'Revenue posted this month on every income account that is not construction - rent, fees, other operating receipts.',
  con: 'Revenue posted this month on the construction, contract and job revenue accounts.',
  pay: 'Payroll, salaries, wages, contractors and commissions posted this month.',
  vend: 'Every other operating cost posted this month - not payroll, taxes, insurance, depreciation or interest, and not the "Other" expense section.',
  tax: 'Taxes and insurance posted this month.',
};

/** The Cash Plan's Opening / Ending Cash, a category, a total, the net or the "Timing and other" line for an actual month. */
export function planCellExplain(ctx, k, row) {
  const month = ctx.plan.hist.find((h) => h.k === k);
  if (!month) return null;
  if (row === 'end') return cashAtExplain(ctx, k);
  if (row === 'beg') return { ...cashAtExplain(ctx, shiftKey(k, 1)), title: `Opening Cash - ${mShort(k)}`, caption: `The month end before, ${fmtMDY(mEnd(shiftKey(k, 1)))}` };
  if (CAT[row]) return categoryExplain(ctx, k, row);
  const catRow = (c) => ({ key: c.id, label: c.label, amount: month.v[c.id], open: explain(() => categoryExplain(ctx, k, c.id)) });
  if (row === 'in' || row === 'out') {
    const rows = CASH_CATS.filter((c) => c.dir === row).map(catRow);
    return { key: `plan:${row}:${k}`, title: `Total Cash ${row === 'in' ? 'In' : 'Out'} - ${mShort(k)}`, caption: monthLong(k), lead: 'The categories above it, added up.', sections: [{ rows, total: { label: `Total cash ${row}`, amount: sumOf(rows) } }], notes: [] };
  }
  const opening = { key: 'beg', label: 'Opening cash', amount: month.beg, open: explain(() => planCellExplain(ctx, k, 'beg')) };
  const ending = { key: 'end', label: 'Ending cash', amount: month.end, open: explain(() => cashAtExplain(ctx, k)) };
  if (row === 'other') {
    return {
      key: `plan:other:${k}`, title: `Timing and Other - ${mShort(k)}`, caption: monthLong(k),
      lead: 'The part of the month\'s cash movement the categories do not explain: accruals, deposits in transit, receivables and payables moving, transfers. Worked out as the change in cash less every category.',
      sections: [{ rows: [ending, { ...opening, label: 'Less opening cash', amount: -month.beg }, ...CASH_CATS.map((c) => ({ ...catRow(c), label: `Less ${c.label.toLowerCase()}`, amount: -month.v[c.id] }))] }],
      result: { label: 'Timing and other', amount: month.v.other },
      notes: month.beg == null ? ['The month before is not loaded, so there is no opening cash to start from.'] : [],
    };
  }
  // net
  return {
    key: `plan:net:${k}`, title: `Net Cash Flow - ${mShort(k)}`, caption: monthLong(k),
    lead: 'Every category plus timing and other - the same as ending cash less opening cash.',
    sections: [{ rows: [...CASH_CATS.map(catRow), { key: 'other', label: 'Timing and other', amount: month.v.other, open: explain(() => planCellExplain(ctx, k, 'other')) }] }],
    result: { label: 'Net cash flow', amount: CASH_CATS.reduce((t, c) => t + month.v[c.id], 0) + month.v.other },
    notes: [],
  };
}

// ------------------------------------------------------- the Cash Plan, forecast

const FACTORS = {
  rent: (s, mo) => [{ label: `seasonality for ${MONTH_NAMES[mo - 1]}`, x: seasonal(mo) }, { label: `${s.name} scenario`, x: s.rent }],
  con: (s) => [{ label: `${s.name} scenario`, x: s.con }],
  pay: () => [],
  vend: (s) => [{ label: `${s.name} scenario`, x: s.vend }],
  debt: () => [],
  tax: (_s, mo) => [{ label: mo === 12 || mo === 4 ? 'a tax and insurance month (December, April)' : 'an ordinary month', x: mo === 12 || mo === 4 ? 3.2 : 0.6 }],
  capex: (_s, _mo, n) => [{ label: n <= 3 ? 'the next three months' : 'months four to six', x: n <= 3 ? 1.2 : 0.8 }],
  dist: (s) => [{ label: `${s.name} scenario`, x: s.dist }],
};
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const times = (x) => `× ${Number(x.toFixed(4))}`;

/** A forecast month's category: the last three actual months' average, then the scenario's factors. */
export function forecastCellExplain(ctx, i, id) {
  const { plan, scenario } = ctx;
  const f = plan.fc[i];
  if (!f) return null;
  const c = CAT[id];
  const base = plan.hist.slice(-3);
  const avg = base.length ? base.reduce((t, h) => t + h.v[id], 0) / base.length : 0;
  const factors = FACTORS[id](scenario, parts(f.k).m, i + 1);
  const moves = factors.filter((x) => x.x !== 1);   // a factor of 1 changes nothing: the lead leaves it out
  return {
    key: `fc:${id}:${f.k}`,
    title: `${titleCase(c.label)} - ${mShort(f.k)} Forecast`,
    caption: `${scenario.name} scenario`,
    lead: `A forecast, not posted: the average of the last ${base.length} actual months${moves.length ? ', then ' : ''}${moves.map((x) => `${times(x.x)} for ${x.label}`).join(', ')}.`,
    sections: [{ title: 'Actual Months', rows: base.map((h) => ({ key: h.k, label: monthLong(h.k), amount: h.v[id], open: explain(() => categoryExplain(ctx, h.k, id)) })), total: { label: `Average of ${base.length}`, amount: avg } },
      ...(factors.length ? [{ title: 'Factors', rows: factors.map((x) => ({ key: x.label, label: titleCase(x.label), text: times(x.x), factor: x.x })) }] : [])],
    result: { label: `${mShort(f.k)} forecast`, amount: f.v[id] },
    notes: [],
  };
}

/** A forecast month's opening / ending cash, totals and net. */
export function forecastTotalExplain(ctx, i, row) {
  const { plan } = ctx;
  const f = plan.fc[i];
  if (!f) return null;
  const catRow = (c) => ({ key: c.id, label: c.label, amount: f.v[c.id], open: explain(() => forecastCellExplain(ctx, i, c.id)) });
  const prevEnd = i === 0
    ? { key: 'beg', label: `Ending cash ${mShort(plan.hist.at(-1)?.k || ctx.period)} (actual)`, amount: f.beg, open: plan.hist.length ? explain(() => cashAtExplain(ctx, plan.hist.at(-1).k)) : null }
    : { key: 'beg', label: `Ending cash ${mShort(plan.fc[i - 1].k)} (forecast)`, amount: f.beg, open: explain(() => forecastTotalExplain(ctx, i - 1, 'end')) };
  const title = (w) => `${w} - ${mShort(f.k)} Forecast`;
  if (row === 'beg') return { ...forecastTotalExplain(ctx, i, 'end'), key: `fc:beg:${f.k}`, title: title('Opening Cash'), lead: 'The month before\'s ending cash.', sections: [{ rows: [prevEnd] }], result: { label: 'Opening cash', amount: f.beg } };
  if (row === 'in' || row === 'out') {
    const rows = CASH_CATS.filter((c) => c.dir === row).map(catRow);
    return { key: `fc:${row}:${f.k}`, title: title(`Total Cash ${row === 'in' ? 'In' : 'Out'}`), caption: `${ctx.scenario.name} scenario`, lead: 'The forecast categories, added up.', sections: [{ rows, total: { label: `Total cash ${row}`, amount: sumOf(rows) } }], notes: [] };
  }
  const net = CASH_CATS.reduce((t, c) => t + f.v[c.id], 0);
  if (row === 'net' || row === 'other') {
    return { key: `fc:net:${f.k}`, title: title('Net Cash Flow'), caption: `${ctx.scenario.name} scenario`, lead: 'The forecast categories added up. A forecast has no timing and other line.', sections: [{ rows: CASH_CATS.map(catRow) }], result: { label: 'Net cash flow', amount: net }, notes: [] };
  }
  return {
    key: `fc:end:${f.k}`, title: title('Ending Cash'), caption: `${ctx.scenario.name} scenario`,
    lead: 'Opening cash plus the month\'s forecast net cash flow.',
    sections: [{ rows: [prevEnd, { key: 'net', label: 'Net cash flow (forecast)', amount: net, open: explain(() => forecastTotalExplain(ctx, i, 'net')) }] }],
    result: { label: 'Ending cash', amount: f.end },
    notes: [],
  };
}

/** The tile "Total cash in 6 months": today's cash plus six forecast months. */
export function sixMonthsExplain(ctx) {
  const { plan } = ctx;
  const last = plan.hist.at(-1);
  const six = plan.fc[5] || plan.fc.at(-1);
  if (!six) return null;
  return {
    key: 'six-months',
    title: `Total Cash in ${plan.fc.length} Months`,
    caption: `${ctx.scenario.name} scenario - ${ctx.scenario.note}`,
    lead: 'Today\'s cash from the ledger, plus each forecast month\'s net cash flow. The forecast takes the last three actual months as its run rate.',
    sections: [{ rows: [
      { key: 'today', label: `Cash at ${last ? fmtMDY(mEnd(last.k)) : '-'} (actual)`, amount: plan.fc[0]?.beg ?? 0, open: last ? explain(() => cashAtExplain(ctx, last.k)) : null },
      ...plan.fc.map((f, i) => ({ key: f.k, label: `${monthLong(f.k)} net (forecast)`, amount: f.end - f.beg, open: explain(() => forecastTotalExplain(ctx, i, 'net')) })),
    ] }],
    result: { label: `Cash at ${fmtMDY(mEnd(six.k))}`, amount: six.end },
    notes: ['The Cash Plan section lists every forecast month by category.'],
  };
}

// ---------------------------------------------------------- forecast accuracy

/** What the plan showed for the last closed month one month earlier. */
export function accuracyForecastExplain(ctx, id) {
  const { plan } = ctx;
  const prev3 = plan.hist.slice(-4, -1);
  const k = plan.last.k;
  const avg = prev3.length ? prev3.reduce((t, h) => t + h.v[id], 0) / prev3.length : 0;
  const s = id === 'rent' ? seasonal(parts(ctx.period).m) : 1;
  return {
    key: `acc:${id}`,
    title: `${titleCase(CAT[id].label)} - ${mShort(k)} as Forecast`,
    lead: `What the Cash Plan would have shown for ${monthLong(k)} a month earlier: the average of the three actual months before it${id === 'rent' ? `, ${times(s)} for seasonality` : ''}.`,
    sections: [{ title: 'Actual Months', rows: prev3.map((h) => ({ key: h.k, label: monthLong(h.k), amount: h.v[id], open: explain(() => categoryExplain(ctx, h.k, id)) })), total: { label: `Average of ${prev3.length}`, amount: avg } }],
    result: { label: 'Forecast', amount: plan.fcLast[id] },
    notes: [],
  };
}

export function accuracyVarianceExplain(ctx, id) {
  const { plan } = ctx;
  const a = plan.last.v[id];
  const f = plan.fcLast[id] ?? 0;
  return {
    key: `acc-var:${id}`,
    title: `${titleCase(CAT[id].label)} - Variance`,
    lead: 'Actual less forecast. Positive is better than forecast: more money in, or less money out.',
    sections: [{ rows: [
      { key: 'a', label: 'Actual', amount: a, open: explain(() => categoryExplain(ctx, plan.last.k, id)) },
      { key: 'f', label: 'Less forecast', amount: -f, open: explain(() => accuracyForecastExplain(ctx, id)) },
    ] }],
    result: { label: 'Variance', amount: a - f },
    notes: [],
  };
}

/** The Net row of Forecast Accuracy: the categories added up (timing and other is not forecast). */
export function accuracyNetExplain(ctx, which) {
  const { plan } = ctx;
  const val = (id) => (which === 'forecast' ? plan.fcLast[id] ?? 0 : which === 'actual' ? plan.last.v[id] : plan.last.v[id] - (plan.fcLast[id] ?? 0));
  const open = (id) => explain(() => (which === 'forecast' ? accuracyForecastExplain(ctx, id) : which === 'actual' ? categoryExplain(ctx, plan.last.k, id) : accuracyVarianceExplain(ctx, id)));
  const rows = CASH_CATS.map((c) => ({ key: c.id, label: c.label, amount: val(c.id), open: open(c.id) }));
  const word = which === 'forecast' ? 'Forecast' : which === 'actual' ? 'Actual' : 'Variance';
  return {
    key: `acc-net:${which}`, title: `Net ${word} - ${mShort(plan.last.k)}`,
    lead: 'Every category added up. Timing and other is left out on both sides: the plan does not forecast it.',
    sections: [{ rows }], result: { label: `Net ${word.toLowerCase()}`, amount: sumOf(rows) }, notes: [],
  };
}

// ------------------------------------------------ the budget-based cash forecast

const BUDGET_LEAD = {
  rent: 'Budgeted revenue on every income account that is not construction.',
  con: 'Budgeted construction, contract and job revenue.',
  pay: 'Budgeted payroll, salaries, wages, contractors and commissions.',
  vend: 'Every other budgeted operating cost - not payroll, taxes, insurance, depreciation or interest.',
  tax: 'Budgeted taxes and insurance.',
};

/** A month of the Monthly Cash Forecast widget (from the posted budget). */
export function budgetCellExplain(ctx, f, i, id) {
  const k = f.months[i];
  const title = (w) => `${w} - ${mShort(k)} Budget`;
  const catOf = { rent: 'rent', con: 'con', pay: 'pay', vend: 'vend', tax: 'tax' };
  if (catOf[id]) {
    const rows = [];
    for (const r of ctx.budgetAhead || []) {
      if (r.month !== k) continue;
      const a = ctx.L.accounts.get(r.account_id);
      if (!a || !isPl(a)) continue;
      const amount = signedBudget(a, r.amount);      // entered unsigned; read as the forecast reads it
      const line = { id: a.id, gl: a.gl, name: a.name, account: a, group: plGroup(a), actual: amount };
      if (!CATEGORY_LINES[id](line) || Math.abs(amount) < 0.005) continue;
      const hit = rows.find((x) => x.key === a.id);
      if (hit) hit.amount += amount; else rows.push({ key: a.id, gl: a.gl, label: acctLabel(a), amount, open: { kind: 'go', sub: 'budget', label: 'Trackers > Budgets' } });
    }
    rows.sort(byGl);
    return { key: `bud:${id}:${k}`, title: title(titleCase(CAT[id].label)), lead: `${BUDGET_LEAD[id]} A budget, not posted: each amount is kept under Trackers > Budgets.`, sections: [{ rows, total: { label: CAT[id].label, amount: f[id][i] } }], notes: rows.length ? [] : ['No budget lines for these accounts this month.'] };
  }
  if (id === 'debt') return { ...debtServiceExplain(ctx), key: `bud:debt:${k}`, title: title('Debt Service') };
  if (id === 'dist') {
    return { key: `bud:dist:${k}`, title: title('Owner Distributions'), lead: 'Partner capital\'s monthly distributions, plus a third of the next quarterly distribution - kept under Tools > Reference Data, Partner Capital.', sections: [{ rows: [{ key: 'd', label: 'Distributions a month', amount: f.dist[i], open: { kind: 'go', sub: 'data', label: 'Tools > Reference Data' } }] }], notes: [] };
  }
  const cats = ['rent', 'con', 'pay', 'vend', 'debt', 'tax', 'dist'];
  const catRow = (c) => ({ key: c, label: CAT[c].label, amount: f[c][i], open: explain(() => budgetCellExplain(ctx, f, i, c)) });
  const net = f.receipts[i] + f.disbursements[i];
  const opening = i === 0
    ? { key: 'open', label: 'Opening cash (cash on hand)', amount: f.opening, open: explain(() => cashOnHandExplain(ctx)) }
    : { key: 'open', label: `Ending cash ${mShort(f.months[i - 1])}`, amount: f.end[i - 1], open: explain(() => budgetCellExplain(ctx, f, i - 1, 'end')) };
  if (id === 'net') return { key: `bud:net:${k}`, title: title('Net Cash Flow'), lead: 'The month\'s budgeted receipts less its budgeted costs, loan payments and distributions.', sections: [{ rows: cats.map(catRow) }], result: { label: 'Net cash flow', amount: net }, notes: [] };
  return {
    key: `bud:end:${k}`, title: title('Ending Cash'), lead: 'Opening cash plus the month\'s budgeted net cash flow.',
    sections: [{ rows: [opening, { key: 'net', label: 'Net cash flow', amount: net, open: explain(() => budgetCellExplain(ctx, f, i, 'net')) }] }],
    result: { label: 'Ending cash', amount: f.end[i] }, notes: [],
  };
}

/** The minimum cash target: one month of payroll (the first budget month) and debt service. */
export function minCashExplain(ctx, f) {
  return {
    key: 'min-cash', title: 'Minimum Cash Target',
    lead: 'One month of payroll (the first forecast month\'s budget) plus one month of loan payments.',
    sections: [{ rows: [
      { key: 'pay', label: `Payroll, ${mShort(f.months[0])} budget`, amount: Math.abs(f.pay[0] || 0), open: explain(() => budgetCellExplain(ctx, f, 0, 'pay')) },
      { key: 'debt', label: 'Loan payments a month', amount: -f.debt[0] || 0, open: explain(() => debtServiceExplain(ctx)) },
    ] }],
    result: { label: 'Minimum cash', amount: f.minCash }, notes: [],
  };
}

/** The Monthly Cash Forecast's "6-month net": the last month's ending cash less the opening cash. */
export function budgetSpanExplain(ctx, f) {
  const last = f.months.length - 1;
  const rows = f.months.map((k, i) => ({ key: k, label: `${monthLong(k)} net`, amount: f.receipts[i] + f.disbursements[i], open: explain(() => budgetCellExplain(ctx, f, i, 'net')) }));
  return {
    key: 'bud-span', title: `${f.months.length}-Month Net`,
    lead: 'Each budget month\'s net cash flow, added up - the same as the last month\'s ending cash less the opening cash.',
    sections: [{ rows }], result: { label: `${mShort(f.months[0])} - ${mShort(f.months[last])} net`, amount: f.end[last] - f.opening }, notes: [],
  };
}
