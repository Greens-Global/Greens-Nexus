import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { api } from '../../../api';
import { buildLedger, incomeStatementWindow } from '../../../accounting/dashboard/model/ledger';
import { lastClosedKey, mEnd, monthLong, mShort, mStart, monthsBetween, shiftKey } from '../../../accounting/dashboard/model/months';
import { FX_INR_DEFAULT, money } from '../../../accounting/dashboard/model/money';
import { indexEntities, scopeCurrency } from '../../../accounting/dashboard/model/scope';
import { SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';
import { pacificDate } from '../../../lib/pacificToday';

// One provider for the Accounting dashboard tabs (Overview / Cash /
// Performance / Close). It holds the global filters - scope (consolidated,
// controllable, partner entities, or one entity), month, book, scenario - and
// loads the ledger aggregate once for 13 months; every widget derives from it.
// Data comes from the accounting app through the backend proxy
// (backend/routers/accounting_dashboard.py); Nexus never opens the accounting
// database. The calculation modules under accounting/dashboard/model are the
// same ones the accounting app runs, compiled to plain JavaScript.

const Ctx = createContext(null);

/** True when the books could not be read (11/11/2026): LoadingBox then says
 * "Could not load" instead of waiting forever. False outside the provider. */
export function useBooksDown() {
  return !!useContext(Ctx)?.down;
}

export function useDash() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useDash must be used inside DashProvider');
  return c;
}

/** Months loaded behind the selected one: trailing 12 plus the same month last year. */
export const WINDOW_MONTHS = 13;
/** Months of budget loaded AHEAD of the selected month for the cash forecast. */
export const FORECAST_MONTHS = 6;
/** Runway the Liquidity Runway tile measures against (months of fixed obligations). */
export const RUNWAY_TARGET_MONTHS = 6;

// First month to load: a year before the range starts, and never later than
// January of the prior year so "Net Income YTD vs prior year" has every
// prior-year month it needs (Priyanka, Sep 23). Mirrors the accounting app.
export function windowStart(fromKey) {
  const trailing = shiftKey(fromKey, WINDOW_MONTHS - 1);
  const priorJan = `${Number(fromKey.slice(0, 4)) - 1}-01`;
  return trailing < priorJan ? trailing : priorJan;
}
const KEY = 'acct-dash';
const LS = 'nexus-accounting-dashboard';

const readLS = () => { try { return JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch { return {}; } };
const writeLS = (patch) => { try { localStorage.setItem(LS, JSON.stringify({ ...readLS(), ...patch })); } catch { /* private mode */ } };
const validMonth = (s) => (typeof s === 'string' && /^\d{4}-\d{2}$/.test(s) ? s : null);

const NO_LIABILITY = {};
const NO_ROWS = [];
const rowsOf = (d) => (d && Array.isArray(d.rows) ? d.rows : []);
const n = (v) => Number(v ?? 0);

/** The last sync failed, or none has finished for an hour and a half (they run
 *  every 30 minutes): the figures are older than people expect. */
export function isLedgerBehind(sync, now = Date.now()) {
  if (!sync?.last_success_at) return false;
  return sync.last_sync_ok === false || now - new Date(sync.last_success_at).getTime() > 90 * 60_000;
}

/**
 * The months to open on: the last closed month, unless an OLDER one was picked
 * by hand. The screen used to save whatever month it was showing, so one visit
 * in November kept it on October for good (01/01/2027); `period` / `from` from
 * then are not read.
 */
export function openingRange(saved, lastClosed) {
  const to = validMonth(saved?.picked?.to);
  const from = validMonth(saved?.picked?.from);
  if (!to || to > lastClosed || saved.picked.newest === true) return { from: from && saved?.picked?.newest === true && to === lastClosed && from <= to ? from : lastClosed, to: lastClosed };
  return { from: from && from <= to ? from : to, to };
}

/** `canEdit`: an editor on the Accounting grant. Anyone else reads; nothing here writes for them. */
export function DashProvider({ children, canEdit = false }) {
  const qc = useQueryClient();
  const saved = useMemo(() => readLS(), []);
  const lastClosed = lastClosedKey(pacificDate());
  const [scopeRaw, setScopeState] = useState(saved.scope || 'ALL');
  // The selected run of months: `to` is the anchor month every monthly figure
  // (close, cash plan) uses; `from` equals `to` for a single month.
  const [range, setRangeState] = useState(() => openingRange(saved, lastClosed));
  const period = range.to;
  const fromKey = range.from;
  // Moving the end month keeps the range's length (a quarter stays a quarter).
  const setPeriod = useCallback((k) => setRangeState((r) => ({ from: shiftKey(k, monthsBetween(r.from, r.to).length - 1), to: k })), []);
  const setRange = useCallback((f, t) => setRangeState({ from: f <= t ? f : t, to: t }), []);
  const isRange = fromKey !== period;
  const periodLabel = isRange ? `${mShort(fromKey)} - ${mShort(period)}` : monthLong(period);
  const [book, setBookState] = useState(['accrual', 'cash', 'all'].includes(saved.book) ? saved.book : 'accrual');
  const [scenarioId, setScenarioState] = useState(SCENARIOS[saved.scenario] ? saved.scenario : 'base');
  const [view, setViewState] = useState(saved.view || 'principal');
  const setScope = useCallback((s) => { setScopeState(s); writeLS({ scope: s }); }, []);
  const setBook = useCallback((b) => { setBookState(b); writeLS({ book: b }); }, []);
  const setScenario = useCallback((s) => { setScenarioState(s); writeLS({ scenario: s }); }, []);
  const setView = useCallback((v) => { setViewState(v); writeLS({ view: v }); }, []);
  useEffect(() => { writeLS({ picked: { from: fromKey, to: period, newest: period === lastClosed }, period: undefined, from: undefined }); }, [period, fromKey, lastClosed]);

  // Load from a year before the range starts (and from January of the prior
  // year at the latest): trailing 12 for the end month, the same months last
  // year for the whole range, and the full prior year-to-date.
  const from = mStart(windowStart(fromKey));
  const to = mEnd(period);
  // The budget for the six months after the selected one: the cash forecast.
  const aheadFrom = mStart(shiftKey(period, -1));
  const aheadTo = mEnd(shiftKey(period, -FORECAST_MONTHS));
  const periodOptions = useMemo(() => monthsBetween(shiftKey(lastClosed, 23), lastClosed).reverse(), [lastClosed]);

  // Oct 7 (Priyanka: "Refresh does nothing"): while a Refresh runs, every
  // dashboard read asks the backend for fresh figures (fresh=1) instead of
  // its short cache. Normal loads keep the cache.
  const freshRef = useRef(false);
  const fr = () => freshRef.current;
  const entitiesQ = useQuery({ queryKey: [KEY, 'entities'], queryFn: () => api.getAccountingDashEntities(fr()).then(rowsOf), staleTime: 5 * 60_000 });
  const entities = entitiesQ.data ?? NO_ROWS;
  const ix = useMemo(() => indexEntities(entities), [entities]);
  const hasPartners = entities.some((e) => e.is_partner);
  // Oct 7 (Neil, comment 7): no entity is flagged as a partner one (none of
  // the live ledger's are yet), so "Partner Entities Only" could only show
  // zeros - the option is hidden and a remembered choice reads as All Entities.
  const scope = scopeRaw === 'NC' && entitiesQ.isSuccess && entities.length > 0 && !hasPartners ? 'ALL' : scopeRaw;
  const wantNc = hasPartners && scope === 'ALL';
  /** Every entity in the scope is a partner (non-controllable) one: the NC group or one partner entity. */
  const ncOnly = scope === 'NC' || (!['ALL', 'CTL'].includes(scope) && ix.isPartner(scope));

  const normalizeMonthly = (d) => ({
    ...d,
    accounts: d.accounts ?? [],
    rows: (d.rows ?? []).map((r) => ({ a: r.a, m: r.m, d: n(r.d), c: n(r.c) })),
    open: (d.open ?? []).map((r) => ({ a: r.a, b: n(r.b) })),
  });
  const monthlyQ = useQuery({ queryKey: [KEY, 'monthly', scope, from, to, book], queryFn: () => api.getAccountingDashLedger(scope, from, to, book, fr()).then(normalizeMonthly), staleTime: 60_000 });
  const monthlyNcQ = useQuery({ queryKey: [KEY, 'monthly', 'NC', from, to, book], queryFn: () => api.getAccountingDashLedger('NC', from, to, book, fr()).then(normalizeMonthly), staleTime: 60_000, enabled: wantNc });
  // The budget of the SAME entities as the actuals beside it (01/01/2027). An
  // answer that names no scope is every entity's budget: under one entity it
  // is not that entity's, so it is not shown against its figures.
  const budgetRows = (d) => (scope !== 'ALL' && d?.scope !== scope ? NO_ROWS : rowsOf(d).map((r) => ({ account_id: r.account_id, month: r.month, amount: n(r.amount) })));
  const budgetQ = useQuery({ queryKey: [KEY, 'budget', scope, from, to, book], queryFn: () => api.getAccountingDashBudget(scope, from, to, book, fr()).then(budgetRows), staleTime: 30_000 });
  const budgetAheadQ = useQuery({ queryKey: [KEY, 'budget', scope, aheadFrom, aheadTo, book], queryFn: () => api.getAccountingDashBudget(scope, aheadFrom, aheadTo, book, fr()).then(budgetRows), staleTime: 30_000 });
  const cashEntitiesQ = useQuery({ queryKey: [KEY, 'cash-entities', scope, to, book], queryFn: () => api.getAccountingDashCashEntities(scope, to, book, fr()).then((d) => rowsOf(d).map((r) => ({ ...r, balance: n(r.balance), is_partner: !!r.is_partner }))), staleTime: 60_000 });
  // Bank and card GL accounts per entity with their period-end balance: the reconciliation list (Charmi, Sep 23).
  const reconAccountsQ = useQuery({ queryKey: [KEY, 'recon-accounts', scope, to, book], queryFn: () => api.getAccountingDashReconAccounts(scope, to, book, fr()).then((d) => rowsOf(d).map((r) => ({ ...r, kind: r.kind === 'card' ? 'card' : 'bank', is_partner: !!r.is_partner, balance: n(r.balance), entity: r.entity ?? '', entity_name: r.entity_name ?? '' }))), staleTime: 60_000 });
  const noiMonthQ = useQuery({ queryKey: [KEY, 'noi', mStart(period), to, book], queryFn: () => api.getAccountingDashNoi(mStart(period), to, book, fr()).then(rowsOf), staleTime: 60_000 });
  const noiT12Q = useQuery({ queryKey: [KEY, 'noi', mStart(shiftKey(period, 11)), to, book], queryFn: () => api.getAccountingDashNoi(mStart(shiftKey(period, 11)), to, book, fr()).then(rowsOf), staleTime: 5 * 60_000 });
  const tablesQ = useQuery({ queryKey: [KEY, 'tables', period], queryFn: () => api.getAccountingDashTables(period, fr()), staleTime: 10_000, refetchInterval: 60_000 });
  // Mortgages, loans and credit lines reconciled in Nexus (10/27, item 09): per
  // loan, this month's record and the last reconciled month. Nexus's own table,
  // not the accounting app's. A failed read is said (01/01/2027): an empty one read as
  // "none reconciled".
  const liabilityQ = useQuery({ queryKey: [KEY, 'liability-recons', period], queryFn: () => api.getLiabilityRecons(period).then((d) => d?.loans || {}), staleTime: 30_000 });

  // First run for the company: seed the close plan, calendar, cap rates and role views once.
  const seeded = useRef(false);
  useEffect(() => {
    const t = tablesQ.data;
    if (!canEdit || seeded.current || !t) return;
    if ((t.closeTasks ?? []).length && (t.views ?? []).length) return;
    seeded.current = true;
    api.accountingDashAction('seed').then(() => qc.invalidateQueries({ queryKey: [KEY, 'tables'] })).catch(() => {});
  }, [tablesQ.data, qc, canEdit]);

  const ledger = useMemo(() => (monthlyQ.data ? buildLedger(monthlyQ.data, budgetQ.data ?? []) : null), [monthlyQ.data, budgetQ.data]);
  const ledgerNc = useMemo(() => (wantNc && monthlyNcQ.data ? buildLedger(monthlyNcQ.data, []) : null), [wantNc, monthlyNcQ.data]);
  const lines = useMemo(() => (ledger ? incomeStatementWindow(ledger, fromKey, period) : []), [ledger, fromKey, period]);

  const cashEntities = useMemo(() => cashEntitiesQ.data ?? [], [cashEntitiesQ.data]);
  const cashSplit = useMemo(() => {
    const ctlEntities = cashEntities.filter((e) => !e.is_partner);
    const ncEntities = cashEntities.filter((e) => e.is_partner);
    const ctl = ctlEntities.reduce((t, e) => t + e.balance, 0);
    const nc = ncEntities.reduce((t, e) => t + e.balance, 0);
    // Cash on hand for the scope: the controllable cash, except when every
    // entity in the scope is a partner one - then that is all there is
    // (Oct 7, Neil comment 7: NC showed $0 / "0 entities").
    const onHand = ncOnly ? nc : ctl;
    const onHandEntities = ncOnly ? ncEntities : ctlEntities;
    return { ctl, nc, total: ctl + nc, ctlEntities, ncEntities, ncOnly, onHand, onHandEntities };
  }, [cashEntities, ncOnly]);

  const inScopeRow = useCallback((code) => {
    if (scope === 'ALL') return true;
    if (scope === 'CTL') return !ix.isPartner(code);
    if (scope === 'NC') return !!code && ix.isPartner(code);
    return ix.rootOf(code) === scope;
  }, [scope, ix]);
  const noiRows = useMemo(() => rowsOf({ rows: noiMonthQ.data }).filter((r) => inScopeRow(r.code)).map((r) => ({ code: r.code, name: r.name || r.code || 'No entity', assetType: r.asset_type || '', isPartner: !!r.is_partner, revenue: n(r.revenue), expense: n(r.expense), noi: n(r.revenue) - n(r.expense) })).sort((a, b) => b.noi - a.noi), [noiMonthQ.data, inScopeRow]);
  // The trailing 12 months' NOI per entity with an asset type, in scope: the rows
  // the Valuation card's T12 NOI adds up by asset class (12/10/2026: each class
  // opens its entities, each entity its Income Statement). No new read.
  const noiT12Rows = useMemo(() => rowsOf({ rows: noiT12Q.data }).filter((r) => r.asset_type && inScopeRow(r.code))
    .map((r) => ({ code: r.code, name: r.name || r.code || 'No entity', assetType: r.asset_type, revenue: n(r.revenue), expense: n(r.expense), noi: n(r.revenue) - n(r.expense) })), [noiT12Q.data, inScopeRow]);
  const noiT12ByType = useMemo(() => {
    const out = new Map();
    for (const r of noiT12Rows) out.set(r.assetType, (out.get(r.assetType) ?? 0) + r.noi);
    return out;
  }, [noiT12Rows]);

  const currency = scopeCurrency(ix, scope);
  // `report: true` (11/11/2026, picture 4): a table cell in the Reports statements' format -
  // "10,119,967.00", negatives in parentheses, no dollar sign (rupees keep their sign).
  const m = useCallback((v, { report, ...opts } = {}) => (report
    ? money(v, { currency, fx: FX_INR_DEFAULT, cents: true, paren: true }).replace('$', '')
    : money(v, { currency, fx: FX_INR_DEFAULT, ...opts })), [currency]);

  const tables = tablesQ.data ?? null;
  const invalidate = useCallback((subject) => qc.invalidateQueries({ queryKey: subject ? [KEY, subject] : [KEY] }), [qc]);
  // Refresh: every dashboard query again with fresh=1, then "Updated 2:41 PM".
  const [updatedAt, setUpdatedAt] = useState(null);
  const refetchAll = useCallback(async () => {
    freshRef.current = true;
    try { await qc.invalidateQueries({ queryKey: [KEY] }); } finally { freshRef.current = false; }
    qc.invalidateQueries({ queryKey: ['acct-loan-coverage'] });   // slow (a minute on a cold ledger): the button does not wait for it
    // "Updated 2:41 PM" only when every figure on the screen was read.
    if (!qc.getQueryCache().findAll({ queryKey: [KEY], type: 'active' }).some((q) => q.state.status === 'error')) setUpdatedAt(new Date());
  }, [qc]);
  const fetching = useIsFetching({ queryKey: [KEY] }) > 0;
  // When the accounting app last pulled the ledger from Intacct, if it says.
  // Refresh cannot read newer figures than that.
  const t0 = tablesQ.data;
  // The accounting app reports it as `sync.last_success_at` on the tables read.
  const ledgerSyncedAt = t0?.sync?.last_success_at ?? t0?.lastSyncAt ?? null;
  const ledgerBehind = isLedgerBehind(t0?.sync);
  /** One write to the accounting app; the shared tables refetch after it. */
  const act = useCallback(async (op, payload = {}) => {
    const r = await api.accountingDashAction(op, payload);
    await qc.invalidateQueries({ queryKey: [KEY, 'tables'] });
    if (op === 'row-save' || op === 'row-delete') await qc.invalidateQueries({ queryKey: [KEY, 'entities'] });
    return r;
  }, [qc]);

  // Memoized (11/11/2026, speed pass): the Accounting view re-renders on every
  // keystroke in the header search; a fresh value each time redrew every widget.
  const budgetAhead = budgetAheadQ.data ?? NO_ROWS;
  const reconAccounts = reconAccountsQ.data ?? NO_ROWS;
  const liabilityRecons = liabilityQ.data ?? NO_LIABILITY;
  const { refetch: refetchMonthly } = monthlyQ;
  const { refetch: refetchTables } = tablesQ;
  const refetch = useCallback(() => { refetchMonthly(); refetchTables(); }, [refetchMonthly, refetchTables]);
  const tablesLoading = tablesQ.isLoading;
  const reconAccountsLoading = reconAccountsQ.isLoading;
  const reconAccountsDown = !!reconAccountsQ.error && !reconAccountsQ.data;
  // The ledger or the entity list failed and nothing was ever read (11/11/2026,
  // Neil approved picture 13): every figure would be a zero, so each one stays
  // in its loading state, which then reads "Could not load", never "$0".
  const failed = (q) => !!(q.error && !q.data);
  const down = failed(monthlyQ) || failed(entitiesQ);
  const loading = monthlyQ.isLoading || entitiesQ.isLoading || down;
  // The side reads (11/12/2026 UX pass): a failed one is "Could not load" on
  // the widgets that read it, never $0, "0 entities" or "all done".
  const cashDown = failed(cashEntitiesQ);
  const cashLoading = cashEntitiesQ.isLoading || cashDown;
  const noiDown = failed(noiMonthQ);
  const noiLoading = noiMonthQ.isLoading || noiDown;
  const tablesDown = failed(tablesQ);
  const noiT12Down = failed(noiT12Q);
  const noiT12Loading = noiT12Q.isLoading || noiT12Down;
  // A budget that could not be read is never "no budget".
  const budgetDown = failed(budgetQ);
  const budgetAheadDown = failed(budgetAheadQ);
  const ncDown = wantNc && failed(monthlyNcQ);
  const ncPending = wantNc && !monthlyNcQ.data;
  const liabilityDown = failed(liabilityQ);
  const error = monthlyQ.error || entitiesQ.error || tablesQ.error || cashEntitiesQ.error || noiMonthQ.error
    || budgetQ.error || budgetAheadQ.error || noiT12Q.error || (wantNc ? monthlyNcQ.error : null) || reconAccountsQ.error || liabilityQ.error || null;
  const monthly = monthlyQ.data;
  const value = useMemo(() => ({
    scope, hasPartners, period, fromKey, isRange, periodLabel, book, scenarioId, view, setScope, setPeriod, setRange, setBook, setScenario, setView, lastClosed, periodOptions,
    ix, entities, currency, m,
    monthly, ledger, ledgerNc, lines, budgetAhead, cashEntities, cashSplit, noiRows, noiT12ByType, noiT12Rows,
    reconAccounts, reconAccountsLoading, reconAccountsDown,
    liabilityRecons,
    tables, tablesLoading, tablesDown,
    cashLoading, cashDown, noiLoading, noiDown, noiT12Loading, noiT12Down,
    budgetDown, budgetAheadDown, ncDown, ncPending, liabilityDown,
    down,
    loading,
    error,
    refetch,
    refetchAll, fetching, updatedAt, ledgerSyncedAt, ledgerBehind, invalidate, act,
  }), [scope, hasPartners, period, fromKey, isRange, periodLabel, book, scenarioId, view, setScope, setPeriod, setRange, setBook, setScenario, setView, lastClosed, periodOptions,
    ix, entities, currency, m, monthly, ledger, ledgerNc, lines, budgetAhead, cashEntities, cashSplit, noiRows, noiT12ByType, noiT12Rows,
    reconAccounts, reconAccountsLoading, reconAccountsDown, liabilityRecons, tables, tablesLoading, tablesDown, cashLoading, cashDown, noiLoading, noiDown, noiT12Loading, noiT12Down, budgetDown, budgetAheadDown, ncDown, ncPending, liabilityDown, down, loading, error, refetch,
    refetchAll, fetching, updatedAt, ledgerSyncedAt, ledgerBehind, invalidate, act]);
  return (
    <Ctx.Provider value={value}>
      {error ? (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 10px', padding: '8px 12px', borderRadius: 8, border: '1px solid var(--warn-fg)', background: 'var(--warn-bg)', color: 'var(--warn-fg)', fontSize: 13 }}>
          <AlertTriangle size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, color: 'var(--text-primary)' }}>
            {down ? 'The books could not be reached, so no figures are shown. Nothing here is a real zero.'
              : 'Some figures could not be loaded. Retry to read them again.'}
          </span>
          <button type="button" className="secondary-btn" onClick={refetchAll} disabled={fetching} style={{ padding: '4px 10px', fontSize: 13 }}>
            <RefreshCw size={12} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />{fetching ? 'Trying...' : 'Retry'}
          </button>
        </div>
      ) : null}
      {children}
    </Ctx.Provider>
  );
}
