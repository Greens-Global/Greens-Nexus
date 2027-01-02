import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../api';
import { closeState } from '../../../accounting/dashboard/model/close';
import { holdingsInScope, intercompanyRows, loansInScope, partnerSummary, upcomingDeadlines, valuation } from '../../../accounting/dashboard/model/capital';
import { balancesAt, cashTrend, monthTotals } from '../../../accounting/dashboard/model/ledger';
import { cashPlan, fixedMonthly, forecast13, forecastMonthly, runwayMonths, SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';
import { reconList } from '../../../accounting/dashboard/model/recon';
import { fluxRows } from '../../../accounting/dashboard/model/flux';
import { perfTiles, variances, ytdVariance } from '../../../accounting/dashboard/model/perf';
import { attentionItems } from '../../../accounting/dashboard/model/attention';
import { inScope } from '../../../accounting/dashboard/model/scope';
import { mEnd, monthsBetween, mStart } from '../../../accounting/dashboard/model/months';
import { useDash } from './DashContext';
import { applyLiabilityRecons } from './liabilityRecon';
import { useKeptState } from './keptState';
import { pacificDate, pacificToday } from '../../../lib/pacificToday';

// Derived data hooks shared by widgets and tabs. Each combines the provider's
// ledger with one of the shared tables and memoizes the pure-model result.

const EMPTY = [];
const n = (v) => Number(v ?? 0);
const nn = (v) => (v == null || v === '' ? null : Number(v));

const useTable = (key) => {
  const { tables } = useDash();
  return tables?.[key] ?? EMPTY;
};

// A shared-tables read that failed (11/12/2026 UX pass) stays "loading" for
// the widgets, with `failed` set so LoadingBox says "Could not load" - never an
// empty list read as "nothing to do".
const useTableState = () => {
  const { tablesLoading, tablesDown } = useDash();
  return { isLoading: !!(tablesLoading || tablesDown), failed: !!tablesDown };
};

/**
 * The coverage Financing > Loans works out for each loan (01/01/2027): the
 * dashboard read only a DSCR typed by hand, which no loan has, so a loan under
 * its covenant said nothing. Asked for only when a loan carries a minimum.
 * { byId, loading, down }
 */
const NO_COVER = new Map();
export function useLoanCoverage() {
  const { period } = useDash();
  const wanted = useTable('loans').some((l) => l.is_active !== false && l.kind !== 'given' && nn(l.covenant_min));
  const from = mStart(period), to = mEnd(period);
  const q = useQuery({ queryKey: ['acct-loan-coverage', from, to], queryFn: () => api.getLoansReviewSlow({ from, to }), staleTime: 5 * 60_000, enabled: wanted });
  const byId = useMemo(() => (q.data?.loans ? new Map(q.data.loans.map((r) => [String(r.id), r])) : NO_COVER), [q.data]);
  return { byId, loading: wanted && !!q.isLoading, down: wanted && !!q.error && !q.data };
}

/** The worked-out coverage where there is one; judged before it was rounded, as Loans judges it. */
const coverOf = (r, row) => {
  const typed = nn(r.dscr);
  if (!row || row.dscr == null) return typed;
  const min = nn(r.covenant_min);
  return row.belowCovenant && min != null && row.dscr >= min ? min - 0.001 : Number(row.dscr);
};

export function useLoans() {
  const { ix, scope } = useDash();
  const st = useTableState();
  const raw = useTable('loans');
  const { byId } = useLoanCoverage();
  const all = useMemo(() => raw.map((r) => ({ ...r, balance: n(r.balance), rate_pct: n(r.rate_pct), monthly_pi: n(r.monthly_pi), dscr: coverOf(r, byId.get(String(r.id))), covenant_min: nn(r.covenant_min), is_active: r.is_active !== false, notes: r.notes || '' })), [raw, byId]);
  // `loans` is debt (debt service, runway, maturities, loan to value): a loan given out is an asset.
  return { loans: useMemo(() => loansInScope(all, ix, scope).filter((l) => l.kind !== 'given'), [all, ix, scope]), all, ...st };
}

export function useHoldings() {
  const { ix, scope } = useDash();
  const st = useTableState();
  const raw = useTable('holdings');
  const holdings = useMemo(() => holdingsInScope(raw.map((h) => ({ ...h, market_value: n(h.market_value), cost: n(h.cost), prior_value: n(h.prior_value), quantity: n(h.quantity) })), ix, scope), [raw, ix, scope]);
  return { holdings, mv: holdings.reduce((t, h) => t + h.market_value, 0), cost: holdings.reduce((t, h) => t + h.cost, 0), prior: holdings.reduce((t, h) => t + h.prior_value, 0), ...st };
}

/** Both sides of every balance between entities through a day, from the ledger. */
export const useIntercompanyLedger = (asof) => useQuery({ queryKey: ['acct-dash', 'intercompany', asof], queryFn: () => api.getAccountingIntercompany(asof), staleTime: 5 * 60_000 });

export function useIntercompany() {
  const { ix, scope, period } = useDash();
  const { data, isLoading, isError } = useIntercompanyLedger(mEnd(period));
  return { rows: useMemo(() => intercompanyRows(data?.pairs ?? EMPTY, ix, scope), [data, ix, scope]), isLoading: isLoading || isError, failed: isError };
}

export function useDeadlines(limit = 6) {
  const st = useTableState();
  const raw = useTable('deadlines');
  return { items: useMemo(() => upcomingDeadlines(raw.map((d) => ({ ...d, sort: n(d.sort), is_active: d.is_active !== false, schedule: Array.isArray(d.schedule) ? d.schedule : [] })), pacificDate(), limit), [raw, limit]), ...st };
}

export function usePartners() {
  const { ix, scope, period } = useDash();
  const st = useTableState();
  const raw = useTable('partnerCapital');
  const rows = useMemo(() => raw.map((c) => ({ ...c, capital: n(c.capital), ownership: n(c.ownership), distribution: n(c.distribution), sort: n(c.sort) })).filter((c) => inScope(ix, c.entity_code, scope)), [raw, ix, scope]);
  return { summary: useMemo(() => partnerSummary(rows, period), [rows, period]), ...st };
}

export function useValuation() {
  const { noiT12ByType, noiT12Loading, noiT12Down } = useDash();
  const st = useTableState();
  const { loans } = useLoans();
  const raw = useTable('capRates');
  const debt = loans.reduce((t, l) => t + l.balance, 0);
  return { v: useMemo(() => valuation(noiT12ByType, raw.map((c) => ({ asset_type: c.asset_type, cap_rate: n(c.cap_rate) })), debt), [noiT12ByType, raw, debt]), isLoading: st.isLoading || !!noiT12Loading, failed: st.failed || !!noiT12Down };
}

export function useCloseState() {
  const { period, tables } = useDash();
  const st = useTableState();
  const tasks = useTable('closeTasks');
  const done = useTable('closeCompletions');
  const history = useTable('closeHistory');
  const state = useMemo(() => (tables ? closeState(tasks.map((t) => ({ ...t, day_offset: n(t.day_offset), sort: n(t.sort), is_active: t.is_active !== false })), done, period, pacificDate(), pacificToday) : null), [tables, tasks, done, period]);
  return { state, history: useMemo(() => history.map((h) => ({ period: h.period, closed_day: n(h.closed_day) })), [history]), ...st };
}

const markRow = (m) => ({ ...m, thru_date: m.thru_date ? String(m.thru_date).slice(0, 10) : null, stmt_balance: m.stmt_balance == null || m.stmt_balance === '' ? null : Number(m.stmt_balance) });

export function useRecon() {
  const { period, scope, ix, ledger, reconAccounts, reconAccountsLoading, reconAccountsDown, liabilityRecons, liabilityDown } = useDash();
  const st = useTableState();
  const banks = useTable('banks');
  const recons = useTable('recons');
  const marksRaw = useTable('reconMarks');
  const latestRaw = useTable('reconMarksLatest');
  const { all: loans } = useLoans();
  const holdingsRaw = useTable('holdings');
  const rows = useMemo(() => {
    const bal = ledger ? balancesAt(ledger, period) : new Map();
    const list = reconList({
      period, scope, ix, banks, loans,
      marks: marksRaw.map(markRow),
      latestMarks: latestRaw.map(markRow),
      glAccounts: reconAccounts,
      recons: recons.map((r) => ({ ...r, difference: n(r.difference), ending_balance: n(r.ending_balance) })),
      holdings: holdingsRaw.map((h) => ({ ...h, market_value: n(h.market_value) })),
      glBalance: (id) => bal.get(id) ?? 0,
      glCode: (id) => ledger?.accounts.get(id)?.gl ?? '',
    });
    // Loans reconciled in Nexus (10/27, item 09) read like bank accounts.
    return applyLiabilityRecons(list, { period, status: liabilityRecons, loans });
  }, [period, scope, ix, ledger, banks, recons, loans, holdingsRaw, marksRaw, latestRaw, reconAccounts, liabilityRecons]);
  const reconciled = rows.filter((r) => r.status === 'Reconciled').length;
  return { rows, reconciled, remaining: rows.length - reconciled, behind: rows.filter((r) => r.status === 'Behind' || r.status === 'Difference').length, isLoading: st.isLoading || reconAccountsLoading, incomplete: !!(reconAccountsDown || liabilityDown),
    // What a partly read list has to say for itself.
    missing: reconAccountsDown ? 'The bank and card accounts could not be read, so they are not in this list.' : liabilityDown ? 'The loans reconciled in Nexus could not be read, so a reconciled loan may show as behind.' : '',
    failed: st.failed };
}

export function useNotes() {
  const notes = useTable('notes');
  return {
    commentary: notes.find((x) => x.kind === 'commentary') ?? null,
    flux: useMemo(() => new Map(notes.filter((x) => x.kind === 'flux').map((x) => [x.note_key, x])), [notes]),
  };
}

/**
 * A typed draft over a saved text, kept per period (11/12/2026): switching
 * months, opening another tab or a newer save arriving never overwrites what was typed. `stale`:
 * the saved text changed after the draft began (someone else saved).
 */
export function usePeriodDraft(period, saved, savedAt) {
  const [drafts, setDrafts] = useKeptState('commentary', {});
  const d = drafts[period];
  const base = saved ?? '';
  const at = savedAt ?? null;
  const set = (text) => setDrafts((all) => ({ ...all, [period]: { text, at: all[period] ? all[period].at : at } }));
  const discard = () => setDrafts((all) => { const next = { ...all }; delete next[period]; return next; });
  return { value: d ? d.text : base, dirty: !!d && d.text !== base, stale: !!d && d.at !== at, set, discard };
}

export function useActivity(limit = 10) {
  const st = useTableState();
  return { rows: useTable('activity').slice(0, limit), ...st };
}

/** `feed` null = not known (no tables, or the accounting app sent none), never "nothing to code". */
export function useFeed() {
  const { tables } = useDash();
  return { feed: tables?.feed ?? null, ...useTableState() };
}

/** Views stay usable when the shared tables failed (`failed`): the role views fall back to their defaults, read only. */
export function useViews() {
  const { tablesLoading, tablesDown } = useDash();
  const raw = useTable('views');
  return { views: useMemo(() => raw.map((v) => ({ ...v, sort: n(v.sort), widgets: Array.isArray(v.widgets) ? v.widgets : [] })), [raw]), isLoading: tablesLoading, failed: !!tablesDown };
}

/** Month-by-month totals for the loaded window with the partner-entity cash split. */
export function useTrend() {
  const { ledger, ledgerNc, scope, ix, ncPending } = useDash();
  return useMemo(() => {
    if (!ledger) return [];
    const totals = monthTotals(ledger);
    const nc = ledgerNc ? cashTrend(ledgerNc) : null;
    // The partner entities' own ledger is not in (on its way, or it could not be read): the
    // split is not known - never "all of it is controllable".
    if (ncPending) return totals.map((t) => ({ ...t, ncCash: null, ctlCash: null }));
    const allNc = scope === 'NC' || (!['ALL', 'CTL', 'NC'].includes(scope) && ix.isPartner(scope));
    return totals.map((t, i) => { const ncCash = nc ? nc[i] : allNc ? t.cash : 0; return { ...t, ncCash, ctlCash: t.cash - ncCash }; });
  }, [ledger, ledgerNc, scope, ix, ncPending]);
}

export function useCashPlan() {
  const { ledger, period, scenarioId } = useDash();
  const { loans } = useLoans();
  return useMemo(() => (ledger ? cashPlan(ledger, loans, period, SCENARIOS[scenarioId]) : null), [ledger, loans, period, scenarioId]);
}

export function useRunway() {
  const { lines, cashSplit, fromKey, period } = useDash();
  const { loans } = useLoans();
  const { mv } = useHoldings();
  // A MONTH of fixed obligations (12/10/2026): with a range picked, `lines` is
  // the whole window, so its ledger part is averaged over the window's months -
  // before, Jan - Nov read as eleven months of payroll "a month". The loans'
  // principal share is already monthly.
  const n = Math.max(1, monthsBetween(fromKey, period).length);
  const fixed = useMemo(() => fixedMonthly(lines, []) / n + fixedMonthly([], loans), [lines, loans, n]);
  // The scope's own cash: controllable, or the partner entities' under NC (Oct 7).
  const liquid = cashSplit.onHand + mv;
  return { fixed, liquid, months: runwayMonths(liquid, fixed) };
}

export function useForecast13() {
  const { lines, period, cashSplit } = useDash();
  const { loans } = useLoans();
  const { summary } = usePartners();
  const monthlyDist = summary.rows.filter((r) => r.frequency === 'M').reduce((t, r) => t + r.distribution, 0) + summary.nextQuarterly / 3;
  return useMemo(() => forecast13(lines, loans, period, cashSplit.onHand, monthlyDist), [lines, loans, period, cashSplit.onHand, monthlyDist]);
}

/** Six months of cash from the posted budget (Charmi, Sep 23: monthly, not weekly). Null until the ledger is in. */
export function useForecastMonthly() {
  const { ledger, budgetAhead, period, cashSplit } = useDash();
  const { loans } = useLoans();
  const { summary } = usePartners();
  const monthlyDist = summary.rows.filter((r) => r.frequency === 'M').reduce((t, r) => t + r.distribution, 0) + summary.nextQuarterly / 3;
  return useMemo(() => (ledger ? forecastMonthly(ledger, budgetAhead, loans, period, cashSplit.onHand, monthlyDist) : null), [ledger, budgetAhead, loans, period, cashSplit.onHand, monthlyDist]);
}

/**
 * 11/11/2026 (picture 4): the Overview cards with nothing to show yet, and why -
 * { widgetId: reason }. The Overview folds them into one line; a card comes
 * back by itself once its data is there. Nothing while the figures load.
 */
export function useEmptyWidgets() {
  const { loading, cashSplit, budgetAheadDown } = useDash();
  const f = useForecastMonthly();
  const { v, isLoading } = useValuation();
  const { summary } = usePartners();
  if (loading || isLoading || !f) return {};
  const out = {};
  // No cash accounts in scope is a scope message, not a setup gap - the card keeps it.
  if (cashSplit.onHandEntities.length && !f.hasBudget && !budgetAheadDown) out.cashForecast = `no budget from ${f.months[0].slice(5)}/${f.months[0].slice(0, 4)}`;
  if (v.rows.length && v.rows.every((r) => r.capRate == null)) out.valuation = 'no cap rates';
  if (!summary.rows.length) out.partners = 'no investor classes';
  return out;
}

export function useFlux() {
  const { ledger, period } = useDash();
  return useMemo(() => (ledger ? fluxRows(ledger, period) : { rows: [], hasPrior: false }), [ledger, period]);
}

export function usePerf() {
  const { ledger, period, fromKey, m } = useDash();
  return useMemo(() => (ledger ? { tiles: perfTiles(ledger, period, fromKey), variances: variances(ledger, period, fromKey, m), ytd: ytdVariance(ledger, period) } : null), [ledger, period, fromKey, m]);
}

const NO_RECON = [];
export function useAttention() {
  const { period, lines, cashLoading } = useDash();
  // Until the bank and card accounts are in, the list is the loans alone: "30 behind" that was really 89 (12/29/2026).
  const { rows, isLoading, incomplete } = useRecon();
  const recon = isLoading || incomplete ? NO_RECON : rows;
  const reconDown = !isLoading && incomplete;
  const { state: close } = useCloseState();
  const { rows: ic, failed: icDown } = useIntercompany();
  const { down: coverDown } = useLoanCoverage();
  const { loans } = useLoans();
  const { feed } = useFeed();
  const { months, fixed } = useRunway();
  const { isLoading: heldLoading } = useHoldings();
  // No runway is judged until the cash and the investments are both in: before that it reads as nothing left.
  const runway = fixed > 0 && !cashLoading && !heldLoading ? months : null;
  return useMemo(() => {
    const items = attentionItems({ period, recon, reconDown, close, ic, loans, lines, feed, runway });
    // A check that could not run is said, in its own words, after what was found.
    if (icDown) items.push({ severity: 1, text: 'Intercompany balances could not be checked', target: 'ic' });
    if (coverDown) items.push({ severity: 1, text: 'Loan covenants could not be checked', target: 'debt' });
    return items;
  }, [period, recon, reconDown, close, ic, icDown, coverDown, loans, lines, feed, runway]);
}
