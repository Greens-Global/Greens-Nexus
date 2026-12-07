import { useEffect, useMemo, useState } from 'react';
import GoogleAdsPage from './googleAds/GoogleAdsPage';
import ReputationPage from './reputation/ReputationPage';
import BusinessProfilePage from './reputation/BusinessProfilePage';
import InsightsPage from './insights/InsightsPage';
import SeoPage from './seo/SeoPage';
import LeadsPage from './leads/LeadsPage';
import ReviewBonusPage from './bonus/ReviewBonusPage';
import { ALL_PROPERTIES } from './shared/facilities';
import { useProperties } from './shared/useProperties';
import { lastNDays, thisMonth, todayISO } from './shared/utils';
import { MarketingLive } from './shared/liveContext';
import { MarketingScope, useMyLocationGroups } from './shared/locationScope';
import { SHOW_SAMPLES, tabAvailable } from './shared/samples';
import { computeAlerts } from './shared/alerts';
import { monthlyBudgetByPropertyDefault } from './googleAds/data';
import { leadGoalByPropertyDefault } from './insights/data';
import { generateInsights, realInsights } from './insights/insightEngine';
import { buildAccountWideInsightInput } from './insights/buildAccountWideInsightInput';
import { useGbpSummary, useGbpPermissions } from './gbp/useGbp';
import { useAdsSummary } from './googleAds/useAds';
import { useLeadSummary } from './shared/useLeadSummary';
import { api } from '../api';

// Ported 1:1 from the standalone "Marketing Module Nexus" export (src/pages/
// marketing/Marketing.tsx). The export drove tab/date-range/property state
// through the URL (react-router useSearchParams); inside Nexus this module is
// one view among many, so that state lives in React state here instead. Budget
// and goal targets are lifted to this shell (not owned by the pages) so the
// alerts bell - shown on every tab - reflects edits immediately.
// The sidebar / address-bar sub ids (MobileMenu, App.jsx DEFAULT_SUBS) -> tab.
const TAB_TO_SUB = {
  'google-ads': 'marketing-ads', reputation: 'marketing-reputation', insights: 'marketing-insights',
  seo: 'marketing-seo', listings: 'marketing-listings', leads: 'marketing-leads',
  'review-bonus': 'marketing-review-bonus',
};
const SUB_TO_TAB = Object.fromEntries(Object.entries(TAB_TO_SUB).map(([tab, sub]) => [sub, tab]));

export function tabForSub(sub, showSamples = SHOW_SAMPLES) {
  const tab = SUB_TO_TAB[sub] || 'google-ads';
  return tabAvailable(tab, showSamples) ? tab : 'google-ads';
}

// The tab IS the address (/marketing/marketing-leads): Back, a shared link, a
// refresh and a bell all land on the right one.
export default function Marketing({ activeSub, onSubChange } = {}) {
  const tab = tabForSub(activeSub);   // google-ads | reputation | insights | seo | listings | leads
  const [liveRange, setLiveRange] = useState(() => lastNDays(30, todayISO()));   // real Google Ads figures
  const [range, setRange] = useState(thisMonth());
  const [property, setProperty] = useState(ALL_PROPERTIES);
  // The picked location group (Neil, 12/04/2026) - '' = none. A group and a
  // property are one choice; PropertyFilter clears the other.
  const [group, setGroup] = useState('');
  const groups = useMyLocationGroups();

  const [action, setAction] = useState(null);
  const [savedBudgets, setSavedBudgets] = useState(null);   // null = nobody has set one
  const [leadGoalByProperty] = useState(leadGoalByPropertyDefault);
  const [dismissedAlertIds, setDismissedAlertIds] = useState(() => new Set());
  // Real Google review figures once Google Business Profile is connected
  // (null until then, or without the Marketing grant) - the alerts bell and
  // the Marketing Analyst use them instead of the sample reviews.
  const gbpSummary = useGbpSummary();
  // Real Google Ads spend once Google Ads is connected (null until then).
  const adsSummary = useAdsSummary();
  // Cubby's lead figures (null until Cubby has synced).
  const leadSummary = useLeadSummary();
  const { canReply: canSaveBudgets } = useGbpPermissions();

  // Budgets saved on the server. Until someone saves one, real figures have
  // no budget; only the sample page falls back to the sample budgets.
  useEffect(() => {
    let live = true;
    api.getAdBudgets()
      .then((saved) => {
        if (live && saved && Object.keys(saved).length) {
          setSavedBudgets(saved);
        }
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const sampleBudgets = SHOW_SAMPLES && !adsSummary ? monthlyBudgetByPropertyDefault : null;
  const monthlyBudgetByProperty = useMemo(() => savedBudgets || sampleBudgets || {}, [savedBudgets, sampleBudgets]);
  const totalMonthlyBudget = useMemo(() => Object.values(monthlyBudgetByProperty).reduce((a, b) => a + b, 0), [monthlyBudgetByProperty]);
  const totalLeadGoal = useMemo(() => Object.values(leadGoalByProperty).reduce((a, b) => a + b, 0), [leadGoalByProperty]);

  const allAlerts = useMemo(
    () => computeAlerts({ monthlyBudget: totalMonthlyBudget, leadGoal: totalLeadGoal, gbp: gbpSummary, ads: adsSummary, leads: leadSummary, samples: SHOW_SAMPLES }),
    [totalMonthlyBudget, totalLeadGoal, gbpSummary, adsSummary, leadSummary],
  );
  const alerts = useMemo(() => allAlerts.filter(a => !dismissedAlertIds.has(a.id)), [allAlerts, dismissedAlertIds]);
  const insights = useMemo(
    () => {
      const all = generateInsights(buildAccountWideInsightInput({ monthlyBudgetByProperty, leadGoalByProperty, gbp: gbpSummary, ads: adsSummary, leads: leadSummary }));
      // Once anything real is connected (and always on production) the
      // Analyst speaks only about the real figures.
      return SHOW_SAMPLES && !gbpSummary && !adsSummary && !leadSummary ? all : realInsights(all, { gbp: gbpSummary, ads: adsSummary, leads: leadSummary });
    },
    [monthlyBudgetByProperty, leadGoalByProperty, gbpSummary, adsSummary, leadSummary],
  );

  const changeMonthlyBudget = (facility, value) => setSavedBudgets(prev => ({ ...(prev || sampleBudgets), [facility]: value }));
  // Set Budget: saved for everyone with the Marketing editor grant, kept on
  // this screen only for the rest (as before).
  const saveBudgets = canSaveBudgets
    ? async (budgets) => {
        const saved = await api.setAdBudgets(budgets);
        setSavedBudgets(prev => ({ ...prev, ...saved }));
      }
    : undefined;
  const clearAlert = (id) => setDismissedAlertIds(prev => new Set(prev).add(id));

  const sharedProps = {
    range,
    onRangeChange: (r) => setRange(r),
    property,
    onPropertyChange: (p) => setProperty(p),
    onNavigate: (t, a) => { onSubChange?.(TAB_TO_SUB[t] || TAB_TO_SUB['google-ads']); setAction(a ?? null); },
    alerts,
    insights,
    onClearAlert: clearAlert,
    action,
    onClearAction: () => setAction(null),
  };

  const properties = useProperties();
  // What every page's common filter bar reads (shared/MarketingFilters).
  const scope = useMemo(() => ({
    shared: true,
    group, groups, onGroupChange: setGroup,
    property, properties, onPropertyChange: setProperty,
    liveRange, onLiveRangeChange: setLiveRange,
  }), [group, groups, property, properties, liveRange]);
  const isLive = useMemo(() => ({ gbp: !!gbpSummary, properties }), [gbpSummary, properties]);

  let page;
  if (tab === 'reputation') page = <ReputationPage {...sharedProps} />;
  else if (tab === 'review-bonus') page = <ReviewBonusPage onNavigate={sharedProps.onNavigate} alerts={alerts} insights={insights} onClearAlert={clearAlert} />;
  else if (tab === 'listings') page = <BusinessProfilePage {...sharedProps} />;
  else if (tab === 'insights') page = (
    <InsightsPage
      {...sharedProps}
      liveRange={liveRange}
      onLiveRangeChange={setLiveRange}
    />
  );
  else if (tab === 'seo') page = <SeoPage onNavigate={sharedProps.onNavigate} alerts={alerts} insights={insights} onClearAlert={clearAlert} />;
  else if (tab === 'leads') page = <LeadsPage onNavigate={sharedProps.onNavigate} alerts={alerts} insights={insights} onClearAlert={clearAlert} />;
  else page = (
    <GoogleAdsPage
      {...sharedProps}
      monthlyBudgetByProperty={monthlyBudgetByProperty}
      savedBudgets={savedBudgets}
      liveRange={liveRange}
      onLiveRangeChange={setLiveRange}
      onChangeMonthlyBudget={changeMonthlyBudget}
      onSaveBudgets={saveBudgets}
    />
  );

  // The standalone app leaned on Tailwind's global reset (Preflight) to strip
  // native <button> chrome; Nexus has no such reset, so every unstyled sort /
  // "view all" button was rendering as a grey UA pill. This scoped stylesheet
  // restores that reset for the module AND layers in the motion the design was
  // always meant to have: pressable buttons, card hover-lift, a soft focus ring
  // and a per-tab fade-in. Non-!important so components that set their own inline
  // background/border (styled buttons, status pills) still win.
  return (
    <>
      <style>{MKTG_STYLES}</style>
      <div className="mktg-root" key={tab}>
        <MarketingScope.Provider value={scope}>
          <MarketingLive.Provider value={isLive}>{page}</MarketingLive.Provider>
        </MarketingScope.Provider>
      </div>
    </>
  );
}

const MKTG_STYLES = `
.mktg-root { animation: mktgFadeIn .28s ease both; }
@keyframes mktgFadeIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }

/* The shared Nexus buttons keep their own look (phone review, 11/13/2026:
   the reset was turning the green Manage button into plain text). */
.mktg-root button:not(.primary-btn):not(.secondary-btn) {
  background: transparent;
  border: 0;
  margin: 0;
  padding: 0;
  font: inherit;
  color: inherit;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background-color .15s ease, color .15s ease, opacity .15s ease, box-shadow .15s ease, border-color .15s ease, transform .08s ease;
}
.mktg-root button:disabled { cursor: default; }
.mktg-root button:active:not(:disabled) { transform: translateY(1px) scale(0.985); }

.mktg-root input, .mktg-root select, .mktg-root textarea {
  transition: border-color .15s ease, box-shadow .15s ease;
}
.mktg-root input:focus, .mktg-root select:focus, .mktg-root textarea:focus {
  border-color: #10b981 !important;
  box-shadow: 0 0 0 3px rgba(16,185,129,0.14);
  outline: none;
}

.mktg-root .mktg-card { transition: transform .18s ease, box-shadow .18s ease, border-color .18s ease; will-change: transform; }
.mktg-root .mktg-card:hover {
  transform: translateY(-3px);
  box-shadow: 0 12px 20px -8px rgba(0,0,0,0.16), 0 4px 8px -4px rgba(0,0,0,0.08) !important;
  border-color: #d1d5db !important;
}

/* Responsive layout (QA, Sep 23). The export's desktop Tailwind spans were
   fixed inline grids with no breakpoints, so phones got seven 40px KPI cards
   and three skinny chart columns. Spans live here so they can collapse. */
.mktg-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 20px; }
.mktg-grid12 { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 16px; align-items: stretch; }
.mktg-grid12 > * { min-width: 0; }
.mktg-span-3 { grid-column: span 3; }
.mktg-span-4 { grid-column: span 4; }
.mktg-span-5 { grid-column: span 5; }
.mktg-span-6 { grid-column: span 6; }
@media (max-width: 1100px) {
  .mktg-grid12 > * { grid-column: 1 / -1; }
}

/* Tab bar: the tabs swipe (.scroll-tabs) instead of pushing Marketing Analyst /
   Manage / Alerts off-screen; on phones the actions take their own row. */
.mktg-tabbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
.mktg-tabbar-tabs { flex: 1 1 0; min-width: 0; }
.mktg-tabbar-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; margin-left: auto; }
@media (max-width: 640px) {
  .mktg-tabbar-tabs { flex-basis: 100%; }
}

.mktg-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }

/* Phones (Oct 29). The sample pages hold their desktop layout in inline
   styles; these classes only act at phone width, so desktop is untouched.
   mktg-actions: toolbar rows wrap instead of running off the edge.
   mktg-stack: a 12-column grid's cells each take the full row.
   mktg-cols-2 / mktg-cols-1: fixed 4-7 column grids drop to 2 / 1 columns.
   mktg-swipe: the lead board keeps its five columns and swipes sideways.
   mktg-stat-head: a KPI card's value and its delta share a row only if they fit. */
@media (max-width: 640px) {
  .mktg-actions { flex-wrap: wrap !important; flex-shrink: 1 !important; min-width: 0; max-width: 100%; }
  .mktg-stack > * { grid-column: 1 / -1 !important; }
  .mktg-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
  .mktg-cols-1 { grid-template-columns: minmax(0, 1fr) !important; }
  .mktg-swipe { grid-template-columns: repeat(5, 82%) !important; overflow-x: auto; scroll-snap-type: x mandatory; scrollbar-width: none; padding-bottom: 4px; }
  .mktg-swipe::-webkit-scrollbar { display: none; }
  .mktg-swipe > * { scroll-snap-align: start; min-width: 0; }
  .mktg-stat-head { flex-wrap: wrap; gap: 4px 8px; }
}

@media (prefers-reduced-motion: reduce) {
  .mktg-root, .mktg-root *, .mktg-root .mktg-card { animation: none !important; transition: none !important; }
}
`;
