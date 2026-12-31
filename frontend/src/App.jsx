import { openPunchFix } from "./approvals/focus";
import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { PATH_TO_VIEW, tabAddress, VIEW_TO_PATH, purchaseRedirect, egnyteRedirect, itemsRedirect, addressFor, itemLinkSub, ticketPlaceSub, vaultSubOf } from './lib/routes';
import { workforceRedirect, WORKFORCE_GRANTS } from './lib/workforceAccess';
import { AuthenticatedTemplate, UnauthenticatedTemplate, useMsal } from "@azure/msal-react";
import { InteractionStatus } from "@azure/msal-browser";
import { loginRequest } from "./authConfig";
import { NotificationProvider } from "./contexts/NotificationContext";
import { RoleProvider, useRole, MODULES } from "./contexts/RoleContext";
import { RequisitionProvider } from "./contexts/RequisitionContext";
import { InventoryProvider } from "./contexts/InventoryContext";
import Sidebar from "./components/Sidebar";
import MobileNav from "./components/MobileNav";
import MobileMenu from "./components/MobileMenu";
import TopHeader from "./components/TopHeader";
import { HeaderTabsProvider, ModuleActionsSlot } from "./components/ModuleTabs";
import { PageTrailProvider, ShellTrail } from "./components/PageTrail";
import NotificationToasts from "./components/NotificationToasts";
import PriorityBar from "./components/PriorityBar";
import LocationNoticeBar from "./components/LocationNoticeBar";
import { StatusLine } from "./status/StatusNotice";
import OutsideStatus from "./status/OutsideStatus";
import KudosMoment from "./performance/KudosMoment";
import { RoleChangeDeepLinkFallback } from "./components/RoleChangeRequests";
import TimeclockWidget from "./components/TimeclockWidget";
import { StepUpOverlay } from "./stepup/StepUp";
import GlobalSearch from "./components/GlobalSearch";
import PullToRefresh from "./components/PullToRefresh";
import FeatureBanner from "./components/FeatureBanner";
import ActAsBar from "./components/ActAsBar";
import DevBar from "./components/DevBar";
import DevRefused from "./components/DevRefused";
import AssistantWidget from "./components/AssistantWidget";
import { WhatsNewHint } from "./tasks/changelogExtras";   // "New on this screen" (What's New, Oct 16 2026)
import BuildMode from "./devnotes/BuildMode";   // Build Mode shell (Oct 24 2026) - lazy-loads the module only for people who have it
import ViewErrorBoundary from "./components/ViewErrorBoundary";
import WidgetBoundary, { NavFallback } from "./components/WidgetBoundary";
import { Spinner, ViewLoading } from "./components/AsyncState";
import SettingsSkeleton from "./components/settings/SettingsSkeleton";   // Settings and Tasks draw their own frame while their chunk loads (11/05/2026)
import TasksLoading from "./tasks/TasksLoading";
import { onBackendHealth, isBackendDown } from "./api";
import { applyBrandAccent } from "./lib/brandAccent";
import { BFF_MODE } from "./bffAuth";

// Always loaded - critical path
import LoginPage from "./views/LoginPage";
import PolicyGate from "./components/PolicyGate";
import Dashboard from "./views/Dashboard";
import { hasUnsavedWork, askToLeave, guardPopstate, rememberEntry, runPopGuard } from "./lib/dialogGuard";
// Field offline (Neil, 11/03/2026; docs/Offline.md): the offline bar, and the
// signal state that hides the "reconnecting" bar while there is no signal.
import OfflineBar from "./components/offline/OfflineBar";
import { useOffline } from "./lib/offline/useOffline";
// The installed app: icon shortcuts, the icon's count and Share to Nexus.
import InstalledApp from "./components/InstalledApp";

// Lazy-loaded - only fetched when the user navigates there
const InventoryManagement = lazy(() => import("./views/InventoryManagement"));
const Tasks               = lazy(() => import("./views/Tasks"));
const Tickets             = lazy(() => import("./views/Tickets"));
// Tasks and Tickets share one data engine (tickets are still fetched/held in
// TasksContext - see tickets/TicketsView.jsx). Mounting the provider here,
// one call site shared by both cases below, means switching between the two
// in the sidebar swaps children under the SAME provider instance instead of
// unmounting/remounting it - no refetch of everything on every switch.
const TasksProvider = lazy(() => import("./tasks/TasksContext").then(m => ({ default: m.TasksProvider })));
const SOP                 = lazy(() => import("./kb/KnowledgeBase"));   // Knowledge Base rebuild (Oct 2026); the view id stays "sop"
const IT                  = lazy(() => import("./views/IT"));
const Accounting          = lazy(() => import("./views/Accounting"));
// /sso/accounting - "Login via Nexus" landing for the accounting app (full-screen
// layer over the shell; the backend's grant check is the access decision).
const AccountingHandoff   = lazy(() => import("./views/AccountingHandoff"));
const Operations          = lazy(() => import("./views/Operations"));
const FacilityOperations  = lazy(() => import("./views/FacilityOperations"));
const Development         = lazy(() => import("./views/Development"));
const PropertyAsset       = lazy(() => import("./views/PropertyAsset"));
const BusinessIntelligence = lazy(() => import("./views/BusinessIntelligence"));
const HR                  = lazy(() => import("./views/HR"));
const Documents           = lazy(() => import("./views/Documents"));
const InvestorRelations   = lazy(() => import("./views/InvestorRelations"));
const Underwriting        = lazy(() => import("./views/Underwriting"));
const Marketing           = lazy(() => import("./views/Marketing"));
const AdminConsole         = lazy(() => import("./views/AdminConsole"));
// External Links folded into Dashboard as a tab (Sep 3) - Dashboard.jsx lazy-
// imports views/ExternalLinks itself now; no separate top-level route.
const Support             = lazy(() => import("./views/Support"));
const Placeholder         = lazy(() => import("./views/Placeholder"));
const PublicSign          = lazy(() => import("./views/PublicSign"));
const PublicIntake        = lazy(() => import("./views/PublicIntake"));
const PublicVaultShare    = lazy(() => import("./views/PublicVaultShare"));
const PublicCareers       = lazy(() => import("./views/PublicCareers"));
const PublicVerify        = lazy(() => import("./views/PublicVerify"));
const PublicUnitFinder    = lazy(() => import("./views/PublicUnitFinder"));
const PublicFindUnit      = lazy(() => import("./views/PublicFindUnit"));   // /find/<token>: one customer's unit + route (Oct 20)
const PublicOutside       = lazy(() => import("./views/PublicOutside"));    // /outside/<token>: a construction outside link (11/11/2026)
const ConnectAi           = lazy(() => import("./views/ConnectAi"));        // /connect-ai: Allow an AI app (Claude) to sign in to Nexus (12/07/2026)
const ExternalActivate    = lazy(() => import("./views/ExternalActivate"));
const PrivacyPolicy       = lazy(() => import("./views/PrivacyPolicy"));
const TermsConditions     = lazy(() => import("./views/TermsConditions"));
const Legal               = lazy(() => import("./views/Legal"));   // Privacy Policy + Terms & Conditions, one page (Neil, 10/06)
// My HR and Time Clock merged into one module (Visesh, Sep 3) - TimeClock.jsx
// now owns both, as Overview/Clock/Time Sheet/Time Off tabs. Both view ids
// still resolve so old links/nav events keep working (same pattern as
// manager-dashboard/locations folding into tabs, Aug 31).
const TimeClock           = lazy(() => import("./views/TimeClock"));
const Testing             = lazy(() => import("./views/Testing"));
const CredentialVault     = lazy(() => import("./views/CredentialVault"));
const Shifts              = lazy(() => import("./views/Shifts"));
const MyBriefing          = lazy(() => import("./views/MyBriefing"));
const WhatsNew            = lazy(() => import("./tasks/ChangelogView"));   // What's New as a page (Oct 12)
const Workflows           = lazy(() => import("./views/Workflows"));       // cross-module automations (Oct 28 2026)

const VIEW_LABELS = Object.fromEntries(MODULES.map(m => [m.id, m.label]));
// Views that aren't registered MODULES (e.g. "purchase") fall back to a
// title-cased version of their id so breadcrumbs never show raw lowercase ids.
// Acronyms the title-caser would mangle ("pdf-editor" -> "Pdf Editor"). These
// views live in Sidebar's NAV but not in MODULES, so they hit the fallback.
const LABEL_OVERRIDES = { shifts: 'Team', 'pdf-editor': 'PDF Tools', 'terms-conditions': 'Terms & Conditions', briefing: 'My Briefing', legal: 'Legal', 'whats-new': "What's New" };
const viewLabel = (view) => VIEW_LABELS[view] || LABEL_OVERRIDES[view]
  || (view || '').split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// Minimum role required to access each restricted view - mirrors the minRole
// values in Sidebar's NAV array. Keep both in sync when adding new views.
// Views absent from this map are accessible to everyone (dashboard, inventory, support).
const VIEW_MIN_ROLES = {
  // 'manager-dashboard' no longer has its own view id or tab at all (Sep 3,
  // Neil: a second board defeats "Dashboard is based on role" - see the
  // dashboard/CustomDashboard.jsx and widgets.jsx comments). Old links
  // redirect straight to plain Dashboard (see parsePath/navigate); the grant
  // itself lives on - it now decides which minRole-gated widgets someone can
  // add to their ONE board (CustomDashboard's canSeeWidget()).
  // 'locations' folded into Employee Tracking as a tab (Aug 31) to shrink the
  // left nav - it no longer has its own view id or gate; old links redirect
  // (see parsePath) into 'employee-tracking', so the Locations map now shares
  // that module's grant-driven access instead of being open to all supervisors.
  // sop is baseline (all employees): the KB/LMS with assigned courses. Admin
  // actions inside stay role-gated server-side.
  // 'external-links' folded into Dashboard as a tab (Sep 3) - it no longer has
  // its own view id or gate here; it was baseline (all employees) before the
  // fold and stays that way as a Dashboard tab everyone can reach.
  // tasks / tickets are grant-driven (Aug 10): visible + usable only via an
  // Access Group / job role grant, mirrored server-side by
  // require_any_module_grant("tasks", "tickets") on the task-family routers.
  'tasks':              'supervisor',
  'tickets':            'supervisor',
  'it':                 'supervisor',
  // 'ops' (Construction) is deliberately absent - see the note on its NAV entry
  // in Sidebar.jsx. Leaving it here would show workers the nav item and then an
  // "Access Restricted" panel, which is worse than hiding it outright.
  'operations':         'supervisor',
  'development':        'supervisor',
  'property-asset':     'supervisor',
  // BI board (Sep 14) surfaces company-wide/team KPIs the same way the
  // Dashboard's own Team widgets do, so it's gated the same as those.
  'bi':                 'supervisor',
  'accounting':         'supervisor',
  'investor-relations': 'supervisor',
  'underwriting':       'supervisor',
  'hr':                 'supervisor',
  'documents':          'supervisor',
  'marketing':          'supervisor',
  'admin':              'administrator',
  // Admin (per-module extras) is grant-driven like Tasks/IT/etc - IT Admin /
  // Global Admin always reach it, others only via an explicit Access Group
  // grant on 'admin-console'.
  'admin-console':      'supervisor',
  // 'employee-tracking' (Workforce Analytics) is no longer a view: it is a
  // Team tab (Oct 29 2026, see workforceRedirect) gated by the same grants in
  // lib/workforceAccess.js; the backend endpoints still check them
  // (require_tracking* in timeclock.py). Keep both grants in RoleContext
  // MODULES so Access Groups can still give them.
  'testing':            'supervisor',   // dev-only module; grant-driven for testers below supervisor
  'credvault':          'supervisor',
  // Egnyte reads are open to any signed-in user server-side, but the backend
  // browses with ONE service token, so Nexus would show every folder that token
  // can see regardless of the viewer's own Egnyte permissions. Gated at
  // supervisor for that reason - see the note in src/egnyte/EgnyteApp.jsx.
  'egnyte':             'supervisor',
  // Workflows (Oct 28 2026): a granted module like the others; the grant
  // level decides what someone may do inside (routers/workflows.py).
  'workflows':          'supervisor',
};

// A view whose Access Group grant has another module's id (none today:
// Shifts, the one entry, became everyone's module on Sep 29).
const VIEW_GRANT = {};
// Views that OTHER grants also open (any one is enough): a 'workforce-scorecard'
// grant alone reaches Workforce Analytics for its Scorecard tab (Neil, 10/10).
// Team opens for an external (B2B guest) account through a Workforce
// Analytics grant - Team is otherwise internal-only for them - and then
// shows that one tab alone (views/Shifts.jsx). Internal staff have Team
// anyway; the tab itself gates on lib/workforceAccess.js (Oct 29 2026).
const VIEW_ALT_GRANTS = {
  shifts: WORKFORCE_GRANTS,
  // Files (Neil, 11/10/2026) is the Documents module with the Egnyte browser
  // in it: the old Files grant ('egnyte') opens it too, showing only the
  // tabs it covers (views/Documents.jsx filesTabs).
  documents: ['egnyte'],
};

// E2E mode (Playwright CI only - VITE_E2E is never set on real builds) and the
// local dev-login bypass (VITE_DEV_SKIP_AUTH, see msalInstance.js) both skip the
// MSAL login gates entirely: AuthenticatedTemplate/UnauthenticatedTemplate gate
// on MSAL's own `inProgress` interaction state from handleRedirectPromise(),
// which the dev bypass never drives to resolved (no real redirect ever happens),
// so both templates would render nothing forever instead of picking up the
// synthetic dev account. Everything else behaves normally.
const _SKIP_MSAL_GATE = import.meta.env.VITE_E2E === 'true'
  || (import.meta.env.DEV && import.meta.env.VITE_DEV_SKIP_AUTH === 'true')
  || BFF_MODE;   // BFF: boot already gated on the session cookie
const AuthedGate  = _SKIP_MSAL_GATE ? ({ children }) => children : AuthenticatedTemplate;
const UnauthedGate = _SKIP_MSAL_GATE ? () => null : UnauthenticatedTemplate;

// The blank-screen killer for auth. AuthenticatedTemplate AND
// UnauthenticatedTemplate both render nothing while MSAL is mid-interaction
// (inProgress !== None) - startup handleRedirectPromise, a login redirect, or the
// silent-renewal-failed -> acquireTokenRedirect recovery. That window is exactly
// when a user hits a white screen. This sibling fills it with a branded loader,
// and after a few seconds surfaces plain-language recovery buttons so a
// non-technical user is never stranded and never needs to know Ctrl+Shift+R.
function AuthLoader({ stuck }) {
  const { instance } = useMsal();
  const retry = () => {
    try { sessionStorage.removeItem('nexus:reauth-at'); } catch { /* ignore */ }
    instance.loginRedirect(loginRequest).catch(() => {});
  };
  return (
    <div style={{ minHeight: '100dvh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 18, background: 'var(--paper, #f6f7f9)', fontFamily: 'Inter, sans-serif', padding: '0 24px', textAlign: 'center' }}>
      <Spinner size="page" label="Signing you in" />
      <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink, #111827)' }}>Signing you in…</div>
      {stuck && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 13, marginTop: 2 }}>
          <div style={{ fontSize: 13, color: 'var(--muted, #6b7280)', maxWidth: 330, lineHeight: 1.5 }}>
            This is taking longer than usual. You can retry the sign-in or reload the page.
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button onClick={retry} style={{ padding: '9px 20px', borderRadius: 9, border: 'none', background: 'var(--ink, #111827)', color: 'var(--paper, #fff)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
              Sign in again
            </button>
            <button onClick={() => window.location.reload()} style={{ padding: '9px 20px', borderRadius: 9, border: '1px solid var(--line, #e6e8eb)', background: 'transparent', color: 'var(--ink, #111827)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
              Reload
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function AuthBusyFallback() {
  const { inProgress } = useMsal();
  const busy = inProgress !== InteractionStatus.None;
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!busy) { setStuck(false); return; }
    const t = setTimeout(() => setStuck(true), 8000);
    return () => clearTimeout(t);
  }, [busy]);
  return busy ? <AuthLoader stuck={stuck} /> : null;
}

// The escape hatch for a DEAD session while the app is already rendered: api.js
// fires `nexus:auth-stuck` when even a forced token refresh + one interactive
// re-login couldn't fix persistent 401s (a browser hard-blocking Microsoft's
// background cookies). Instead of an endless spinner, show a full-screen prompt so
// the user can re-sign-in with a real click (which succeeds where the auto-redirect
// loop didn't).
function AuthStuckOverlay() {
  const { instance } = useMsal();
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const on = () => setStuck(true);
    window.addEventListener('nexus:auth-stuck', on);
    return () => window.removeEventListener('nexus:auth-stuck', on);
  }, []);
  if (!stuck) return null;
  const signIn = () => {
    try { sessionStorage.removeItem('nexus:reauth-at'); sessionStorage.removeItem('nexus:reauth-win'); } catch { /* ignore */ }
    instance.loginRedirect(loginRequest).catch(() => {});
  };
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 100000, background: 'var(--paper, #f6f7f9)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 15, fontFamily: 'Inter, sans-serif', padding: '0 24px', textAlign: 'center' }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ink, #111827)' }}>Your session has expired</div>
      <div style={{ fontSize: 13, color: 'var(--muted, #6b7280)', maxWidth: 360, lineHeight: 1.55 }}>
        We couldn't refresh your sign-in automatically - your browser may be blocking Microsoft's background cookies. Sign in again to continue.
      </div>
      <button onClick={signIn} style={{ padding: '10px 22px', borderRadius: 10, border: 'none', background: 'var(--ink, #111827)', color: 'var(--card, #fff)', fontSize: 14, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
        Sign in again
      </button>
    </div>
  );
}

// Waits for role to load so the UI never flashes with wrong access level
function RoleGate({ children }) {
  const { loading } = useRole();
  if (loading) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--paper)' }}>
      <Spinner size="page" />
    </div>
  );
  return children;
}

// Warms the Task module once the app is idle after boot: its code chunk AND its
// data (see tasks/taskStore). Tasks is the heaviest module here and the one
// people open most, and it used to open on a cold fifteen-request wait EVERY
// time - including every hop between Tasks and Tickets. Idle so it never
// competes with the screen the user actually landed on, and only for people who
// can open it at all: the module is grant-driven, so warming it for anyone else
// would just be a handful of 403s.
// The DATA waits for intent (11/05/2026): pointing at or focusing Tasks /
// Tickets in the sidebar. Fetched at idle on every page it was 16 requests
// and a 16 MB task list landing on top of whatever screen was loading.
function TaskPrefetch() {
  const { can, myGrantedModules } = useRole();
  const mayOpenTasks = can('administrator')
    || myGrantedModules.has('tasks') || myGrantedModules.has('tickets');
  useEffect(() => {
    if (!mayOpenTasks) return undefined;
    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      import('./views/Tasks').catch(() => {});
    };
    const intent = (e) => {
      if (!e.target?.closest?.('[data-view="tasks"], [data-view="tickets"]')) return;
      document.removeEventListener('pointerover', intent);
      document.removeEventListener('focusin', intent);
      import('./tasks/taskStore').then(m => m.prefetchTaskData()).catch(() => {});
    };
    document.addEventListener('pointerover', intent);
    document.addEventListener('focusin', intent);
    const idle = typeof window.requestIdleCallback === 'function';
    const id = idle ? window.requestIdleCallback(warm, { timeout: 4000 }) : setTimeout(warm, 2500);
    return () => {
      cancelled = true;
      document.removeEventListener('pointerover', intent);
      document.removeEventListener('focusin', intent);
      if (idle) window.cancelIdleCallback?.(id); else clearTimeout(id);
    };
  }, [mayOpenTasks]);
  return null;
}

// Enforces access at render time - sits inside RoleProvider so it can call
// useRole(). Even if navigate() is called externally (nexus:navigate event,
// notification links, dev tools), the actual view content is never shown
// without the correct role or a group grant.
const LEGAL_VIEWS = new Set(['legal', 'privacy-policy', 'terms-conditions']);
// Open to every signed-in user, externals included: reading What's New is
// everyone's default (Neil, Oct 12 2026); changing it is gated inside.
const OPEN_VIEWS = new Set(['whats-new']);

function ProtectedView({ activeView, activeSub, onSubChange, onNavigate, onBounce = onNavigate }) {
  const { can, myGrantedModules, isExternal } = useRole();
  const minRole = VIEW_MIN_ROLES[activeView];

  // Access granted if: no restriction, OR user's role meets minRole,
  // OR a Group has explicitly granted this module to the user.
  // Visibility below admin is grant-driven, not role-level (Jun 17): managers
  // reach a restricted screen only if an Access Group grants it. IT Admin /
  // Global Admin (administrator+) still reach everything to manage access.
  // Groups can never grant admin/owner screens (minRole === 'administrator').
  // External (B2B guest) accounts: ONLY explicitly granted modules - the
  // baseline employee screens are internal-only. The backend enforces the
  // same boundary per request (auth.apply_external_policy).
  const grantKey = VIEW_GRANT[activeView] || activeView;
  const granted = [grantKey, ...(VIEW_ALT_GRANTS[activeView] || [])].some(g => myGrantedModules.has(g));
  // Legal is open to everyone who signs in, externals included - they
  // accepted these terms too (Oct 7).
  const hasAccess = isExternal
    ? (granted || LEGAL_VIEWS.has(activeView) || OPEN_VIEWS.has(activeView))
    : (!minRole || can('administrator') || (minRole !== 'administrator' && granted));

  // An external landing on a non-granted view (e.g. the default 'dashboard'
  // after login) is bounced to their first granted module instead of being
  // parked on the Access Restricted panel. The bounce REPLACES the entry it
  // leaves (onBounce): pushed, Back returned to "/" and bounced again, so a
  // guest could never go Back out of their landing module.
  const firstGranted = isExternal ? (myGrantedModules.keys().next().value ?? null) : null;
  useEffect(() => {
    if (isExternal && !hasAccess && firstGranted) onBounce(firstGranted);
  }, [isExternal, hasAccess, firstGranted, onBounce]);

  // A role-change approver sent here by the bell or the email, who cannot
  // open People itself: the decision dialog alone, then the dashboard (see
  // RoleChangeDeepLinkFallback). The API decides whether they may act.
  const roleLink = !isExternal && activeView === 'hr' ? String(activeSub || '').match(/^hr-role-change-(.+)$/) : null;
  if (!hasAccess && roleLink) {
    return <RoleChangeDeepLinkFallback requestId={roleLink[1]} onDone={() => onNavigate('dashboard')} />;
  }

  if (!hasAccess) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '60vh', gap: 16, textAlign: 'center', padding: '0 24px' }}>
        <div style={{ width: 52, height: 52, borderRadius: 14, background: 'hsla(var(--color-red),0.10)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--color-red))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        </div>
        <div>
          <div style={{ fontWeight: 700, fontSize: 18, color: 'var(--ink)', marginBottom: 6 }}>Access Restricted</div>
          <div style={{ fontSize: 14, color: 'var(--muted)', maxWidth: 320, lineHeight: 1.5 }}>You don't have permission to view this page. Contact your administrator if you need access.</div>
        </div>
        <button onClick={() => onNavigate('dashboard')} style={{ marginTop: 4, padding: '9px 24px', borderRadius: 9, border: 'none', background: 'var(--ink)', color: 'var(--paper)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
          Go to Dashboard
        </button>
      </div>
    );
  }

  switch (activeView) {
    case "dashboard":          return <Dashboard onNavigate={onNavigate} activeSub={activeSub} onSubChange={onSubChange} />;
    case "tasks":              return <Suspense fallback={<TasksLoading sub={activeSub || 'home'} />}><TasksProvider><Tasks activeSub={activeSub} onSubChange={onSubChange} onNavigate={onNavigate} /></TasksProvider></Suspense>;
    case "tickets":            return <TasksProvider><Tickets activeSub={activeSub} onSubChange={onSubChange} /></TasksProvider>;
    case "sop":                return <SOP activeSub={activeSub} onSubChange={onSubChange} />;
    case "it":                 return <IT activeSub={activeSub} onSubChange={onSubChange} />;
    case "ops":                return <Operations activeSub={activeSub} onSubChange={onSubChange} />;
    case "operations":         return <FacilityOperations activeSub={activeSub} onSubChange={onSubChange} />;
    case "development":        return <Development activeSub={activeSub} onSubChange={onSubChange} />;
    case "property-asset":     return <PropertyAsset activeSub={activeSub} onSubChange={onSubChange} />;
    case "bi":                 return <BusinessIntelligence />;
    case "accounting":         return <Accounting activeSub={activeSub} onSubChange={onSubChange} />;
    case "investor-relations": return <InvestorRelations activeSub={activeSub} onSubChange={onSubChange} />;
    case "underwriting": return <Underwriting activeSub={activeSub} onSubChange={onSubChange} />;
    case "hr":                 return <HR activeSub={activeSub} onSubChange={onSubChange} />;
    case "documents":          return <Documents activeSub={activeSub} onSubChange={onSubChange} />;
    case "marketing":          return <Marketing activeSub={activeSub} onSubChange={onSubChange} />;
    // PDF Editor moved into Documents as a tab (Jul 2026). Keep the old
    // top-level route working: land on Documents' PDF Editor tab.
    case "pdf-editor":         return <Documents activeSub="documents-pdf" onSubChange={onSubChange} />;
    case "inventory":          return <InventoryManagement activeSub={activeSub} onSubChange={onSubChange} onNavigate={onNavigate} />;
    case "admin-console":      return <Suspense fallback={<SettingsSkeleton />}><AdminConsole activeSub={activeSub} onSubChange={onSubChange} /></Suspense>;
    case "support":            return <Support activeSub={activeSub} onSubChange={onSubChange} />;
    case "whats-new":          return <WhatsNew activeSub={activeSub} onSubChange={onSubChange} />;
    case "timeclock":          return <TimeClock initialTab="overview" activeSub={activeSub} onSubChange={onSubChange} />;
    case "myhr":               return <TimeClock initialTab="overview" activeSub={activeSub} onSubChange={onSubChange} />;
    case "testing":            return <Testing />;
    // Passwords is a Dashboard tab (Neil, 11/18/2026). The view id still opens
    // it - bells, emails, saved links - and views/CredentialVault.jsx sends
    // the person on to the tab; an outside guest, who has no Dashboard, gets
    // the same screen by itself.
    case "credvault":          return <CredentialVault activeSub={activeSub} onBounce={onBounce} />;
    case "shifts":             return <Shifts activeSub={activeSub} onSubChange={onSubChange} />;
    case "legal":              return <Legal activeSub={activeSub} onSubChange={onSubChange} />;
    // Old links to the two separate pages open their tab of Legal.
    case "privacy-policy":     return <Legal activeSub="privacy" onSubChange={(sub) => onNavigate("legal", sub)} />;
    case "terms-conditions":   return <Legal activeSub="terms" onSubChange={(sub) => onNavigate("legal", sub)} />;
    case "briefing":           return <MyBriefing />;
    case "workflows":          return <Workflows activeSub={activeSub} onSubChange={onSubChange} />;
    default:                   return <Placeholder viewName={activeView} onBack={() => onNavigate("dashboard")} />;
  }
}

// URL ↔ screen sync: the address bar mirrors navigation state
// (dev.nexus…/inventory/checkouts) so links are shareable and back/forward
// work. State stays the source of truth; these just translate.
// The Item Management view keeps its internal id 'inventory' everywhere, but the
// address bar reads /itemmanagement (Neil, Jun 16). Old /inventory links still
// resolve to the same view so nothing breaks.
// Same idea for 'ops': the module is labelled "Construction" everywhere in the
// UI (Sidebar, MODULES) but the internal view id stayed 'ops' from before the
// rename, so the address bar read /ops instead of /construction. Old /ops
// links still resolve to the same view so nothing breaks.
// And 'myhr' (Oct 14 2026, Neil): the module has been Workday since Sep 3
// but the address still read /myhr - it now reads /workday; old /myhr links
// (bells, emails, bookmarks) still land on the same view.
// The tables live in lib/routes.js so the briefing's link map reads the same ones.

function parsePath() {
  const segs = window.location.pathname.split('/').filter(Boolean);
  const raw = segs[0] || 'dashboard';
  // Tickets used to be a Tasks sub-view (/tasks/tickets); it's now its own
  // top-level module. Old email links and bookmarks still resolve - the
  // ?ticket= query param that TicketsView reads on mount survives untouched
  // since only the path is remapped here.
  if (raw === 'tasks' && segs[1] === 'tickets') return { view: 'tickets', sub: null };
  // Locations folded into Employee Tracking as a tab (Aug 31) - old
  // bookmarks/links to the standalone /locations page land on that tab.
  if (raw === 'locations') return { view: 'shifts', sub: 'analytics:locations' };
  // Manager Dashboard no longer has its own tab (Sep 3, see the note above on
  // VIEW_MIN_ROLES) - old bookmarks/links to the standalone /manager-dashboard
  // page just land on plain Dashboard, where any manager-tier widgets they had
  // now live alongside everything else.
  if (raw === 'manager-dashboard') return { view: 'dashboard', sub: null };
  // Links is a Dashboard tab (folded in Sep 3) that keeps its own short
  // address, /links (Sep 22) - the tab key is 'links' and the address-bar
  // effect below writes it as /links rather than /dashboard/links. The old
  // /external-links and /dashboard/external-links forms still land there.
  if (raw === 'links' || raw === 'external-links') return { view: 'dashboard', sub: 'links' };
  // Approvals folded into Dashboard as a tab (Pranshu, Oct 30 2026): /approvals
  // and /approvals/<kind or history> land on Dashboard > Approvals.
  if (raw === 'approvals') return { view: 'dashboard', sub: segs[1] ? `approvals:${segs[1]}` : 'approvals' };
  if (raw === 'dashboard' && segs[1] === 'external-links') return { view: 'dashboard', sub: 'links' };
  // The old Nexus Access Manager (/admin) was retired Sep 26 - Settings >
  // Global Settings > Access does the same job; old links land there.
  if (raw === 'admin') return { view: 'admin-console', sub: 'access' };
  // Team / Workday split (Neil, Oct 13 2026): the Contact Directory is Team's
  // Contact tab, and your own shifts are Workday > My Shifts - old /directory
  // and /shifts/mine links (bells, emails, bookmarks) land there.
  if (raw === 'directory') return { view: 'shifts', sub: 'contact' };
  // /dev-notes?pin=<id> (Build Mode, Oct 24 2026): the pin's own route is
  // where the person lands - devnotes/BuildMode.jsx read ?pin= at module load
  // and navigates there once the pin is fetched. Dashboard in the meantime.
  if (raw === 'dev-notes') return { view: 'dashboard', sub: null };
  // A module tab's obvious address - /notes is Dashboard > Notes (11/05/2026, lib/routes.js).
  const tab = tabAddress(raw, segs[1] || null);
  if (tab) return tab;
  const view = PATH_TO_VIEW[raw] || raw;
  // Team > Requests moved into Dashboard > Approvals (Neil, 11/04/2026).
  if (view === 'shifts' && segs[1] === 'requests') return { view: 'dashboard', sub: 'approvals:shifts' };
  // Punch fixes are decided in Approvals (Neil, 12/30/2026): the bells' and
  // the briefing's /hr/hr-time-requests?punchRequest=<id> lands on that row.
  if (view === 'hr' && segs[1] === 'hr-time-requests') {
    openPunchFix(new URLSearchParams(window.location.search).get('punchRequest'));
    return { view: 'dashboard', sub: 'approvals:timesheets' };
  }
  const workforce = workforceRedirect(view, segs[1] || null);
  if (workforce) return workforce;
  // Purchase Requisition moved to Workday (Neil, Oct 22 2026): the old
  // /purchase page and Item Management's Purchase Requests tab land on
  // Workday > Purchase Requests (/purchase/new opens the form).
  const moved = purchaseRedirect(view, segs[1] || null);
  if (moved) return moved;
  // The old Files (Egnyte) module is Files > Browse Files (Neil, 11/10/2026).
  const egnyte = egnyteRedirect(view, segs[1] || null);
  if (egnyte) return egnyte;
  // An item's own link (a QR tag): /itemmanagement/item/<id> -> sub item/<id>.
  const itemLink = itemLinkSub(view, segs);
  if (itemLink) return { view, sub: itemLink };
  // A site / equipment tag: /tickets/place/<property>[/<asset>] -> sub place/...
  const place = ticketPlaceSub(view, segs);
  if (place) return { view, sub: place };
  // Item Management's old subs land on the new tabs (Items redesign, 11/02/2026).
  const items = itemsRedirect(view, segs[1] || null);
  if (items) return items;
  // ...and a "confirm your schedule" link (Shifts Phase 3a: the email's
  // ?confirm=<id>, the bell's mine:confirm:<id>) opens My Schedule on it.
  if (view === 'shifts' && /^mine(:|$)/.test(segs[1] || '')) {
    const confirm = new URLSearchParams(window.location.search).get('confirm')
      || ((segs[1] || '').match(/^mine:confirm:(.+)$/) || [])[1] || '';
    return { view: 'myhr', sub: confirm ? `shifts:confirm:${confirm}` : 'shifts' };
  }
  return { view, sub: segs[1] || null };
}

const DEFAULT_SUBS = {
  sop:               "index",
  it:                "network",
  ops:               "construction-dashboard",
  operations:        "overview",
  development:       "dev-permits",
  "property-asset":  "asset-overview",   // Asset Management lands on Overview (Neil, 11/17/2026); /asset-portfolio is Properties
  hr:                "hr-ms",
  documents:         "documents-files",   // Files opens on Browse Files (Neil, 11/10/2026); a documents-only grant gets its first tab
  "investor-relations": "investor-dashboard",
  underwriting:      "uw-deals",
  marketing:         "marketing-ads",
  accounting:        "overview",
  shifts:            "shifts",    // Team opens on the group's Shifts; Contact is last (Oct 15 2026)
  // Workday (TimeClock.jsx, merged My HR + Time Clock, Sep 3) - each view
  // id lands on its own natural tab so the URL is meaningful from the first
  // click, not just after switching tabs once (see TimeClock.jsx's own
  // activeSub sync for that half).
  myhr:              "overview",
  timeclock:         "overview",   // the Clock tab is a widget on Overview (Oct 2)
  // Settings opens on its home: Companies on a computer, the list of subjects
  // on a phone (AdminConsole resolveSub). "companies" here sent phones past
  // their list, straight into Companies (12/05/2026).
  "admin-console":   "settings",
  workflows:         "overview",    // Workflows opens on Overview (Oct 28 2026)
};
const getDefaultSub = view => DEFAULT_SUBS[view] ?? null;

export default function App() {
  // Public e-sign page (/sign/{token}) renders OUTSIDE the MSAL gate - external
  // signers have no login; the URL token is the credential. Routing lives in this
  // thin shell so the hook-bearing app body (MainApp) always calls its hooks
  // unconditionally - the sign page mounts a different tree entirely.
  if (parsePath().view === 'sign') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicSign token={token} />
      </Suspense>
    );
  }
  // A candidate's details page (/intake/{token}, Oct 14) - same reasoning as
  // /sign/{token}: the candidate has no login; the emailed token is the credential.
  if (parsePath().view === 'intake') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicIntake token={token} edit={new URLSearchParams(window.location.search).has('edit')} />
      </Suspense>
    );
  }
  // A login shared outside Nexus (/vault-share/{token}, 11/13/2026) - same
  // reasoning: the person has no login; the link plus a one-time code is it.
  if (parsePath().view === 'vault-share') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicVaultShare token={token} />
      </Suspense>
    );
  }
  // The public careers page (/careers/<company>[/<opening>], Oct 27 2026) -
  // job seekers have no login; it shows only Open openings.
  if (parsePath().view === 'careers') {
    const [, slug = '', openingId = ''] = window.location.pathname.split('/').filter(Boolean).map(x => { try { return decodeURIComponent(x); } catch { return x; } });
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicCareers slug={slug} openingId={openingId} />
      </Suspense>
    );
  }
  // External-user activation (/activate/{token}) - same reasoning as
  // /sign/{token}: the invited partner has no login yet; the emailed
  // single-use token is the credential (Aug 18 passwordless flow).
  if (parsePath().view === 'activate') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <ExternalActivate token={token} />
      </Suspense>
    );
  }
  // Public certificate verification (/verify/{token}) - same reasoning as
  // /sign/{token} above: outside the MSAL gate, since anyone scanning a QR
  // code off a printed/emailed document has no Nexus login.
  if (parsePath().view === 'verify') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicVerify token={token} />
      </Suspense>
    );
  }
  // Public unit finder (/map/{propertyId}) - a storage customer looking for
  // their unit on the 3D site model has no login; the model served to them
  // carries geometry and unit numbers only (routers/site_models.py).
  if (parsePath().view === 'map') {
    const pid = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicUnitFinder propertyId={pid} />
      </Suspense>
    );
  }
  // A construction outside link (/outside/<token>, Round Three item 4, 11/11/2026):
  // the architect answering one RFI or a sub marking their punch items done have
  // no login; the token in the URL is the credential.
  if (parsePath().view === 'outside') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicOutside token={token} />
      </Suspense>
    );
  }
  // Customer unit map (/find/<token>, Oct 20 2026) - the link in a rental
  // confirmation: one unit and the route to it, no login (routers/unit_map.py).
  if (parsePath().view === 'find') {
    const token = window.location.pathname.split('/').filter(Boolean)[1] || '';
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PublicFindUnit token={token} search={window.location.search} />
      </Suspense>
    );
  }
  // Dev-only login preview (/__login) - with VITE_DEV_SKIP_AUTH the MSAL gates
  // never show LoginPage, so this is the only way to see it locally. Stripped
  // from production builds by the DEV guard.
  if (import.meta.env.DEV && window.location.pathname === '/__login') {
    return <LoginPage />;
  }
  // Privacy Policy / Terms & Conditions (/privacy, /terms) - same reasoning as
  // /sign and /verify above: linked from the pre-login screen, so they must
  // render for someone who has no Nexus login yet.
  if (parsePath().view === 'privacy') {
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <PrivacyPolicy />
      </Suspense>
    );
  }
  if (parsePath().view === 'terms') {
    return (
      <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
        <TermsConditions />
      </Suspense>
    );
  }
  // Allow an AI app to sign in to Nexus (/connect-ai?req=..., 12/07/2026,
  // routers/nexus_mcp_oauth.py). Signed in, but on its own - not the app
  // shell: the person came from Claude's Connect button and goes back there.
  if (parsePath().view === 'connect-ai') {
    return (
      <>
        <AuthedGate>
          <Suspense fallback={<ViewLoading minHeight="100dvh" />}>
            <ConnectAi />
          </Suspense>
        </AuthedGate>
        <UnauthedGate>
          <LoginPage />
        </UnauthedGate>
        {!_SKIP_MSAL_GATE && <AuthBusyFallback />}
      </>
    );
  }
  return <MainApp />;
}

function MainApp() {
  const [activeView,       setActiveView]       = useState(() => parsePath().view);
  const [activeSub,        setActiveSub]        = useState(() => { const p = parsePath(); return p.sub ?? getDefaultSub(p.view); });
  const [theme,            setTheme]            = useState(() => localStorage.getItem("gg-theme") || "light");
  const [sidebarOpen,      setSidebarOpen]      = useState(false);
  const [mobileMenuOpen,   setMobileMenuOpen]   = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("gg-sidebar-collapsed") === "true");
  // "Keep sidebar open" preference (My Profile -> Appearance): when pinned, the
  // click-outside auto-collapse below is skipped entirely, so the sidebar stays
  // exactly as the user left it instead of snapping shut the moment they click
  // into the page content.
  const [sidebarPinned,   setSidebarPinned]   = useState(() => localStorage.getItem("gg-sidebar-pinned") === "true");
  // "Back" used to keep its own in-memory stack, separate from the real
  // browser history that the address-bar effect below already maintains via
  // pushState/popstate. The two diverged the moment anything touched real
  // browser history in between (the browser's own Back/Forward, a swipe-back
  // gesture, alt+Left) - the in-app arrow would then jump to a stale entry
  // from its own stack instead of wherever the user actually just came from.
  // Now there is exactly one source of truth: browser history itself. Each
  // pushState call stamps its entry with { depth, fromLabel } (see below), so
  // canGoBack/prevLabel always reflect the CURRENT history entry, kept in
  // sync identically whether the move came from this app's arrow or the
  // browser's own back/forward.
  // Seeded from the entry itself: after a reload it still carries its stamp,
  // and starting empty took the header's Back line and the phone's arrow away.
  const [canGoBack, setCanGoBack] = useState(() => (window.history.state?.depth || 0) > 0);
  const [prevLabel, setPrevLabel] = useState(() => window.history.state?.fromLabel || null);
  const [prevView, setPrevView] = useState(() => window.history.state?.fromView || null);
  const prevLocRef = useRef({ view: activeView, sub: activeSub });
  // The page's own name (its lit tab, else the module), kept by ModuleBar: a
  // move inside one module stamps it, so Back reads "Hiring", not "People".
  const pageNameRef = useRef('');
  const [backendDown,      setBackendDown]      = useState(false);
  // No signal is not "Nexus is down": the offline bar speaks then, not the red one.
  const { online } = useOffline();
  const serverDown = backendDown && online;
  // PDF Editor tells us (via PdfEditorModule → window event) whether a document
  // is open. We hide the top header only while editing a doc; the landing screen
  // keeps the bar.
  const [pdfHasDoc,        setPdfHasDoc]        = useState(false);
  const handbookOpen = activeView === 'sop' && activeSub === 'page:kb_employee_handbook';   // it scrolls inside itself (kb/handbook)
  useEffect(() => {
    const onDocState = (e) => setPdfHasDoc(!!(e.detail && e.detail.hasDoc));
    window.addEventListener('nexus:pdf-doc-state', onDocState);
    return () => window.removeEventListener('nexus:pdf-doc-state', onDocState);
  }, []);
  const sidebarRef = useRef(null);
  // Remount ticket for the active view. A module opened while the backend was
  // down/restarting fetches nothing and settles into a false "no data yet - add
  // one" empty state, and nothing ever refetches. Track whether the CURRENT
  // screen was mounted during an outage; when the backend recovers, bump this
  // key to remount it so it loads for real - no user troubleshooting.
  const [viewEpoch,        setViewEpoch]        = useState(0);
  const viewMountedDuringOutage = useRef(false);
  useEffect(() => { viewMountedDuringOutage.current = isBackendDown(); }, [activeView, activeSub]);

  useEffect(() => onBackendHealth((down) => {
    setBackendDown(down);
    // Only remount screens that were OPENED during the outage (they loaded
    // nothing and show a false-empty state). A screen that was healthy when the
    // outage began keeps its loaded data and any in-progress user input -
    // remounting it would throw that work away.
    if (!down && viewMountedDuringOutage.current) {
      viewMountedDuringOutage.current = false;
      setViewEpoch(e => e + 1);
    }
  }), []);
  // Collapse sidebar when clicking outside it - lets clicks pass through to content.
  // Must listen on 'click', NOT 'mousedown': collapsing on mousedown reflows the
  // page mid-press, the target moves before mouseup, and the browser never fires
  // the click on it - users had to click everything twice while the nav was open.
  // With 'click' the target's own handler runs first (bubbles to document last),
  // then the sidebar collapses: one click does both.
  useEffect(() => {
    if (sidebarCollapsed || sidebarPinned) return;
    const handleClickOutside = (e) => {
      // Expanding re-renders the sidebar and can replace the clicked node
      // (chevron icon swap) before this handler runs - a detached target fails
      // contains() and instantly re-collapsed the nav. Ignore detached nodes.
      if (!document.documentElement.contains(e.target)) return;
      // The top header never folds it (Neil, 11/12/2026, navigation review):
      // folding re-measures the module tabs under the pointer, so the first
      // click on a header menu (Tickets' More) opened nothing. The Act As bar
      // above it is header too (Switch Person's panel, 12/02/2026).
      if (e.target.closest?.('.top-header, .nx-actas-bar')) return;
      if (sidebarRef.current && !sidebarRef.current.contains(e.target)) {
        setSidebarCollapsed(true);
      }
    };
    // Defer attaching by a tick: React 18 flushes this effect synchronously on
    // discrete events, so the very click that EXPANDED the sidebar would still
    // bubble to document and immediately collapse it again.
    const arm = setTimeout(() => document.addEventListener('click', handleClickOutside), 0);
    return () => { clearTimeout(arm); document.removeEventListener('click', handleClickOutside); };
  }, [sidebarCollapsed, sidebarPinned]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("gg-theme", theme);
  }, [theme]);

  // Saved company accent (backend routers/branding.py; no admin UI to change
  // it any more as of Sep 9). Applied once on load; LoginPage applies it
  // independently for the pre-login screen.
  useEffect(() => { applyBrandAccent(); }, []);

  useEffect(() => {
    localStorage.setItem("gg-sidebar-collapsed", sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    localStorage.setItem("gg-sidebar-pinned", sidebarPinned);
    // Pinning is "keep it open every time" - turning it on should actually
    // open the sidebar, not just stop it from auto-closing later.
    if (sidebarPinned) setSidebarCollapsed(false);
  }, [sidebarPinned]);

  function navigate(view, sub = null, after = null) {
    // A popup, or a Settings form, with unsaved work is open: ask before
    // leaving (Neil, Sep 22 - see lib/dialogGuard.js). The move goes ahead
    // only on Discard. `after` runs only when it does (the page trail's
    // module part resets a deep page with it).
    if (hasUnsavedWork()) {
      askToLeave().then(ok => { if (ok) { applyNavigate(view, sub); after?.(); } });
      return;
    }
    applyNavigate(view, sub);
    after?.();
  }
  function applyNavigate(view, sub = null) {
    // Old view ids that no longer route on their own (folded into a tab of
    // another view) - remapped here, not just in parsePath, so EVERY caller
    // (nexus:navigate events, widget/notification click-throughs, header
    // search results, the Sidebar) lands correctly without each one having
    // to know the view was merged elsewhere.
    if (view === 'manager-dashboard') { view = 'dashboard'; sub = sub ?? null; }
    // 'external-links' folded into Dashboard as a tab (Sep 3) - same
    // reasoning. The tab key is 'links' (Sep 22); the old key still maps.
    if (view === 'external-links' || view === 'links') { view = 'dashboard'; sub = 'links'; }
    // Approvals -> Dashboard > Approvals (Oct 30 2026); bells and old links keep working.
    if (view === 'approvals') { view = 'dashboard'; sub = sub ? `approvals:${sub}` : 'approvals'; }
    // Team > Requests -> Dashboard > Approvals, Shifts (Neil, 11/04/2026; see parsePath).
    if (view === 'shifts' && sub === 'requests') { view = 'dashboard'; sub = 'approvals:shifts'; }
    // Punch fixes -> Dashboard > Approvals, Time Sheets (Neil, 12/30/2026; see parsePath).
    if (view === 'hr' && sub === 'hr-time-requests') { view = 'dashboard'; sub = 'approvals:timesheets'; }
    if (view === 'dashboard' && sub === 'external-links') sub = 'links';
    // Retired Nexus Access Manager -> Settings > Access (see parsePath). A link
    // that names its own place in Settings keeps it (12/05/2026: the server's
    // "Open Settings" bells and company links send view 'admin' with a subject,
    // and every one of them landed on People & Access).
    if (view === 'admin') { view = 'admin-console'; sub = sub || 'access'; }
    // A module tab's obvious address ({ view: 'notes' } -> Dashboard > Notes, see parsePath).
    const tab = tabAddress(view, sub);
    if (tab) ({ view, sub } = tab);
    // Contact Directory -> Team > Contact, My Shifts -> Workday (see parsePath).
    if (view === 'directory') { view = 'shifts'; sub = 'contact'; }
    // Workforce Analytics -> Team > Workforce Analytics (see parsePath).
    const workforce = workforceRedirect(view, sub);
    if (workforce) ({ view, sub } = workforce);
    // Purchase Requisition -> Workday > Purchase Requests (see parsePath).
    const moved = purchaseRedirect(view, sub);
    if (moved) ({ view, sub } = moved);
    // Old Files (Egnyte) module -> Files > Browse Files (see parsePath).
    const egnyte = egnyteRedirect(view, sub);
    if (egnyte) ({ view, sub } = egnyte);
    // Item Management's old subs (bells, emails, tiles) -> the new tabs (see parsePath).
    const items = itemsRedirect(view, sub);
    if (items) ({ view, sub } = items);
    if (view === 'shifts' && /^mine(:|$)/.test(sub || '')) {
      const confirm = ((sub || '').match(/^mine:confirm:(.+)$/) || [])[1] || '';
      view = 'myhr'; sub = confirm ? `shifts:confirm:${confirm}` : 'shifts';
    }
    // A Build Mode bell ({ view: 'dev-notes', sub: 'pin:<id>' }) is not a
    // screen: devnotes/BuildMode.jsx hears the same event and opens the pin
    // on its own route. Nothing to change here.
    if (view === 'dev-notes') return;
    // A new sign-in bell ({ view: 'profile', sub: 'security' }, 11/02/2026) is
    // not a screen either: TopHeader hears the same event and opens Profile on it.
    if (view === 'profile') return;
    setActiveView(view);
    setActiveSub(sub ?? getDefaultSub(view));
    setSidebarOpen(false);
  }

  // A bounce off a screen this person cannot open (ProtectedView): the next
  // address write replaces that screen's entry instead of pushing over it.
  const bounceFrom = useRef(null);
  function bounce(view, sub = null) {
    bounceFrom.current = { view: activeView, sub: activeSub };
    navigate(view, sub);
  }

  useEffect(() => {
    const handler = e => navigate(e.detail.view, e.detail.sub ?? null);
    window.addEventListener('nexus:navigate', handler);
    return () => window.removeEventListener('nexus:navigate', handler);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // "Back" now means literally one step back in real browser history - the
  // same single mechanism the browser's own Back button and popstate use, so
  // the two can never disagree about where "back" actually goes.
  function goBack() {
    window.history.back();
  }

  // Browser back/forward → state (flag stops the mirror-effect below from
  // pushing a duplicate history entry for the same move). Each entry's state
  // carries what a NEXT "back" from here should show ({ depth, fromLabel }),
  // stamped when the entry was created (see the push effect) - so canGoBack/
  // prevLabel read straight off the CURRENT entry and are correct however the
  // user got here (this app's arrow, the browser's own back/forward, a swipe
  // gesture, alt+Left).
  const fromPopstate = useRef(false);
  // With unsaved work (a dirty popup or Settings form) Back asks first, like
  // navigate(); Keep Editing puts the entry back (lib/dialogGuard.js).
  useEffect(() => {
    rememberEntry();
    // A screen's own guard (PDF Tools, usePopGuard) answers first; the
    // general one (unsaved Settings forms, dirty popups) handles the rest.
    const onPop = (e) => {
      if (runPopGuard(e)) { rememberEntry(); return; }
      guardPopstate(e, () => {
        const { view, sub } = parsePath();
        const nextSub = sub ?? getDefaultSub(view);
        // Only a pop that changes the screen: one that lands on the screen
        // already showing (a #hash on the same address) changes no state, so
        // the address effect never ran to clear the flag and the NEXT in-app
        // move was not written to the address bar or history.
        fromPopstate.current = view !== prevLocRef.current.view || nextSub !== prevLocRef.current.sub;
        setActiveView(view);
        setActiveSub(nextSub);
        setCanGoBack((e.state?.depth || 0) > 0);
        setPrevLabel(e.state?.fromLabel || null);
        setPrevView(e.state?.fromView || null);
      });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // State → address bar. The first write keeps the opened address's query
  // (an email's /support?ticket=<id> - see addressFor in lib/routes.js).
  const firstAddress = useRef(true);
  useEffect(() => {
    const first = firstAddress.current;
    firstAddress.current = false;
    if (fromPopstate.current) { fromPopstate.current = false; prevLocRef.current = { view: activeView, sub: activeSub }; return; }
    const seg = VIEW_TO_PATH[activeView] || activeView;
    // The Links tab gets the short /links address (Sep 22) - see parsePath.
    // Passwords, a Dashboard tab since 11/18/2026, keeps the address its own
    // view writes (/passwords, /passwords/cred-<id>), so a link reads the same
    // for an employee on the tab and a guest on the standalone screen.
    const vaultSub = activeView === 'dashboard' ? vaultSubOf(activeSub) : null;
    const path = activeView === 'dashboard' && !activeSub
      ? '/'
      : activeView === 'dashboard' && activeSub === 'links'
        ? '/links'
        : vaultSub !== null
          ? `/${VIEW_TO_PATH.credvault}${vaultSub ? `/${vaultSub}` : ''}`
          : `/${seg}${activeSub ? `/${activeSub}` : ''}`;
    const bounced = !!bounceFrom.current && bounceFrom.current.view === prevLocRef.current.view && bounceFrom.current.sub === prevLocRef.current.sub;
    if (bounced) bounceFrom.current = null;
    if (window.location.pathname !== path && (first || bounced)) {
      // The FIRST write only rewrites the address the app was opened at (an
      // old alias, a default tab added) - REPLACE it: a pushed copy left the
      // old address one Back away, and opening it again rewrote it again, so
      // Back never left (Items redesign review, 11/02/2026). A guest's bounce
      // off a screen they cannot open replaces it for the same reason.
      window.history.replaceState(window.history.state, '', addressFor(path, { first, search: window.location.search, hash: window.location.hash }));
      rememberEntry();
    } else if (window.location.pathname !== path) {
      const depth = (window.history.state?.depth || 0) + 1;
      const fromLabel = (prevLocRef.current.view === activeView && pageNameRef.current) || viewLabel(prevLocRef.current.view);
      window.history.pushState({ depth, fromLabel, fromView: prevLocRef.current.view }, '', addressFor(path, { first, search: window.location.search, hash: window.location.hash }));
      rememberEntry();
      setCanGoBack(true);
      setPrevLabel(fromLabel);
      setPrevView(prevLocRef.current.view);
    }
    prevLocRef.current = { view: activeView, sub: activeSub };
  }, [activeView, activeSub]);


  // A crashed shell widget gets another try on the next navigation (WidgetBoundary).
  const widgetKey = `${activeView}/${activeSub}`;

  return (
    <>
      <AuthStuckOverlay />
      <AuthedGate>
        <PolicyGate>
        <NotificationProvider>
        <RoleProvider>
        <RoleGate>
        <RequisitionProvider>
        <InventoryProvider>
        <WidgetBoundary name="toasts" resetKey={widgetKey}><NotificationToasts onNavigate={navigate} /></WidgetBoundary>
        <WidgetBoundary name="step-up" resetKey={widgetKey}><StepUpOverlay /></WidgetBoundary>
        <WidgetBoundary name="timeclock-widget" resetKey={widgetKey}><TimeclockWidget /></WidgetBoundary>
        <WidgetBoundary name="global-search" resetKey={widgetKey}><GlobalSearch /></WidgetBoundary>
        <AssistantWidget />
        <WidgetBoundary name="whats-new-hint" resetKey={widgetKey}><WhatsNewHint view={activeView} /></WidgetBoundary>
        <WidgetBoundary name="pull-to-refresh" resetKey={widgetKey}><PullToRefresh /></WidgetBoundary>
        <WidgetBoundary name="task-prefetch" resetKey={widgetKey}><TaskPrefetch /></WidgetBoundary>
        <WidgetBoundary name="build-mode" resetKey={widgetKey}><BuildMode view={activeView} sub={activeSub} /></WidgetBoundary>
        <WidgetBoundary name="installed-app" resetKey={widgetKey}><InstalledApp /></WidgetBoundary>
        {activeView === 'sso' && activeSub === 'accounting' && (
          <Suspense fallback={<ViewLoading />}>
            <AccountingHandoff next={new URLSearchParams(window.location.search).get('next') || undefined} />
          </Suspense>
        )}
        {serverDown && (
          <div style={{
            position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9999,
            background: '#b91c1c', color: '#fff',
            padding: '7px 16px', fontSize: '13px', fontWeight: 500,
            display: 'flex', alignItems: 'center', gap: 8,
            boxShadow: '0 2px 8px rgba(0,0,0,.25)',
          }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#fca5a5', display: 'inline-block', animation: 'pulse 1.4s ease-in-out infinite' }} />
            <span>Service is reconnecting - data may be delayed. Retrying automatically…</span>
            {/* Nexus Status's copy outside Nexus (Neil, 12/10/2026): what IT already knows. */}
            <OutsideStatus active={serverDown} />
          </div>
        )}
        {/* Keyboard users skip the left menu and the header (navigation review, 11/12/2026). */}
        <a href="#nx-main" className="nx-skip-link"
          onClick={(e) => { e.preventDefault(); document.getElementById('nx-main')?.focus(); }}>Skip to Content</a>
        <div className="app-container" style={serverDown ? { paddingTop: 34 } : undefined}>
          <WidgetBoundary name="sidebar" resetKey={widgetKey}
            fallback={<NavFallback as="aside" className={`sidebar${sidebarCollapsed ? " collapsed" : ""}`} />}>
          <Sidebar
            ref={sidebarRef}
            activeView={activeView}
            activeSub={activeSub}
            onNavigate={navigate}
            isOpen={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
            collapsed={sidebarCollapsed}
            onToggleCollapse={() => setSidebarCollapsed(c => !c)}
            pinned={sidebarPinned}
            onTogglePin={() => setSidebarPinned(p => !p)}
          />
          </WidgetBoundary>
          {/* App-style mobile chrome - phones only (CSS-gated ≤900px):
              bottom tab bar + adidas-style full-screen menu */}
          <WidgetBoundary name="mobile-nav" resetKey={widgetKey} fallback={<NavFallback as="nav" className="mobile-nav" />}>
          <MobileNav activeView={activeView} activeSub={activeSub} onNavigate={navigate} />
          </WidgetBoundary>
          <WidgetBoundary name="mobile-menu" resetKey={widgetKey}
            fallback={mobileMenuOpen ? <NavFallback className="mobile-menu" /> : null}>
          <MobileMenu open={mobileMenuOpen} onClose={() => setMobileMenuOpen(false)}
            onNavigate={navigate} activeView={activeView}
            theme={theme} onThemeToggle={() => setTheme(t => t === "dark" ? "light" : "dark")} />
          </WidgetBoundary>
          {/* HeaderTabsProvider: modules publish their tab strip into the header
              center via <ModuleTabs> (Work OS shell - Stella-style layout) */}
          <HeaderTabsProvider>
          {/* The page trail (Neil, 11/04/2026): the module, then the pages above
              a record, on a line above the page title - components/PageTrail.jsx. */}
          <PageTrailProvider view={activeView} label={viewLabel(activeView)} onNavigate={navigate}>
          <main id="nx-main" tabIndex={-1} className={`main-content${sidebarCollapsed ? " main-collapsed" : ""}`}>
            {/* The announcement bar - across the top of the page, above the
                header: the weekly "New in Nexus" news, or "a new version is
                ready, Reload" (components/FeatureBanner.jsx). */}
            <WidgetBoundary name="offline-bar" resetKey={widgetKey}><OfflineBar /></WidgetBoundary>
            {/* Act As (Neil, 12/02/2026): the orange bar across the very top of
                the window while acting as someone - above the news bar, on
                every screen, PDF Tools included (components/ActAsBar.jsx). */}
            {/* The dev bar (Neil, 12/18/2026): across the very top on the dev
                site only, above Act As; and the page that covers the app for
                someone without Dev Access (components/DevBar.jsx, DevRefused.jsx). */}
            <WidgetBoundary name="dev-bar" resetKey={widgetKey}><DevBar /></WidgetBoundary>
            <WidgetBoundary name="dev-refused" resetKey={widgetKey}><DevRefused /></WidgetBoundary>
            <WidgetBoundary name="act-as-bar" resetKey={widgetKey}><ActAsBar /></WidgetBoundary>
            <WidgetBoundary name="feature-banner" resetKey={widgetKey}><FeatureBanner activeView={activeView} onNavigate={navigate} /></WidgetBoundary>
            {/* PDF Editor is a full-bleed workspace with its own toolbar — hide
                the Nexus top header so it gets the whole viewport height. */}
            {!pdfHasDoc && (
            <WidgetBoundary name="top-header" resetKey={widgetKey}
              fallback={<NavFallback as="header" className="top-header" label="The header hit a snag." />}>
            <TopHeader
              title={viewLabel(activeView)}
              activeView={activeView}
              theme={theme}
              onThemeToggle={() => setTheme(t => t === "dark" ? "light" : "dark")}
              sidebarPinned={sidebarPinned}
              onSidebarPinnedChange={setSidebarPinned}
              onMobileToggle={() => setMobileMenuOpen(true)}
              canGoBack={canGoBack}
              onBack={goBack}
              onNavigate={navigate}
              prevLabel={prevLabel}
              pageNameRef={pageNameRef}
              prevView={prevView}
            />
            </WidgetBoundary>
            )}
            {/* Priority notices (Neil, 09/29): the yellow bar that stays until acted on. */}
            {!pdfHasDoc && <WidgetBoundary name="priority-bar" resetKey={widgetKey}><PriorityBar onNavigate={navigate} /></WidgetBoundary>}
            {/* A clock-in with no location (Neil, Oct 21 2026): the red Turn On / Skip bar. */}
            {!pdfHasDoc && <WidgetBoundary name="location-bar" resetKey={widgetKey}><LocationNoticeBar /></WidgetBoundary>}
            {/* Nexus Status (Neil, 12/10/2026): one quiet line on a module a live post names. */}
            {!pdfHasDoc && <WidgetBoundary name="status-line" resetKey={widgetKey}><StatusLine view={activeView} onOpen={() => navigate('whats-new', 'status')} /></WidgetBoundary>}
            {/* A kudos not seen yet (Neil, 11/08/2026): the small card, once. */}
            <WidgetBoundary name="kudos-moment" resetKey={widgetKey}><KudosMoment /></WidgetBoundary>
            {/* viewport-desk: the Work OS canvas (soft gray --wk-bg) for the
                dashboard surfaces - see the Work OS section in style.css */}
            {/* pdf-editor is flush for the same reason tasks is: it owns its
                whole canvas. It used to cancel .viewport's padding with negative
                margins, which only matched ONE of the five breakpoint paddings
                and so sat off-center at most widths. */}
            <div key={`${activeView}/${viewEpoch}`} className={(activeView === 'tasks' || activeView === 'tickets' || activeView === 'pdf-editor' || pdfHasDoc || activeView === 'whats-new' || handbookOpen) ? 'viewport viewport-flush'
              : activeView === 'dashboard' ? 'viewport viewport-desk'
              : activeView === 'documents' ? 'viewport viewport-tight'
              : activeView === 'accounting' ? 'viewport viewport-acct'
              : 'viewport'}>
              {/* A screen with no title row of its own gets the trail here; the
                  dashboard's home is the start of every trail, so it has none. */}
              <ShellTrail hidden={pdfHasDoc || (activeView === 'dashboard' && (!activeSub || activeSub === 'dashboard'))}
                flush={activeView === 'pdf-editor' || activeView === 'whats-new' || handbookOpen} />
              {/* A module's buttons (<ModuleActions>): the right end of the page's first
                  row - never the top header, which carries the module bar (11/06/2026). */}
              {!pdfHasDoc && <WidgetBoundary name="module-actions" resetKey={widgetKey}><ModuleActionsSlot /></WidgetBoundary>}
              <ViewErrorBoundary resetKey={`${activeView}/${activeSub}/${viewEpoch}`}>
              <Suspense fallback={<ViewLoading />}>
                <ProtectedView
                  key={viewEpoch}
                  activeView={activeView}
                  activeSub={activeSub}
                  onSubChange={s => setActiveSub(s)}
                  onNavigate={navigate}
                  onBounce={bounce}
                />
              </Suspense>
              </ViewErrorBoundary>
            </div>
          </main>
          </PageTrailProvider>
          </HeaderTabsProvider>
        </div>
        </InventoryProvider>
        </RequisitionProvider>
        </RoleGate>
        </RoleProvider>
        </NotificationProvider>
        </PolicyGate>
      </AuthedGate>
      <UnauthedGate>
        <LoginPage />
      </UnauthedGate>
      {/* Fills the gap both MSAL templates leave blank while an interaction is in
          progress - the exact window a user would otherwise see a white screen.
          Skipped under the dev/E2E bypass, which has no real MSAL interaction. */}
      {!_SKIP_MSAL_GATE && <AuthBusyFallback />}
    </>
  );
}
