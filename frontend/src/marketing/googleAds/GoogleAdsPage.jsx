import { useContext, useEffect, useMemo, useState } from 'react'
import { ExternalLink, Link2, ListChecks } from 'lucide-react'
import AdsCheckSheet from './AdsCheckSheet'
import GoogleAdsHeader from './GoogleAdsHeader'
import AdsSummary from './AdsSummary'
import PerformanceChart from './PerformanceChart'
import TopCampaignsCard from './TopCampaignsCard'
import DonutCard from '../shared/DonutCard'
import { useOnMarketingRefresh } from '../shared/marketingSync'
import GeoPerformanceCard from './GeoPerformanceCard'
import KeywordPerformanceCard from './KeywordPerformanceCard'
import NewCampaignModal from './NewCampaignModal'
import EditCampaignModal from './EditCampaignModal'
import SetBudgetModal from './SetBudgetModal'
import MetricDetailModal from './MetricDetailModal'
import CampaignFacilitiesModal from './CampaignFacilitiesModal'
import CampaignSheet from './CampaignSheet'
import { filterRange, sumTotals, propertyBreakdownInRange } from './aggregate'
import { geoRows, initialCampaigns, keywordRows, dailyMetrics } from './data'
import { downloadCSV, formatDateLabel, formatNumber, formatPercent, getPreviousPeriod, thisMonth, todayISO } from '../shared/utils'
import { AdsCurrency, formatMoney } from './format'
import { useAdsReport, useAdsStatus, ADS_BAR, ADS_CHANGED, announceAdsChange } from './useAds'
import { useCubbyFacts } from '../shared/useCubbyFacts'
import { ALL_PROPERTIES, FACILITIES } from '../shared/facilities'
import { MarketingLive } from '../shared/liveContext'
import { SHOW_SAMPLES } from '../shared/samples'
import PropertyComparisonModal from '../shared/PropertyComparisonModal'
import MarketingTabBar from '../shared/MarketingTabBar'
import GbpConnectionBar, { Notice } from '../gbp/GbpConnectionBar'
import { useGbpPermissions } from '../gbp/useGbp'
import { SkeletonBlocks } from '../../components/AsyncState'
import { formatDate, formatDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

const STATUS_COLORS = {
  Active: '#10b981',
  Paused: '#f59e0b',
  Completed: '#9ca3af',
}

const GOOGLE_ADS_URL = 'https://ads.google.com/aw/campaigns'

function scaleRows(rows, share) {
  if (share === 1) return rows
  return rows.map((r) => ({
    date: r.date,
    impressions: r.impressions * share,
    clicks: r.clicks * share,
    conversions: r.conversions * share,
    spend: r.spend * share,
  }))
}

const comparisonColumns = (money) => [
  { key: 'spend', label: 'Spend', value: (r) => r.spend, format: (r) => money(r.spend) },
  { key: 'budget', label: 'Monthly Budget', value: (r) => r.budget, format: (r) => money(r.budget) },
  { key: 'clicks', label: 'Clicks', value: (r) => r.clicks, format: (r) => formatNumber(r.clicks) },
  { key: 'conversions', label: 'Conversions', value: (r) => r.conversions, format: (r) => formatNumber(r.conversions), highlight: true },
  { key: 'ctr', label: 'CTR', value: (r) => r.ctr, format: (r) => formatPercent(r.ctr) },
  { key: 'costPerConv', label: 'Cost/Conv', value: (r) => r.costPerConv, format: (r) => money(r.costPerConv) },
]

const PLATFORM_LABEL = 'Google Ads'

const linkBtn = {
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8,
  border: '1px solid ' + C.gray200, fontSize: 13, fontWeight: 500, color: C.gray700, background: C.white, textDecoration: 'none',
}

const quiet = { fontSize: FS.body, color: C.gray500, margin: '0 0 12px' }

// Google Ads tab. Connected to Google Ads -> the real figures, and a
// campaign's name opens it read live from Google, where Managers and above
// change it (CampaignSheet; "+ New" > Campaign makes one - Neil, 12/10/2026).
// Not connected, no
// Marketing grant or a failed status call -> the sample page on dev and
// local only (shared/samples.js, Neil 12/02/2026); everywhere else the
// connection bar and one plain line, never a made-up figure.
export default function GoogleAdsPage(props) {
  const ads = useAdsStatus()
  const [reloadKey, setReloadKey] = useState(0)
  const reload = () => setReloadKey((k) => k + 1)
  // Auto sync and the header's sync icon (shared/marketingSync.js).
  useOnMarketingRefresh(() => { reload(); ads.refresh() })
  // `samples`: the bar says "Sample figures - ..." on dev, the plain
  // not-connected state on production (gbp/GbpConnectionBar).
  const bar = <GbpConnectionBar gbp={ads} config={ADS_BAR} onSynced={reload} samples={SHOW_SAMPLES} />

  if (ads.loading) {
    return (
      <div>
        <div style={{ marginBottom: 20 }}>
          <MarketingTabBar active="google-ads" onNavigate={props.onNavigate} />
        </div>
        <SkeletonBlocks count={3} height={120} />
      </div>
    )
  }
  if (ads.status?.connected) {
    return <LiveGoogleAds {...props} bar={bar} status={ads.status} reloadKey={reloadKey} onMapped={() => { reload(); ads.refresh(); announceAdsChange() }} />
  }
  if (SHOW_SAMPLES) return <SampleGoogleAds {...props} bar={bar} />
  // Production: the bar says it once - not connected (and who connects it),
  // no grant, or the status error.
  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <MarketingTabBar active="google-ads" onNavigate={props.onNavigate} />
      </div>
      {bar}
    </div>
  )
}

function SampleGoogleAds(props) {
  const { range, property, monthlyBudgetByProperty } = props
  const [campaigns, setCampaigns] = useState(initialCampaigns)

  const activeDailyMetrics = dailyMetrics
  const activeGeoRows = geoRows

  const comparisonRows = useMemo(
    () => propertyBreakdownInRange(activeDailyMetrics, activeGeoRows, range),
    [activeDailyMetrics, activeGeoRows, range],
  )

  const previousRange = useMemo(() => getPreviousPeriod(range), [range])

  // Neither platform has a true per-facility daily time series, so a specific
  // property scales the account-wide series by that location's share of
  // clicks (derived from Geographic Performance). Growth trends therefore
  // mirror the account-wide trend; only the absolute numbers change.
  const facilityShare = useMemo(() => {
    if (property === ALL_PROPERTIES) return 1
    const totalClicks = activeGeoRows.reduce((a, g) => a + g.clicks, 0)
    const row = activeGeoRows.find((g) => g.location === property)
    return row && totalClicks > 0 ? row.clicks / totalClicks : 1
  }, [property, activeGeoRows])

  const scopedCampaigns = useMemo(
    () => (property === ALL_PROPERTIES ? campaigns : campaigns.filter((c) => c.facility === property)),
    [campaigns, property],
  )
  const scopedGeoRows = useMemo(
    () => (property === ALL_PROPERTIES ? activeGeoRows : activeGeoRows.filter((g) => g.location === property)),
    [property, activeGeoRows],
  )

  const rows = useMemo(
    () => scaleRows(filterRange(activeDailyMetrics, range), facilityShare),
    [activeDailyMetrics, range, facilityShare],
  )
  const prevRows = useMemo(
    () => scaleRows(filterRange(activeDailyMetrics, previousRange), facilityShare),
    [activeDailyMetrics, previousRange, facilityShare],
  )
  const monthSpend = useMemo(
    () => sumTotals(scaleRows(filterRange(activeDailyMetrics, thisMonth()), facilityShare)).spend,
    [activeDailyMetrics, facilityShare],
  )

  function toggleStatus(id) {
    setCampaigns((prev) =>
      prev.map((c) =>
        c.id === id
          ? { ...c, status: c.status === 'Active' ? 'Paused' : c.status === 'Paused' ? 'Active' : c.status }
          : c,
      ),
    )
  }

  return (
    <AdsView
      {...props}
      rows={rows}
      prevRows={prevRows}
      previousRange={previousRange}
      monthSpend={monthSpend}
      campaigns={scopedCampaigns}
      geoRows={scopedGeoRows}
      keywordRows={keywordRows}
      comparisonRows={comparisonRows}
      budgets={monthlyBudgetByProperty}
      onToggleStatus={toggleStatus}
      sample
      onCreateCampaign={(c) => setCampaigns((prev) => [c, ...prev])}
      onUpdateCampaign={(id, updates) => setCampaigns((prev) => prev.map((c) => (c.id === id ? { ...c, ...updates } : c)))}
    />
  )
}

function breakdownRow(g) {
  return {
    name: g.location,
    impressions: g.impressions,
    clicks: g.clicks,
    conversions: g.conversions,
    spend: g.spend,
    ctr: g.impressions > 0 ? (g.clicks / g.impressions) * 100 : 0,
    costPerConv: g.conversions > 0 ? g.spend / g.conversions : 0,
    avgCpc: g.clicks > 0 ? g.spend / g.clicks : 0,
  }
}

function LiveGoogleAds(props) {
  // Its own range on the real calendar (Marketing.jsx), and only the budgets
  // somebody saved - the sample page's frozen dates and budgets stay there.
  const { liveRange: range, onLiveRangeChange, property, reloadKey, status, onMapped, savedBudgets } = props
  const { data, error, loading, reload } = useAdsReport(range, property, reloadKey)
  // Rentals a Google Ads click led to, from Cubby's own records (12/10/2026).
  const cubby = useCubbyFacts(range.start, range.end, property)
  const { properties } = useContext(MarketingLive)
  const { canEditListing: canMap, canReply: canSync } = useGbpPermissions()
  const [mapping, setMapping] = useState(false)
  // Check Against Google (Neil, 12/04/2026): these dates' figures beside Google Ads' own.
  const [checking, setChecking] = useState(false)
  // A campaign opened from the list (its "<customer>|<campaign>" key).
  const [openKey, setOpenKey] = useState('')
  // A change made in a campaign sheet (here or from "+ New") moves the figures.
  useEffect(() => {
    const again = () => reload()
    window.addEventListener(ADS_CHANGED, again)
    return () => window.removeEventListener(ADS_CHANGED, again)
  }, [reload])
  // The server compares with the same number of days just before; name those days.
  const previousRange = useMemo(() => {
    const prev = data?.prevRows || []
    return prev.length ? { start: prev[0].date, end: prev[prev.length - 1].date } : getPreviousPeriod(range)
  }, [data, range])
  const today = todayISO()

  const allGeo = useMemo(() => data?.geoRows || [], [data])
  const scopedGeo = useMemo(
    () => (property === ALL_PROPERTIES ? allGeo : allGeo.filter((g) => g.location === property)),
    [allGeo, property],
  )
  const comparisonRows = useMemo(() => allGeo.map(breakdownRow), [allGeo])

  // The figures' source is the quiet line under the filters; Check Against
  // Google stands on the filter row and the rest sit under its "..." menu.
  const syncNote = (
    <>
      Figures from Google Ads{data?.firstDate ? ` since ${formatDate(data.firstDate)}` : ''}, last synced {formatDateTime(data?.syncedAt || status.lastSyncAt, 'never')}.
      {status.unmappedCount > 0 && (
        <> {status.unmappedCount} campaign{status.unmappedCount === 1 ? ' is' : 's are'} not mapped to a property yet and count as Unassigned.</>
      )}
      {cubby?.adsKnown && (
        <> In Cubby, {formatNumber(cubby.adRentals)} rental{cubby.adRentals === 1 ? '' : 's'} from {formatNumber(cubby.adLeads)} lead{cubby.adLeads === 1 ? '' : 's'} in these dates came from a Google ad click.</>
      )}
    </>
  )
  const actions = <button onClick={() => setChecking(true)} style={linkBtn}><ListChecks size={13} />Check Against Google</button>
  const moreItems = [
    canMap && { key: 'map', label: 'Map Campaigns', Icon: Link2, onClick: () => setMapping(true) },
    { key: 'open', label: 'Open Google Ads', Icon: ExternalLink, href: GOOGLE_ADS_URL },
  ]
  const liveBar = (
    <>
      {data?.error && <Notice kind="warn">The last sync did not finish for every account: {data.error}</Notice>}
      {mapping && <CampaignFacilitiesModal onClose={() => setMapping(false)} onSaved={() => { setMapping(false); onMapped() }} />}
      {checking && <AdsCheckSheet range={range} canSync={canSync} onClose={() => setChecking(false)} onSynced={reload} />}
      {openKey && <CampaignSheet campaignKey={openKey} onClose={() => setOpenKey('')} onChanged={announceAdsChange} />}
    </>
  )

  // Never the old range's figures under a new range's label: a failed load
  // says so (with Retry), and a load under way is the skeleton.
  let body = null
  if (error) {
    body = <Notice kind="error">{error} <button onClick={reload} style={{ ...linkBtn, padding: '2px 8px', marginLeft: 6 }}>Retry</button></Notice>
  } else if (loading || !data) body = <SkeletonBlocks count={3} height={120} />
  else if (!data.firstDate) {
    body = <p style={quiet}>No figures have synced from Google Ads yet. They appear after the first sync finishes.</p>
  }

  return (
    <AdsView
      {...props}
      range={range}
      properties={properties}
      onRangeChange={onLiveRangeChange}
      dates={{ today, min: data?.firstDate || '2020-01-01', max: today }}
      liveBar={liveBar}
      headerActions={actions}
      moreItems={moreItems}
      syncNote={syncNote}
      body={body}
      rows={data?.rows || []}
      prevRows={data?.prevRows || []}
      previousRange={previousRange}
      monthSpend={data?.monthSpend || 0}
      campaigns={data?.campaigns || []}
      geoRows={scopedGeo}
      keywordRows={data?.keywordRows || []}
      comparisonRows={comparisonRows}
      budgets={savedBudgets || {}}
      currency={data?.currency}
      onOpenCampaign={(c) => setOpenKey(c.id)}
    />
  )
}

function AdsView({
  range,
  onRangeChange,
  property,
  onPropertyChange,
  onNavigate,
  onSaveBudgets,
  action,
  onClearAction,
  bar,
  sample = false,
  properties = FACILITIES,
  dates,
  liveBar = null,
  headerActions = null,
  moreItems = [],
  syncNote = null,
  body = null,
  rows,
  prevRows,
  previousRange,
  monthSpend,
  campaigns,
  geoRows: scopedGeoRows,
  keywordRows: activeKeywordRows,
  comparisonRows,
  budgets: activeBudgetByProperty,
  onToggleStatus,
  onCreateCampaign,
  onUpdateCampaign,
  currency = 'USD',
  onOpenCampaign,
}) {
  const [showNewCampaign, setShowNewCampaign] = useState(false)
  const [showEditCampaign, setShowEditCampaign] = useState(false)
  const [showSetBudget, setShowSetBudget] = useState(false)
  const [compareSelection, setCompareSelection] = useState(null)
  const [selectedMetric, setSelectedMetric] = useState(null)
  const money = (n, digits) => formatMoney(n, currency, digits)

  useEffect(() => {
    if (!action) return
    // Campaigns are made and changed in Google Ads itself; only the sample
    // page plays them out on screen. The live page ignores those actions.
    if (action === 'set-budget') setShowSetBudget(true)
    else if (action === 'create-campaign' && sample) setShowNewCampaign(true)
    else if (action === 'edit-campaign' && sample) setShowEditCampaign(true)
    onClearAction?.()
  }, [action, onClearAction, sample])

  const comparisonRowsWithBudget = useMemo(
    () => comparisonRows.map((r) => ({ ...r, budget: activeBudgetByProperty[r.name] ?? 0 })),
    [comparisonRows, activeBudgetByProperty],
  )

  const totals = useMemo(() => sumTotals(rows), [rows])
  const prevTotals = useMemo(() => sumTotals(prevRows), [prevRows])

  // Monthly budget usage is always measured against the current calendar
  // month to date, independent of whatever range the user has selected -
  // same convention as the server's monthly budget bell (google_ads.py).
  const monthlyBudget =
    property === ALL_PROPERTIES
      ? Object.values(activeBudgetByProperty).reduce((a, b) => a + b, 0)
      : activeBudgetByProperty[property] ?? 0

  const statusCounts = useMemo(() => {
    const counts = { Active: 0, Paused: 0, Completed: 0 }
    for (const c of campaigns) counts[c.status] = (counts[c.status] ?? 0) + 1
    return counts
  }, [campaigns])

  const statusData = ['Active', 'Paused', 'Completed'].map((s) => ({
    name: s,
    value: statusCounts[s] ?? 0,
    color: STATUS_COLORS[s],
  }))

  function downloadReport() {
    const rowsCsv = [
      [`${PLATFORM_LABEL} Performance Report`],
      [`Range: ${formatDateLabel(range.start)} - ${formatDateLabel(range.end)}`],
      [`Property: ${property}`],
      [],
      ['Metric', 'Value'],
      ['Total Spend', money(totals.spend)],
      ['Impressions', formatNumber(totals.impressions)],
      ['Clicks', formatNumber(totals.clicks)],
      ['Conversions', formatNumber(totals.conversions)],
      ['CTR', formatPercent(totals.ctr)],
      ['Cost Per Conversion', money(totals.costPerConv)],
      ['Cost Per Click', money(totals.avgCpc)],
      [],
      ['Campaign', 'Platform', 'Facility', 'Spend', 'Clicks', 'Conversions', 'Status'],
      ...campaigns.map((c) => [c.name, c.platform, c.facility, c.spend.toFixed(2), c.clicks, Number(c.conversions.toFixed(2)), c.status]),
    ]
    downloadCSV(`google-ads-report_${range.start}_${range.end}.csv`, rowsCsv)
  }

  return (
    <AdsCurrency.Provider value={currency || 'USD'}>
      <GoogleAdsHeader
        range={range}
        onRangeChange={onRangeChange}
        property={property}
        properties={properties}
        onPropertyChange={onPropertyChange}
        onDownload={downloadReport}
        onCompare={setCompareSelection}
        onNavigate={onNavigate}
        monthlyBudget={monthlyBudget}
        monthSpend={monthSpend}
        onSetBudget={onSaveBudgets ? () => setShowSetBudget(true) : undefined}
        dates={dates}
        actions={headerActions}
        moreItems={moreItems}
        syncNote={syncNote}
      />

      {bar}
      {liveBar}

      {body || (
        <>
          <AdsSummary
            current={totals}
            previous={prevTotals}
            previousRange={previousRange}
            onSelectMetric={(key, label, format) => setSelectedMetric({ key, label, format })}
          />

          <div className="mktg-grid12" style={{ marginBottom: 16 }}>
            <div className="mktg-span-4">
              <PerformanceChart rows={rows} prevRows={prevRows} />
            </div>
            <div className="mktg-span-5">
              <TopCampaignsCard campaigns={campaigns} onToggleStatus={onToggleStatus} onOpen={onOpenCampaign} />
            </div>
            <div className="mktg-span-3">
              <DonutCard
                title="Campaign Status"
                data={statusData}
                centerValue={String(campaigns.length)}
                centerLabel="Total Campaigns"
              />
            </div>
          </div>

          <div className="mktg-grid12">
            <div className="mktg-span-6">
              <GeoPerformanceCard rows={scopedGeoRows} />
            </div>
            <div className="mktg-span-6">
              <KeywordPerformanceCard rows={activeKeywordRows} />
            </div>
          </div>
        </>
      )}

      {showNewCampaign && (
        <NewCampaignModal
          onClose={() => setShowNewCampaign(false)}
          onCreate={onCreateCampaign}
          defaultFacility={property === ALL_PROPERTIES ? undefined : property}
        />
      )}

      {showEditCampaign && (
        <EditCampaignModal
          campaigns={campaigns}
          onClose={() => setShowEditCampaign(false)}
          onSave={onUpdateCampaign}
        />
      )}

      {showSetBudget && (
        <SetBudgetModal
          facilities={properties}
          googleBudgetByProperty={activeBudgetByProperty}
          onSaveAll={onSaveBudgets}
          onClose={() => setShowSetBudget(false)}
        />
      )}

      {compareSelection && (
        <PropertyComparisonModal
          title={`Compare Properties - ${PLATFORM_LABEL}`}
          rows={comparisonRowsWithBudget.filter((r) => compareSelection.includes(r.name))}
          columns={comparisonColumns(money)}
          onClose={() => setCompareSelection(null)}
        />
      )}

      {selectedMetric && (
        <MetricDetailModal
          metricKey={selectedMetric.key}
          label={selectedMetric.label}
          format={selectedMetric.format}
          rows={rows}
          campaigns={campaigns}
          onClose={() => setSelectedMetric(null)}
        />
      )}
    </AdsCurrency.Provider>
  )
}
