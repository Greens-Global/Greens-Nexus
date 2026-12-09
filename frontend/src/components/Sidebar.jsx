import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { orderNav, railSections, KICKERS, onRail } from './navOrder';
import { useRole } from "../contexts/RoleContext";
import { useIsMobile } from "../lib/useIsMobile";
import SidebarClock from "./SidebarClock";
import NavTip from "./NavTip";
import {
  LayoutDashboard, ShoppingCart, CheckSquare,
  Monitor, Wifi, Home, LayoutGrid, FileText,
  ClipboardCheck, Calculator,
  FileSpreadsheet, Landmark, BarChart3,
  Users, LogIn, PenTool, Files, Megaphone, Handshake,
  Settings, ChevronLeft, Pin,
  HelpCircle, Store, Calendar, Package, Contact, HandCoins, Warehouse, ListChecks, Scale, TrendingUp,
  FlaskConical,
  KeyRound,
  Briefcase, FileSignature, ArrowDownToLine, ArrowUpFromLine,
  HardDrive, FolderOpen, ClipboardList,
  MonitorDot, Gauge, CalendarClock,
  Map as MapIcon,
  Inbox,
  Workflow,
  Lock,
} from "lucide-react";
import TicketToken from "./icons/TicketToken";
import InsightsChart from "./icons/InsightsChart";
import { useActionCounts, moduleCount, countText, countDetail } from "../lib/useActionCounts";
import { VIEW_TO_PATH } from "../lib/routes";
import NavCount from "./NavCount";
import NavMore from "./NavMore";
import { useOffscreenCounts } from "../lib/useOffscreenCounts";
import { useRailMotion } from "../lib/railMotion";

// Exported: MobileMenu mirrors this exact order/grouping on phones
// Who sees a NAV item - the rail, and the header search's Pages, agree
// through this one function. External (B2B guest) accounts see ONLY their
// granted modules (no baseline screens); everyone else sees an item unless
// it needs a role they lack and no grant opens it; QA-gated items need QA on.
export function isNavItemVisible(item, { isExternal, can, myGrantedModules, qaEnabled }) {
  if (item.qaGated && !qaEnabled) return false;
  const granted = (item.grants || [item.grant || item.view]).some(g => myGrantedModules?.has(g));
  if (isExternal) return !item.divider && granted;
  return !item.minRole || !!can?.('administrator') || granted;
}

// Which NAV items sit on the left rail is `onRail` (navOrder.js): `menuOnly`
// and, for everyone inside the company, `dashTab` items do not.
export const NAV = [
  { view: "dashboard", code: "HOME",         label: "Dashboard",          icon: LayoutDashboard },
  // Time Clock folded into My HR as tabs (Visesh, Sep 3 - "no need for My HR
  // to be a separate left navigation item... anything to do with their time
  // and HR should be together"). Renamed "My Workday" (Pranshu, Sep 4) once
  // it covered both halves - "My HR" undersold the Clock/Time Sheet/Time Off
  // tabs living here too; then just "Workday" (Neil, Sep 23). The 'myhr'/
  // 'timeclock' view ids are unchanged (just internal routing) - 'timeclock'
  // still resolves and lands on the Clock tab.
  { view: "myhr", code: "MHR",              label: "Workday",            icon: Contact },
  // Manager Dashboard is no longer a screen at all (Sep 3, Neil: role-based
  // widgets on the one Dashboard, not a second board) - it has no NAV entry
  // and no tab. The old view id still resolves (App.jsx parsePath/navigate
  // redirect it to plain Dashboard); the 'manager-dashboard' Access Group
  // grant lives on as what unlocks manager-tier widgets on that one board
  // (CustomDashboard.jsx's canSeeWidget()). The Roles & Access grant UI still
  // exposes it as a scope on the Dashboard row, not a separate module row.
  // Locations folded in as an Employee Tracking tab (Aug 31) to shrink the
  // left nav - it no longer has its own entry here. The route (App.jsx
  // 'locations' case) still resolves old links/deep-links into that tab.
  // Employee Tracking (disclosed monitoring dashboard). Grant-driven (Aug 13):
  // IT Admin / Global Admin always see it; below that it appears only when an
  // Access Group / job role grants the 'employee-tracking' module (in MODULES).
  // The route (App.jsx VIEW_MIN_ROLES) and the backend endpoints gate on the same
  // grant. Watching needs a viewer grant; remote control + device/policy admin
  // need a full grant.
  // `grants`: a 'workforce-scorecard' grant alone also opens it (the Scorecard
  // tab only - TimeTrackingAdmin hides the monitoring tabs without the
  // employee-tracking grant). Neil, 10/10.
  // menuOnly (Neil, Oct 29 2026): no longer on the left menu - it is Team >
  // Workforce Analytics, a tab only its grant holders see
  // (lib/workforceAccess.js). The entry stays for the header search, the
  // guide and Insights, which find it by this rule; its old view id is
  // redirected into Team (App.jsx workforceRedirect).
  { view: "employee-tracking", code: "EMP", label: "Workforce Analytics",  icon: MonitorDot,   minRole: 'supervisor', grants: ['employee-tracking', 'workforce-scorecard'], menuOnly: true, inTeam: true },
  // Team (Neil, Oct 13 2026): everything about the people you work with -
  // the Contact directory (moved out of Support) and the group's Shifts; your
  // OWN shifts moved to Workday > My Shifts. The view id stays 'shifts' (the
  // address reads /team, lib/routes.js). Managers and above also get the
  // Schedule and Requests; the backend enforces the same line
  // (routers/timeclock.py require_shift_manage).
  {
    // `grants`: internal staff all have Team; an external (B2B guest) sees it
    // only through a Workforce Analytics grant, and then that tab alone.
    view: "shifts", code: "TEAM", label: "Team", icon: Handshake, grants: ['shifts', 'employee-tracking', 'workforce-scorecard'],
    sub: [
      { subview: "shifts",   label: "Shifts",           icon: CalendarClock },
      { subview: "schedule", label: "Shift Planner",    icon: Calendar,      minRole: 'manager' },
      // Requests moved into Dashboard > Approvals (Neil, 11/04/2026); staff
      // ask in Workday > Time Off.
      { subview: "contact",  label: "Directory", icon: Contact },
    ],
  },
  // Approvals (Neil, Oct 27 2026) lived here until Oct 30 2026; it is now the
  // Approvals tab of Dashboard (approvals/ApprovalsCenter.jsx). The view id
  // still resolves - App.jsx remaps it - and its count rides on Dashboard.
  { divider: true },
  // Tasks + Tickets are grant-driven like every other module (Aug 10): they
  // only appear when an Access Group / job role grants them (most job roles
  // carry tasks:*). Knowledge Base moved into Help Center as a tile (Neil,
  // Oct 13 2026: "anything to do with support or learning is right here") -
  // still baseline, the 'sop' view and its address are unchanged.
  //
  // The Work group reads Tasks, Tickets, Files (Neil, 11/10/2026: Files and
  // Documents are ONE module, called Files; Workflows moved down to System).
  // Credentials left it on 11/18/2026 (Neil): it is Passwords, a Dashboard
  // tab beside Notes and Links - see `dashTab` above. Sidebar.orderNav.test.jsx
  // pins this order.
  { view: "tasks", code: "TSK",             label: "Tasks",               icon: CheckSquare,  minRole: 'supervisor' },
  { view: "tickets", code: "TKT",           label: "Tickets",             icon: TicketToken,  minRole: 'supervisor' },
  // Files (Neil, 11/10/2026): the Documents module took in the Egnyte
  // browser (its Browse Files tab, views/Documents.jsx) and is called Files.
  // The view id stays 'documents' (bells, emails, saved links); the old
  // 'egnyte' view lands on Browse Files (lib/routes.js egnyteRedirect).
  // Either grant opens it - each one opens only its own tabs.
  {
    view: "documents", code: "FIL", label: "Files", icon: HardDrive, minRole: 'supervisor',
    grants: ['documents', 'egnyte'],
    sub: [
      { subview: "documents-files", label: "Browse Files", icon: FolderOpen },
      { subview: "documents-esign", label: "Nexus Sign", icon: PenTool },
    ],
  },
  { view: "credvault", code: "VLT", label: "Passwords", icon: KeyRound, minRole: 'supervisor', dashTab: true, aka: 'credentials logins vault' },
  { divider: true },
  {
    view: "it", code: "IT", label: "IT", icon: Monitor, minRole: 'supervisor',
    sub: [
      { subview: "network",               label: "Network Dashboard",    icon: Wifi },
    ],
  },
  {
    // No minRole: the people this module exists for are construction workers,
    // the lowest-privileged users in Nexus. The filter below only ever admits
    // `administrator` or an explicit `ops` group grant, so ANY minRole here hid
    // the module from the entire field crew. Access is enforced per jobsite
    // instead - the API's _may_read/_may_log gate on the project's
    // worker_emails, so a worker who is on no project sees an empty list rather
    // than a wall. VIEW_MIN_ROLES in App.jsx must stay in step with this.
    view: "ops", code: "CON", label: "Construction", icon: null,
    svgPath: "M756-120 537-339l84-84 219 219-84 84Zm-552 0-84-84 276-276-68-68-28 28-51-51v82l-28 28-121-121 28-28h82l-50-50 142-142q20-20 43-29t47-9q24 0 47 9t43 29l-92 92 50 50-28 28 68 68 90-90q-4-11-6.5-23t-2.5-24q0-59 40.5-99.5T701-841q15 0 28.5 3t27.5 9l-99 99 72 72 99-99q7 14 9.5 27.5T841-701q0 59-40.5 99.5T701-561q-12 0-24-2t-23-7L204-120Z",
    sub: [
      { subview: "construction-dashboard", label: "Project Dashboard", icon: LayoutDashboard },
      { subview: "construction-activity",  label: "Site Activity",     icon: ClipboardList },
    ],
  },
  {
    view: "operations", code: "OPS", label: "Operations", icon: Store, minRole: 'supervisor',
    sub: [
      { subview: "overview",    label: "Overview",        icon: LayoutDashboard },
      { subview: "collections", label: "Collections",     icon: HandCoins },
      { subview: "units",       label: "Units & Pricing", icon: Warehouse },
      { subview: "worklist",    label: "Facility Tasks",  icon: ListChecks },
      { subview: "market",      label: "Rate Management", icon: Scale },
      { subview: "reports",     label: "Reports Center",  icon: FileSpreadsheet },
      { subview: "revenue",     label: "ECRI Management", icon: TrendingUp },
      { subview: "portfolio",   label: "Portfolio",       icon: Gauge },
      { subview: "site-map",    label: "Site Map",        icon: MapIcon },
      { subview: "tenants",     label: "Tenants",         icon: Users },
    ],
  },
  // Development was removed from the nav (Neil, Aug 11) - the module isn't
  // being built right now. The view itself still resolves for direct links.
  { view: "inventory", code: "ITM", label: "Item Management", icon: Package },
  {
    view: "property-asset", code: "AST", label: "Asset Management", icon: Home, minRole: 'supervisor',
    sub: [
      { subview: "asset-portfolio",   label: "Property Portfolio",    icon: LayoutGrid },
    ],
  },
  {
    view: "accounting", code: "ACC", label: "Accounting", icon: Calculator, minRole: 'supervisor',
    sub: [
      { subview: "reports",         label: "Reports",            icon: BarChart3 },
    ],
  },
  {
    view: "investor-relations", code: "IR", label: "Investor Relations", icon: Landmark, minRole: 'supervisor',
    sub: [
      { subview: "investor-dashboard",     label: "Dashboard",        icon: BarChart3 },
      { subview: "investor-funds",         label: "Deals",            icon: Briefcase },
      { subview: "investor-investors",     label: "Investors",        icon: Users },
      { subview: "investor-commitments",   label: "Commitments",      icon: FileSignature },
      { subview: "investor-capital-calls", label: "Capital Calls",    icon: ArrowDownToLine },
      { subview: "investor-distributions", label: "Distributions",    icon: ArrowUpFromLine },
      { subview: "investor-reports",       label: "Capital Accounts", icon: FileSpreadsheet },
      { subview: "investor-documents",     label: "Documents",        icon: Files },
      { subview: "investor-updates",       label: "Updates",          icon: Megaphone },
    ],
  },
  {
    view: "hr", code: "PPL", label: "People", icon: Users, minRole: 'supervisor',
    sub: [
      // People, then what sits under it in the module's People dropdown
      // (Neil, 11/03/2026): the Organizational Chart and Performance.
      { subview: "hr-people", label: "People",    icon: Users },
      { subview: "hr-org",    label: "Organizational Chart", icon: Files },
      { subview: "hr-performance", label: "Performance", icon: BarChart3 },
      { subview: "hr-hiring", label: "Hiring",    icon: CheckSquare },
      // People > Leave became Time > Time Off (leave depth, Oct 27 2026).
      { subview: "hr-time-off", label: "Time Off", icon: PenTool },
      { subview: "hr-checklists", label: "Checklists", icon: CheckSquare },
      { subview: "hr-analytics", label: "Analytics", icon: BarChart3 },
      { subview: "hr-exits", label: "Exits", icon: Files },
      { subview: "hr-incidents", label: "Incidents", icon: Files },
    ],
  },
  {
    // Marketing is a self-contained module with its own in-page tab bar
    // (Ad Performance / Reputation / Insights / Business Profile / Review Bonus).
    view: "marketing", code: "MKT", label: "Marketing", icon: Megaphone, minRole: 'supervisor',
  },
  // BI board (Neil, Sep 14): cross-module KPIs, sortable/filterable, reusing
  // the same widget-grid engine as Dashboard - see dashboard/useDashboards.js.
  // menuOnly (Neil, Oct 29 2026): opened from the profile menu's Tools
  // section, like Testing - off the rail and the phone menu; the 'bi' view,
  // its grant and header search are unchanged.
  { view: "bi", code: "INS", label: "Insights", icon: InsightsChart, minRole: 'supervisor', menuOnly: true },
  { divider: true },
  // Help Center (Neil, Oct 13 2026; was Support): Submit a Ticket,
  // Documentation and the Knowledge Base & Training. View id stays 'support'.
  { view: "support", code: "HLP",        label: "Help Center",    icon: HelpCircle },
  // Workflows (Oct 28 2026): cross-module automations - build, pause, review
  // what ran. Granted like the other modules. In System since Neil,
  // 11/10/2026 (was the end of Work).
  { view: "workflows", code: "WFL", label: "Workflows", icon: Workflow, minRole: 'supervisor' },
  // External Links folded into Dashboard as a tab (Pranshu, Sep 3 - same
  // "shrink the left nav" pattern as Manager Dashboard, Aug 31). The
  // 'external-links' view id still resolves (App.jsx parsePath/navigate
  // redirect it to Dashboard's "external-links" tab) - old links keep working.
  // Privacy Policy / Terms & Conditions folded into Support as cards (Aug 31)
  // to shrink the left nav - both still resolve as views (App.jsx), just not
  // from their own NAV entry here.
  // Dev-only: the item renders only when the backend says the QA module is
  // enabled (NEXUS_QA_MODULE env on dev; absent on prod). menuOnly (Neil,
  // Oct 25 2026): opened from the profile menu's Tools section, not the
  // rail or the phone menu - header search still finds it.
  { view: "testing", code: "QA",        label: "Testing",        icon: FlaskConical, minRole: 'supervisor', qaGated: true, menuOnly: true },
  // Admin - grant-driven per-module extras (Pranshu, Sep 9), separate from the
  // header's AdminPanel modal and the search-only Nexus Access Manager.
  { view: "admin-console", code: "ADM", label: "Settings",       icon: Settings,     minRole: 'supervisor' },
];


// How many labels the unfolded rail numbers for its cascade (`--i`): the
// "Nexus" name (0), a kicker at the top and after each divider that has one,
// and every module label - the same walk the list below makes.
function cascadeCount(visible) {
  let n = 1;   // the company name
  let group = 0;
  if (visible.length && !visible[0].divider) n += 1;
  for (const item of visible) {
    if (item.divider) { group += 1; if (item.kicker ?? KICKERS[group]) n += 1; }
    else n += 1;
  }
  return n;
}

const Sidebar = forwardRef(function Sidebar({ activeView, activeSub, onNavigate, isOpen, onClose, collapsed, onToggleCollapse, pinned = false, onTogglePin }, ref) {
  const { can, myGrantedModules, isExternal, actAsWithheld } = useRole();
  const counts = useActionCounts();
  // The time clock (components/SidebarClock.jsx, Oct 14 2026) replaces the
  // user footer, which repeated the top-right block (the role badge lives in
  // the profile menu). Only where the sidebar is a real sidebar - on a phone
  // it is a drawer and the floating capsule stays.
  const phone = useIsMobile('(max-width: 900px)');   // the drawer breakpoint - style.css's `@media (max-width: 900px) { .sidebar {...} }`

  // ── Motion (Neil, 11/01/2026) - see lib/railMotion.js for the strength and
  // style.css "Rail motion" for every visual. The sidebar owns only what CSS
  // cannot: two pills behind the rows (one glides to the hovered row, one is
  // the active tint and travels on a module change), a one-time pop on the
  // newly active icon, and the `is-opening` beat that cascades the labels in
  // when the rail unfolds. Everything is translateY / scale / opacity. The
  // phone drawer gets none of it (touch has no hover).
  const { effective: motion } = useRailMotion();
  const motionOn = motion !== 'off' && !phone;
  const rowEls = useRef(new Map());
  const hoverPill = useRef(null);
  const activePill = useRef(null);
  const setRowEl = (view) => (el) => { if (el) rowEls.current.set(view, el); else rowEls.current.delete(view); };
  // The row under the pointer, so the active-pill effect below can stand the
  // hover pill down when a click makes that very row the active one.
  const hoveredView = useRef(null);
  const hoverOff = () => { hoveredView.current = null; hoverPill.current?.classList.remove('is-on'); };
  const onRowEnter = (view) => (e) => {
    if (!motionOn || e.pointerType === 'touch') return;
    const el = rowEls.current.get(view), p = hoverPill.current;
    if (!el || !p) return;
    hoveredView.current = view;
    // The active row already has its tint; a second pill under the pointer
    // would read as a darker stripe, so the hover pill stands down there.
    if (view === activeView) { p.classList.remove('is-on'); return; }
    // Glide only from row to row. A pill that was off (the pointer just came
    // into the list, or off the active row, a kicker or a divider) snaps to
    // its row and fades in there, instead of sweeping in from wherever it
    // was last.
    const wasOff = !p.classList.contains('is-on');
    if (wasOff) p.style.transition = 'none';
    p.style.height = `${el.offsetHeight}px`;
    p.style.transform = `translateY(${el.offsetTop}px)`;
    if (wasOff) { void p.offsetHeight; p.style.transition = ''; }
    p.classList.add('is-on');
  };
  const onListLeave = hoverOff;
  // The active pill: placed before paint. It GLIDES only on a module change;
  // everything else (mount, folding or unfolding the rail, a count badge or
  // a kicker moving the rows) SNAPS it, with no transition, onto the row.
  // 11/04/2026 (Neil: "it pauses for a second, and then slides and
  // readjusts"): the rail's width animates for 260ms after a fold, and the
  // rows' heights change all through it (labels wrap at the narrow widths),
  // so a single snap at the start left the pill on a stale spot and a later
  // render glided it down. A ResizeObserver on the list now keeps it on its
  // row, frame by frame, while the geometry moves.
  const pillAt = useRef({ view: null, top: -1, h: -1 });
  const activeRef = useRef(activeView);
  useEffect(() => { activeRef.current = activeView; }, [activeView]);
  const placeActive = useCallback((view, glide) => {
    const p = activePill.current;
    if (!p) return;
    const el = rowEls.current.get(view);
    if (!el) { p.style.opacity = '0'; pillAt.current = { view, top: -1, h: -1 }; return; }
    const top = el.offsetTop, h = el.offsetHeight;
    const at = pillAt.current;
    if (at.view === view && at.top === top && at.h === h) return;   // already there (or gliding there)
    pillAt.current = { view, top, h };
    if (!glide) p.style.transition = 'none';
    p.style.opacity = '1';
    p.style.height = `${h}px`;
    p.style.transform = `translateY(${top}px)`;
    if (!glide) { void p.offsetHeight; p.style.transition = ''; }
  }, []);
  useLayoutEffect(() => {
    // The hovered row just became the active one (it was clicked): its tint
    // is the active pill now, so the hover pill stands down.
    if (hoveredView.current && hoveredView.current === activeView) hoverPill.current?.classList.remove('is-on');
    const prev = pillAt.current.view;
    placeActive(activeView, prev !== null && prev !== activeView);
  });
  // Folding or unfolding: the hover pill's row moved under it - it stands
  // down until the pointer moves again.
  useLayoutEffect(() => { hoverOff(); }, [collapsed]);
  const listRef = useRef(null);
  useEffect(() => {
    const list = listRef.current;
    if (!motionOn || !list || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => placeActive(activeRef.current, false));
    ro.observe(list);
    rowEls.current.forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [motionOn, collapsed, placeActive]);
  // The pop and the cascade are "information from previous renders": the
  // module that just became active pops once; the rail that just unfolded
  // cascades its labels. Both clear on a timer.
  const [prevActive, setPrevActive] = useState(activeView);
  const [popView, setPopView] = useState(null);
  if (prevActive !== activeView) { setPrevActive(activeView); setPopView(motionOn ? activeView : null); }
  useEffect(() => {
    if (!popView) return undefined;
    const t = setTimeout(() => setPopView(null), 360);
    return () => clearTimeout(t);
  }, [popView]);
  const [prevCollapsed, setPrevCollapsed] = useState(collapsed);
  const [opening, setOpening] = useState(false);
  if (prevCollapsed !== collapsed) { setPrevCollapsed(collapsed); setOpening(!collapsed && motionOn); }
  // The rows on the rail, worked out once for the cascade's length and the
  // list below. `cascadeRows` is how many labels get an `--i` (the "Nexus"
  // name at 0, then every kicker and module label): the beat lasts as long
  // as the last one's delay plus its 260ms slide, capped at 1.2s.
  // Act As (Neil, 12/09/2026): a module the person being acted as has and the
  // actor does not stays on the rail with a lock; opening it says why.
  const lockedOf = (item) => !!actAsWithheld?.size && !isNavItemVisible(item, { isExternal, can, myGrantedModules })
    && (item.grants || [item.grant || item.view]).some(g => actAsWithheld.has(g));
  const shownNav = orderNav(NAV).filter(item => onRail(item, isExternal)
    && (isNavItemVisible(item, { isExternal, can, myGrantedModules }) || lockedOf(item)));
  // Modules split into Operations / Finance / Company (11/05/2026,
  // navOrder.js railSections); the phone drawer draws the same groups.
  const visibleNav = railSections(shownNav, KICKERS);
  const cascadeRows = cascadeCount(visibleNav);
  useEffect(() => {
    if (!opening) return undefined;
    const t = setTimeout(() => setOpening(false), Math.min(1200, 260 + 14 * cascadeRows));
    return () => clearTimeout(t);
  }, [opening, cascadeRows]);

  // A busy module scrolled out of the rail gets a "3 waiting below" pill
  // (components/NavMore.jsx).
  const navRef = useRef(null);
  const [offscreen, reveal] = useOffscreenCounts(navRef, [counts, collapsed]);
  const morePill = (dir) => <NavMore dir={dir} n={offscreen[dir]} compact={collapsed} onReveal={reveal} />;

  function renderIcon(item, size = 17) {
    return item.icon
      ? <item.icon style={{ width: size, height: size, flexShrink: 0 }} />
      : <svg className="material-symbol-svg" viewBox="0 -960 960 960" style={{ width: size, height: size, flexShrink: 0 }}><path d={item.svgPath} /></svg>;
  }

  // A module row is a link (Oct 25 2026): the keyboard reaches it (Enter or
  // Space opens it), and Ctrl / Cmd / Shift / middle click opens the module
  // in a new tab, as any enterprise app's navigation does.
  function rowProps(item, n) {
    const detail = n ? countDetail(counts, item.view) : '';
    const href = `/${VIEW_TO_PATH[item.view] || item.view}`;
    const active = activeView === item.view;
    return {
      ref: setRowEl(item.view),
      'data-view': item.view,   // App's TaskPrefetch warms Tasks data on hover
      onPointerEnter: onRowEnter(item.view),
      role: 'link',
      tabIndex: 0,
      'aria-current': active ? 'page' : undefined,
      'aria-label': (n ? `${item.label}, ${countText(n)} waiting on you${detail ? `: ${detail}` : ''}` : item.label)
        + (lockedOf(item) ? ', locked while acting as someone' : ''),
      onClick: (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open(href, '_blank', 'noopener'); return; }
        onNavigate(item.view);
      },
      onMouseDown: (e) => { if (e.button === 1) e.preventDefault(); },   // no auto-scroll on Windows
      onAuxClick: (e) => { if (e.button === 1) { e.preventDefault(); window.open(href, '_blank', 'noopener'); } },
      onKeyDown: (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) window.open(href, '_blank', 'noopener');
        else onNavigate(item.view);
      },
    };
  }

  function renderItem(item, i, ord = 0) {
    // ── Collapsed: icon-only rail ──
    // The module's name shows in the sidebar's own large tooltip
    // (components/NavTip.jsx) rather than the browser's small `title` one.
    const n = moduleCount(counts, item.view);
    if (collapsed) {
      const detail = countDetail(counts, item.view);
      return (
        <NavTip key={item.view || i} label={lockedOf(item) ? `${item.label} - Locked` : item.label} side="right"
          detail={n ? `${countText(n)} waiting on you${detail ? ` - ${detail}` : ''}` : undefined}>
          <li className={`nav-item nav-item--icon${activeView === item.view ? " active" : ""}${n ? " has-count" : ""}`} data-count={n || undefined} {...rowProps(item, n)}>
            <span className={`nav-ico${popView === item.view ? " is-pop" : ""}`}>
              {renderIcon(item)}
              <NavCount n={n} corner />
            </span>
          </li>
        </NavTip>
      );
    }

    // ── Expanded: one flat entry per module ──
    // No parent/child submenus (Neil): the left nav only moves you from
    // module to module. Once inside, the module renders its own horizontal
    // tab strip for sub-navigation. Clicking lands on the module's default
    // sub (App.jsx getDefaultSub). Items with a `.sub` array fall through
    // here too - the data is still used by the mobile menu.
    return (
      <li key={item.view} className={`nav-item${activeView === item.view ? " active" : ""}${n ? " has-count" : ""}`} data-count={n || undefined} {...rowProps(item, n)}>
        <span className={`nav-ico${popView === item.view ? " is-pop" : ""}`}>{renderIcon(item)}</span>
        <span className="nav-label" style={{ '--i': ord }}>{item.label}</span>
        {lockedOf(item) && <Lock size={12} aria-hidden="true" data-testid="nav-act-as-lock" style={{ color: 'var(--muted)', flexShrink: 0 }} />}
        {item.badge && <em className="nav-badge">{item.badge}</em>}
        <NavCount n={n} detail={countDetail(counts, item.view)} order={ord} />
        {item.code && <span className="nav-code">{item.code}</span>}
      </li>
    );
  }

  return (
    <>
      <aside ref={ref} className={`sidebar${isOpen ? " open" : ""}${collapsed ? " collapsed" : ""}${opening ? " is-opening" : ""}`}
        data-motion={motionOn ? motion : undefined}>

        {/* ── Collapse toggle: the edge tab, as it always was (Neil, Oct 14
            2026: a header chevron was tried and sent back) - Nexus green on
            hover. ── */}
        <NavTip label={collapsed ? "Expand Sidebar" : "Collapse Sidebar"} side="right">
        <button
          className="sidebar-collapse-btn"
          onClick={onToggleCollapse}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          {/* One chevron, turned by CSS when the rail is folded - it rotates
              with the width instead of swapping glyphs. */}
          <ChevronLeft style={{ width: 14, height: 14 }} />
        </button>
        </NavTip>

        {/* ── Header: the mark and wordmark are the way Home (Oct 14 2026). ── */}
        <div className="sidebar-header">
          <NavTip label="Go to Dashboard" side="right">
          <a href="#dashboard" className="sidebar-brand" aria-label="Nexus - go to Dashboard"
            onClick={(e) => { e.preventDefault(); onNavigate('dashboard'); }}>
            <img className="dk-mark" src="/brand/nexus-n.png" alt="" aria-hidden="true" />
            {!collapsed && <span className="company-name" style={{ '--i': 0 }}>Nexus</span>}
          </a>
          </NavTip>
          {/* Keep Open (Neil, 11/12/2026, navigation review: "keep auto-fold, but
              fix it"): the menu still folds when you click elsewhere, and this
              pin - the same choice as My Profile > Appearance > Sidebar - keeps
              it open. Only on the open rail; the folded one has no room. */}
          {!collapsed && onTogglePin && (
            <NavTip label={pinned ? 'Let It Fold When You Click Elsewhere' : 'Keep the Menu Open'} side="right">
            <button type="button" className={`sidebar-pin${pinned ? ' is-on' : ''}`} onClick={onTogglePin}
              aria-pressed={pinned} aria-label="Keep the menu open">
              <Pin style={{ width: 14, height: 14 }} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>
            </NavTip>
          )}
        </div>

        {/* ── Nav ── */}
        <nav className="sidebar-nav" ref={navRef} aria-label="Main menu">
          {morePill('above')}
          <ul ref={listRef} className="nav-list" role="none" onPointerLeave={onListLeave}>
            {motionOn && (
              <>
                <li ref={activePill} className="nav-pill nav-pill--active" role="presentation" aria-hidden="true" />
                <li ref={hoverPill} className="nav-pill nav-pill--hover" role="presentation" aria-hidden="true" />
              </>
            )}
            {/* Visibility below admin is grant-driven, NOT role-level: a manager
                only sees baseline screens (no minRole) plus modules an Access
                Group grants them. IT Admin / Global Admin (administrator+) still
                see everything so they can manage access. (Jun 17) */}
            {(() => {
              let group = 0;
              // `visibleNav` (above): external (B2B guest) accounts get ONLY
              // explicitly granted modules - no baseline screens (Dashboard /
              // Time Clock / My HR are internal-only), mirroring the server's
              // path allowlist in auth.apply_external_policy; `grants` (a list)
              // = any one of them opens the item, else the single grant/view key.
              const visible = visibleNav;
              const out = [];
              // `ord` is each label's place in the cascade (--i), top to bottom.
              let ord = 1;
              if (!collapsed && visible.length && !visible[0].divider) {
                out.push(<li key="k0" className="nav-kicker" role="presentation" onPointerEnter={hoverOff} style={{ '--i': ord++ }}><span>{KICKERS[0]}</span></li>);
              }
              visible.forEach((item, i) => {
                if (item.divider) {
                  group += 1;
                  // Between groups the pill stands down: it would otherwise
                  // sit on the last row while the pointer is on a heading.
                  // A named group's label IS its line (Neil, 11/10/2026:
                  // "Operations ───" in one short row, not a line and then
                  // a heading); the folded rail keeps the bare hairline.
                  const kicker = item.kicker ?? KICKERS[group];
                  if (!collapsed && kicker) out.push(<li key={`k${group}`} className="nav-kicker" role="separator" aria-label={kicker} onPointerEnter={hoverOff} style={{ '--i': ord++ }}><span>{kicker}</span></li>);
                  else out.push(<li key={`d${i}`} className="nav-divider" role="separator" onPointerEnter={hoverOff} />);
                  return;
                }
                out.push(renderItem(item, i, ord++));
              });
              return out;
            })()}
          </ul>
          {morePill('below')}
        </nav>

        {/* ── The time clock, where the user footer was (that footer
            repeated the top-right block; the role badge lives in the
            profile menu). Silent when clocked out. Folded, it is a column
            of icons - state, Break, Punch Out - so nothing needs the
            sidebar open (Neil, Oct 14 2026). ── */}
        {!phone && <SidebarClock collapsed={collapsed} />}
      </aside>
      {isOpen && <div className="sidebar-overlay active" onClick={onClose} />}
    </>
  );
});

export default Sidebar;
