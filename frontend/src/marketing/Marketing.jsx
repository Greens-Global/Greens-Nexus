import { useEffect, useMemo, useState } from 'react';
import GoogleAdsPage from './googleAds/GoogleAdsPage';
import ReputationPage from './reputation/ReputationPage';
import BusinessProfilePage from './reputation/BusinessProfilePage';
import InsightsPage from './insights/InsightsPage';
import ReviewBonusPage from './bonus/ReviewBonusPage';
import LeadsPage from './leads/LeadsPage';
import { ALL_PROPERTIES } from './shared/facilities';
import { useProperties } from './shared/useProperties';
import { lastNDays, thisMonth, todayISO } from './shared/utils';
import { MarketingLive } from './shared/liveContext';
import { SHOW_SAMPLES } from './shared/samples';
import { monthlyBudgetByPropertyDefault } from './googleAds/data';
import { useGbpSummary, useGbpPermissions } from './gbp/useGbp';
import { useAdsSummary } from './googleAds/useAds';
import { useLeadSummary } from './shared/useLeadSummary';
import { api } from '../api';
import { PlaceIndexProvider } from '../lib/placeIndex';
import { MarketingScope, useMyLocationGroups } from './shared/locationScope';
import { MarketingSync, useMarketingAutoSync } from './shared/marketingSync';

// Ported from the standalone "Marketing Module Nexus" export; inside Nexus
// this module is one view among many, so tab/date-range/property state lives
// in React state here. Budgets are lifted to this shell (not owned by the
// pages) so a saved budget reaches Ad Performance and Insights' Findings at once.
// The sidebar / address-bar sub ids (MobileMenu, App.jsx DEFAULT_SUBS) -> tab.
// SEO Research is gone (Neil, 12/02/2026): its old address (marketing-seo)
// lands on the default tab like any unknown sub. Leads is Cubby's real leads,
// read-only (Sagar, 12/03/2026).
const TAB_TO_SUB = {
  'google-ads': 'marketing-ads', reputation: 'marketing-reputation', insights: 'marketing-insights',
  listings: 'marketing-listings', leads: 'marketing-leads', 'review-bonus': 'marketing-review-bonus',
};
const SUB_TO_TAB = Object.fromEntries(Object.entries(TAB_TO_SUB).map(([tab, sub]) => [sub, tab]));

export function tabForSub(sub) {
  return SUB_TO_TAB[sub] || 'google-ads';
}

// The tab IS the address (/marketing/marketing-insights): Back, a shared link,
// a refresh and a link from a main-bell notice all land on the right one.
export default function Marketing({ activeSub, onSubChange } = {}) {
  const tab = tabForSub(activeSub);   // google-ads | reputation | insights | listings | leads | review-bonus
  const [liveRange, setLiveRange] = useState(() => lastNDays(30, todayISO()));   // real figures
  const [range, setRange] = useState(thisMonth());
  const [property, setProperty] = useState(ALL_PROPERTIES);
  // A location group picked in the Location filter (Neil, 12/04/2026); '' = none.
  const [group, setGroup] = useState('');
  const groups = useMyLocationGroups();
  const [action, setAction] = useState(null);
  const [savedBudgets, setSavedBudgets] = useState(null);   // null = nobody has set one
  // Real Google review figures and Google Ads spend once connected (null
  // until then, or without the Marketing grant) - for Findings and for which
  // pages are live.
  const gbpSummary = useGbpSummary();
  const adsSummary = useAdsSummary();
  // Cubby's lead figures for Findings (Sagar's summary, this month so far).
  const leads = useLeadSummary();
  const { canReply: canSaveBudgets } = useGbpPermissions();
  // Auto sync (12/09/2026): the figures re-read while the module is open, an
  // overdue Google sync runs on open, and the header's sync icon syncs now.
  // Syncing Google is the Marketing editor grant's, like Sync Now.
  const sync = useMarketingAutoSync(canSaveBudgets);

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
  // Findings pace real spend against the SAVED budgets only, never the samples.
  const savedBudgetTotal = useMemo(() => Object.values(savedBudgets || {}).reduce((a, b) => a + (Number(b) || 0), 0), [savedBudgets]);
  const findingSources = useMemo(
    () => ({ gbp: gbpSummary, ads: adsSummary, monthlyBudget: savedBudgetTotal, leadSummary: leads.summary, leadsLoading: leads.loading, leadsFailed: leads.failed, retryLeads: leads.retry }),
    [gbpSummary, adsSummary, savedBudgetTotal, leads.summary, leads.loading, leads.failed, leads.retry],
  );

  // Set Budget: only the Marketing editor grant saves (the server's rule);
  // everyone else sees the budgets read-only.
  const saveBudgets = canSaveBudgets
    ? async (budgets) => {
        const saved = await api.setAdBudgets(budgets);
        setSavedBudgets(prev => ({ ...prev, ...saved }));
      }
    : undefined;

  const sharedProps = {
    range,
    onRangeChange: (r) => setRange(r),
    property,
    onPropertyChange: (p) => setProperty(p),
    onNavigate: (t, a) => { onSubChange?.(TAB_TO_SUB[t] || TAB_TO_SUB['google-ads']); setAction(a ?? null); },
    action,
    onClearAction: () => setAction(null),
  };

  const properties = useProperties();
  const isLive = useMemo(() => ({ gbp: !!gbpSummary, ads: !!adsSummary, properties }), [gbpSummary, adsSummary, properties]);
  // The common filter bar's choices, read by every page and hook
  // (shared/locationScope.js): the group rides every live request.
  const scope = useMemo(() => ({
    shared: true, group, groups, onGroupChange: setGroup,
    property, properties, onPropertyChange: setProperty,
    liveRange, onLiveRangeChange: setLiveRange,
  }), [group, groups, property, properties, liveRange]);

  let page;
  if (tab === 'reputation') page = <ReputationPage {...sharedProps} />;
  else if (tab === 'review-bonus') page = <ReviewBonusPage onNavigate={sharedProps.onNavigate} />;
  else if (tab === 'listings') page = <BusinessProfilePage {...sharedProps} />;
  else if (tab === 'leads') page = <LeadsPage onNavigate={sharedProps.onNavigate} />;
  else if (tab === 'insights') page = (
    <InsightsPage
      {...sharedProps}
      liveRange={liveRange}
      onLiveRangeChange={setLiveRange}
      sources={findingSources}
    />
  );
  else page = (
    <GoogleAdsPage
      {...sharedProps}
      monthlyBudgetByProperty={monthlyBudgetByProperty}
      savedBudgets={savedBudgets}
      liveRange={liveRange}
      onLiveRangeChange={setLiveRange}
      onSaveBudgets={saveBudgets}
    />
  );

  // The standalone app leaned on Tailwind's global reset (Preflight) to strip
  // native <button> chrome; Nexus has no such reset, so this scoped stylesheet
  // restores it for the module, with a soft focus ring and a one-time fade
  // when a tab opens. Non-!important so components that set their own inline
  // background/border (styled buttons) still win.
  return (
    <>
      <style>{MKTG_STYLES}</style>
      <div className="mktg-root" key={tab}>
        <PlaceIndexProvider><MarketingLive.Provider value={isLive}><MarketingScope.Provider value={scope}><MarketingSync.Provider value={sync}>{page}</MarketingSync.Provider></MarketingScope.Provider></MarketingLive.Provider></PlaceIndexProvider>
      </div>
    </>
  );
}

const MKTG_STYLES = `
.mktg-root { animation: mktgFadeIn .2s ease both; }
@keyframes mktgFadeIn { from { opacity: 0; } to { opacity: 1; } }

/* The shared Nexus buttons keep their own look (phone review, 11/13/2026:
   the reset was turning the green primary button into plain text). */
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

/* A section is a hairline and whitespace, never a box (Neil, 11/17/2026):
   a card's inline border, radius, shadow, fill and side padding give way. */
.mktg-root .mktg-card {
  border: 0 !important;
  border-top: 1px solid var(--mkt-gray100) !important;
  border-radius: 0 !important;
  box-shadow: none !important;
  background: transparent !important;
  padding-left: 0 !important;
  padding-right: 0 !important;
}

/* Responsive layout (QA, Sep 23): the export's fixed 12-column spans live
   here so they can collapse. */
.mktg-grid12 { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 16px 32px; align-items: stretch; }
.mktg-grid12 > * { min-width: 0; }
.mktg-span-3 { grid-column: span 3; }
.mktg-span-4 { grid-column: span 4; }
.mktg-span-5 { grid-column: span 5; }
.mktg-span-6 { grid-column: span 6; }
@media (max-width: 1100px) {
  .mktg-grid12 > * { grid-column: 1 / -1; }
}

.mktg-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
/* The common filter bar (Neil, 12/04/2026): Location, then the date. */
.mktg-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }

/* Phones (Oct 29). The sample pages hold their desktop layout in inline
   styles; these classes only act at phone width, so desktop is untouched.
   mktg-actions: toolbar rows wrap instead of running off the edge.
   mktg-stack: a 12-column grid's cells each take the full row.
   mktg-cols-2 / mktg-cols-1: fixed 4-7 column grids drop to 2 / 1 columns.
   mktg-stat-head: a figure and its change share a row only if they fit. */
@media (max-width: 640px) {
  .mktg-actions { flex-wrap: wrap !important; flex-shrink: 1 !important; min-width: 0; max-width: 100%; }
  .mktg-stack > * { grid-column: 1 / -1 !important; }
  .mktg-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
  .mktg-cols-1 { grid-template-columns: minmax(0, 1fr) !important; }
  .mktg-stat-head { flex-wrap: wrap; gap: 4px 8px; }
}

@media (prefers-reduced-motion: reduce) {
  .mktg-root, .mktg-root * { animation: none !important; transition: none !important; }
}
`;
