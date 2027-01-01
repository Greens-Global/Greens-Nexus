// Operations - the storage facilities, read from Cubby (Oct 2026).
//
// Replaces the mock FMS / Reputation / Site Staff tabs. Nothing here is typed
// in: every figure comes from GET /facility-ops/summary, which reads the copy
// of Cubby the server syncs into the database every 15 minutes (Oct 15).
// One fetch feeds all four tabs and the facility picker, so switching either
// is instant. Nexus only reads - payments, leases and tenant edits stay in
// Cubby, and each tenant row links there. Full Screen (Neil, 10/31/2026)
// folds the left navigation away for the wide tables and maps.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutDashboard, HandCoins, Warehouse, ListChecks, Scale, FileSpreadsheet, RefreshCw, TrendingUp, Gauge, Map as MapIcon, Lightbulb, Users, LineChart, Tags, ArrowUpRight, Target, CalendarClock, Wrench, Download, MapPinned, Contact } from 'lucide-react';
import ModuleTabs from '../components/ModuleTabs';
import { ErrorBanner, LoadingState } from '../components/AsyncState';
import { api } from '../api';
import { combine, PERIODS, periodRange } from '../operations/model';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { Overview, Collections, Units, Worklist } from '../operations/OpsTabs';
import RateManagement from '../operations/RateManagement';
import Reports from '../operations/Reports';
import Lookup from '../operations/Lookup';
import SyncStatus from '../operations/SyncStatus';
import Revenue from '../operations/Revenue';
import Portfolio from '../operations/Portfolio';
import Tenants from '../operations/Tenants';
import ThirdPartyPanel from '../operations/ThirdPartyPanel';
import { isThirdParty } from '../operations/thirdParty';
import { CUSTOM, CustomizeDashboard } from '../operations/DashFilterBar';
import OpsFilterBar, { OpsBarSlot, Seg } from '../operations/OpsFilterBar';
import SavedViews from '../operations/SavedViews';
import { activeCount, narrow, PAGE_DEFAULTS } from '../operations/pageFilters';
import { DEFAULT_CARDS } from '../operations/OpsTabs';
import { useOpsDashboard, useSavedViews } from '../operations/opsPrefs';
import { readFacility, rememberFacility, takeHandoff } from '../operations/facilityChoice';
import FacilityPlaceLine from '../operations/FacilityPlaceLine';
import { placeAttention, useFacilityPlaces } from '../operations/facilityPlaces';
import { useRole } from '../contexts/RoleContext';
import ViewSizeButtons from '../components/ViewSizeButtons';
import '../operations/ops.css';
// Ops Budget (Oct 21): results vs budget and last year per site. Lazy, its own chunk.
const OpsBudget = lazy(() => import('../operations/OpsBudget'));
// Site Map (Oct 20): the 3D site model with layers. Lazy, so three.js loads only on that tab.
const SiteMap = lazy(() => import('../operations/SiteMap'));
// Pricing Insights (Visesh, Oct 20): insights from Cubby's pricing + the market. Lazy, its own chunk.
const PricingInsights = lazy(() => import('../operations/PricingInsights'));
// Pricing Review (Neil, 11/29/2026): the rate plan beside the market, read only. Lazy, its own chunk.
// In the bar only once /facility-ops/pricing-review/status says its switch is on (off by default).
const PricingReview = lazy(() => import('../operations/PricingReview'));
// Customer Map (Neil, Oct 21): current customers around each facility, with rings. Lazy, its own chunk.
const CustomerMap = lazy(() => import('../operations/CustomerMap'));

const SYNC_POLL_MS = 3000;
const NOT_CONNECTED = "Cubby is not connected on this server yet. An administrator needs to set CUBBY_API_KEY in the API's app settings.";
// Below Manager it reads without the server setting's name (phone review, 11/13/2026).
const NOT_CONNECTED_PLAIN = 'Cubby is not connected yet - ask IT to connect it.';

// The bar is five dropdowns, like Accounting's (Visesh, Oct 21): every screen
// and every view inside one is a menu item, so nothing is picked from a row of
// pills or a View box in the page. The old tab keys did not change - a group
// is only how the bar draws them - so bookmarks and notification links land.
// A view inside a screen is `<screen>-<view>` (reports-scheduled); the screen's
// own key is its first view.
const TABS = [
  { key: 'dashboard', label: 'Dashboard', Icon: LayoutDashboard, items: [
    { key: 'overview',    label: 'Overview',        Icon: LayoutDashboard },
    // Each site against plan and last year, from the Ops Budget workbook and Cubby (Oct 21).
    { key: 'budget',      label: 'Ops Budget',      Icon: Target },
    // The Daily Flash for any set of properties, with its own picker and month (Neil, Oct 20).
    { key: 'portfolio',   label: 'Portfolio',       Icon: Gauge },
    { key: 'site-map',    label: 'Site Map',        Icon: MapIcon },
    // Managers and up, or Operations Full - the ECRI Management door (Oct 21).
    { key: 'customer-map', label: 'Customer Map',   Icon: MapPinned },
  ] },
  { key: 'facilities', label: 'Facilities', Icon: Warehouse, items: [
    // The tenant directory (Neil, 11/17/2026): a read-only copy of Cubby's
    // tenant details, only for people the access rules give Tenant Details.
    { key: 'tenants',     label: 'Tenants',         Icon: Contact },
    { key: 'collections', label: 'Collections',     Icon: HandCoins },
    { key: 'units',       label: 'Units & Pricing', Icon: Warehouse },
    // Cubby's own name for it (Miranda, Oct 21); the key stays for links and bookmarks.
    { key: 'worklist',    label: 'Facility Tasks',  Icon: ListChecks },
  ] },
  // Revenue Management (Oct 28 2026 call with Neil, B15): one menu where
  // "Pricing" and "ECRI Management" were two. Rate Management holds every
  // page that was under Pricing, as five pages since 12/31/2026 (PAGE_VIEWS), and ECRI
  // Management the rent changes for existing tenants. The item keys did not
  // change, so bookmarks and notification links still land; the old menu keys
  // open their first page (MENU_ALIASES).
  { key: 'revenue-management', label: 'Revenue Management', Icon: TrendingUp, columns: true, items: [
    // Ranked insights from Cubby's pricing, the rent roll and the market (Visesh,
    // Oct 20) - one menu item per section. Rate Management as Miranda's CMA (Oct 21).
    { key: 'pricing-menu', label: 'Rate Management', Icon: Scale, items: [
      // The CMA as one input page (B17): every unit type, every competitor's rate and promotion.
      { key: 'market-cma',          label: 'CMA',                 Icon: Scale },
      { key: 'market',              label: 'Rates',               Icon: Tags },
      { key: 'market-history',      label: 'History',             Icon: LineChart },
      { key: 'market-review',       label: 'Review & Push',       Icon: ArrowUpRight },
      { key: 'pricing',             label: 'Insights',            Icon: Lightbulb },
    ] },
    // Rent changes for existing tenants (Neil, Oct 20) - managers and admins, or an Operations Full grant.
    // "ECRI Management", Cubby's word for it (Miranda, Oct 21: "0 confusion"); the keys stay.
    { key: 'revenue-menu', label: 'ECRI Management', Icon: TrendingUp, items: [
      { key: 'revenue',            label: 'Tenants',      Icon: Users },
      { key: 'revenue-strategies', label: 'Strategies',   Icon: Target },
      { key: 'revenue-batches',    label: 'Rent Changes', Icon: TrendingUp },
      // About existing tenants, so it stands here; everyone in Operations reads it, as before.
      { key: 'pricing-ecri',       label: 'ECRI',         Icon: ArrowUpRight },
    ] },
  ] },
  { key: 'reports-menu', label: 'Reports', Icon: FileSpreadsheet, items: [
    { key: 'reports',           label: 'Reports Center', Icon: FileSpreadsheet },
    { key: 'reports-scheduled', label: 'Scheduled',      Icon: CalendarClock },
    { key: 'reports-builder',   label: 'Report Builder', Icon: Wrench },
    { key: 'reports-exports',   label: 'Quick Exports',  Icon: Download },
  ] },
];
// Rate Management's 12 pages as five (Neil, 12/31/2026, docs/reviews/Rate-Management-Pages.md):
// a page's views stand side by side in the filter bar. Every old key still opens its own view.
const PAGE_VIEWS = {
  'market-cma': [['market-cma', 'CMA'], ['pricing-competitive', 'Competitive Pricing'], ['market-comps', 'Comp Set & Manual Entry']],
  market: [['market', 'CMA Overview'], ['pricing-standard', 'Standard Rates']],
  'market-history': [['market-history', 'Rate History'], ['pricing-trends', 'Trends']],
  pricing: [['pricing', 'Pricing Insights'], ['pricing-risk', 'Revenue at Risk'], ['pricing-discounts', 'Discounts']],
};
const PAGE_OF = Object.fromEntries(Object.entries(PAGE_VIEWS).flatMap(([page, views]) => views.map(([k]) => [k, page])));
// A bar key -> the screen it opens and the view inside it.
const SCREEN_VIEWS = {
  pricing: { prefix: 'pricing', first: 'overview' },
  revenue: { prefix: 'revenue', first: 'tenants' },
  reports: { prefix: 'reports', first: 'reports' },
  market: { prefix: 'market', first: 'overview' },
};
const screenOf = (key) => {
  for (const [screen, { prefix, first }] of Object.entries(SCREEN_VIEWS)) {
    if (key === screen) return { screen, view: first };
    if (key.startsWith(`${prefix}-`)) return { screen, view: key.slice(prefix.length + 1) };
  }
  return { screen: key, view: '' };
};
// Menu items only managers (and the Operations Full grant) see.
const MANAGER_ITEMS = new Set(['customer-map', 'revenue', 'revenue-strategies', 'revenue-batches']);
// Leaves out the keys at any depth (a section inside Revenue Management too);
// a menu left with nothing in it goes as well.
const without = (tabs, keys) => tabs.filter((t) => !keys.has(t.key)).map((t) => (t.items ? { ...t, items: without(t.items, keys) } : t))
  .filter((t) => !t.items || t.items.length);
const STAFF_TABS = without(TABS, MANAGER_ITEMS);
// Tenants is in the bar only once /facility-ops/access/me says Tenant Details.
const TENANT_ITEMS = new Set(['tenants']);
const TABS_NO_TENANTS = without(TABS, TENANT_ITEMS);
const STAFF_TABS_NO_TENANTS = without(STAFF_TABS, TENANT_ITEMS);
const viewKey = (screen, view) => (view === SCREEN_VIEWS[screen].first ? screen : `${SCREEN_VIEWS[screen].prefix}-${view}`);
// Tabs that work on one facility at a time and are not about a period. With
// several properties picked they open on the one they were last on, else the
// first (the first with a site model, for the Site Map); the choice itself
// stays, so the other tabs still cover every property picked.
const ONE_FACILITY = new Set(['market', 'revenue', 'site-map', 'rate-review']);
// Pricing Review sits LAST in Revenue Management, beside today's screens, so no existing key lands anywhere new.
const REVIEW_ITEM = { key: 'rate-review', label: 'Pricing Review', Icon: Scale };
const withReview = (tabs) => tabs.map((t) => (t.key === 'revenue-management' ? { ...t, items: [...t.items, REVIEW_ITEM] } : t));
const NO_PERIOD = new Set([...ONE_FACILITY, 'pricing', 'customer-map', 'tenants']);
const leafKeys = (tabs) => tabs.flatMap((t) => (t.items ? leafKeys(t.items) : [t.key]));
/** What a page is called: its view's own name, else its name in the menu. */
const pageNameOf = (tabs, key) => {
  const view = PAGE_VIEWS[PAGE_OF[key]]?.find(([k]) => k === key);
  if (view) return view[1];
  const find = (items) => items.reduce((hit, t) => hit || (t.key === key ? t.label : find(t.items || [])), '');
  return find(tabs);
};
// A menu's own key (any depth) -> the first page in it.
const firstLeaf = (t) => (t.items ? firstLeaf(t.items[0]) : t.key);
const findMenu = (tabs, key) => {
  for (const t of tabs) {
    if (!t.items) continue;
    if (t.key === key) return t;
    const hit = findMenu(t.items, key);
    if (hit) return hit;
  }
  return null;
};

// Which properties every tab covers is the person's own choice (opsPrefs.js), with
// the period beside it; the tabs that work on one facility at a time remember
// theirs on this device (facilityChoice.js, which other modules open Operations through).
export default function FacilityOperations({ activeSub, onSubChange }) {
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [refreshing, setRefreshing] = useState(false);
  // The facility the one-at-a-time tabs are on, remembered on this device.
  const [picked, setPickedState] = useState(readFacility);
  const keepPicked = useCallback((id) => { setPickedState(id); rememberFacility(id); }, []);
  // Where the last KPI / chart bar pointed: the card to scroll to and, for the
  // past-due table, what to narrow it to. `n` changes on every click so the
  // same target can be asked for twice.
  const [focus, setFocus] = useState(null);

  const load = useCallback(async (fresh = false) => {
    if (fresh) setRefreshing(true);
    else setState((s) => (s.data ? s : { status: 'loading', data: null, error: null }));
    try {
      const data = await api.getFacilityOps(fresh);
      setState({ status: 'ready', data, error: null });
    } catch (err) {
      console.error('Operations: could not load facility figures', err);
      // Keep what is on screen when a refresh fails; only an empty screen shows the error.
      setState((s) => (s.data ? s : { status: 'error', data: null, error: err }));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Stores another operator runs (CubeSmart, Oct 20 2026): their own read, so a
  // Cubby problem never hides them and theirs never hides Cubby's.
  const [thirdParty, setThirdParty] = useState([]);
  const loadThirdParty = useCallback(async () => {
    try {
      const r = await api.getThirdPartyFacilities?.();
      if (r) setThirdParty(r.facilities || []);
    } catch (err) {
      console.error('Operations: could not load the operator-managed stores', err);
    }
  }, []);
  useEffect(() => { loadThirdParty(); }, [loadThirdParty]);
  useEffect(() => pollWhileVisible(() => loadThirdParty(), 5 * 60 * 1000), [loadThirdParty]);

  // Hours clocked at each store (Neil, 11/21/2026): the Facility Scorecard's own read, from the
  // Time Clock, not Cubby - a failure costs the column, never the screen.
  const [storeHours, setStoreHours] = useState(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await api.getOpsStoreHours?.();
        if (alive && r) setStoreHours(r);
      } catch (err) {
        console.error('Operations: could not load the hours per store', err);
      }
    })();
    return () => { alive = false; };
  }, []);

  // Refresh asks the server for a Cubby sync (it runs in the background), polls
  // until it is done, then re-reads the figures. A sync someone else started
  // counts too: wait for it instead of starting another.
  const [notice, setNotice] = useState('');
  // Only managers and above are told about the missing key; everyone sees the delayed chip.
  const role = useRole();
  const canSeeKeyHint = role?.can?.('manager') ?? false;
  const canRevenue = role?.canAccessModule ? role.canAccessModule('operations', 'manager', 'full') : (role?.can?.('manager') ?? false);
  // Tenant Details (Neil, 11/17/2026): asked once. Until the answer is in,
  // and when it could not be read, the Tenants tab is simply not in the bar.
  const [tenantAccess, setTenantAccess] = useState('loading');   // loading | yes | no | error
  const [accessTry, setAccessTry] = useState(0);
  useEffect(() => {
    let on = true;
    Promise.resolve()
      .then(() => api.opsAccessMe?.())
      .then((a) => { if (on) setTenantAccess(a?.tenantDetails ? 'yes' : 'no'); })
      .catch((err) => {
        console.error('Operations: could not read the tenant access', err);
        if (on) setTenantAccess('error');
      });
    return () => { on = false; };
  }, [accessTry]);
  const seesTenants = tenantAccess === 'yes';
  // Pricing Review (Neil, 11/29/2026): asked once; off, unanswered or failed = not in the bar.
  const [reviewOn, setReviewOn] = useState(false);
  useEffect(() => {
    let on = true;
    Promise.resolve()
      .then(() => api.getOpsPricingReviewStatus?.())
      .then((s) => { if (on) setReviewOn(s?.reviewScreen === true); })
      .catch(() => { if (on) setReviewOn(false); });
    return () => { on = false; };
  }, []);
  const baseTabs = canRevenue ? (seesTenants ? TABS : TABS_NO_TENANTS) : (seesTenants ? STAFF_TABS : STAFF_TABS_NO_TENANTS);
  const tabs = useMemo(() => (reviewOn ? withReview(baseTabs) : baseTabs), [reviewOn, baseTabs]);
  // A menu's own key opens its first item; the old mock tab ids (fms,
  // reputation, site-staff) and anything else unknown open the Overview.
  const leaves = useMemo(() => leafKeys(tabs).flatMap((k) => PAGE_VIEWS[k]?.map(([v]) => v) || [k]), [tabs]);
  const group = findMenu(tabs, activeSub);
  const wanted = group ? firstLeaf(group) : activeSub;
  // A link straight to Tenants (the phone menu, search, a bookmark) lands on
  // Tenants whoever follows it: the screen itself says when it is not theirs.
  const sub = leaves.includes(wanted) ? wanted
    : (wanted === 'revenue' || String(wanted).startsWith('revenue-')) ? 'revenue'
    : wanted === 'tenants' ? 'tenants' : 'overview';
  const { screen, view } = screenOf(sub);
  const onView = (s) => (v) => onSubChange?.(viewKey(s, v));
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;   // StrictMode mounts twice; the second mount must turn it back on
    return () => { alive.current = false; };
  }, []);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setNotice('');
    try {
      await api.startCubbySync();
    } catch (err) {
      if (err?.status !== 409) {
        if (alive.current) { setNotice(err?.message || "Couldn't start a Cubby sync."); setRefreshing(false); }
        return;
      }
    }
    const until = Date.now() + 5 * 60 * 1000;
    while (alive.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, SYNC_POLL_MS));
      try {
        const s = await api.getCubbySync();
        if (!s?.running) {
          if (s?.last?.status === 'failed' && alive.current) setNotice('The Cubby sync did not finish. The figures below are from the last good one.');
          break;
        }
      } catch { /* keep waiting; the read below still runs */ }
    }
    if (alive.current) await load(true);
  }, [load]);
  // Stay current without Refresh: re-read every 5 minutes while the tab is in
  // view (the server re-reads Cubby on its own every 15). Quiet - the figures
  // on screen stay put until the new ones arrive.
  useEffect(() => pollWhileVisible(() => load(), 5 * 60 * 1000), [load]);

  const everyFacility = useMemo(() => [...(state.data?.facilities || []), ...thirdParty], [state.data, thirdParty]);
  // True while the Site Map is on screen with its own search box.
  const [mapSearch, setMapSearch] = useState(false);
  // Which facilities have a site model, for the Site Map's first facility.
  const [modelIds, setModelIds] = useState(null);
  useEffect(() => {
    if (screen !== 'site-map' || modelIds) return undefined;
    let on = true;
    Promise.resolve()
      .then(() => api.getOpsSiteMapFacilities?.())
      .then((l) => { if (on) setModelIds((l || []).map((m) => m.facilityId)); })
      .catch(() => { if (on) setModelIds([]); });
    return () => { on = false; };
  }, [screen, modelIds]);

  // ONE choice of properties and period for every tab (Neil, 12/27/2026), kept
  // in the person's profile: a figure and the list it opens always cover the
  // same places and days. [] = every property. (It was the Dashboard's own
  // filter bar, B1, with a separate State and Facility pick on the other tabs.)
  const [dash, patchDash] = useOpsDashboard();
  const [savedViews, changeViews] = useSavedViews();
  const isDash = screen === 'overview';
  const dashIds = useMemo(() => (Array.isArray(dash.ids) ? dash.ids.filter((id) => everyFacility.some((f) => f.id === id)) : []),
    [dash.ids, everyFacility]);
  const pickOne = useCallback((id) => patchDash({ ids: id && id !== 'all' ? [id] : [] }), [patchDash]);
  // Another module opened Operations on a facility: it becomes the choice, once.
  useEffect(() => {
    const take = () => {
      const id = takeHandoff();
      if (!id) return;
      setPickedState(id);
      if (id !== 'all') pickOne(id);
    };
    take();
    window.addEventListener('nexus:navigate', take);
    return () => window.removeEventListener('nexus:navigate', take);
  }, [pickOne]);
  // A pricing page about one facility opens on one, never on "pick a facility".
  const oneTab = ONE_FACILITY.has(screen) || (screen === 'pricing' && !['overview', 'discounts'].includes(view));
  const firstOne = useMemo(() => {
    const among = dashIds.length ? everyFacility.filter((f) => dashIds.includes(f.id)) : everyFacility;
    if (screen === 'site-map') return modelIds ? among.find((f) => modelIds.includes(f.id)) || everyFacility.find((f) => modelIds.includes(f.id)) : null;
    return among.find((f) => !isThirdParty(f)) || among[0];
  }, [screen, modelIds, everyFacility, dashIds]);
  // A one-at-a-time tab follows the one property picked; with several (or all)
  // it is on the one it was last on, else the first.
  const known = everyFacility.some((f) => f.id === picked) ? picked : '';
  const shown = dashIds.length === 1 ? dashIds[0] : known || firstOne?.id || '';
  const pickShown = useCallback((id) => {
    keepPicked(id);
    if (dashIds.length === 1) pickOne(id);
  }, [keepPicked, pickOne, dashIds]);
  const dashPeriod = dash.period === CUSTOM || PERIODS.some((p) => p.key === dash.period) ? dash.period : 'this-month';
  const customOk = dashPeriod === CUSTOM && dash.from && dash.to && dash.from <= dash.to;
  const dashScope = useMemo(() => (dashIds.length ? everyFacility.filter((f) => dashIds.includes(f.id)) : everyFacility),
    [dashIds, everyFacility]);
  const dashCards = Array.isArray(dash.cards) ? dash.cards : DEFAULT_CARDS;
  const shownScope = useMemo(() => (oneTab ? everyFacility.filter((f) => f.id === shown) : dashScope), [oneTab, everyFacility, shown, dashScope]);
  const single = shownScope.length === 1 ? shownScope[0] : null;
  const whole = useMemo(() => combine(shownScope), [shownScope]);
  // Each page's own filters, kept while you move between the tabs and cleared when Operations closes.
  const [barSlot, setBarSlot] = useState(null);
  const [pageFilters, setPageFilters] = useState(PAGE_DEFAULTS);
  const filters = pageFilters[sub] || {};
  const setFilters = useCallback((page, picks) => setPageFilters((s) => ({ ...s, [page]: picks })), []);
  const data = useMemo(() => narrow(screen, whole, pageFilters[sub]), [screen, sub, whole, pageFilters]);
  const bar = useMemo(() => ({ slot: barSlot, page: sub, all: pageFilters, set: setFilters }), [barSlot, sub, pageFilters, setFilters]);
  const views = useMemo(() => savedViews.filter((v) => leaves.includes(v?.sub)), [savedViews, leaves]);
  const openView = (v) => {
    setFocus(null);
    if (v.one) keepPicked(v.one);
    patchDash({ ids: v.ids || [], period: v.period, from: v.from, to: v.to });
    setFilters(v.sub, v.filters || {});
    if (v.sub !== sub) onSubChange?.(v.sub);
  };
  const many = shownScope.length > 1;
  // The same places in the rest of Nexus (One Place, merge 3): one read for the
  // facilities on screen - the line under the filters and Needs Attention's extra rows.
  const placeIds = useMemo(() => shownScope.filter((f) => !isThirdParty(f)).map((f) => f.id), [shownScope]);
  const places = useFacilityPlaces(placeIds);
  const placeRows = useMemo(() => placeAttention(shownScope, places), [shownScope, places]);
  const asOf = (everyFacility.find((f) => !isThirdParty(f)) || everyFacility[0])?.asOf;
  // The first day with daily figures: Cubby's, or the operator's own when no Cubby store is shown.
  const firstDay = ((shownScope.find((f) => !isThirdParty(f)) || shownScope[0])?.moves?.daily || [])[0]?.date;
  const range = useMemo(() => {
    if (customOk) return { key: CUSTOM, label: 'Custom Range', from: dash.from, to: dash.to };
    return periodRange(dashPeriod === CUSTOM ? 'this-month' : dashPeriod, asOf);
  }, [asOf, customOk, dash.from, dash.to, dashPeriod]);

  // A figure or a chart's bar that opens a list. `picks` go into the page's own Filters, so the
  // bar says what is narrowed. Coming from another page the list covers just what the figure
  // counted; on the same page the other filters stay.
  const go = (tab, section, picks = null) => {
    setFocus({ section, n: Date.now() });
    setPageFilters((s) => ({ ...s, [tab]: tab !== sub ? picks || PAGE_DEFAULTS[tab] || {}
      // A Facility Tasks list that the List filter hides is asked for by name: show it.
      : { ...s[tab], ...(tab === 'worklist' ? { list: [] } : null), ...picks } }));
    if (tab !== sub) onSubChange?.(tab);
  };
  const jump = (tab, shortName, section) => {
    const hit = everyFacility.find((f) => f.shortName === shortName);
    if (hit) pickOne(hit.id);
    go(tab, section);
  };

  // The right end of the filter line on every tab: when Cubby was read, Refresh and the view.
  const barEnd = (extra = null) => (
    <>
      {state.data && <span className="ops-synced"><SyncStatus data={state.data} syncing={refreshing} /></span>}
      <span className="ops-bar-icons">
        {state.data && (
          <button type="button" className="ops-icon-btn" onClick={refresh} disabled={refreshing} aria-label="Refresh From Cubby" title="Refresh From Cubby">
            <RefreshCw size={15} aria-hidden="true" />
          </button>
        )}
        {extra}
        <ViewSizeButtons module="operations" trail="Operations" />
      </span>
    </>
  );

  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      <ModuleTabs tabs={tabs} active={PAGE_OF[sub] || sub} onChange={onSubChange} />

      {notice && <p className="ops-note" role="status" style={{ margin: '0 0 12px' }}>{notice}</p>}

      {screen === 'budget' && (
        <Suspense fallback={<LoadingState size="section" label="Loading the Ops Budget" minHeight={320} />}><OpsBudget cubbyFacilityId={shown} onFacility={pickShown} barEnd={<><Lookup />{barEnd()}</>} /></Suspense>
      )}

      {screen !== 'budget' && state.status === 'loading' && <LoadingState size="view" label="Reading the facilities from Cubby" minHeight={320} onRetry={() => load()} />}

      {screen !== 'budget' && state.status === 'error' && (
        <ErrorBanner
          message={state.error?.status === 503
            ? 'Cubby is not connected yet. An administrator needs to add the Cubby API key.'
            : "Couldn't load the facility figures from Cubby."}
          onRetry={() => load()} />
      )}

      {screen !== 'budget' && state.status === 'ready' && !everyFacility.length && (
        <div className="ops-sec"><div className="ops-empty">
          {state.data?.syncStatus === 'not_configured' ? (canSeeKeyHint ? NOT_CONNECTED : NOT_CONNECTED_PLAIN) : 'Cubby returned no facilities for this account.'}
        </div></div>
      )}

      {state.status === 'ready' && everyFacility.length > 0 && state.data?.cubbyConfigured === false && canSeeKeyHint && (
        <p className="ops-note" role="status" style={{ margin: '0 0 12px' }}>
          Cubby is not connected on this server, so these figures are from the last sync and will not update. An administrator needs to set CUBBY_API_KEY in the API's app settings.
        </p>
      )}

      {state.status === 'ready' && everyFacility.length > 0 && screen === 'portfolio' && <Portfolio ids={dashIds} onIds={(ids) => patchDash({ ids })} barEnd={<><Lookup />{barEnd()}</>} />}

      {state.status === 'ready' && everyFacility.length > 0 && screen !== 'portfolio' && screen !== 'budget' && (
        <div className="ops-root">
          {/* One line: what the page covers on the left; finding, Customize, when it was read and the view on the right. */}
          <OpsFilterBar page={screen} data={whole} filters={filters} onFilters={(f) => setFilters(sub, f)}
            facilities={everyFacility} ids={dashIds} onIds={(ids) => patchDash({ ids })} one={oneTab ? shown : null} onOne={pickShown}
            showPeriod={!NO_PERIOD.has(screen)} range={range} period={dashPeriod} from={dash.from} to={dash.to} first={firstDay} last={asOf} onPeriod={patchDash}
            slotRef={setBarSlot}
            own={PAGE_VIEWS[PAGE_OF[sub]] && <Seg label="Show" options={PAGE_VIEWS[PAGE_OF[sub]]} value={sub} onChange={(k) => onSubChange?.(k)} />}
            trailing={<>
              <SavedViews views={views} pageName={(k) => pageNameOf(tabs, k)} onOpen={openView}
                now={() => ({ sub, filters, ids: dashIds, one: oneTab ? shown : '', period: dashPeriod, from: dash.from || '', to: dash.to || '' })}
                onChange={changeViews} />
              {(screen !== 'site-map' || !mapSearch) && screen !== 'tenants' && <Lookup />}
              {barEnd(isDash && <CustomizeDashboard cards={dashCards} onCards={(cards) => patchDash({ cards })} />)}
            </>} />
          <OpsBarSlot.Provider value={bar}>
          {!NO_PERIOD.has(screen) && dashPeriod === CUSTOM && !customOk && (
            <p className="ops-note" role="status">Pick both days of the custom range; until then the figures cover this month.</p>
          )}
          {single && !isThirdParty(single) && <FacilityPlaceLine place={places[single.id]} />}
          {screen === 'overview' && (
            <Overview data={data} scope={dashScope} many={many} range={range} focus={focus} go={go} onJump={jump} hours={storeHours}
              trend={state.data.trend} cards={dashCards} attentionExtra={placeRows}
              onPick={pickOne}
              tpm={dashScope.some(isThirdParty) ? <ThirdPartyPanel facilities={dashScope.filter(isThirdParty)} canUpload={canSeeKeyHint} onSaved={loadThirdParty} /> : null} />
          )}
          {screen === 'collections' && <Collections data={data} scope={dashScope} trend={state.data.trend} many={many} range={range} focus={focus} go={go}
            ages={filters.age} filtered={activeCount(filters) > 0} />}
          {screen === 'units' && <Units data={data} many={many} focus={focus} go={go}
            />}
          {screen === 'worklist' && <Worklist data={data} many={many} focus={focus} go={go} lists={filters.list} />}
          {screen === 'tenants' && seesTenants && <Tenants facility={single} many={many} which={filters.which?.length === 1 ? filters.which[0] : 'all'}
            within={dashIds.length > 1 ? dashScope.filter((f) => !isThirdParty(f)).map((f) => f.id) : null} />}
          {screen === 'tenants' && tenantAccess === 'no' && <p className="ops-note" style={{ margin: 0 }}>You do not have access to tenant details.</p>}
          {screen === 'tenants' && tenantAccess === 'loading' && <LoadingState size="section" label="Checking your access" minHeight={160} />}
          {screen === 'tenants' && tenantAccess === 'error' && (
            <p className="ops-note" role="alert" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>Couldn&apos;t check your access to tenant details.</span>
              <button type="button" className="secondary-btn" onClick={() => { setTenantAccess('loading'); setAccessTry((n) => n + 1); }}>Try Again</button>
            </p>
          )}
          {screen === 'market' && <RateManagement facility={single && !isThirdParty(single) ? single : null} section={view} onSection={onView('market')} />}
          {screen === 'reports' && <Reports data={data} facilities={everyFacility} scope={dashScope} range={range} section={view} onSection={onView('reports')} />}
          {screen === 'revenue' && (canRevenue
            ? <Revenue facility={single} section={view} onSection={onView('revenue')} />
            : <div className="ops-sec"><div className="ops-empty">ECRI Management is for managers and administrators.</div></div>)}
          {screen === 'site-map' && (!shown && modelIds === null
            ? <LoadingState size="section" label="Loading the site map" minHeight={420} />
            : <Suspense fallback={<LoadingState size="section" label="Loading the site map" minHeight={420} />}><SiteMap facility={single} facilities={everyFacility} onPick={pickShown} modelIds={modelIds} onMapSearch={setMapSearch} /></Suspense>)}
          {screen === 'customer-map' && (
            <Suspense fallback={<LoadingState size="section" label="Loading the customer map" minHeight={420} />}>
              <CustomerMap facility={single} state="" />
            </Suspense>
          )}
          {screen === 'rate-review' && (
            <Suspense fallback={<LoadingState size="section" label="Loading the pricing review" minHeight={320} />}>
              <PricingReview facility={single && !isThirdParty(single) ? single : null} />
            </Suspense>
          )}
          {screen === 'pricing' && (
            <Suspense fallback={<LoadingState size="section" label="Loading pricing insights" minHeight={320} />}>
              <PricingInsights facility={single && !isThirdParty(single) ? single : null} onPick={pickOne} onGo={(tab) => go(tab, null)} section={view} onSection={onView('pricing')} />
            </Suspense>
          )}
          </OpsBarSlot.Provider>
        </div>
      )}
    </div>
  );
}
