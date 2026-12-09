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
import { LayoutDashboard, HandCoins, Warehouse, ListChecks, Scale, FileSpreadsheet, RefreshCw, TrendingUp, Gauge, Map as MapIcon, Lightbulb, Users, LineChart, Tags, ArrowUpRight, ShieldAlert, Percent, Target, CalendarClock, Wrench, Download, MapPinned, Contact } from 'lucide-react';
import ModuleTabs from '../components/ModuleTabs';
import { ErrorBanner, LoadingState } from '../components/AsyncState';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { combine, PERIODS, periodRange } from '../operations/model';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { useRefreshState } from '../lib/refreshState';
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
import FacilityPicker, { StatePicker } from '../operations/FacilityPicker';
import { CUSTOM, CustomizeDashboard, DashFilterBar } from '../operations/DashFilterBar';
import { DEFAULT_CARDS } from '../operations/OpsTabs';
import { useOpsDashboard } from '../operations/opsPrefs';
import { readFacility, saveFacility } from '../operations/facilityChoice';
import FacilityPlaceLine from '../operations/FacilityPlaceLine';
import { placeAttention, useFacilityPlaces } from '../operations/facilityPlaces';
import { useRole } from '../contexts/RoleContext';
import FullScreenButton, { useFullScreen } from '../components/FullScreenButton';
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
  // page that was under Pricing (none removed yet - which stay is P9) and ECRI
  // Management the rent changes for existing tenants. The item keys did not
  // change, so bookmarks and notification links still land; the old menu keys
  // open their first page (MENU_ALIASES).
  { key: 'revenue-management', label: 'Revenue Management', Icon: TrendingUp, items: [
    // Ranked insights from Cubby's pricing, the rent roll and the market (Visesh,
    // Oct 20) - one menu item per section. Rate Management as Miranda's CMA (Oct 21).
    { key: 'pricing-menu', label: 'Rate Management', Icon: Scale, items: [
      // The CMA as one input page (B17): every unit type, every competitor's rate and promotion.
      { key: 'market-cma',          label: 'CMA',                 Icon: Scale },
      { key: 'market',              label: 'CMA Overview',        Icon: Scale },
      { key: 'market-comps',        label: 'Comp Set & Manual Entry', Icon: Users },
      { key: 'market-history',      label: 'Rate History',        Icon: LineChart },
      { key: 'market-review',       label: 'Review & Push',       Icon: ArrowUpRight },
      { key: 'pricing',             label: 'Pricing Insights',    Icon: Lightbulb },
      { key: 'pricing-competitive', label: 'Competitive Pricing', Icon: Users },
      { key: 'pricing-trends',      label: 'Trends',              Icon: LineChart },
      { key: 'pricing-standard',    label: 'Standard Rates',      Icon: Tags },
      { key: 'pricing-ecri',        label: 'ECRI',                Icon: ArrowUpRight },
      { key: 'pricing-risk',        label: 'Revenue at Risk',     Icon: ShieldAlert },
      { key: 'pricing-discounts',   label: 'Discounts',           Icon: Percent },
    ] },
    // Rent changes for existing tenants (Neil, Oct 20) - managers and admins, or an Operations Full grant.
    // "ECRI Management", Cubby's word for it (Miranda, Oct 21: "0 confusion"); the keys stay.
    { key: 'revenue-menu', label: 'ECRI Management', Icon: TrendingUp, items: [
      { key: 'revenue',            label: 'Tenants',      Icon: Users },
      { key: 'revenue-strategies', label: 'Strategies',   Icon: Target },
      { key: 'revenue-batches',    label: 'Rent Changes', Icon: TrendingUp },
    ] },
  ] },
  { key: 'reports-menu', label: 'Reports', Icon: FileSpreadsheet, items: [
    { key: 'reports',           label: 'Reports Center', Icon: FileSpreadsheet },
    { key: 'reports-scheduled', label: 'Scheduled',      Icon: CalendarClock },
    { key: 'reports-builder',   label: 'Report Builder', Icon: Wrench },
    { key: 'reports-exports',   label: 'Quick Exports',  Icon: Download },
  ] },
];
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
const MANAGER_ITEMS = new Set(['customer-map']);
// Leaves out the keys at any depth (a section inside Revenue Management too);
// a menu left with nothing in it goes as well.
const without = (tabs, keys) => tabs.filter((t) => !keys.has(t.key)).map((t) => (t.items ? { ...t, items: without(t.items, keys) } : t))
  .filter((t) => !t.items || t.items.length);
const STAFF_TABS = without(TABS, new Set([...MANAGER_ITEMS, 'revenue-menu']));
// Tenants is in the bar only once /facility-ops/access/me says Tenant Details.
const TENANT_ITEMS = new Set(['tenants']);
const TABS_NO_TENANTS = without(TABS, TENANT_ITEMS);
const STAFF_TABS_NO_TENANTS = without(STAFF_TABS, TENANT_ITEMS);
const viewKey = (screen, view) => (view === SCREEN_VIEWS[screen].first ? screen : `${SCREEN_VIEWS[screen].prefix}-${view}`);
// Tabs that work on one facility at a time and are not about a period. With
// All Facilities picked they open on the first facility (the first one with a
// site model, for the Site Map) and the dropdown shows which; the page's
// choice itself stays All, so the other tabs still see every facility.
const ONE_FACILITY = new Set(['market', 'revenue', 'site-map', 'rate-review']);
// Pricing Review sits LAST in Revenue Management, beside today's screens, so no existing key lands anywhere new.
const REVIEW_ITEM = { key: 'rate-review', label: 'Pricing Review', Icon: Scale };
const withReview = (tabs) => tabs.map((t) => (t.key === 'revenue-management' ? { ...t, items: [...t.items, REVIEW_ITEM] } : t));
const NO_PERIOD = new Set([...ONE_FACILITY, 'pricing', 'customer-map', 'tenants']);
const leafKeys = (tabs) => tabs.flatMap((t) => (t.items ? leafKeys(t.items) : [t.key]));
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

// The facility choice is remembered per viewer on this device and kept across
// tabs: operations/facilityChoice.js (another module opens Operations on a facility through it).
// The State filter (Neil, Oct 21: CA vs TX), remembered the same way. '' = All States.
const STATE_KEY = 'nexus.ops.state';
const readState = () => { try { return localStorage.getItem(STATE_KEY) || ''; } catch { return ''; } };
const saveState = (s) => { try { localStorage.setItem(STATE_KEY, s); } catch { /* not remembered */ } };
// The states the facilities are in ("CA", "TX"), sorted. Each facility's
// `state` comes from the server (Cubby: the map pin; TPM stores: their record);
// one with none shows under All States only.
const statesOf = (list) => [...new Set(list.map((f) => f.state).filter(Boolean))].sort();

export default function FacilityOperations({ activeSub, onSubChange }) {
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [refreshing, setRefreshing] = useState(false);
  // The ONE facility choice for every tab (Oct 20), remembered on this device.
  const [picked, setPickedState] = useState(readFacility);
  const setPicked = useCallback((id) => { setPickedState(id); saveFacility(id); }, []);
  const [usState, setUsStateRaw] = useState(readState);
  const setUsState = useCallback((v) => { setUsStateRaw(v); saveState(v); }, []);
  // A reload keeps the period picked (Charmi, 10/22, item 17 - lib/refreshState).
  const [period, setPeriod] = useRefreshState('ops.period', 'this-month', (p) => PERIODS.some((x) => x.key === p));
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
  const [full, toggleFull] = useFullScreen('operations');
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
  const leaves = leafKeys(tabs);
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
  // The State filter narrows every tab: "All Facilities" means all of them in
  // that state. Shown only when the facilities span more than one state; a
  // remembered state that is not on the list reads as All States.
  const states = useMemo(() => statesOf(everyFacility), [everyFacility]);
  const stateOn = states.length > 1 && states.includes(usState) ? usState : '';
  const facilities = useMemo(
    () => (stateOn ? everyFacility.filter((f) => f.state === stateOn) : everyFacility),
    [everyFacility, stateOn],
  );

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

  // A remembered facility that is not on the list (yet, or any more) reads as All.
  const current = picked === 'all' || facilities.some((f) => f.id === picked) ? picked : 'all';
  const oneTab = ONE_FACILITY.has(screen);
  const firstOne = useMemo(() => {
    if (screen === 'site-map') return modelIds ? facilities.find((f) => modelIds.includes(f.id)) : null;
    return facilities.find((f) => !isThirdParty(f)) || facilities[0];
  }, [screen, modelIds, facilities]);
  const shown = oneTab && current === 'all' ? (firstOne?.id || 'all') : current;
  const scope = useMemo(
    () => (shown === 'all' ? facilities : facilities.filter((f) => f.id === shown)),
    [facilities, shown],
  );
  // The Dashboard has its own filter bar (Oct 28 2026 call with Neil, B1): any
  // set of properties and a preset period or a custom range, kept in the
  // person's profile; the State and Facility dropdowns stay on every other screen.
  const [dash, patchDash] = useOpsDashboard();
  const isDash = screen === 'overview';
  const dashIds = useMemo(() => (Array.isArray(dash.ids) ? dash.ids.filter((id) => everyFacility.some((f) => f.id === id)) : []),
    [dash.ids, everyFacility]);
  const dashPeriod = dash.period === CUSTOM || PERIODS.some((p) => p.key === dash.period) ? dash.period : 'this-month';
  const customOk = dashPeriod === CUSTOM && dash.from && dash.to && dash.from <= dash.to;
  const dashScope = useMemo(() => (dashIds.length ? everyFacility.filter((f) => dashIds.includes(f.id)) : everyFacility),
    [dashIds, everyFacility]);
  const dashCards = Array.isArray(dash.cards) ? dash.cards : DEFAULT_CARDS;
  const shownScope = isDash ? dashScope : scope;
  const single = shownScope.length === 1 ? shownScope[0] : null;
  const data = useMemo(() => combine(shownScope), [shownScope]);
  const many = shownScope.length > 1;
  // The same places in the rest of Nexus (One Place, merge 3): one read for the
  // facilities on screen - the line under the filters and Needs Attention's extra rows.
  const placeIds = useMemo(() => shownScope.filter((f) => !isThirdParty(f)).map((f) => f.id), [shownScope]);
  const places = useFacilityPlaces(placeIds);
  const placeRows = useMemo(() => placeAttention(shownScope, places), [shownScope, places]);
  const range = useMemo(() => {
    const asOf = facilities[0]?.asOf;
    if (!isDash) return periodRange(period, asOf);
    if (customOk) return { key: CUSTOM, label: 'Custom Range', from: dash.from, to: dash.to };
    return periodRange(dashPeriod === CUSTOM ? 'this-month' : dashPeriod, asOf);
  }, [isDash, period, facilities, customOk, dash.from, dash.to, dashPeriod]);

  const go = (tab, section, filter = null) => {
    setFocus({ section, filter, n: Date.now() });
    if (tab !== sub) onSubChange?.(tab);
  };
  const jump = (tab, shortName, section) => {
    const hit = facilities.find((f) => f.shortName === shortName);
    if (hit) setPicked(hit.id);
    go(tab, section);
  };

  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      <ModuleTabs tabs={tabs} active={sub} onChange={onSubChange} />

      {/* No page title (Neil, 11/06/2026): the module bar names the tab. Full
          Screen and Refresh stand at the right end of the sync line (12/09/2026),
          so Refresh sits on the line about syncing and no row is spent on them. */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', margin: '0 0 6px' }}>
        <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', flex: '1 1 320px', minWidth: 0 }}>
          {state.data
            ? <>{`${state.data.organization || 'Storage facilities'} - ${(state.data.facilities || []).length} facilities from Cubby${thirdParty.length ? `, ${thirdParty.length} TPM ${thirdParty.length === 1 ? 'store' : 'stores'}` : ''}, updates automatically. `}<SyncStatus data={state.data} syncing={refreshing} /></>
            : 'Storage facility figures from Cubby'}
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, marginLeft: 'auto' }}>
          <FullScreenButton on={full} onToggle={toggleFull} className="secondary-btn" />
          {state.data && (
            <button type="button" className="secondary-btn" onClick={refresh} disabled={refreshing}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <RefreshCw size={14} aria-hidden="true" /> {refreshing ? 'Syncing…' : 'Refresh'}
            </button>
          )}
        </div>
      </div>
      {notice && <p className="ops-note" role="status" style={{ margin: '0 0 12px' }}>{notice}</p>}

      {screen === 'budget' && (
        <Suspense fallback={<LoadingState size="section" label="Loading the Ops Budget" minHeight={320} />}><OpsBudget /></Suspense>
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
        <div className="dash-card"><div className="ops-empty">
          {state.data?.syncStatus === 'not_configured' ? (canSeeKeyHint ? NOT_CONNECTED : NOT_CONNECTED_PLAIN) : 'Cubby returned no facilities for this account.'}
        </div></div>
      )}

      {state.status === 'ready' && everyFacility.length > 0 && state.data?.cubbyConfigured === false && canSeeKeyHint && (
        <p className="ops-note" role="status" style={{ margin: '0 0 12px' }}>
          Cubby is not connected on this server, so these figures are from the last sync and will not update. An administrator needs to set CUBBY_API_KEY in the API's app settings.
        </p>
      )}

      {state.status === 'ready' && everyFacility.length > 0 && screen === 'portfolio' && <Portfolio />}

      {state.status === 'ready' && everyFacility.length > 0 && screen !== 'portfolio' && screen !== 'budget' && (
        <div className="ops-root">
          <div className="ops-bar-top">
            <div className="ops-bar-left">
              {isDash ? (
                <DashFilterBar facilities={everyFacility} ids={dashIds} onIds={(ids) => patchDash({ ids })}
                  period={dashPeriod} onPeriod={(p) => patchDash({ period: p })} from={dash.from} to={dash.to}
                  onRange={(from, to) => patchDash({ from, to })} />
              ) : (
                <>
                  {states.length > 1 && <StatePicker states={states} value={stateOn} onChange={setUsState} />}
                  <FacilityPicker facilities={facilities} value={shown} onChange={setPicked} allowAll={!oneTab}
                    allLabel={stateOn ? `All ${stateOn} Facilities` : 'All Facilities'} />
                </>
              )}
            </div>
            <div className="ops-bar-right">
              {/* The Site Map has its own search on the map (units here, tenants anywhere) - one box, not two.
                  Until that map is on screen (loading, failed, no site model) this Lookup stands in. */}
              {(screen !== 'site-map' || !mapSearch) && screen !== 'tenants' && <Lookup />}
              {isDash && <CustomizeDashboard cards={dashCards} onCards={(cards) => patchDash({ cards })} />}
              {!NO_PERIOD.has(screen) && !isDash && (
                <label className="ops-period">
                  <span>Period</span>
                  <select value={period} onChange={(e) => setPeriod(e.target.value)}>
                    {PERIODS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>
          {isDash && dashPeriod === CUSTOM && !customOk && (
            <p className="ops-note" role="status">Pick both days of the custom range; until then the figures cover this month.</p>
          )}
          {single && !isThirdParty(single) && <FacilityPlaceLine place={places[single.id]} />}
          {!NO_PERIOD.has(screen) && (
            <p className="ops-note">
              Occupancy, rent and balances are as of today. Move-ins, collections and failed payments cover {range.label.toLowerCase()} ({formatDate(range.from)} - {formatDate(range.to)}).
            </p>
          )}

          {screen === 'overview' && (
            <Overview data={data} scope={dashScope} many={many} range={range} focus={focus} go={go} onJump={jump} hours={storeHours}
              trend={state.data.trend} cards={dashCards} attentionExtra={placeRows}
              onPick={(id) => patchDash({ ids: [id] })}
              tpm={dashScope.some(isThirdParty) ? <ThirdPartyPanel facilities={dashScope.filter(isThirdParty)} canUpload={canSeeKeyHint} onSaved={loadThirdParty} /> : null} />
          )}
          {screen === 'collections' && <Collections data={data} scope={scope} trend={state.data.trend} many={many} range={range} focus={focus} go={go} />}
          {screen === 'units' && <Units data={data} many={many} focus={focus} go={go}
            />}
          {screen === 'worklist' && <Worklist data={data} many={many} focus={focus} go={go} />}
          {screen === 'tenants' && seesTenants && <Tenants facility={current === 'all' ? null : single} many={many}
            within={stateOn ? facilities.filter((f) => !isThirdParty(f)).map((f) => f.id) : null} />}
          {screen === 'tenants' && tenantAccess === 'no' && <p className="ops-note" style={{ margin: 0 }}>You do not have access to tenant details.</p>}
          {screen === 'tenants' && tenantAccess === 'loading' && <LoadingState size="section" label="Checking your access" minHeight={160} />}
          {screen === 'tenants' && tenantAccess === 'error' && (
            <p className="ops-note" role="alert" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>Couldn&apos;t check your access to tenant details.</span>
              <button type="button" className="secondary-btn" onClick={() => { setTenantAccess('loading'); setAccessTry((n) => n + 1); }}>Try Again</button>
            </p>
          )}
          {screen === 'market' && <RateManagement facility={single && !isThirdParty(single) ? single : null} section={view} onSection={onView('market')} />}
          {screen === 'reports' && <Reports data={data} facilities={facilities} scope={scope} range={range} section={view} onSection={onView('reports')} />}
          {screen === 'revenue' && (canRevenue
            ? <Revenue facility={single} section={view} onSection={onView('revenue')} />
            : <div className="dash-card"><div className="ops-empty">ECRI Management is for managers and administrators.</div></div>)}
          {screen === 'site-map' && (current === 'all' && modelIds === null
            ? <LoadingState size="section" label="Loading the site map" minHeight={420} />
            : <Suspense fallback={<LoadingState size="section" label="Loading the site map" minHeight={420} />}><SiteMap facility={single} facilities={facilities} onPick={setPicked} modelIds={modelIds} onMapSearch={setMapSearch} /></Suspense>)}
          {screen === 'customer-map' && (
            <Suspense fallback={<LoadingState size="section" label="Loading the customer map" minHeight={420} />}>
              <CustomerMap facility={current === 'all' ? null : single} state={stateOn} />
            </Suspense>
          )}
          {screen === 'rate-review' && (
            <Suspense fallback={<LoadingState size="section" label="Loading the pricing review" minHeight={320} />}>
              <PricingReview facility={single && !isThirdParty(single) ? single : null} />
            </Suspense>
          )}
          {screen === 'pricing' && (
            <Suspense fallback={<LoadingState size="section" label="Loading pricing insights" minHeight={320} />}>
              <PricingInsights facility={single && !isThirdParty(single) ? single : null} onPick={setPicked} onGo={onSubChange} section={view} onSection={onView('pricing')} />
            </Suspense>
          )}
        </div>
      )}
    </div>
  );
}
