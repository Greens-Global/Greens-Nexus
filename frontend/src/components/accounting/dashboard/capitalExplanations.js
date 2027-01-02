import { balancesAt, cashAt, isDistribution } from '../../../accounting/dashboard/model/ledger';
import { maturingSoon } from '../../../accounting/dashboard/model/capital';
import { fmtMDY, mEnd, mShort, mStart, parts, shiftKey } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { requestStatement } from '../drill';
import { lineQuery } from '../reportModel';
import { cashAtExplain, debtExplain } from './cashExplanations';

// How the Debt & Capital figures are worked out (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"): Partner Capital & Distributions, Portfolio Valuation, Debt
// Maturities, and the Cash Trend chart's months. The same explanation shape as
// cashExplanations.js (drawn by CashExplain.jsx); pure, so the tests hold each
// one to the figure it explains.
//
// Partner capital, distributions and cap rates are kept by hand under Tools >
// Reference Data, not posted: their rows open that screen. Distributions Year to
// Date is SCHEDULED (each class's distribution x the months or completed
// quarters this year, partnerSummary), not paid - what did post to the
// distribution accounts is shown beside it, with its ledger lines.

const sumOf = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const explain = (build) => ({ kind: 'explain', build });
const fmt = (ctx, v) => (ctx.m ? ctx.m(v, { report: true }) : String(v));
const REFERENCE = { kind: 'go', sub: 'data', label: 'Tools > Reference Data' };
const acctLabel = (a) => `${a.gl ? `${a.gl} ` : ''}${a.name || ''}`.trim();
const entityName = (ctx, code) => ctx.ix?.byCode?.get(code)?.name || code || 'No entity';
const byGl = (x, y) => String(x.gl || '').localeCompare(String(y.gl || ''), 'en-US', { numeric: true });

// ------------------------------------------------------------ partner capital

/** Partner capital: every investor class's capital as kept under Tools > Reference Data. */
export function partnerCapitalExplain(ctx, s) {
  const codes = [...new Set(s.rows.map((r) => r.entity_code))];
  return {
    key: 'partner-capital', title: 'Partner Capital',
    lead: 'The capital of every investor class in this scope, as kept by hand in the Partner Capital table under Tools > Reference Data - not read from the ledger.',
    sections: codes.map((code) => {
      const rows = s.rows.filter((r) => r.entity_code === code).map((r) => ({
        key: String(r.id), label: r.class_name || 'Class', sub: `${pctTxt(r.ownership, 0)} ownership`, amount: r.capital, open: REFERENCE,
      }));
      return { key: code, title: entityName(ctx, code), rows, total: { label: 'Entity capital', amount: sumOf(rows) } };
    }),
    result: { label: 'Partner capital', amount: s.capital }, notes: [],
  };
}

/** One class's scheduled distributions this year: the distribution x months, or x completed quarters. */
function scheduledRow(ctx, r, mo) {
  const monthly = r.frequency === 'M';
  const n = monthly ? mo : Math.floor(mo / 3);
  return {
    key: String(r.id), label: r.class_name || 'Class',
    sub: monthly ? `${fmt(ctx, r.distribution)} a month × ${n} ${n === 1 ? 'month' : 'months'}`
      : `${fmt(ctx, r.distribution)} a quarter × ${n} completed ${n === 1 ? 'quarter' : 'quarters'}`,
    amount: r.ytd, open: REFERENCE,
  };
}

/** What posted this year to the equity distribution and draw accounts in scope (debit less credit). */
export function postedDistributions(ctx) {
  const { L, period } = ctx;
  if (!L) return null;
  const y = parts(period).y;
  const jan = `${y}-01`;
  if (!L.months.length || L.months[0] > jan) return null;   // January not loaded: no year to date to read
  const start = shiftKey(jan, 1);
  const now = balancesAt(L, period);
  const before = balancesAt(L, start);
  return [...L.accounts.values()].filter((a) => a.section === 'equity' && isDistribution(a))
    .map((a) => ({ a, change: (now.get(a.id) ?? 0) - (before.get(a.id) ?? 0) }))
    .filter((x) => Math.abs(x.change) >= 0.005).sort((x, y2) => byGl(x.a, y2.a))
    .map(({ a, change }) => ({
      key: a.id, label: acctLabel(a), amount: change,
      open: { kind: 'lines', title: `${acctLabel(a)} - ${y} to Date`, gls: [a.gl], from: mStart(jan), to: mEnd(period), entities: ctx.scopeEntities, figure: change },
    }));
}

/** Scheduled Distributions YTD (or one class's): worked out from the table, with what posted beside it. */
export function scheduledDistExplain(ctx, s, classId = null) {
  const mo = parts(ctx.period).m;
  const rows = s.rows.filter((r) => classId == null || r.id === classId);
  const codes = [...new Set(rows.map((r) => r.entity_code))];
  const sections = codes.map((code) => {
    const rs = rows.filter((r) => r.entity_code === code).map((r) => scheduledRow(ctx, r, mo));
    return { key: code, title: entityName(ctx, code), rows: rs, total: { label: 'Scheduled', amount: sumOf(rs) } };
  });
  const posted = classId == null ? postedDistributions(ctx) : null;
  const one = classId != null ? rows[0] : null;
  return {
    key: `dist-ytd:${classId ?? ''}`,
    title: one ? `Scheduled Distributions - ${one.class_name}` : 'Scheduled Distributions YTD',
    caption: `January - ${mShort(ctx.period)}`,
    lead: 'Worked out, not paid: each class\'s distribution per period from the Partner Capital table (Tools > Reference Data), times the months this year for a monthly class, or the quarters completed for a quarterly one.',
    sections: [
      ...sections,
      ...(posted ? [{ key: 'posted', title: 'Posted to the Ledger This Year', rows: posted, total: { label: 'Posted', amount: sumOf(posted) } }] : []),
    ],
    result: { label: 'Scheduled', amount: one ? one.ytd : s.ytd },
    notes: [
      posted && !posted.length ? 'Nothing posted this year to a distribution or draw account in this scope.' : '',
      posted ? 'What posted is shown for comparison only; it is not part of the scheduled figure.' : '',
    ].filter(Boolean),
  };
}

/** Annualized yield: a year of the schedule over capital. `classId`: one class. */
export function yieldExplain(ctx, s, classId = null) {
  const one = classId != null ? s.rows.find((r) => r.id === classId) : null;
  const rows = (one ? [one] : s.rows).map((r) => ({
    key: String(r.id), label: r.class_name || 'Class', sub: `${fmt(ctx, r.distribution)} a ${r.frequency === 'M' ? 'month × 12' : 'quarter × 4'}`,
    amount: r.distribution * (r.frequency === 'M' ? 12 : 4), open: REFERENCE,
  }));
  const year = sumOf(rows);
  const capital = one ? one.capital : s.capital;
  const y = one ? one.yield : s.annualizedYield;
  return {
    key: `yield:${classId ?? ''}`, title: one ? `Yield - ${one.class_name}` : 'Annualized Yield',
    lead: 'A full year of each class\'s scheduled distribution - twelve months, or four quarters - over its capital. It reads the same in every month of the year.',
    sections: [
      { key: 'year', title: 'A Year of the Schedule', rows, total: { label: 'Distributions a year', amount: year } },
      { key: 'over', rows: [{ key: 'cap', label: 'Partner capital', amount: capital, open: one ? REFERENCE : explain(() => partnerCapitalExplain(ctx, s)) }] },
    ],
    result: { label: one ? 'Yield' : 'Annualized yield', text: pctTxt(y) },
    notes: [capital ? `${fmt(ctx, year)} ÷ ${fmt(ctx, capital)} = ${pctTxt(y)}.` : 'No capital recorded, so there is no yield.'],
  };
}

/** Next quarterly: one period's distribution of every quarterly class. */
export function nextQuarterlyExplain(ctx, s) {
  const rows = s.rows.filter((r) => r.frequency === 'Q').map((r) => ({
    key: String(r.id), label: r.class_name || 'Class', sub: entityName(ctx, r.entity_code), amount: r.distribution, open: REFERENCE,
  }));
  return {
    key: 'next-q', title: 'Next Quarterly Distribution', caption: `Quarter ending ${fmtMDY(s.nextQuarterDate)}`,
    lead: 'One quarter\'s distribution of every quarterly class, from the Partner Capital table. Monthly classes are not in it.',
    sections: [{ rows, total: { label: 'Next quarterly', amount: sumOf(rows) } }],
    result: null, notes: rows.length ? [] : ['No class is paid quarterly.'],
  };
}

// ------------------------------------------------------------------ valuation

const T12 = (ctx) => ({ from: mStart(shiftKey(ctx.period, 11)), to: mEnd(ctx.period) });

/** One asset class's trailing-12 NOI: its entities, each opening its Income Statement. */
export function classNoiExplain(ctx, assetType, entityRows) {
  const { from, to } = T12(ctx);
  const rows = entityRows.filter((e) => e.assetType === assetType).sort((x, y) => y.noi - x.noi).map((e) => ({
    key: e.code, label: e.name || e.code,
    sub: `${fmt(ctx, e.revenue)} revenue less ${fmt(ctx, e.expense)} expenses`,
    amount: e.noi,
    open: { kind: 'run', label: `the Income Statement for ${e.name || e.code}`, run: () => requestStatement({ entities: [e.code], from, to, book: ctx.book || '' }) },
  }));
  return {
    key: `noi:${assetType}`, title: `T12 NOI - ${assetType}`, caption: `${mShort(shiftKey(ctx.period, 11))} - ${mShort(ctx.period)}`,
    lead: 'The trailing 12 months\' net operating income of every entity of this asset type in scope: revenue less operating expenses. Each entity opens its Income Statement for the same months.',
    sections: [{ rows, total: { label: 'T12 NOI', amount: sumOf(rows) } }],
    result: null, notes: rows.length ? [] : ['No entity of this asset type has NOI in these months.'],
  };
}

/** One asset class's implied value: T12 NOI over the class's cap rate. */
export function classValueExplain(ctx, r, entityRows) {
  return {
    key: `value:${r.assetType}`, title: `Implied Value - ${r.assetType}`,
    lead: 'The trailing 12 months\' NOI divided by the cap rate kept for this asset type under Tools > Reference Data, Cap Rates.',
    sections: [{ rows: [
      { key: 'noi', label: 'T12 NOI', amount: r.noi, open: explain(() => classNoiExplain(ctx, r.assetType, entityRows)) },
      { key: 'cap', label: 'Cap rate', text: r.capRate != null ? pctTxt(r.capRate, 2) : 'Not set' },
    ] }],
    result: { label: 'Implied value', amount: r.value },
    notes: [r.capRate == null ? 'No cap rate is set for this asset type, so it adds nothing to the value.'
      : r.noi <= 0 ? 'NOI is not positive, so this asset type adds nothing to the value.'
        : `${fmt(ctx, r.noi)} ÷ ${pctTxt(r.capRate, 2)} = ${fmt(ctx, r.value)}.`],
  };
}

export function impliedValueExplain(ctx, v, entityRows) {
  const rows = v.rows.map((r) => ({
    key: r.assetType, label: r.assetType,
    sub: r.capRate != null ? `${fmt(ctx, r.noi)} T12 NOI ÷ ${pctTxt(r.capRate, 2)} cap rate` : 'No cap rate set',
    amount: r.value, open: explain(() => classValueExplain(ctx, r, entityRows)),
  }));
  return {
    key: 'implied-value', title: 'Implied Value',
    lead: 'Each asset type\'s trailing 12 months\' NOI divided by its cap rate, added up. Cap rates are kept under Tools > Reference Data, Cap Rates.',
    sections: [{ rows, total: { label: 'Implied value', amount: sumOf(rows) } }],
    result: null,
    notes: [v.value ? `Blended cap rate: ${fmt(ctx, v.t12)} total T12 NOI ÷ ${fmt(ctx, v.value)} = ${pctTxt(v.blendedCap, 2)}.` : ''].filter(Boolean),
  };
}

export function equityExplain(ctx, v, entityRows) {
  return {
    key: 'equity', title: 'Equity',
    lead: 'The implied value less the debt.',
    sections: [{ rows: [
      { key: 'value', label: 'Implied value', amount: v.value, open: explain(() => impliedValueExplain(ctx, v, entityRows)) },
      { key: 'debt', label: 'Less debt', amount: -v.debt, open: explain(() => debtExplain(ctx)) },
    ] }],
    result: { label: 'Equity', amount: v.value - v.debt }, notes: [],
  };
}

export function ltvExplain(ctx, v, entityRows) {
  return {
    key: 'ltv', title: 'Loan to Value',
    lead: 'The debt divided by the implied value.',
    sections: [{ rows: [
      { key: 'debt', label: 'Debt', amount: v.debt, open: explain(() => debtExplain(ctx)) },
      { key: 'value', label: 'Implied value', amount: v.value, open: explain(() => impliedValueExplain(ctx, v, entityRows)) },
    ] }],
    result: { label: 'Loan to value', text: v.ltv == null ? '-' : pctTxt(v.ltv, 0) },
    notes: [v.ltv != null ? `${fmt(ctx, v.debt)} ÷ ${fmt(ctx, v.value)} = ${pctTxt(v.ltv, 1)}. Over 70% reads High, over 60% Moderate, otherwise Conservative.` : 'No implied value, so there is no loan to value.'],
  };
}

// ------------------------------------------------------------------ maturities

/** A loan's balance opens its GL account's lines when it has one, else Financing > Loans. */
const loanOpen = (ctx, l) => (l.gl_account
  ? { kind: 'lines', title: `${l.gl_account} ${l.lender}`, gls: [String(l.gl_account)], from: '', to: mEnd(ctx.period), entities: l.entity_code ? [l.entity_code] : ctx.scopeEntities, figure: -l.balance }
  : { kind: 'go', sub: 'loans', label: 'Financing > Loans' });

/** The balance-weighted rate: a year's interest at each loan's rate, over the balance of those loans. */
export function weightedRateExplain(ctx) {
  const loans = ctx.loans || [];
  const rated = loans.filter((l) => l.rate_pct > 0).sort((x, y) => y.balance - x.balance);
  const unrated = loans.filter((l) => !(l.rate_pct > 0));
  const bal = rated.reduce((t, l) => t + l.balance, 0);
  const interest = rated.map((l) => ({
    key: String(l.id), label: l.lender || 'Loan', sub: `${fmt(ctx, l.balance)} at ${l.rate_pct.toFixed(2)}%`,
    amount: (l.balance * l.rate_pct) / 100, open: { kind: 'go', sub: 'loans', label: 'Financing > Loans' },
  }));
  const balances = rated.map((l) => ({ key: String(l.id), label: l.lender || 'Loan', amount: l.balance, open: loanOpen(ctx, l) }));
  const rate = bal ? (sumOf(interest) / bal) * 100 : null;
  return {
    key: 'weighted-rate', title: 'Weighted Rate',
    lead: 'Each loan\'s rate weighted by its balance: a year\'s interest at every loan\'s own rate, divided by the balance of those loans. A loan with no rate set is left out, never counted as 0%.',
    sections: [
      { key: 'interest', title: 'A Year of Interest at Each Rate', rows: interest, total: { label: 'Interest a year', amount: sumOf(interest) } },
      { key: 'balance', title: 'Balance of These Loans', rows: balances, total: { label: 'Balance', amount: bal } },
    ],
    result: { label: 'Weighted rate', text: rate == null ? '-' : `${rate.toFixed(2)}%` },
    notes: [
      rate == null ? 'No loan has a rate set.' : `${fmt(ctx, sumOf(interest))} ÷ ${fmt(ctx, bal)} = ${rate.toFixed(2)}%.`,
      unrated.length ? `Rate not set on ${unrated.map((l) => l.lender || 'a loan').join(', ')} - set it under Financing > Loans.` : '',
    ].filter(Boolean),
  };
}

/** The loans maturing within the dashboard's horizon (MATURITY_SOON_MONTHS). */
export function maturingSoonExplain(ctx, months) {
  const rows = (ctx.loans || []).filter((l) => maturingSoon(l, ctx.period)).sort((x, y) => String(x.maturity).localeCompare(String(y.maturity)))
    .map((l) => ({ key: String(l.id), label: l.lender || 'Loan', sub: `Matures ${fmtMDY(l.maturity)}${l.entity_code ? ` - ${entityName(ctx, l.entity_code)}` : ''}`, amount: l.balance, open: loanOpen(ctx, l) }));
  return {
    key: 'maturing-soon', title: `Maturing Within ${months} Months`, caption: `From ${fmtMDY(mEnd(ctx.period))}`,
    lead: `Every loan in this scope whose maturity date, kept under Financing > Loans, is within ${months} months of the month end, at its balance.`,
    sections: [{ rows, total: { label: 'Maturing', amount: sumOf(rows) } }],
    result: null, notes: rows.length ? [] : [`No loan matures within ${months} months.`],
  };
}

// ------------------------------------------------------------------ cash trend

/** The partner entities' cash at a month end, from their own ledger read. */
export function ncCashAtExplain(ctx, Lnc, k, ncCodes) {
  const ex = cashAtExplain({ ...ctx, L: Lnc, scopeEntities: ncCodes }, k);
  return {
    ...ex, key: `nc-cash-at:${k}`, title: `Non-Controllable Cash at ${fmtMDY(mEnd(k))}`,
    lead: 'The balance of every cash account in the partner entities at the month end, from the ledger - not available for general use.',
  };
}

/** Controllable cash at a month end: every entity's cash less the partner entities'. */
export function ctlCashAtExplain(ctx, Lnc, k, ncCodes) {
  const total = cashAt(ctx.L, k);
  const nc = cashAt(Lnc, k);
  return {
    key: `ctl-cash-at:${k}`, title: `Controllable Cash at ${fmtMDY(mEnd(k))}`,
    lead: 'The cash in every entity in this scope at the month end, less the cash in the partner entities.',
    sections: [{ rows: [
      { key: 'all', label: 'Cash in every entity', amount: total, open: explain(() => cashAtExplain(ctx, k)) },
      { key: 'nc', label: 'Less non-controllable cash', amount: -nc, open: explain(() => ncCashAtExplain(ctx, Lnc, k, ncCodes)) },
    ] }],
    result: { label: 'Controllable cash', amount: total - nc }, notes: [],
  };
}

/**
 * The Cash Trend's month `k`, for the series the chart leads with:
 * `ctl` (controllable; less the partner ledger when there is one) or `nc`.
 */
export function trendMonthExplain(ctx, k, { series, Lnc = null, ncCodes = [] }) {
  if (series === 'ctl') return Lnc ? ctlCashAtExplain(ctx, Lnc, k, ncCodes) : cashAtExplain(ctx, k);
  return Lnc ? ncCashAtExplain(ctx, Lnc, k, ncCodes) : cashAtExplain(ctx, k);
}

// ------------------------------------------------------- the loans grid (Data)

/**
 * The ledger lines behind a ledger-sourced loan's balance (12/10/2026: "It's
 * critical we can drill down everything"): its GL account in its entity, every
 * line through the date the balance was read (the accrual book, as the
 * reference-data read takes it). The balance is what is owed; the ledger's
 * sign is debits less credits, so the lines add up to its negative.
 */
export function loanLedgerLines(row) {
  const gl = String(row.gl_account || '').trim();
  const asof = String(row.ledger_asof || '').slice(0, 10);
  const to = /^\d{4}-\d{2}$/.test(asof) ? mEnd(asof) : asof;
  if (!gl || !/^\d{4}-\d{2}-\d{2}$/.test(to) || row.ledger_balance == null) return null;
  const entities = row.entity_code ? [row.entity_code] : [];
  return {
    key: `${gl}|${row.entity_code || ''}|${to}`,
    title: `${gl} ${row.lender || 'Loan'}`,
    caption: `Balance through ${fmtMDY(to)}`,
    queries: [lineQuery({ account: gl, drill: { from: '', to, book: 'accrual' }, entities })],
    report: { account: gl, accountName: row.lender || '', from: '', to, book: 'accrual', entities },
    figure: -Number(row.ledger_balance),
  };
}
