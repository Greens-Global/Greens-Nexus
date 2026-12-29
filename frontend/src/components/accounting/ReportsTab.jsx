import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAcctFullScreen } from './fullScreen';
import { Check, FolderUp, Funnel, Loader2, Mail, Maximize2, Minimize2, Pencil, RotateCcw, Search, Share2, ChevronDown, ChevronRight, Trash2, X } from 'lucide-react';
import { api } from '../../api';
import { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { identityKey } from '../../lib/offline/identity';
import { useNameResolver } from '../../lib/useNameResolver';
import { keepReport, keptReport } from './reportKeep';
import { useIsMobile } from '../../lib/useIsMobile';
import LedgerSearch from './LedgerSearch';
import EntryDetail from './EntryDetail';
import SavedReportsManager from './SavedReportsManager';
import SendReportDialog from './SendReportDialog';
import { linesFile } from './linesExport';
import { clearParkedReport, peekParkedReport, takePendingDrill } from './drill';
import { isBuilderConfig } from './builderModel';
import { useAccountingPrefs } from './prefs';
import { readRefresh, saveRefresh } from '../../lib/refreshState';
import { TRIAL_BALANCE_DEFAULT_BOOK } from './assumptions';
import { useColumnWidths, useCustomizePrefs } from './tableHooks';
import Amount, { Figure } from './Amount';
import { WarnMark } from './warnMark';
import { FLOW_REPORTS, flowColumns, flowDefaultKey, flowOffered } from './flowModel';
import {
  AccountsPicker, BarMore, ClearButton, ColumnResizer, CustomizeButton, DENSITIES, EntitiesPicker, ExportMenu, FiltersButton, MemorizeButton, OpFilter, Pager, PeriodStepper,
  SavedReportsMenu, Toggle, control, ControlBar, SyncButton, fitSelect, widest,
} from './reportControls';
import { useTableSync } from './tableSync';
import { Panels, preloadPanels } from './tableView/load';
import { distinctValues, pickHit } from './tableView/model';
import {
  EMPTY_DIMS, FLUX_AMOUNT_TARGETS, FLUX_STATUS_FILTERS, NUM_OPS, POPOVER_DIMS, REPORTS, activeColumns, bookOptions, canBothBooks, canPickAccounts, canPickBook, canUseDims, cellHow, cellText, columnModes, columnsForPicks, csvFileName, csvRows,
  reportTitle, defaultConfig, downloadBlob, downloadCsv, entityText, filterChips, filterFlux, fluxAmountOn, fluxNoteOf, hideInactive, hideZeroCash, iso, numberFilterHit, STATEMENT_KEYS, periodText, presetLabel, reportDef, reportNote, reportPages, resolveConfig, runReport, setUserBooks, withFluxNotes,
  viewConfig, periodOf, ACTIVITY_REPORTS, activityConfig, isActivity, needsEntityList, countDims,
} from './reportModel';

// A report heading's funnel: the Accounting tables' value list (tableView's
// panel, loaded on first use), over the report's lines (Priyanka, 11/05/2026).
function HeadFunnel({ view, col }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  if (!col) return null;
  const p = view.state.picks[col.key];
  const on = !!p && (Array.isArray(p.in) || (Array.isArray(p.out) && p.out.length > 0));
  return (
    <span ref={ref} style={{ display: 'inline-flex' }}>
      <button type="button" className={`acct-vh-funnel acct-report-funnel${on ? ' on' : ''}`} onClick={() => { preloadPanels(); setOpen((o) => !o); }} onPointerEnter={preloadPanels}
        aria-haspopup="dialog" aria-expanded={open} aria-label={`Filter ${col.label} by value${on ? ' (on)' : ''}`} title={on ? `${col.label} is filtered` : `Pick ${col.label} values to show`}>
        <Funnel size={11} />
      </button>
      {open && (
        <Suspense fallback={null}>
          <Panels kind="values" view={view} col={col} anchor={ref} onClose={() => setOpen(false)} onKind={() => setOpen(false)} />
        </Suspense>
      )}
    </span>
  );
}

// 12/10/2026 (Neil): the Flow view of a report that is money moving, loaded on first use.
const FlowView = lazy(() => import('./FlowView'));
// 10/27 item 17: Spend by Vendor's own Vendors button - the Filters vendor list on its own.
const VENDOR_KINDS = POPOVER_DIMS.filter((k) => k.key === 'vendor');

// 10/30 (Charmi: "While selecting Income St by Customer, I do not see the
// ability to select a specific customer"; Neil: the filters must be VISIBLE
// on the screens, not only behind the Filters funnel): a report whose
// columns are a dimension carries that dimension's own picker on the bar,
// named for it - the same narrowing Filters does, one click closer.
const DIM_COL_KINDS = Object.fromEntries(
  [['customer', 'Customers'], ['project', 'Jobs'], ['department', 'Departments'],
    ['vendor', 'Vendors'], ['employee', 'Employees'], ['item', 'Items']]
    .map(([kind, label]) => [kind, { label, kinds: POPOVER_DIMS.filter((k) => k.kind === kind) }]),
);

// Accounting -> Reports. Pull any statement for any entity straight from the
// ledger without opening Nexus Accounting: Income Statement, Balance Sheet,
// Trial Balance, Cash Position. Read-only, served by the accounting app's
// internal API through the backend proxy (the Accounting grant is the gate,
// and a person limited to certain entities only ever reads those).
//
// Sep 25 (Neil, Charmi): the screen works like the accounting app's Reports
// page and like Intacct. ONE slim row of dropdowns - report, period,
// comparison, book (accrual, cash, or both side by side), entities
// (searchable, several at once), every other dimension behind "Dimensions",
// the memorized reports - so the statement starts high on the page. Nothing
// to refresh by hand: the report follows the controls. "Memorize" keeps the
// view under a name.
//
// Sep 29 (Visesh, from the same call: "the reports are better there"): the
// row now carries every filter the accounting app's Reports page has - the
// period stepper with its arrows, Columns (Total Only, By Month, By Quarter,
// By Entity, By Vendor ... vs Prior Year), departments and accounts as their
// own dropdowns, Customize, full screen - and the figures line above the
// statement (Revenue, Expenses, Net Income, Net Margin).
//
// The search box is the global search (Neil, Sep 17): type a vendor, a
// customer, an invoice number or an amount and every posted line containing
// it replaces the report. Every account amount on a report is a drill-down
// into the same view - the lines behind that number, for that column's
// period, book and entity. Since 09/30 the other Accounting tabs carry the
// same box (`search` prop): typing there lands here with the words typed.
// Oct 6 (Neil: "search bar should always be on the top right in the entire
// accounting module"): the Accounting header's box at the top right is THE
// search on every tab, this one included - it drives `searchText` through
// `onSearchText`, and `onWaiting` lights its spinner. Reports draws its own
// box only when used on its own (no `onSearchText`) or filling the screen,
// where the header is out of sight.
//
// Sep 30 (Charmi and Neil, call of 09/29): Entities, Filters (departments
// inside), then Accounts last (Charmi, 10/02: "keep accounts as the last
// tab"); the Columns dropdown is labeled; the filters in force sit under the
// title as chips that come off in one click; zero balances are hidden unless
// Customize shows them; one Export menu.
//
// Figures (Charmi, 09/30): every number goes through <Amount /> - tabular
// Inter, two decimals, a negative in parentheses that stand outside the
// digit column (the reserved ) slot), a zero as a dash on the statement -
// and copying cells puts raw numbers on the clipboard.
//
// Oct 2 (Charmi, Neil): two or more picks in a filter become one column per
// pick plus a Total (Columns reads "By Employee (2 picked)"); EVERY figure -
// section totals, subtotals, Net Income, a trial balance or ledger balance,
// a bucket column - opens the lines behind it; Filters gets Journals;
// Customize gets historical accounts; the drill-down scrolls with the page;
// and Flux Analysis is a report of its own, with an Explanation per account
// kept in Nexus.

// CR-06 (Charmi / Neil, 23 Oct: "Trial should be for both"): the Trial
// Balance offers Accrual, Cash and the two side by side; opened from the
// menu it starts on TRIAL_BALANCE_DEFAULT_BOOK.
const openingBook = (report) => (report === 'trial-balance' ? { book: TRIAL_BALANCE_DEFAULT_BOOK } : {});

// What a memorized report keeps: the controls, never the figures. A named
// period is kept by name so it moves with the calendar.
const storable = (c) => ({
  report: c.report, preset: c.preset, ...(c.preset === 'custom' ? { from: c.from, to: c.to } : {}),
  ...(c.asofToday === false ? { asof: c.asof, asofToday: false } : {}),
  // A trial balance says which it is: one saved without it is a range (before 10/22).
  ...(c.report === 'trial-balance' ? { tbPeriod: c.tbPeriod } : {}),
  book: c.book, cols: c.cols, entities: c.entities, dims: c.dims,
  ...(c.accounts?.length ? { accounts: c.accounts } : {}), ...(c.showZero ? { showZero: true } : {}),
  // Table or Flow (12/10/2026): a memorized report opens the way it was kept.
  ...(c.chart === 'flow' && flowOffered(c.report) ? { chart: 'flow' } : {}),
  ...(c.report === 'flux' ? { fluxPct: c.fluxPct, fluxAmount: c.fluxAmount, ...(c.fluxStatus && c.fluxStatus !== 'all' ? { fluxStatus: c.fluxStatus } : {}), ...(fluxAmountOn(c.fluxFilter) ? { fluxFilter: c.fluxFilter } : {}) } : {}),
});
// What the ledger is read for: the view filters on the lines (the flux
// review state) narrow what is on screen and never re-read the ledger.
const VIEW_ONLY = new Set(['fluxStatus', 'fluxFilter', 'chart']);
const runnable = (c) => Object.fromEntries(Object.entries(storable(c)).filter(([k]) => !VIEW_ONLY.has(k)));
const sameView = (a, b) => JSON.stringify(storable(a)) === JSON.stringify(storable(b));

export default function ReportsTab({ canEdit = true, search = null, searchText: outerText = '', onSearchText = null, onWaiting = null, report = null, view = null, link = null, onReportChange = null }) {
  // Oct 14 (Urmi): `report` opens a statement straight from the Reporting menu.
  // Oct 22 (Neil): `view` opens it on a quick view (REPORT_VIEWS) - T12, YTD vs
  // Prior Year, Budget vs. Actual MTD - with the period and columns set.
  // Oct 22 (item 07): `link` opens Credit Card / Bank Activity on one account
  // (parseActivitySub - Dashboard > Overview > Account Reconciliations).
  // Oct 23 (item 05): a memorized report opened from the Report Center waits
  // in drill.js and opens here as if picked from Saved Reports.
  const [parked] = useState(() => peekParkedReport(false));
  useEffect(() => { if (parked) clearParkedReport(parked); }, [parked]);
  // Oct 23 (Charmi, item 17): a reload keeps the report, the period, the
  // filters and the narrowed lines - kept per screen (the menu item's report,
  // quick view and linked account) for this browser tab (lib/refreshState).
  const screenKey = `acct.report.${report || ''}|${view || ''}|${link?.account ? JSON.stringify(link) : ''}`;
  const [kept] = useState(() => (parked ? null : readRefresh(screenKey)));
  const [config, setConfig] = useState(() => (parked ? resolveConfig(parked.config)
    : kept?.config ? resolveConfig(kept.config)
    : report ? resolveConfig({ ...defaultConfig(), report, ...openingBook(report), ...viewConfig(view), ...activityConfig(link) }) : defaultConfig()));
  const [entities, setEntities] = useState([]);
  const [limited, setLimited] = useState(false);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [prefs, setPrefs] = useAccountingPrefs();
  const nameOf = useNameResolver();
  const density = DENSITIES.some((d) => d.key === prefs.density) ? prefs.density : 'compact';
  // Full screen: the toolbar and the statement take the whole window. Inside
  // Accounting it is the module's Full Screen (fullScreen.jsx, 12/14/2026 - the
  // header's button and the line with Exit Full Screen); alone, the report keeps its own.
  const moduleFull = useAcctFullScreen();
  const [ownFull, setOwnFull] = useState(false);
  const full = moduleFull ? moduleFull.on : ownFull;
  const setFull = moduleFull ? (fn) => { const next = typeof fn === 'function' ? fn(moduleFull.on) : fn; if (next !== moduleFull.on) moduleFull.toggle(); } : setOwnFull;
  useEffect(() => {
    if (!full || moduleFull) return undefined;
    const onKey = (e) => {
      // Escape closes whatever is open on top first (a dropdown, an entry).
      if (e.key === 'Escape' && !document.querySelector('.modal-overlay, [role="listbox"], [role="dialog"], [role="menu"]')) setFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full, moduleFull]);
  // Oct 7 (items 21 / 32 / 34): Rows per Page and Show Inactive Accounts in
  // Customize; every column drags wider or narrower, saved per report.
  const custom = useCustomizePrefs(['pageSize', 'inactiveAccounts']);
  // The section in hand stays under the column headings while its rows
  // scroll (12/09/2026); the headings' own height - the names can wrap, and
  // the filter boxes sit under them - is where it stops.
  const [tableEl, setTableEl] = useState(null);
  const widths = useColumnWidths(`report:${config.report}`, Number(prefs.accountWidth) ? { __label: Number(prefs.accountWidth) } : {}, { min: 60 });
  const patch = useCallback((p) => setConfig((c) => resolveConfig({ ...c, ...p })), []);
  // The menu picked another statement: show it (a new pick, not an edit).
  useEffect(() => {
    if (report) setConfig((c) => (c.report === report ? c : resolveConfig({ ...c, report, ...openingBook(report), accounts: [] })));
  }, [report]);
  // A quick view picked from the menu: its period and columns, over whatever is set.
  const shownView = useRef(view);
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    const v = viewConfig(view);
    if (v) setConfig((c) => resolveConfig({ ...c, ...v, accounts: [] }));
  }, [view]);
  // Another account linked while the tab is open: its account, entity, period and book.
  const linkKey = link?.account ? JSON.stringify(link) : '';
  const shownLink = useRef(linkKey);
  useEffect(() => {
    if (shownLink.current === linkKey) return;
    shownLink.current = linkKey;
    if (linkKey) setConfig((c) => resolveConfig({ ...c, report: link.report || c.report, ...activityConfig(link) }));
  }, [linkKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // The report on screen changed here (the Report box, a memorized report):
  // tell the bar so the menu lights the right item. Not on the first draw.
  const shownReport = useRef(config.report);
  useEffect(() => {
    if (shownReport.current === config.report) return;
    shownReport.current = config.report;
    if (config.report !== report) onReportChange?.(config.report);
  }, [config.report]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleSection = (key) => setCollapsed((c) => { const n = new Set(c); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  // A journal entry opened from its number on a General Ledger line (item 33).
  const [entry, setEntry] = useState(null);   // { id, no }

  // Books the accounting app lists (item 35: Fair Market, KJE ...), and
  // whether it lists its journals - the Journals filter hides until it does.
  // `booksListed` re-reads the options once the app's list arrives.
  const [booksListed, setBooksListed] = useState(0);
  const [journalsOn, setJournalsOn] = useState(true);
  useEffect(() => {
    let alive = true;
    api.getAccountingBooks?.()
      .then((d) => { if (alive && d?.available) { setUserBooks(d.books); setBooksListed((n) => n + 1); } })
      .catch(() => { /* Accrual / Cash / both, as before */ });
    api.getAccountingJournals?.()
      .then((d) => { if (alive) setJournalsOn(d?.available !== false); })
      .catch(() => { if (alive) setJournalsOn(false); });
    return () => { alive = false; };
  }, []);
  const filterKinds = useMemo(() => (journalsOn ? POPOVER_DIMS : POPOVER_DIMS.filter((k) => k.key !== 'journals')), [journalsOn]);

  // Global search + drill-down. `searchText` is what is typed; `term` follows it
  // after a pause so the ledger is not queried on every keystroke.
  const [ownText, setOwnText] = useState(() => search?.text || '');
  const headerSearch = typeof onSearchText === 'function';
  const searchText = headerSearch ? (outerText || '') : ownText;
  const setSearchText = headerSearch ? onSearchText : setOwnText;
  const [term, setTerm] = useState('');
  // Words typed in another tab's search box arrive here ({ text, nonce }).
  useEffect(() => { if (search?.text) setSearchText(search.text); }, [search?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  // Names behind the codes picked in Filters, for the chips under the title.
  const [dimNames, setDimNames] = useState({});
  const onNames = useCallback((kind, names) => setDimNames((m) => ({ ...m, [kind]: { ...(m[kind] || {}), ...names } })), []);
  const [drill, setDrill] = useState(() => kept?.drill || null);   // { account, accountName, from, to, book, entity?, department?, party? }
  const [searchBusy, setSearchBusy] = useState(false);
  useEffect(() => {
    // Every search that starts runs to its end on the ledger, even when the
    // next keystroke has already replaced it. Two or three characters match a
    // large part of the ledger ("in" is on 619,000 lines), so a short word
    // waits longer for the rest of it to be typed (Sep 29).
    const typed = searchText.trim();
    const t = setTimeout(() => setTerm(typed), typed.length < 4 ? 700 : 350);
    return () => clearTimeout(t);
  }, [searchText]);
  const searching = term.length >= 2 || !!drill;
  // From the first keystroke until the lines are on screen (Charmi, Sep 25:
  // with nothing moving, nobody could tell whether to press Enter).
  const waiting = (searchText.trim().length >= 2 && searchText.trim() !== term) || (searching && searchBusy);
  useEffect(() => { onWaiting?.(waiting); }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps
  const closeSearch = () => { setSearchText(''); setTerm(''); setDrill(null); };
  // Item 07 (10/23): lines opened from another screen (a vendor's record) go
  // Back to that screen, which reopens as it was (drill.js parkDrillReturn).
  const backFromDrill = () => {
    const sub = drill?.back?.sub;
    closeSearch();
    if (sub) window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'accounting', sub } }));
  };
  // UI test 10/23: another statement or quick view picked from the menu closes
  // the ledger lines open from the last one (they were kept with the screen,
  // item 17, and stayed on top of the new report). Not on the first draw, so a
  // reload still brings the lines back.
  const menuPick = useRef(`${report || ''}|${view || ''}`);
  useEffect(() => {
    const now = `${report || ''}|${view || ''}`;
    if (menuPick.current === now) return;
    menuPick.current = now;
    setDrill(null);
  }, [report, view]);
  useEffect(() => { saveRefresh(screenKey, { config: storable(config), drill }); }, [screenKey, config, drill]);
  const toTop = () => window.scrollTo({ top: 0, behavior: 'smooth' });

  // A drill-down asked for from another tab (see drill.js) lands here. So
  // does a search handed over by the dashboard's Find a Transaction tile:
  // the words go in the box and, when a row was tapped there, that entry
  // opens on top of the lines.
  const [initialEntry, setInitialEntry] = useState(null);   // { id, no }
  useEffect(() => {
    const take = (d) => {
      if (!d) return;
      // 11/11/2026: a dashboard total opens the statement on its window (drill.js requestStatement).
      if (d.statement) {
        const s = d.statement;
        setDrill(null);
        patch({ entities: s.entities || [], preset: 'custom', from: s.from, to: s.to, ...(s.book ? { book: s.book } : {}) });
        toTop();
        return;
      }
      // Oct 7: a drill may carry a party ({ kind, code, name }) and report
      // filters (`dims`: vendor, customer, departments, journals ...) - they
      // follow into the lines like the report's own. A drill with none of
      // those is the Find a Transaction tile's search (`q`, Oct 1).
      // 10/27 call, item 17: a total sent from another screen has no account,
      // only its window (`to`) - every line of it, as a total on a statement.
      if (!(d.account || d.party || d.dims || d.to)) {
        if (!d.q) return;
        setDrill(null);
        setSearchText(d.q);
        setTerm(d.q);
        setInitialEntry(d.entryId ? { id: d.entryId, no: d.entryNo || '' } : null);
        toTop();
        return;
      }
      if (Array.isArray(d.entities)) patch({ entities: d.entities });
      else if (d.entity !== undefined) patch({ entities: d.entity ? [d.entity] : [] });
      setDrill({ account: d.account || '', accountName: d.accountName || '', from: d.from || '', to: d.to || iso(new Date()), book: d.book || 'accrual',
        ...(d.party ? { party: d.party } : {}), ...(d.department ? { department: d.department } : {}), ...(d.dims ? { dims: d.dims } : {}), ...(d.back?.sub ? { back: { label: d.back.label || '', sub: d.back.sub } } : {}) });
      toTop();
    };
    take(takePendingDrill());
    const onEvent = (e) => { takePendingDrill(); take(e.detail); };
    window.addEventListener('nexus:accounting-drill', onEvent);
    return () => window.removeEventListener('nexus:accounting-drill', onEvent);
  }, [patch]);
  // The lines behind one amount: the account, in that column's window and
  // book. A total has no account (Charmi, 10/02: "make all the reports
  // clickable"): it opens every line of the column's period and entity.
  const drillInto = (row, column) => {
    if (!column.drill) return;
    setDrill({ account: row.code || '', accountName: row.title || row.label || '', ...column.drill });
    toTop();
  };
  // Rows are drawn by a memoized StatementRow (11/11/2026, speed pass): they
  // reach drillInto through this stable wrapper, which always calls the latest one.
  const drillRef = useRef(drillInto);
  useEffect(() => { drillRef.current = drillInto; });
  const drillLatest = useCallback((row, column) => drillRef.current(row, column), []);
  // 12/10/2026 (Neil: "It's critical we can drill down everything and see how
  // these numbers are calculated"): a figure that is worked out rather than
  // posted carries its How (reportModel cellHow), shown in place over the
  // report, every part of it opening its own lines. Kept with the result it
  // belongs to, so a new run closes it.
  const [howAt, setHowAt] = useState(null);   // { how, of: the result shown }
  const shownRef = useRef(null);
  const showHow = useCallback((how) => setHowAt({ how, of: shownRef.current }), []);
  // The Income Statement on a How's window (a cash flow's Net Income).
  const openStatement = (st) => {
    setCollapsed(new Set());
    patch({ report: st.report || 'pnl', accounts: [], entities: st.entities || [], preset: 'custom', from: st.from, to: st.to, ...(st.book ? { book: st.book } : {}) });
    toTop();
  };

  useEffect(() => {
    api.getAccountingLocations().then((d) => { setEntities(d?.entities || []); setLimited(!!d?.limited); }).catch(() => setEntities([]));
  }, []);

  // Run on every control change so the tab always shows what the controls say.
  const seq = useRef(0);
  const key = JSON.stringify(runnable(config)) + config.from + config.to + config.asof;
  const started = useRef(false);
  // The entity list arriving re-reads only a report that uses it (one entity
  // By Entity). Any other report would read the ledger twice on its first
  // open and blank its lines for the second read.
  const entityDep = needsEntityList(config) ? entities.length : 0;
  // 10/23 meeting, item 13: the toolbar's Sync reads this statement again -
  // or, while ledger lines are open, those lines - and nothing else. The old
  // figures stay on screen until the new ones land (the General Ledger too),
  // so the scroll position, an open popup and the filters stay put.
  const ts = useTableSync();
  const lastTick = useRef(ts.tick);
  const [syncLoad, setSyncLoad] = useState(false);
  const [linesSync, setLinesSync] = useState(0);
  const [linesSyncedAt, setLinesSyncedAt] = useState(null);
  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    setSyncLoad(ts.tick !== lastTick.current);
    lastTick.current = ts.tick;
    // Opened a moment ago: shown at once, while it is read again (reportKeep.js).
    const keepKey = `${key}|${entityDep}`;
    const who = identityKey();
    const kept = keptReport(keepKey);
    const fold = (r) => { if (r?.startFolded) setCollapsed(new Set(r.rows.filter((x) => x.kind === 'group').map((x) => `g:${x.group}`))); };
    if (kept && ts.tick === 0) { setResult(kept); fold(kept); }
    const run = () => ts.read(() => runReport(api, config, entities))
      .then((r) => {
        keepReport(keepKey, r, who);
        if (mine !== seq.current) return;
        setResult(r);
        // Spend by Vendor and Schedule C open one line per vendor / form line
        // (items 17, 18): their groups start folded, Expand All opens them.
        if (!kept) fold(r);
      })
      .catch((e) => { if (mine === seq.current) { setResult(null); setError(e?.message || 'Could not load the report.'); } })
      .finally(() => { if (mine === seq.current) setLoading(false); });
    // The first report loads at once. After that a change waits a moment:
    // two controls changed one after the other are one report, not two heavy
    // reads of the ledger side by side.
    if (!started.current) { started.current = true; run(); return undefined; }
    const t = setTimeout(run, 250);
    return () => clearTimeout(t);
  }, [key, entityDep, ts.tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Memorized reports.
  const [saved, setSaved] = useState([]);
  const [savedState, setSavedState] = useState({ loading: true, error: '' });
  // Report Builder definitions are memorized reports too; they open in the
  // builder (Report Center), never as a statement here.
  const loadSaved = useCallback(() => api.getAccountingSavedReports()
    .then((list) => { setSaved((list || []).filter((r) => !isBuilderConfig(r.config))); setSavedState({ loading: false, error: '' }); })
    .catch((e) => setSavedState({ loading: false, error: e?.message || 'Could not load the saved reports.' })), []);
  useEffect(() => { loadSaved(); }, [loadSaved]);
  const activeSaved = useMemo(() => saved.find((r) => sameView(resolveConfig(r.config), config)), [saved, config]);
  const memorize = (name, shared) => api.saveAccountingReport({ name, config: storable(config), shared }).then(loadSaved);
  // The memorized report on screen, as it was opened. Once the controls
  // differ from it, a bar offers to keep the changes (Charmi, 09/29 call:
  // "do you want to save your changes?").
  const [opened, setOpened] = useState(() => (parked ? { id: parked.id, name: parked.name, mine: parked.mine, config } : null));   // { id, name, mine, config }
  const openSaved = (r) => { closeSearch(); setCollapsed(new Set()); const c = resolveConfig(r.config); setConfig(c); setOpened({ id: r.id, name: r.name, mine: r.mine, config: c }); };
  const changed = !!opened && saved.some((r) => r.id === opened.id) && !sameView(opened.config, config);
  const [saveAs, setSaveAs] = useState(null);   // '' | text - the Save as New name being typed
  const [savingChange, setSavingChange] = useState(false);
  const keepChanges = () => {
    if (savingChange) return;
    setSavingChange(true);
    api.updateAccountingSavedReport(opened.id, { config: storable(config) })
      .then(() => { setOpened((o) => ({ ...o, config })); return loadSaved(); })
      .catch((e) => setSavedState((s) => ({ ...s, error: e?.message || 'Could not save the changes.' })))
      .finally(() => setSavingChange(false));
  };
  const saveAsNew = (e) => {
    e.preventDefault();
    const name = (saveAs || '').trim();
    if (!name || savingChange) return;
    setSavingChange(true);
    memorize(name, false)
      .then(() => { setOpened(null); setSaveAs(null); })
      .catch((err) => setSavedState((s) => ({ ...s, error: err?.message || 'Could not save the report.' })))
      .finally(() => setSavingChange(false));
  };
  const [managing, setManaging] = useState(false);
  // Export -> Email / Save to Egnyte / Share (Charmi, 09/29 call).
  const [sending, setSending] = useState(null);   // 'email' | 'egnyte' | 'share'
  const [sent, setSent] = useState(null);         // { text, url? }
  const deleteSaved = (r) => api.deleteAccountingSavedReport(r.id).then(loadSaved).catch((e) => { setSavedState({ loading: false, error: e?.message || 'Could not delete the report.' }); throw e; });
  // A new name or a share shows in the list at once; refused, the list is read again.
  const showSaved = (id, change) => setSaved((list) => list.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const shareSaved = (r, shared) => { showSaved(r.id, { shared }); return api.updateAccountingSavedReport(r.id, { shared }).then(loadSaved).catch((e) => { showSaved(r.id, { shared: r.shared }); setSavedState({ loading: false, error: e?.message || 'Could not change sharing.' }); throw e; }); };
  const renameSaved = (r, name) => { showSaved(r.id, { name }); return api.updateAccountingSavedReport(r.id, { name }).then(loadSaved).catch((e) => { showSaved(r.id, { name: r.name }); throw e; }); };

  // The statement on screen as a PDF, laid out like a page of a package.
  const [pdfBusy, setPdfBusy] = useState(false);
  const exportPdf = async (r) => {
    if (pdfBusy) return;
    setPdfBusy(true);
    try {
      // pdf-lib is large; it loads only when a PDF is asked for.
      const { buildPackagePdf } = await import('./reportPdf');
      const title = reportTitle(r.config, activeSaved?.name || r.def.label);
      const bytes = await buildPackagePdf({ name: title, statements: [{ title: r.def.label, result: r, entities }], cover: false });
      downloadBlob(csvFileName(r, entities).replace(/\.csv$/, '.pdf'), new Blob([bytes], { type: 'application/pdf' }));
    } catch (e) {
      setError(e?.message || 'Could not build the PDF.');
    } finally {
      setPdfBusy(false);
    }
  };

  // The statement as a workbook: bold totals, fitted columns, live SUM
  // formulas (Neil, 09/29 call: "critical"). The writer loads on demand.
  const [xlsxBusy, setXlsxBusy] = useState(false);
  const exportExcel = async (r) => {
    if (xlsxBusy) return;
    setXlsxBusy(true);
    try {
      const { buildStatementWorkbook } = await import('./reportExcel');
      const bytes = await buildStatementWorkbook({ title: activeSaved?.name || r.def.label, result: r, entities });
      downloadBlob(csvFileName(r, entities).replace(/\.csv$/, '.xlsx'), new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    } catch (e) {
      setError(e?.message || 'Could not build the workbook.');
    } finally {
      setXlsxBusy(false);
    }
  };

  // On a phone (Oct 1, Neil) the search box comes first and full width, the
  // report picker stays, and every other control folds behind one Filters
  // button that counts the filters in force. Desktop is unchanged.
  const isPhone = useIsMobile('(max-width: 640px)');
  const [moreOpen, setMoreOpen] = useState(false);
  const showControls = !isPhone || moreOpen;
  // What the folded controls hold that is not the default: the entity,
  // department, account picks (the chips) and a book other than accrual.
  const folded = (c) => c.length + (canPickBook(config) && config.book !== 'accrual' ? 1 : 0);
  // Oct 2 (Charmi): in a drill-down or a search the same Export menu takes
  // the lines on screen - one Export, every format, everywhere.
  const [linesExport, setLinesExport] = useState(null);   // { build, lines, name, title } from LedgerSearch
  const [linesBusy, setLinesBusy] = useState('');
  const exportLines = async (format) => {
    if (!linesExport || linesBusy) return;
    setLinesBusy(format);
    try {
      const file = await linesFile(await linesExport.build(), format);
      downloadBlob(file.name, file);
    } finally {
      // A failure goes up to the Export menu, which says why (the report's error box is hidden while lines show).
      setLinesBusy('');
    }
  };

  const def = reportDef(config.report);
  const cols = activeColumns(config);
  const modes = columnModes(config.report, config);
  // The Columns this screen opens on: a quick view's own (By Customer...), else Total Only.
  const quick = viewConfig(view);
  const openCols = (quick?.report === config.report && quick.cols) || (modes.some((m) => m.key === 'total') ? 'total' : modes[0]?.key);
  const showColumns = modes.length > 1 && !(config.book === 'both' && canBothBooks(config));
  const books = useMemo(() => bookOptions(config), [config.report, config.book, booksListed]); // eslint-disable-line react-hooks/exhaustive-deps
  const chips = filterChips(config, entities, dimNames);
  const entityLabel = entityText(config, entities);
  // A column of one entity drills into that entity, whatever the report covers.
  // A drill may carry several entities (11/25/2026).
  const drillEntities = drill?.entity ? [drill.entity] : drill?.entities?.length ? drill.entities : config.entities;
  const drillEntityLabel = drill?.entity ? entityText({ entities: [drill.entity] }, entities) : drill?.entities?.length ? entityText({ entities: drill.entities }, entities) : entityLabel;
  const glBusy = loading && !syncLoad && (config.report === 'general-ledger' || isActivity(config));
  const activity = ACTIVITY_REPORTS[config.report] || null;
  // What Collapse All folds: statement sections and General Ledger accounts, and the account groups above them.
  const foldKeys = (result?.rows || []).flatMap((r) => (r.kind === 'section' ? [r.section] : r.kind === 'group' ? [`g:${r.group}`] : []));

  // Flux Analysis explanations (Neil, 10/02): kept per entity set, account
  // and period in Nexus (accounting_flux_notes). A limited caller's "all
  // entities" is their own set, so the key names them.
  const fluxKey = useMemo(() => {
    if (config.report !== 'flux') return null;
    const codes = config.entities.length ? [...config.entities] : limited ? entities.map((e) => e.code) : [];
    return { entity: codes.length ? [...new Set(codes)].sort().join(',') : 'all', period: `${config.from}_${config.to}` };
  }, [config.report, config.entities, config.from, config.to, limited, entities]);
  const [fluxNotes, setFluxNotes] = useState({});     // accountNo -> { note, closed, closedBy, closedAt }
  // Item 26a (Charmi's Friday list): the explanation is edited in its cell -
  // the pencil opens a box in place (Enter or leaving it saves, Esc cancels,
  // Shift+Enter a new line), the trash asks "Remove / Keep" in place.
  const [noteEdit, setNoteEdit] = useState(null);     // { code, text }
  const [noteRemove, setNoteRemove] = useState(null); // code waiting for Remove / Keep
  const [noteError, setNoteError] = useState(null);   // { code, text }
  // An explanation or a review reads as made at once and is saved behind, one
  // after the other (12/29/2026); refused, the line is back as it was and says why.
  const noteLine = useRef(Promise.resolve());
  const noteTurn = useRef({});                        // code -> its latest change
  const fluxNow = useRef(fluxKey);
  useEffect(() => { fluxNow.current = fluxKey; });
  const keepNote = (code, next, work, fail, typed = null) => {
    const was = fluxNotes[code];
    const key = fluxKey;
    const turn = (noteTurn.current[code] || 0) + 1;
    noteTurn.current[code] = turn;
    const mine = () => noteTurn.current[code] === turn && fluxNow.current?.entity === key.entity && fluxNow.current?.period === key.period;
    setNoteError(null);
    setFluxNotes((m) => ({ ...m, [code]: { ...fluxNoteOf(m[code]), ...next } }));
    noteLine.current = noteLine.current.then(() => work({ entity: key.entity, period: key.period, accountNo: code }))
      .then((n) => { if (mine()) setFluxNotes((m) => ({ ...m, [code]: n && typeof n === 'object' && 'closed' in n ? fluxNoteOf(n) : { ...fluxNoteOf(m[code]), ...(typed === null ? {} : { note: n?.note || '' }) } })); })
      .catch((err) => {
        if (!mine()) return;
        setFluxNotes((m) => ({ ...m, [code]: was }));
        setNoteError({ code, text: err?.message || fail });
        if (typed) setNoteEdit((e) => e || { code, text: typed });      // what was typed is not lost
      });
  };
  useEffect(() => {
    if (!fluxKey) return undefined;
    let alive = true;
    setFluxNotes({});
    api.getAccountingFluxNotes(fluxKey.entity, fluxKey.period)
      .then((d) => { if (alive) setFluxNotes(Object.fromEntries((d?.notes || []).map((n) => [n.accountNo, fluxNoteOf(n)]))); })
      .catch(() => { /* the column reads empty; writing will say why */ });
    return () => { alive = false; };
  }, [fluxKey?.entity, fluxKey?.period]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveNote = (code, text) => {
    if (!fluxKey) return;
    const note = (text || '').trim();
    setNoteEdit(null);
    setNoteRemove(null);
    if (note === fluxNoteOf(fluxNotes[code]).note) return;
    keepNote(code, { note }, (at) => api.saveAccountingFluxNote({ ...at, note }), 'Could not save the explanation.', note);
  };
  // Charmi, 10/15: a written explanation answers the review; the reviewer
  // closes the line (and may reopen it). Kept in Nexus like the notes.
  const setReview = (code, closed) => {
    if (!fluxKey) return;
    keepNote(code, closed ? { closed: true } : { closed: false, closedBy: '', closedAt: '' }, (at) => api.saveAccountingFluxReview({ ...at, closed }), closed ? 'Could not close the review.' : 'Could not reopen the review.');
  };
  // Kept between renders so the memoized flux rows redraw only when a note
  // changes (11/11/2026); saveNote and setReview read the report's current
  // flux key, so they are reached through a ref that always holds the latest.
  const noteActs = useRef({ saveNote, setReview });
  useEffect(() => { noteActs.current = { saveNote, setReview }; });
  const noteProps = useMemo(() => ({
    notes: fluxNotes, edit: noteEdit, remove: noteRemove, error: noteError, canEdit,
    onEdit: (code) => { setNoteError(null); setNoteRemove(null); setNoteEdit({ code, text: fluxNoteOf(fluxNotes[code]).note }); },
    onReview: (...args) => noteActs.current.setReview(...args),
    onText: (text) => setNoteEdit((n) => (n ? { ...n, text } : n)),
    onCancel: () => setNoteEdit(null),
    onSave: (...args) => noteActs.current.saveNote(...args),
    onAskRemove: (code) => { setNoteEdit(null); setNoteRemove(code); },
    onKeep: () => setNoteRemove(null),
  }), [fluxNotes, noteEdit, noteRemove, noteError, canEdit]);
  const showInactive = !!custom.showInactiveAccounts;
  // Cash Position only (12/09/2026): the accounts at zero fold away when asked - off by default.
  const hideZero = !!prefs.hideZeroCash;
  const noted = useMemo(() => {
    if (!result || result.config.report !== config.report) return null;
    return hideZeroCash(hideInactive(result.flux ? withFluxNotes(result, fluxNotes) : result, showInactive), hideZero);
  }, [result, config.report, fluxNotes, showInactive, hideZero]);
  // The flux lines in the review state picked (Charmi, 10/15); the counts
  // are over every line. What is on screen is what an export takes.
  const shown = useMemo(() => (noted?.flux ? filterFlux(noted, { status: config.fluxStatus, amount: config.fluxFilter }) : noted), [noted, config.fluxStatus, config.fluxFilter]);
  useEffect(() => { shownRef.current = shown; });
  const how = howAt && howAt.of === shown ? howAt.how : null;
  const fluxCounts = useMemo(() => {
    if (!noted?.flux) return null;
    const lines = noted.rows.filter((r) => r.kind === 'account');
    return { ...(noted.fluxCounts || {}), all: lines.length, flagged: lines.filter((r) => r.flag).length };
  }, [noted]);
  // Table or Flow (Neil, 12/10/2026): the Income Statement, the Statement of
  // Cash Flows and Spend by Vendor can be read as money moving (FlowView,
  // flowModel). One column of the report at a time - the Total unless another
  // is picked; the pick lasts while that column is on the report.
  const flowOn = flowOffered(config.report) && config.chart === 'flow';
  const [flowKey, setFlowKey] = useState('');
  const flowCols = useMemo(() => (flowOn && shown ? flowColumns(shown) : []), [flowOn, shown]);
  const flowPick = flowCols.find((c) => c.key === flowKey) || flowCols.find((c) => c.key === flowDefaultKey(shown)) || flowCols[0] || null;
  // The first column (code and name) and the report's own; each one drags to a width (item 32).
  const headCols = shown ? [{ key: '__label', label: shown.labelHead || shown.glLabel || 'Account', type: 'label' }, ...shown.columns] : [];
  // The heading block's height: the open section row sticks right under it.
  const headKey = headCols.map((c) => c.key).join('|');
  useLayoutEffect(() => {
    const head = tableEl?.tHead;
    if (!head) return undefined;
    const box = tableEl.closest('[data-testid="report-box"]');
    const set = () => {
      const h = head.offsetHeight;
      if (h) tableEl.style.setProperty('--acct-head-h', `${h}px`);
      // Flux Analysis pins Review and Explanation at the right edge only while
      // the figures still show beside them: both when the box holds the
      // Account column, every figure and the two; Review alone when it holds
      // all but the Explanation; neither on a box too narrow for that. The
      // figure columns are as wide as their figures whatever is pinned, so
      // this never feeds back into itself.
      const cells = [...(head.rows[0]?.cells || [])];
      if (box && tableEl.classList.contains('acct-flux') && cells.length > 3) {
        const figures = cells.slice(1, -2).reduce((sum, c) => sum + c.offsetWidth, 0);
        const [flag, note] = cells.slice(-2).map((c) => c.offsetWidth);
        const room = box.clientWidth - FLUX_LABEL_MIN - figures;
        tableEl.dataset.fluxPin = room >= flag + note ? 'both' : room >= flag ? 'review' : 'none';
      } else delete tableEl.dataset.fluxPin;
    };
    set();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(set);
    ro.observe(head);
    if (box) ro.observe(box);
    return () => ro.disconnect();
  }, [tableEl, headKey]);
  // Oct 2 (Charmi): the "contains" box under every column, on every report,
  // like the ledger lines grid. Typed text narrows the account and line rows
  // (amounts match with or without commas); a section heading stays while
  // something under it matches, and the grand total stays (it is the whole
  // report's - the line under the table says so).
  // Oct 7 (item 26d): an amount, variance or % column filters with an
  // operator (=, >, <, >=, <=, Between) and a value - { op, a, b }; a text
  // column keeps "contains".
  const [colFilters, setColFilters] = useState({});
  // Priyanka, Teams 11/05/2026 ("In all reports, only the sorting option is
  // available. The filter option is missing, unlike in MRI, MRE, and AMA"):
  // each heading also carries the funnel of the Accounting tables - the SAME
  // value list (tableView's panel and pick rule), Excel style. A pick keeps
  // the lines whose cell reads one of the ticked values; it stacks with the
  // boxes, and headings and totals stay as they do for the boxes.
  const [picks, setPicks] = useState({});
  useEffect(() => { setColFilters({}); setPicks({}); }, [config.report]);
  const isNumCol = (c) => c.type === 'amount' || c.type === 'variance' || c.type === 'pct';
  const filterSet = (v) => (typeof v === 'string' ? !!v.trim() : !!v && (String(v.a ?? '').trim() || String(v.b ?? '').trim()));
  const pickSet = (p) => !!p && (Array.isArray(p.in) || (Array.isArray(p.out) && p.out.length > 0));
  // The value list's columns: what each heading's cell reads on a line. The
  // first column reads the heading a line sits under when it has one (the
  // vendor on Spend by Vendor), else its code and name.
  const pickCols = useMemo(() => (shown ? [{ key: '__label', label: shown.labelHead || shown.glLabel || 'Account' }, ...shown.columns] : []).map((c, i) => {
    if (i === 0) return { key: c.key, label: c.label, text: (r) => (r.match || `${r.code || ''} ${r.title || r.label || ''}`).trim() };
    const at = i - 1;
    const txt = (r) => String(cellText(r, c, r.values?.[at]) ?? '');
    if (!isNumCol(c)) return { key: c.key, label: c.label, text: txt };
    return { key: c.key, label: c.label, type: 'amount', value: (r) => (typeof r.values?.[at] === 'number' ? r.values[at] : null), text: txt };
  }), [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickOn = Object.values(picks).some(pickSet);
  const filterOn = Object.values(colFilters).some(filterSet) || pickOn;
  const visibleRows = useMemo(() => {
    const rows = shown?.rows || [];
    if (!filterOn) return rows;
    const wants = Object.entries(colFilters).filter(([, v]) => filterSet(v));
    const picked = pickCols.filter((c) => pickSet(picks[c.key])).map((c) => [picks[c.key], c]);
    const picksHit = (r) => picked.every(([p, c]) => pickHit(p, c, r));
    const textOf = (r, k) => {
      // `match`: the heading a row sits under (a vendor on Spend by Vendor), so its name finds it.
      if (k === '__label') return `${r.code || ''} ${r.title || r.label || ''} ${r.match || ''}`;
      const i = shown.columns.findIndex((c) => c.key === k);
      const v = r.values?.[i];
      if (typeof v === 'number') { const a = Math.abs(v).toFixed(2); return `${a} ${Number(a).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${v < 0 ? `-${a} (${a})` : ''}`; }
      return String(v ?? '');
    };
    const hit = (r) => wants.every(([k, f]) => {
      if (typeof f !== 'string') {
        const i = shown.columns.findIndex((c) => c.key === k);
        return i >= 0 && numberFilterHit(r.values?.[i], f);
      }
      const v = f.trim().toLowerCase();
      const cell = textOf(r, k).toLowerCase();
      return cell.includes(k === '__label' ? v : v.replace(/,/g, '')) || cell.includes(v);
    });
    const matched = rows.filter((r) => (r.kind === 'account' || r.kind === 'line') && hit(r) && picksHit(r));
    const keepSections = new Set(matched.map((r) => r.section).filter(Boolean));
    const keepGroups = new Set(matched.map((r) => r.group).filter(Boolean));
    const keep = new Set(matched);
    return rows.filter((r) => keep.has(r) || (r.kind === 'section' && (keepSections.has(r.section) || (!picked.length && hit(r)))) || (r.kind === 'group' && keepGroups.has(r.group)) || r.kind === 'grand');
  }, [shown, colFilters, filterOn, picks, pickCols]); // eslint-disable-line react-hooks/exhaustive-deps
  // What the funnel panel reads: the lines, the values the other picks let through.
  const pickView = useMemo(() => {
    const lines = (shown?.rows || []).filter((r) => r.kind === 'account' || r.kind === 'line');
    const state = { rules: [], match: 'all', picks };
    return {
      state, all: lines, rows: lines,
      distinct: (key) => distinctValues(lines, pickCols, state, key),
      setPick: (key, p) => setPicks((all) => ({ ...all, [key]: p })),
    };
  }, [shown, picks, pickCols]);
  // Urmi, Teams 11/05/2026 ("Sorting ... on every column header is not
  // showing"): a heading sorts the lines inside each section and group -
  // ascending, descending, then back to the report's order - so headings,
  // subtotals and the grand total stay where they are.
  const [sort, setSort] = useState({ key: '', dir: 0 });
  useEffect(() => { setSort({ key: '', dir: 0 }); }, [config.report]);
  const cycleSort = (k) => setSort((cur) => (cur.key !== k ? { key: k, dir: 1 } : cur.dir === 1 ? { key: k, dir: -1 } : { key: '', dir: 0 }));
  const sortedRows = useMemo(() => {
    if (!sort.key || !shown) return visibleRows;
    const i = sort.key === '__label' ? -1 : shown.columns.findIndex((c) => c.key === sort.key);
    const val = (r) => (i < 0 ? `${r.title || r.label || ''} ${r.code || ''}`.trim().toLowerCase() : r.values?.[i]);
    const cmp = (a, b) => {
      const x = val(a); const y = val(b);
      if (typeof x === 'number' || typeof y === 'number') return ((Number(x) || 0) - (Number(y) || 0)) * sort.dir;
      return String(x ?? '').localeCompare(String(y ?? ''), 'en-US', { numeric: true }) * sort.dir;
    };
    const out = [];
    let run = [];
    const flush = () => { out.push(...run.sort(cmp)); run = []; };
    visibleRows.forEach((r) => {
      const leaf = r.kind === 'account' || r.kind === 'line';
      if (leaf && run.length && (run[0].section !== r.section || run[0].group !== r.group)) flush();
      if (leaf) run.push(r); else { flush(); out.push(r); }
    });
    flush();
    // Priyanka, Teams 11/05/2026 ("we can sort expenses, but we cannot sort
    // vendors"): the groups move too - each group heading with its lines and
    // its total, ordered by the heading's name or by the group's figure in
    // the column, inside the section it belongs to.
    if (!out.some((r) => r.kind === 'group')) return out;
    const groupVal = (blk) => {
      const head = blk[0];
      if (i < 0) return String(head.label || head.title || '').toLowerCase();
      const v = head.totals?.[i] ?? blk.find((r) => r.kind === 'subtotal')?.values?.[i];
      return typeof v === 'number' ? v : Number(v) || 0;
    };
    const cmpBlk = (a, b) => {
      const x = groupVal(a); const y = groupVal(b);
      if (typeof x === 'number' || typeof y === 'number') return ((Number(x) || 0) - (Number(y) || 0)) * sort.dir;
      return String(x).localeCompare(String(y), 'en-US', { numeric: true }) * sort.dir;
    };
    const res = [];
    let blocks = [];
    const flushBlocks = () => { blocks.sort(cmpBlk).forEach((b) => res.push(...b)); blocks = []; };
    out.forEach((r) => {
      const cur = blocks[blocks.length - 1];
      if (r.kind === 'group') {
        if (cur && cur[0].section !== r.section) flushBlocks();
        blocks.push([r]);
      } else if (cur && r.group != null && r.group === cur[0].group) cur.push(r);
      else { flushBlocks(); res.push(r); }
    });
    flushBlocks();
    return res;
  }, [visibleRows, sort, shown]);
  const matchedCount = filterOn ? visibleRows.filter((r) => r.kind === 'account' || r.kind === 'line').length : 0;

  // Folded groups and accounts, then pages (item 21): a General Ledger page
  // never splits a group heading from its accounts; the totals under the
  // table are over every row, on every page. Exports always take everything.
  const groupKey = (g) => `g:${g}`;
  const openRows = useMemo(() => sortedRows.filter((r) => {
    if (filterOn) return true;
    if (r.group && r.kind !== 'group' && collapsed.has(groupKey(r.group))) return false;
    if (r.kind !== 'section' && r.kind !== 'group' && r.section && collapsed.has(r.section)) return false;
    return true;
  }), [sortedRows, collapsed, filterOn]);
  // The financial statements are never split over pages - a Balance Sheet reads top to bottom; ledger-line reports keep paging.
  const unpaged = STATEMENT_KEYS.has(config.report);
  const paged = useMemo(() => reportPages(openRows, unpaged ? 0 : custom.pageSize), [openRows, custom.pageSize, unpaged]);
  const pageKey = `${key}|${custom.pageSize}|${JSON.stringify(colFilters)}|${JSON.stringify(picks)}|${config.report}|${sort.key}${sort.dir}`;
  const [pageState, setPageState] = useState({ page: 1, key: pageKey });
  let page = pageState.page;
  if (pageState.key !== pageKey) { page = 1; setPageState({ page: 1, key: pageKey }); }
  page = Math.min(Math.max(1, page), Math.max(1, paged.pages.length));
  const pageRows = paged.pages[page - 1] || [];
  // What a row's drawing depends on beyond its own data: the column widths (saved and mid-drag).
  const widthSig = `${JSON.stringify(widths.widths)}|${widths.live ? `${widths.live.key}:${widths.live.w}` : ''}`;
  const before = paged.pages.slice(0, page - 1).reduce((n, p) => n + p.filter((r) => !r.continued).length, 0);
  const pager = {
    page, pages: paged.pages.length, total: paged.total, from: paged.total ? before + 1 : 0,
    to: before + pageRows.filter((r) => !r.continued).length, setPage: (n) => setPageState({ page: Math.max(1, n), key: pageKey }),
  };

  const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
  const select = (active) => ({ ...control, fontWeight: active ? 600 : 400, color: active ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-primary)', borderColor: active ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)', maxWidth: 300 });
  // What the Credit Card / Bank Activity picker reads, for its width (item 02).
  const activityPick = activity ? (shown?.pickable || []).find((a) => a.code === config.accounts[0]) : null;
  const activityLabel = activityPick ? `${activityPick.code} ${activityPick.title || ''}` : activity ? `Pick a ${activity.pick}...` : '';

  // minmax(0,1fr): an unsized grid track grows to its widest content, which
  // pushed the controls past a phone's edge (QA, Sep 23).
  const shell = full && !moduleFull
    ? { position: 'fixed', inset: 0, zIndex: 400, overflow: 'auto', padding: 12, background: 'var(--bg-primary)', display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 10, alignContent: 'start' }
    : { display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 10 };

  return (
    <div style={shell}>
      {/* One slim row: every control as a dropdown (the search is in the header, top right). */}
      {/* One toolbar on every report (Neil, 12/09/2026, the readability pass;
          step 2 of the 12/06 plan): a control keeps its word - when the row is
          tight the less-used ones move into More in a fixed order instead of
          turning into bare icons - and Export stays at the far right, past
          More and the docked search (Neil, 12/02/2026). */}
      <ControlBar keepWords={!isPhone} style={{ ...card, padding: '8px 10px' }} trailing={showControls ? (
          <ExportMenu disabled={searching ? !linesExport : !shown} items={searching ? [
            { key: 'excel', label: 'Excel', hint: 'Every line, columns as on screen, live totals', onPick: () => exportLines('excel'), busy: linesBusy === 'excel' },
            { key: 'csv', label: 'CSV', hint: 'Plain values, one row per line', onPick: () => exportLines('csv'), busy: linesBusy === 'csv' },
            { key: 'pdf', label: 'PDF', hint: 'Landscape, banded, page numbers', onPick: () => exportLines('pdf'), busy: linesBusy === 'pdf' },
            { key: 'email', group: 'send', label: 'Email...', hint: 'From your own mailbox, lines attached', Icon: Mail, onPick: () => setSending('email') },
            { key: 'egnyte', group: 'send', label: 'Save to Files...', hint: 'Into a folder in Files, named as you like', Icon: FolderUp, onPick: () => setSending('egnyte') },
          ] : [
            { key: 'excel', label: 'Excel', hint: 'Totals in bold, columns fitted, live formulas', onPick: () => shown && exportExcel(shown), busy: xlsxBusy },
            { key: 'csv', label: 'CSV', hint: 'Plain values, one row per line', onPick: () => shown && downloadCsv(csvFileName(shown, entities), csvRows(shown, entities)) },
            { key: 'pdf', label: 'PDF', hint: 'Laid out like a page of a package', onPick: () => shown && exportPdf(shown), busy: pdfBusy },
            { key: 'email', group: 'send', label: 'Email...', hint: 'From your own mailbox, statement attached', Icon: Mail, onPick: () => setSending('email') },
            { key: 'egnyte', group: 'send', label: 'Save to Files...', hint: 'Into a folder in Files, named as you like', Icon: FolderUp, onPick: () => setSending('egnyte') },
            { key: 'share', group: 'send', label: 'Share With a Teammate...', hint: 'Memorized for the team, with a bell notice', Icon: Share2, onPick: () => setSending('share') },
          ]} />
        ) : null}>
        {(!headerSearch || full) && <div style={{ position: 'relative', flex: isPhone ? '1 1 100%' : '1 1 240px', minWidth: 0, maxWidth: isPhone ? 'none' : 460 }}>
          {waiting
            ? <Loader2 size={14} className="spin" aria-label="Searching" style={{ position: 'absolute', left: 9, top: 8, color: 'var(--wk-brand-ink, #2b45e1)' }} />
            : <Search size={14} style={{ position: 'absolute', left: 9, top: 8, color: 'var(--text-muted)' }} />}
          <input type="text" value={searchText} onChange={(e) => setSearchText(e.target.value)} aria-label="Search the ledger"
            placeholder="Search vendor, customer, invoice, amount, memo..."
            style={{ ...control, width: '100%', paddingLeft: 28, paddingRight: 26 }} />
          {searchText && <ClearButton onClick={() => setSearchText('')} label="Clear search" />}
        </div>}

        <select value={config.report} onChange={(e) => { closeSearch(); setCollapsed(new Set()); patch({ report: e.target.value, accounts: [] }); }} aria-label="Report" style={{ ...select(false), fontWeight: 600, ...(isPhone ? { flex: '1 1 auto', minWidth: 0 } : fitSelect(def.label, { min: 110 })) }}>
          {REPORTS.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
        </select>

        {isPhone && (
          <button type="button" className="secondary-btn" onClick={() => setMoreOpen((v) => !v)} aria-expanded={moreOpen} aria-controls="acct-report-controls"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '4px 10px', fontWeight: folded(chips) ? 600 : 400 }}>
            {moreOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Filters{folded(chips) ? ` (${folded(chips)})` : ''}
          </button>
        )}

        {showControls && (<div id="acct-report-controls" style={{ display: 'contents' }}>
        <PeriodStepper config={config} period={periodOf(config)} onChange={patch} />

        {/* Fix 10/24 (item 02): on a row too narrow even for the icons,
            Columns and Book are the second to move into the More menu. */}
        {/* More's count is what the person changed: a quick view's own Columns
            (Income Statement by Customer opens By Customer) is not a change
            (UI lesson, 10/27). Columns and Book keep one width whatever is
            picked (10/27 call, item 09). */}
        {/* The readability pass (Neil, 12/09/2026): the bar keeps every word
            (ControlBar keepWords), so what gives way on a tight row is a
            CONTROL, one at a time, least used first - each has its own level:
            1 Saved Reports / Memorize / Customize / Fill the Screen, 2 the Flux
            review filters, 3 Accounts, 4 the report's own extra picker, 5
            Columns, 6 Filters, 7 Book, 8 Refresh, 9 Entities (12/10/2026, step 2
            of the 12/06 plan: on every screen Refresh leaves before Entities -
            what the figures cover outlasts a button), 10 the one account
            of a bank or card report. Before, three pickers shared a level and
            left the bar together, with room to spare. */}
        {showColumns && (
          <BarMore level={5} active={cols !== openCols ? 1 : 0}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
            <span className="acct-bar-label-2">Columns</span>
            <select value={cols} onChange={(e) => { setCollapsed(new Set()); patch({ cols: e.target.value }); }} aria-label="Columns" title={modes.find((m) => m.key === cols)?.label}
              style={{ ...select(cols !== openCols), ...fitSelect(modes.find((m) => m.key === cols)?.label, { base: widest(columnModes(config.report).map((m) => m.label)) }) }}>
              {modes.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
          </label>
          </BarMore>
        )}

        {canPickBook(config) && (
          <BarMore level={7} active={config.book !== 'accrual' ? 1 : 0}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
            <span className="acct-more-only">Book</span>
            <select value={config.book} onChange={(e) => patch({ book: e.target.value })} aria-label="Book" style={{ ...select(config.book !== 'accrual'), ...fitSelect(books.find((b) => b.key === config.book)?.label, { base: widest(books.map((b) => b.label)) }) }}>
              {books.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
            </select>
          </label>
          </BarMore>
        )}

        {/* Entities, Filters, then Accounts last (Charmi, 10/02). On a very
            narrow row (fix 10/24) they are the third to move into More. */}
        <BarMore level={9} active={config.entities.length ? 1 : 0}>
        <EntitiesPicker entities={entities} value={config.entities} onChange={(codes) => patch({ entities: codes })} limited={limited} showHistorical={!!prefs.showHistoricalEntities} />
        </BarMore>
        {canUseDims(config) && (
          <BarMore level={6} active={countDims(config.dims) ? 1 : 0}>
          <FiltersButton dims={config.dims} onNames={onNames} showHistorical={!!prefs.showHistoricalAccounts} kinds={filterKinds}
            onChange={(dims) => { const mode = columnsForPicks(config, dims); setCollapsed(new Set()); patch({ dims, ...(mode ? { cols: mode } : {}) }); }} />
          </BarMore>
        )}
        {(config.report === 'vendor-spend' || (canUseDims(config) && DIM_COL_KINDS[cols])) && (
        <BarMore level={4}>
        {/* Item 17 (Charmi, 10/26): pull the report by vendor name - type a name or number, tick several. */}
        {config.report === 'vendor-spend' && (
          <FiltersButton dims={config.dims} onNames={onNames} showHistorical={!!prefs.showHistoricalAccounts} kinds={VENDOR_KINDS} label="Vendors" onChange={(dims) => patch({ dims })} />
        )}
        {/* 10/30: Income Statement by Customer (or any by-dimension columns)
            shows that dimension's picker right on the bar. Vendor Spend
            already carries its own above. */}
        {config.report !== 'vendor-spend' && canUseDims(config) && DIM_COL_KINDS[cols] && (
          <FiltersButton dims={config.dims} onNames={onNames} showHistorical={!!prefs.showHistoricalAccounts}
            kinds={DIM_COL_KINDS[cols].kinds} label={DIM_COL_KINDS[cols].label} onChange={(dims) => patch({ dims })} />
        )}
        </BarMore>
        )}
        {/* Round 3 (UI test 10/24: Flux Analysis two lines at 1366 / 1440):
            the review state and the amount filter move into More with
            Columns and Book. */}
        {config.report === 'flux' && (
          <BarMore level={2} active={(config.fluxStatus !== 'all' ? 1 : 0) + (fluxAmountOn(config.fluxFilter) ? 1 : 0)}>
          {/* Flux review state (Charmi, 10/15): Open, Answered, Closed, with counts. */}
          <select value={config.fluxStatus} onChange={(e) => patch({ fluxStatus: e.target.value })} aria-label="Review Status" title="Show the lines in one review state" style={select(config.fluxStatus !== 'all')}>
            {FLUX_STATUS_FILTERS.map((o) => (
              <option key={o.key} value={o.key}>{o.key === 'all' ? 'Review: All Lines' : `${o.label}${fluxCounts ? ` (${(fluxCounts[o.key] || 0).toLocaleString('en-US')})` : ''}`}</option>
            ))}
          </select>
          {/* Flux amount filter (Charmi, 10/15): what to compare, an operator and a value. */}
          <span className="acct-flux-amount" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, color: 'var(--text-secondary)' }}>
            <select value={config.fluxFilter.target} onChange={(e) => patch({ fluxFilter: { ...config.fluxFilter, target: e.target.value } })} aria-label="Amount to Filter" title="Which figure the amount filter compares"
              style={{ ...select(fluxAmountOn(config.fluxFilter)), maxWidth: 190 }}>
              {FLUX_AMOUNT_TARGETS.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
            <OpFilter label="Amount" value={config.fluxFilter} onChange={(v) => patch({ fluxFilter: { ...config.fluxFilter, ...v } })} placeholder={config.fluxFilter.target === 'pct' ? '%' : '0.00'} />
          </span>
          </BarMore>
        )}
        {/* Credit Card / Bank Activity: one account, picked from that kind only
            (item 07); as wide as the account picked, and the last to move
            into More (round 3). */}
        {activity && (
          <BarMore level={10} active={config.accounts.length ? 1 : 0}>
          <select value={config.accounts[0] || ''} onChange={(e) => { closeSearch(); patch({ accounts: e.target.value ? [e.target.value] : [] }); }} aria-label={activity.pick}
            title={activityLabel} style={{ ...select(!!config.accounts.length), ...fitSelect(activityLabel, { max: 320, base: `Pick a ${activity.pick}...` }) }}>
            <option value="">{`Pick a ${activity.pick}...`}</option>
            {(shown?.pickable || []).map((a) => <option key={a.code} value={a.code}>{a.title ? `${a.code} ${a.title}` : a.code}</option>)}
          </select>
          </BarMore>
        )}
        {canPickAccounts(config) && (
          <BarMore level={3} active={config.accounts.length ? 1 : 0}>
            <AccountsPicker accounts={shown?.pickable || []} value={config.accounts} onChange={(accounts) => patch({ accounts })} showHistorical={!!prefs.showHistoricalAccounts} />
          </BarMore>
        )}

        <div className="acct-bar-end">
          <BarMore level={8}>
          <SyncButton busy={searching ? searchBusy && linesSync > 0 : loading && syncLoad} syncedAt={searching ? linesSyncedAt : ts.syncedAt}
            onSync={() => { if (searching) { setLinesSync((n) => n + 1); setLinesSyncedAt(new Date()); } else ts.sync(); }} />
          </BarMore>
          {/* Fix 10/24 (item 02): the first to move into the More menu. */}
          <BarMore level={1}>
          <SavedReportsMenu reports={saved} loading={savedState.loading} error={savedState.error} activeId={activeSaved?.id}
            onOpen={openSaved} onDelete={deleteSaved} onShare={shareSaved} onManage={() => setManaging(true)} nameOf={nameOf} />
          <MemorizeButton onSave={memorize} mine={saved.filter((r) => r.mine)} suggestion={activeSaved?.mine ? activeSaved.name : `${def.label} - ${entityLabel} - ${periodOf(config) === 'asof' ? 'As of Date' : presetLabel(config.preset)}`} />
          <CustomizeButton density={density} onDensity={(d) => setPrefs({ density: d })} showZero={config.showZero} onShowZero={(v) => patch({ showZero: v })}
            showHistorical={!!prefs.showHistoricalEntities} onShowHistorical={(v) => setPrefs({ showHistoricalEntities: v })}
            showHistoricalAccounts={!!prefs.showHistoricalAccounts} onShowHistoricalAccounts={(v) => setPrefs({ showHistoricalAccounts: v })}
            {...(unpaged ? {} : { pageSize: custom.pageSize, onPageSize: custom.onPageSize })}
            {...(shown?.activeKnown ? { showInactiveAccounts: custom.showInactiveAccounts, onShowInactiveAccounts: custom.onShowInactiveAccounts } : {})}
            flux={config.report === 'flux' ? { fluxPct: config.fluxPct, fluxAmount: config.fluxAmount } : null} onFlux={(p) => patch(p)}
            active={config.report === 'cash-position' && hideZero}>
            {config.report === 'cash-position' && (
              <Toggle checked={hideZero} onChange={(v) => setPrefs({ hideZeroCash: !!v })} label="Hide Accounts at Zero"
                hint="Accounts with a 0.00 balance fold away. The total and the line above the report still count every account." />
            )}
          </CustomizeButton>
          </BarMore>
          {!moduleFull && <BarMore level={1}>
          <button type="button" onClick={() => setFull((v) => !v)} aria-pressed={full} aria-label={full ? 'Exit Full Screen' : 'Full Screen'} title={full ? 'Exit Full Screen (Esc)' : 'Full Screen (Esc to come back)'}
            style={{ ...control, width: 30, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, cursor: 'pointer', color: 'var(--text-secondary)' }}>
            {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}<span className="acct-more-only">{full ? 'Exit Full Screen' : 'Full Screen'}</span>
          </button>
          </BarMore>}
        </div>
        </div>)}
      </ControlBar>

      {changed && !searching && (
        <div role="status" style={{ ...card, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', borderColor: 'var(--wk-brand, #2b45e1)', fontSize: 13 }}>
          <span style={{ flex: '1 1 260px' }}>
            <strong>{opened.name}</strong> has changed. Do you want to save your changes?
          </span>
          {saveAs === null ? (
            <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              {opened.mine && <button type="button" className="primary-btn" onClick={keepChanges} disabled={savingChange} style={{ fontSize: 12, padding: '4px 12px' }}>{savingChange ? 'Saving...' : 'Save Changes'}</button>}
              <button type="button" className="secondary-btn" onClick={() => setSaveAs(`${opened.name} (copy)`)} style={{ fontSize: 12, padding: '4px 12px' }}>Save as New</button>
              <button type="button" className="secondary-btn" onClick={() => { setConfig(opened.config); setCollapsed(new Set()); }} style={{ fontSize: 12, padding: '4px 12px' }}>Discard</button>
              <button type="button" onClick={() => setOpened(null)} aria-label="Keep working without saving" title="Keep working without saving" style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex', padding: 4 }}><X size={14} /></button>
            </span>
          ) : (
            <form onSubmit={saveAsNew} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input type="text" value={saveAs} onChange={(e) => setSaveAs(e.target.value)} aria-label="Name for the new report" autoFocus maxLength={120} style={{ ...control, width: 280 }} />
              <button type="submit" className="primary-btn" disabled={!saveAs.trim() || savingChange} style={{ fontSize: 12, padding: '4px 12px' }}>Save</button>
              <button type="button" className="secondary-btn" onClick={() => setSaveAs(null)} style={{ fontSize: 12, padding: '4px 12px' }}>Cancel</button>
            </form>
          )}
        </div>
      )}

      {sent && (
        <div role="status" style={{ ...card, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>
          <span style={{ flex: 1 }}>{sent.text}{sent.url && <> <a href={sent.url} target="_blank" rel="noreferrer">Open the File</a></>}</span>
          <button type="button" onClick={() => setSent(null)} aria-label="Dismiss" style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex', padding: 2 }}><X size={14} /></button>
        </div>
      )}
      {sending && searching && linesExport && (
        <SendReportDialog mode={sending} title={linesExport.title} baseName={linesExport.name} what="lines"
          makeFile={async (format, name) => linesFile(await linesExport.build(), format, name)}
          onClose={() => setSending(null)} onDone={(text, url) => { setSending(null); setSent({ text, url }); }} />
      )}
      {sending && !searching && shown && (
        <SendReportDialog mode={sending} result={shown} entities={entities} title={reportTitle(config, activeSaved?.name || def.label)} config={storable(config)}
          onClose={() => setSending(null)} onDone={(text, url) => { setSending(null); setSent({ text, url }); }} />
      )}

      {managing && (
        <SavedReportsManager reports={saved} activeId={activeSaved?.id} nameOf={nameOf} onClose={() => setManaging(false)}
          onOpen={openSaved} onRename={renameSaved} onShare={shareSaved} onDelete={deleteSaved} />
      )}

      {searching && (
        <LedgerSearch term={term.length >= 2 ? term : ''} entities={drillEntities} entityName={drillEntityLabel} full={full}
          dims={canUseDims(config) ? config.dims : null} dimNames={dimNames} drill={drill} onClearDrill={() => setDrill(null)} onClose={drill?.back ? backFromDrill : closeSearch} backLabel={drill?.back?.label || ''} onBusy={setSearchBusy} onExport={setLinesExport} syncTick={linesSync}
          initialEntry={initialEntry} onEntryClosed={() => setInitialEntry(null)} />
      )}

      {!searching && error && <div role="alert" style={{ ...card, padding: 14, borderColor: 'var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', fontSize: 14 }}>{plainError(error)}</div>}
      {/* The General Ledger reads the lines account by account - the skeleton stays for the whole run (item 31). */}
      {!searching && loading && (!shown || glBusy) && (
        <div role="status" aria-label="Loading the report" style={{ ...card, padding: 12, display: 'grid', gap: 8 }}>
          {/* Data on its way is the skeleton and one quiet line, never a ring (11/29/2026). */}
          {glBusy && <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Reading the ledger lines...</span>}
          <SkeletonBlocks count={4} />
        </div>
      )}

      {!searching && shown && !glBusy && (
        <div style={{ ...card, padding: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', minWidth: 0 }}>
              <h3 style={{ fontSize: 15, margin: 0 }}>{reportTitle(config)}</h3>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {[shown.org, shown.activity ? `${shown.activity.account} ${shown.activity.title}`.trim() : '', entityLabel, periodText(config), shown.mode === 'compare' ? `vs ${shown.otherLabel}` : '', cols !== 'total' && shown.mode !== 'compare' ? modes.find((m) => m.key === cols)?.label : ''].filter(Boolean).join(' · ')}
                {loading ? ' · updating' : ''}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {flowOn && flowCols.length > 1 && (
                <select value={flowPick?.key || ''} onChange={(e) => setFlowKey(e.target.value)} aria-label="Column to Draw" title="Which column of the report the picture shows"
                  style={{ ...control, ...fitSelect(flowPick?.label || '', { base: widest(flowCols.map((c) => c.label)), max: 260 }) }}>
                  {flowCols.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              )}
              {flowOffered(config.report) && (
                <span role="radiogroup" aria-label="Show the report as" className="acct-view-switch">
                  {[['table', 'Table', 'The statement, line by line'], ['flow', 'Flow', FLOW_REPORTS[config.report]]].map(([k, text, hint]) => (
                    <button key={k} type="button" role="radio" aria-checked={(config.chart === 'flow') === (k === 'flow')} title={hint}
                      onClick={() => patch({ chart: k === 'flow' ? 'flow' : undefined })}>{text}</button>
                  ))}
                </span>
              )}
              {!flowOn && foldKeys.length > 0 && (
                <button type="button" className="secondary-btn" style={{ fontSize: '0.75rem', padding: '4px 10px' }}
                  onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(foldKeys))}>
                  {collapsed.size ? 'Expand All' : 'Collapse All'}
                </button>
              )}
            </div>
          </div>

          {chips.length > 0 && (
            <div aria-label="Active filters" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, margin: '0 2px 8px' }}>
              {chips.map((c) => (
                <span key={c.key} style={CHIP}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.label}</span>
                  <button type="button" onClick={() => patch(c.patch)} aria-label={`Remove ${c.label}`} title="Remove this filter"
                    style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: 'inherit', display: 'inline-flex' }}><X size={12} /></button>
                </span>
              ))}
              {chips.length > 1 && (
                <button type="button" onClick={() => patch({ entities: [], dims: { ...EMPTY_DIMS }, accounts: [], fluxStatus: 'all', fluxFilter: { ...config.fluxFilter, a: '', b: '' } })}
                  style={{ border: 'none', background: 'none', font: 'inherit', fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>
                  Clear All Filters
                </button>
              )}
            </div>
          )}

          {shown.summary.length > 0 && (
            <div aria-label="Summary" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 22px', margin: '0 2px 8px', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
              {shown.summary.map((f) => (
                <span key={f.label} style={{ color: 'var(--text-secondary)' }}>
                  {f.label} <strong style={{ color: f.tone === 'good' ? 'var(--ok-fg, #15803d)' : f.tone === 'bad' ? 'var(--bad-fg, #dc2626)' : 'var(--text-primary)' }}>
                    {/* 12/10/2026: a figure up top opens what its line on the report opens - its lines, or how it is worked out. */}
                    {f.drill
                      ? <button type="button" className="acct-drill" title="See the lines behind this amount" onClick={() => drillLatest({ code: '', title: f.label }, { drill: f.drill })}>{f.amount != null ? <Amount value={f.amount} /> : <Figure text={f.value} />}</button>
                      : f.how
                        ? <button type="button" className="acct-drill" style={HOW_LOOK} title="See how this is worked out" onClick={() => showHow(f.how)}>{f.amount != null ? <Amount value={f.amount} /> : <Figure text={f.value} />}</button>
                        : f.amount != null ? <Amount value={f.amount} /> : <Figure text={f.value} />}
                  </strong>
                </span>
              ))}
            </div>
          )}

          {/* What to know before reading the figures (a General Ledger over 25
              accounts shows balances only): quiet lines above the table, the
              explanation behind Why, a real warning in yellow with its icon. */}
          <ReportNotes notes={shown.notes} />
          {how && <HowPanel how={how} onDrill={drillLatest} onClose={() => setHowAt(null)} onStatement={openStatement} />}
          {flowOn && (
            <Suspense fallback={<SkeletonBlocks count={4} />}>
              {flowPick
                ? <FlowView result={shown} at={flowPick.at} onDrill={drillLatest} />
                : <p role="status" style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 2px' }}>Nothing to draw: this report has no amounts.</p>}
            </Suspense>
          )}
          {!flowOn && (<>
          <div className={`acct-report-wrap${full ? '' : ' acct-scroll-box'}`} data-testid="report-box" style={{ opacity: loading ? 0.6 : 1, ...(full ? { maxHeight: 'calc(100vh - 190px)' } : {}) }} onCopy={copyRaw}>
            {/* Oct 23 (Viral, item 10): the whole heading block - names and filter
                boxes - pins to the top of the box (acct-sticky-head, style.css). */}
            <table ref={setTableEl} className={`acct-report acct-rpt acct-sticky-head${shown.glLabel ? ' acct-gl' : ''}${shown.flux ? ' acct-flux' : ''}`}
              style={{ '--acct-row-py': DENSITIES.find((d) => d.key === density)?.py || '5px', ...(shown.flux ? { '--acct-flux-note-w': `${widths.width('note') || FLUX_NOTE_W}px`, '--acct-flux-flag-w': `${widths.width('flag') || FLUX_FLAG_W}px` } : {}) }}>
              <colgroup>
                {headCols.map((c) => <col key={c.key} style={widths.width(c.key) ? { width: widths.width(c.key), minWidth: widths.width(c.key) } : undefined} />)}
              </colgroup>
              <thead>
                <tr>
                  {headCols.map((c, i) => {
                    const w = widths.width(c.key);
                    const size = w ? { width: w, minWidth: w, maxWidth: w } : {};
                    return (
                      <th key={c.key} aria-label={c.label} title={c.hint || undefined} className={i === 0 ? 'acct-label acct-head' : c.type === 'date' || c.type === 'text' ? undefined : 'acct-num'}
                        aria-sort={sort.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
                        style={{ ...size, ...(c.emphasis ? EMPHASIS : {}), ...(c.hint ? { cursor: 'help' } : {}) }}>
                        <button type="button" className="acct-sort-head" onClick={() => cycleSort(c.key)} title={`Sort by ${c.label}`}>
                          {c.label}
                          <span aria-hidden="true" className={`acct-sort-mark${sort.key === c.key ? (sort.dir === 1 ? ' on asc' : ' on desc') : ''}`} />
                        </button>
                        <HeadFunnel view={pickView} col={pickCols[i]} />
                        <ColumnResizer {...widths.resizer(c.key, c.label)} />
                      </th>
                    );
                  })}
                </tr>
                <tr className="acct-filter-row">
                  {headCols.map((c, i) => {
                    const f = colFilters[c.key];
                    const setF = (v) => setColFilters((all) => ({ ...all, [c.key]: v }));
                    if (!isNumCol(c)) {
                      return (
                        <td key={c.key} className={i === 0 ? 'acct-head' : undefined}>
                          <input type="text" value={typeof f === 'string' ? f : ''} onChange={(e) => setF(e.target.value)} aria-label={`Filter ${c.label}`} placeholder="contains" />
                        </td>
                      );
                    }
                    const nf = f && typeof f === 'object' ? f : { op: '=', a: '', b: '' };
                    const fw = widths.width(c.key);
                    return (
                      <td key={c.key} style={fw ? { minWidth: fw, maxWidth: fw } : undefined}>
                        <span className="acct-op-filter">
                          <select value={nf.op} onChange={(e) => setF({ ...nf, op: e.target.value })} aria-label={`Operator for ${c.label}`} title="Compare with">
                            {NUM_OPS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                          </select>
                          <input type="text" inputMode="decimal" value={nf.a} onChange={(e) => setF({ ...nf, a: e.target.value })} aria-label={`Filter ${c.label}`}
                            placeholder={c.type === 'pct' ? '%' : '0.00'} className="acct-num" />
                          {nf.op === 'between' && (
                            <input type="text" inputMode="decimal" value={nf.b} onChange={(e) => setF({ ...nf, b: e.target.value })} aria-label={`Filter ${c.label} up to`}
                              placeholder="and" className="acct-num" />
                          )}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r, i) => {
                  const foldKey = r.kind === 'group' ? `g:${r.group}` : r.section;
                  const open = (r.kind === 'section' || r.kind === 'group') && (filterOn || !collapsed.has(foldKey));
                  return <StatementRow key={`${r.kind}-${r.group || ''}-${r.section || ''}-${r.code || r.label}-${i}`} row={r} columns={shown.columns} open={open} width={widths.width} widthSig={widthSig}
                    onToggle={() => toggleSection(foldKey)} onDrill={drillLatest} onHow={showHow} onEntry={(row) => row.entryId && setEntry({ id: row.entryId, no: row.entryNo || row.values?.[0] || '' })}
                    note={shown.flux ? noteProps : null} />;
                })}
                {/* The bottom line stays at the foot of the box while the rows scroll (Net Income, a Total). */}
                {paged.pinned.map((r, i) => (
                  <StatementRow key={`pinned-${r.kind}-${r.label}-${i}`} row={r} columns={shown.columns} open width={widths.width} widthSig={widthSig} onToggle={() => {}} onDrill={drillLatest} onHow={showHow} note={null}
                    pin={!r.noPin && i === paged.pinned.findIndex((x) => x.kind === 'grand')} />
                ))}
              </tbody>
            </table>
          </div>
          <Pager {...pager} />
          {entry && <EntryDetail key={entry.id} entryId={entry.id} entryNo={entry.no} onClose={() => setEntry(null)} panel />}
          {filterOn && (
            <div role="status" style={{ marginTop: 6, fontSize: 12, color: 'var(--text-secondary)', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>Filtered to {matchedCount.toLocaleString('en-US')} {matchedCount === 1 ? 'row' : 'rows'}. Section and grand totals are for the whole report.</span>
              <button type="button" onClick={() => { setColFilters({}); setPicks({}); }} style={{ border: 'none', background: 'none', font: 'inherit', fontSize: '0.75rem', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>Clear Column Filters</button>
            </div>
          )}
          </>)}
          <ReportFoot generatedAt={shown.generatedAt} entries={!!shown.glLabel} />
        </div>
      )}
    </div>
  );
}

// Copying cells puts raw numbers on the clipboard: "(3,418.07)" pastes into
// Excel as -3418.07, a dash as 0 and "1,500.00" as 1500.00, so formulas work.
// The lines over a report (reportModel.reportNote): a quiet line each, the
// explanation opened in place from its link ("Why", "How Flags Work"), and a
// real warning - figures that could not be read, lines not listed - in yellow
// with its icon. No box, no stack of panels (Neil, 11/17/2026).
function ReportNotes({ notes }) {
  const [open, setOpen] = useState('');
  const list = (notes || []).map(reportNote).filter((n) => n.text);
  if (!list.length) return null;
  return (
    <div role="note" className="acct-notes">
      {list.map((n, i) => {
        // Open by what the link says, so a count changing in the line (Flux,
        // as lines are reviewed) does not close the explanation under it.
        const id = `${i}:${n.whyLabel}`;
        return (
          <div key={id} className={n.warn ? 'acct-note-line acct-note-warn' : 'acct-note-line'}>
            {n.warn && <WarnMark />}
            <span>{n.text}</span>
            {n.why && <> <button type="button" className="acct-note-why" aria-expanded={open === id} onClick={() => setOpen(open === id ? '' : id)}>{n.whyLabel}</button></>}
            {n.why && open === id && <div className="acct-note-more">{n.why}</div>}
          </div>
        );
      })}
    </div>
  );
}

// How a worked-out figure is worked out (12/10/2026, reportModel cellHow):
// the figure's name and one plain sentence, then what it is made of - one
// row a part, hairlines between, each part that is posted opening its own
// lines - and the figure itself at the foot. In the page over the report,
// never a box (the 11/17 rule); Close or Escape puts it away.
const HOW_LOOK = { textDecorationStyle: 'dotted' };
function HowPanel({ how, onDrill, onClose, onStatement }) {
  const ref = useRef(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [how]);
  const row = { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 16, padding: '4px 0', borderTop: '1px solid var(--border-color)' };
  const figure = (p) => (p.value != null ? <Amount value={p.value} zero="dash" /> : <Figure text={p.text || '-'} />);
  return (
    <section ref={ref} aria-label={`How ${how.title} Is Worked Out`} className="acct-how" style={{ margin: '0 2px 10px', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 4 }}>
        <strong>{how.title}</strong>
        <span style={{ color: 'var(--text-secondary)', flex: '1 1 260px' }}>{how.text}</span>
        {how.statement && onStatement && <button type="button" className="acct-note-why" onClick={() => onStatement(how.statement)}>Open the Income Statement</button>}
        <button type="button" className="acct-note-why" onClick={onClose}>Close</button>
      </div>
      <div style={{ maxHeight: 280, overflowY: 'auto' }}>
        {(how.parts || []).map((p, i) => (
          <div key={`${p.label}-${i}`} style={row}>
            <span style={{ minWidth: 0 }}>{p.less ? 'Less ' : ''}{p.label}</span>
            <span className="acct-num" style={{ whiteSpace: 'nowrap' }}>
              {p.drill
                ? <button type="button" className="acct-drill" title="See the lines behind this amount" onClick={() => onDrill({ code: '', title: p.label }, { drill: p.drill })}>{figure(p)}</button>
                : figure(p)}
            </span>
          </div>
        ))}
        {!(how.parts || []).length && <div style={{ ...row, color: 'var(--text-secondary)' }}>Nothing to list.</div>}
      </div>
      {how.result && (
        <div style={{ ...row, fontWeight: 600 }}>
          <span>{how.result.label}</span>
          <span className="acct-num" style={{ whiteSpace: 'nowrap' }}>{figure(how.result)}</span>
        </div>
      )}
    </section>
  );
}

// Under every report: when it was read. How to click, fold and resize is one
// link away instead of a permanent sentence (12/09/2026).
function ReportFoot({ generatedAt, entries }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="acct-report-foot">
      {generatedAt ? `Generated ${formatDate(generatedAt)} from the Nexus Accounting ledger.` : 'From the Nexus Accounting ledger.'}{' '}
      <button type="button" className="acct-note-why" aria-expanded={open} onClick={() => setOpen((v) => !v)}>How This Table Works</button>
      {open && (
        <div className="acct-note-more">
          Click any underlined amount for the lines behind it{entries ? ', an entry number for the whole entry' : ''}; click a section to fold it; drag the edge of a column heading to change its width (double-click fits it).
        </div>
      )}
    </div>
  );
}

function copyRaw(e) {
  const text = String(window.getSelection?.() || '');
  if (!text.trim()) return;
  const raw = text
    .replace(/\((\d[\d,]*\.?\d*%?)\)/g, '-$1')
    .replace(/(^|\s)-(?=\s|$)/gm, (_m, lead) => `${lead}0`)
    .replace(/(\d),(?=\d{3})/g, '$1');
  e.clipboardData.setData('text/plain', raw);
  e.preventDefault();
}

// The Total column beside a run of period or entity columns.
const EMPHASIS = { fontWeight: 700, borderLeft: '2px solid var(--border-color)' };
// A filter in force, under the report title; its X takes it off.
const CHIP = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 10px', borderRadius: 999, fontSize: '0.75rem', maxWidth: 320, border: '1px solid var(--wk-brand, #2b45e1)', background: 'var(--wk-brand-tint, #e8ecfd)', color: 'var(--wk-brand-ink, #2b45e1)', fontWeight: 600 };

const tint = (v) => (v < 0 ? 'var(--bad-fg, #dc2626)' : v > 0 ? 'var(--ok-fg, #15803d)' : undefined);

// One line of a statement: a fold-able section heading with its total, an
// account (code and name on one line, every amount a drill-down), or a total.
// Every figure with a window behind it drills (Charmi, 10/02) - an account
// into its lines, a section total or subtotal into the column's whole
// period; only a ledger line itself (it IS a line) and a variance do not.
// A vendor's heading on Spend by Vendor opens its lines too (12/10/2026); every
// other group heading says noDrill.
const DRILL_KINDS = new Set(['account', 'section', 'subtotal', 'grand', 'group']);
// The accounting service's time-out, in the words of the screen (item 31).
function plainError(text) {
  return /too many ledger lines|statement timeout|canceling statement/i.test(text || '') ? 'Too many lines for one run - pick an entity or a shorter period.' : text;
}
// Oct 7: `width(key)` is the column's dragged width (item 32); `drills` on a
// row overrides a column's window (an Opening balance opens every line
// before the period); `noDrill` keeps a computed figure (a group total, Net
// Income on a cash flow) from opening "every line"; an entry number opens
// the entry (item 33); `note` carries the Flux explanation editing (item 26a).
// Memoized (11/11/2026, speed pass): opening an entry, typing in the search or
// any other change to the screen no longer redraws every line of a long
// General Ledger. A row redraws when its data, the columns, its fold, the
// flux notes or the column widths change. The callbacks are left out of the
// comparison on purpose: toggle and entry only call state setters, and drill
// goes through ReportsTab's always-current wrapper.
const sameRow = (a, b) => a.row === b.row && a.columns === b.columns && a.open === b.open && a.note === b.note
  && a.widthSig === b.widthSig && !a.onEntry === !b.onEntry && !a.pin === !b.pin;
const StatementRow = memo(StatementRowView, sameRow);

function StatementRowView({ row, columns, open, width = () => undefined, onToggle, onDrill, onHow = null, onEntry = null, note = null, pin = false }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const variance = columns.findIndex((c) => c.type === 'variance');
  const labelW = width('__label');
  // A folded group shows its totals on its heading.
  const values = row.kind === 'group' && !open && row.totals ? row.totals : row.values;
  const cells = columns.map((c, i) => {
    const v = values[i];
    const w = width(c.key);
    const cap = w ? { maxWidth: w, overflow: 'hidden', textOverflow: 'ellipsis' } : {};
    // Oct 14 (Vinod: Debit, Credit and Balance would not resize on the General
    // Ledger): an amount cell keeps to its column's dragged width too, like text.
    const numCap = w ? { minWidth: w, maxWidth: w, overflow: 'hidden', textOverflow: 'ellipsis' } : {};
    if (c.type === 'date') return <td key={c.key} style={{ color: 'var(--text-secondary)', ...cap }}>{v || (row.kind === 'account' ? '-' : '')}</td>;
    if (c.type === 'text' && c.key === 'note' && note && row.kind === 'account' && row.code) {
      return <NoteCell key={c.key} row={row} value={v} note={note} maxWidth={w || 360} />;
    }
    if (c.type === 'text' && c.key === 'flag' && note && row.kind === 'account' && row.code) {
      return <ReviewCell key={c.key} row={row} value={v} note={note} />;
    }
    if (c.type === 'text' && c.key === 'flag' && v) {
      return <td key={c.key}><span className={`acct-review ${REVIEW_WORD[v] || 'acct-review-muted'}`}>{v}</span></td>;
    }
    if (c.type === 'text' && c.key === 'entry' && row.kind === 'line' && row.entryId && onEntry && v) {
      return (
        <td key={c.key} style={cap}>
          <button type="button" className="acct-drill" title="Open the journal entry" onClick={(e) => { e.stopPropagation(); onEntry(row); }}>{v}</button>
        </td>
      );
    }
    if (c.type === 'text') return <td key={c.key} title={v || undefined} style={{ maxWidth: w || (c.key === 'description' ? 460 : 220), overflow: 'hidden', textOverflow: 'ellipsis', color: row.kind === 'line' ? undefined : 'var(--text-secondary)' }}>{v || ''}</td>;
    if (c.blank) return <td key={c.key} className="acct-num" style={w ? numCap : undefined} />;
    // A worked-out figure opens how it is worked out (12/10/2026, cellHow).
    const howOf = (fig, how = onHow && cellHow(row, columns, i)) => (how
      ? <button type="button" className="acct-drill" style={HOW_LOOK} title="See how this is worked out" onClick={(e) => { e.stopPropagation(); onHow(how); }}>{fig}</button>
      : fig);
    // A percent that cannot be worked out is the same pale dash as a zero.
    if (c.type === 'pct') return <td key={c.key} className={v ? 'acct-num' : 'acct-num acct-zero'} style={{ ...numCap, color: v ? tint(values[variance]) : undefined }}>{v ? howOf(<Figure text={v} />) : <Figure text="-" />}</td>;
    if (row.kind === 'margin') { const text = cellText(row, c, v); return <td key={c.key} className={text ? 'acct-num' : 'acct-num acct-zero'} style={{ ...numCap, ...(c.emphasis ? EMPHASIS : {}), color: text ? tint(v) : undefined }}>{text ? howOf(<Figure text={text} />) : <Figure text="-" />}</td>; }
    if (v === '' || v == null) return <td key={c.key} className="acct-num" style={w ? numCap : undefined} />;
    // A zero steps back (12/09/2026): a pale dash with no underline, so the
    // real amounts of a statement with many columns are the ones that show.
    // It still opens its lines.
    const zero = typeof v === 'number' && Math.abs(v) < 0.005 && row.kind !== 'line';
    if (c.type === 'variance') return <td key={c.key} className={zero ? 'acct-num acct-zero' : 'acct-num'} style={{ ...numCap, color: tint(v) }}>{howOf(<Amount value={v} zero="dash" />)}</td>;
    // A zero is a dash on the statement; a ledger line leaves its empty side blank.
    const figure = <Amount value={v} zero={row.kind === 'line' ? 'blank' : 'dash'} />;
    const look = zero ? undefined : row.tone ? { color: v >= 0 ? 'var(--ok-fg, #15803d)' : 'var(--bad-fg, #dc2626)' } : c.key === 'other' && columns.length > 2 ? { color: 'var(--text-secondary)' } : row.kind === 'account' && v < 0 && columns.length === 2 && columns[1].type === 'date' ? { color: 'var(--bad-fg, #dc2626)' } : undefined;
    const style = c.emphasis ? { ...numCap, ...EMPHASIS, ...look } : { ...numCap, ...look };
    const drill = row.drills?.[i] || c.drill;
    const drills = drill && !row.noDrill && DRILL_KINDS.has(row.kind) && (row.kind !== 'section' || !row.values.every((x) => typeof x !== 'number'));
    // A figure with a How of its own (several accounts, an adjustment) shows
    // that first; every part of it opens its own lines.
    const how = onHow && row.hows?.[i];
    return (
      <td key={c.key} className={zero ? 'acct-num acct-zero' : 'acct-num'} style={style}>
        {how
          ? howOf(figure, how)
          : drills
            ? <button type="button" className="acct-drill" title={row.code ? 'See the lines behind this amount' : 'See every line behind this total'} onClick={(e) => { e.stopPropagation(); onDrill(row, { ...c, drill }); }}>{figure}</button>
            : figure}
      </td>
    );
  });
  const labelStyle = labelW ? { maxWidth: labelW } : undefined;
  if (row.kind === 'section' || row.kind === 'group') {
    // A heading folds what is under it; one with nothing under it has no arrow (item 20).
    const folds = row.kind === 'group' || row.count > 0;
    return (
      <tr className={`acct-section${row.kind === 'group' ? ' acct-group' : ''}${open && folds ? ' acct-open' : ''}`} onClick={folds ? onToggle : undefined} title={folds ? (open ? 'Click to fold' : 'Click to open') : undefined}>
        <td className="acct-label" style={labelStyle} title={row.label}>
          {folds && (
            <button type="button" className="acct-fold" aria-expanded={open} aria-label={`${open ? 'Fold' : 'Open'} ${row.label}`} onClick={(e) => { e.stopPropagation(); onToggle(); }}>
              <Chevron size={13} />
            </button>
          )}
          {row.code && row.title ? <><span className="acct-code">{row.code}</span>{row.title}</> : row.label}{!open || row.kind === 'group' ? <span className="acct-count">{row.count}</span> : null}
        </td>
        {cells}
      </tr>
    );
  }
  if (row.kind === 'line') {
    const opens = row.entryId && onEntry;
    return (
      <tr className={opens ? 'acct-line-link' : undefined} onClick={opens ? () => onEntry(row) : undefined} title={opens ? 'Open the journal entry' : undefined}>
        <td className="acct-label acct-indent" style={{ color: 'var(--text-secondary)', ...(labelStyle || {}) }}>{row.label}</td>
        {cells}
      </tr>
    );
  }
  if (row.kind === 'account') {
    return (
      <tr className={row.flag ? (row.explained ? 'acct-flag acct-flag-done' : 'acct-flag') : undefined} title={row.flag ? 'Over the flux thresholds' : undefined}>
        <td className={`acct-label${row.section || row.group ? ' acct-indent' : ''}`} style={labelStyle} title={`${row.code ? `${row.code} ` : ''}${row.title}`}>
          {row.code ? <span className="acct-code">{row.code}</span> : null}
          <span>{row.title}</span>
          {row.inactive ? <span className="acct-count" title="Inactive in Intacct">Inactive</span> : null}
        </td>
        {cells}
      </tr>
    );
  }
  return (
    <tr className={row.kind === 'grand' ? `acct-grand${pin ? ' acct-pin-bottom' : ''}` : row.kind === 'subtotal' || row.kind === 'margin' ? 'acct-subtotal' : undefined} style={row.kind === 'warn' ? { color: 'var(--bad-fg, #dc2626)' } : undefined}>
      <td className={`acct-label${row.section && row.kind === 'subtotal' ? ' acct-indent' : ''}`} style={labelStyle}>{row.label}</td>
      {cells}
    </tr>
  );
}

// The Review cell of a Flux line (Charmi, 10/15): Open (flagged, nothing
// written - amber, someone has to act), Answered (an explanation is written -
// the reviewer's turn), Reviewed (signed off - quiet). The check mark marks it
// Reviewed, the arrow reopens it; only an editor sees them.
// Oct 22 (Charmi): the signed-off state reads Reviewed, not Closed.
// 12/09/2026 (Neil, the readability pass): the state is a plain colored word
// in the row's own line - no pill, and no wash across the row (three row
// colors with the banding). Review and Explanation stay at the right edge.
const REVIEW_WORD = { Open: 'acct-review-open', Answered: 'acct-review-answered', Reviewed: 'acct-review-muted' };
const FLUX_NOTE_W = 260;   // the pinned Explanation column, until it is dragged
const FLUX_FLAG_W = 112;   // the pinned Review column
const FLUX_LABEL_MIN = 220; // the Account column at its narrowest (style.css .acct-flux)
const REVIEW_HINT = { Open: 'Over the flux thresholds - needs an explanation', Answered: 'Explained - waiting for the reviewer to mark it Reviewed', Reviewed: 'The variance is explained and a reviewer signed it off' };
function ReviewCell({ row, value, note }) {
  const busy = note.busy === row.code;
  const name = `${row.code} ${row.title}`;
  const closed = row.status === 'closed';
  const iconBtn = { border: 'none', background: 'none', padding: 2, cursor: busy ? 'wait' : 'pointer', color: 'var(--text-muted)', display: 'inline-flex' };
  const by = closed && row.closedBy ? ` by ${row.closedBy}` : '';
  return (
    <td style={{ whiteSpace: 'nowrap' }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {value ? <span className={`acct-review ${REVIEW_WORD[value] || 'acct-review-muted'}`} title={`${REVIEW_HINT[value] || ''}${by}`}>{value}</span> : null}
        {note.canEdit && (closed
          ? <button type="button" style={iconBtn} disabled={busy} onClick={() => note.onReview(row.code, false)} aria-label={`Reopen the review of ${name}`} title="Reopen the review"><RotateCcw size={13} /></button>
          : (value || row.flag) && <button type="button" style={iconBtn} disabled={busy} onClick={() => note.onReview(row.code, true)} aria-label={`Mark ${name} Reviewed`} title="Mark Reviewed - the variance is explained"><Check size={13} /></button>)}
      </span>
    </td>
  );
}

// The Explanation cell of a Flux line (item 26a): the text with a pencil and
// a trash can; the pencil turns the cell into a box (Enter or leaving it
// saves, Esc cancels, Shift+Enter starts a new line), the trash asks
// "Remove / Keep" in the cell - no dialog.
function NoteCell({ row, value, note, maxWidth }) {
  const editing = note.edit?.code === row.code;
  const removing = note.remove === row.code;
  const busy = note.busy === row.code;
  const err = note.error?.code === row.code ? note.error.text : '';
  const cancelled = useRef(false);
  const name = `${row.code} ${row.title}`;
  if (editing) {
    return (
      <td style={{ minWidth: 260, maxWidth: Math.max(maxWidth, 320), whiteSpace: 'normal' }}>
        <textarea value={note.edit.text} maxLength={2000} rows={2} autoFocus aria-label={`Explanation for ${name}`} placeholder="Why did this account move?"
          onChange={(e) => note.onText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelled.current = true; note.onCancel(); }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); note.onSave(row.code, note.edit.text); }
          }}
          onBlur={() => { if (cancelled.current) { cancelled.current = false; return; } note.onSave(row.code, note.edit.text); }}
          style={{ ...control, width: '100%', height: 'auto', padding: 6, lineHeight: 1.4, resize: 'vertical', fontSize: 13 }} />
      </td>
    );
  }
  const iconBtn = { border: 'none', background: 'none', padding: 2, cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex' };
  return (
    <td style={{ maxWidth, overflow: 'hidden' }} title={value || undefined}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {removing ? (
          <>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Remove this explanation?</span>
            <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '1px 8px', color: 'var(--bad-fg, #dc2626)' }} onClick={() => note.onSave(row.code, '')}>Remove</button>
            <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '1px 8px' }} onClick={note.onKeep}>Keep</button>
          </>
        ) : (
          <>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: value ? undefined : 'var(--text-muted)' }}>{busy ? 'Saving...' : value || ''}</span>
            {note.canEdit && <button type="button" style={iconBtn} onClick={() => note.onEdit(row.code)} aria-label={`${value ? 'Edit' : 'Add'} explanation for ${name}`} title={value ? 'Edit the explanation' : 'Write why this account moved'}><Pencil size={13} /></button>}
            {value && note.canEdit && <button type="button" style={iconBtn} onClick={() => note.onAskRemove(row.code)} aria-label={`Remove explanation for ${name}`} title="Remove the explanation"><Trash2 size={13} /></button>}
          </>
        )}
      </span>
      {err && <span role="alert" style={{ display: 'block', fontSize: 12, color: 'var(--bad-fg, #dc2626)', whiteSpace: 'normal' }}>{err}</span>}
    </td>
  );
}
