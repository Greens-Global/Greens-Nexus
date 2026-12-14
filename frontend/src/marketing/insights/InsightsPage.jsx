import { useEffect, useMemo, useRef, useState } from 'react'
import { useOnMarketingRefresh } from '../shared/marketingSync'
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts'
import { api } from '../../api'
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState'
import { formatDate, formatMonthName, formatPacificDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import InsightsHeader from './InsightsHeader'
import InsightsPanel from './InsightsPanel'
import { findingsInput, generateFindings } from './insightEngine'
import PropertyComparisonModal from '../shared/PropertyComparisonModal'
import { ALL_PROPERTIES } from '../shared/facilities'
import { useProperties } from '../shared/useProperties'
import { useGbpReviewFeed } from '../gbp/useGbp'
import { useMarketingScope } from '../shared/locationScope'
import { useCubbyFacts } from '../shared/useCubbyFacts'
import { realMonths } from '../gbp/reviewFeed'
import { asOf, computeLifetimeStats } from '../reputation/aggregate'
import { comparison, downloadCSV, formatCurrency, formatNumber, formatRangeLabel, lastNDays, todayISO } from '../shared/utils'
import { C } from '../theme'

// Marketing > Insights: what marketing brought in, from real sources only
// (backend/marketing_insights.py) - leads and move-ins from Cubby, spend from
// Google Ads, calls and directions from Google Business Profile, the rating
// from Google reviews. Website sessions need Google Analytics and are left
// out until it is connected; nothing here is a sample or an estimate.
// The look follows the house rule: no tiles, no boxed sections - numbers in
// sentences, hairlines between rows.

const perLead = (t) => (t.leads > 0 && t.spend > 0 ? t.spend / t.leads : 0)
const plural = (n, one, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`
const h2 = { fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '32px 0 8px' }
const hair = { borderTop: '1px solid ' + C.gray100 }
const quiet = { fontSize: FS.body, color: C.gray500 }

// "12 more" in green, "3% fewer" in red; nothing to compare says so plainly.
function Moved({ now, before, kind = 'count', lowerIsBetter = false, up = 'more', down = 'fewer' }) {
  const c = comparison(now, before, { kind, lowerIsBetter })
  if (!c.dir) return <span style={{ color: C.gray500 }}>{c.text === 'No Change' ? 'no change' : c.text === 'None Before' ? 'none before' : 'none now'}</span>
  return <span style={{ color: c.good ? C.emerald700 : C.red600 }}>{c.text} {c.dir > 0 ? up : down}</span>
}

function TrendChart({ days }) {
  const data = days.map((d) => ({ label: formatDate(d.date), Leads: d.leads, 'Move-Ins': d.moveIns }))
  return (
    <div style={{ height: 240, margin: '8px 0 0' }} role="img" aria-label="Leads and move-ins per day">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
          <CartesianGrid stroke={C.gray100} vertical={false} />
          <XAxis dataKey="label" tick={{ fontSize: 11, fill: C.gray500 }} tickLine={false} axisLine={{ stroke: C.gray200 }} minTickGap={24} />
          <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: C.gray500 }} tickLine={false} axisLine={false} />
          <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid ' + C.gray200 }} />
          <Legend wrapperStyle={{ fontSize: 12 }} iconType="plainline" />
          <Line type="monotone" dataKey="Leads" stroke={C.blue600} strokeWidth={2} dot={false} />
          <Line type="monotone" dataKey="Move-Ins" stroke={C.emerald600} strokeWidth={2} dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

const PROPERTY_COLUMNS = [
  { key: 'leads', label: 'Leads', value: (r) => r.leads, format: (r) => formatNumber(r.leads) },
  { key: 'moveIns', label: 'Move-Ins', value: (r) => r.moveIns, format: (r) => formatNumber(r.moveIns), highlight: true },
  { key: 'spend', label: 'Ad Spend', value: (r) => r.spend, format: (r) => formatCurrency(r.spend) },
  { key: 'perLead', label: 'Ad Spend per Lead', value: (r) => perLead(r), format: (r) => (perLead(r) ? formatCurrency(perLead(r)) : '-') },
  { key: 'calls', label: 'Calls', value: (r) => r.calls, format: (r) => formatNumber(r.calls) },
  { key: 'directions', label: 'Directions', value: (r) => r.directions, format: (r) => formatNumber(r.directions) },
]

function PropertyTable({ rows, onPick }) {
  const th = { textAlign: 'right', fontWeight: 600, fontSize: FS.label, color: C.gray500, padding: '8px 0 8px 16px', whiteSpace: 'nowrap' }
  const td = { textAlign: 'right', padding: '10px 0 10px 16px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: FS.body, color: C.gray800 }}>
        <thead>
          <tr><th style={{ ...th, textAlign: 'left', paddingLeft: 0 }}>Property</th>{PROPERTY_COLUMNS.map((c) => <th key={c.key} style={th}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name} style={hair}>
              <td style={{ padding: '10px 0' }}>
                <button type="button" onClick={() => onPick(r.name)} style={{ color: C.gray900, fontWeight: 500, cursor: 'pointer', fontSize: FS.body, textAlign: 'left' }}>{r.name}</button>
              </td>
              {PROPERTY_COLUMNS.map((c) => <td key={c.key} style={td}>{c.format(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ReviewsLine({ property }) {
  const { reviews } = useGbpReviewFeed()
  const months = useMemo(() => realMonths(), [])
  if (!reviews) return null
  const mine = property === ALL_PROPERTIES ? reviews : reviews.filter((r) => r.facility === property)
  const now = computeLifetimeStats(asOf(mine, months.today))
  const before = computeLifetimeStats(asOf(mine, months.previous.end))
  if (!now.totalReviews) return null
  const [y, m] = months.previous.start.split('-')
  return (
    <>
      <h2 style={h2}>Reviews</h2>
      <p style={{ fontSize: FS.read, color: C.gray800, margin: 0 }}>
        {now.overallRating.toFixed(1)} stars on Google from {plural(now.totalReviews, 'review')}
        {before.totalReviews > 0 && <span style={{ color: C.gray500 }}> - {before.overallRating.toFixed(1)} at the end of {m}/{y}</span>}
      </p>
    </>
  )
}

// `sources` = the connected Google summaries and the saved ad budget
// (Marketing.jsx): { gbp, ads, monthlyBudget }, each null / 0 when not there.
export default function InsightsPage({ liveRange, onLiveRangeChange, property, onPropertyChange, onNavigate, sources }) {
  const today = todayISO()
  const [ownRange, setOwnRange] = useState(() => lastNDays(30, today))
  const range = liveRange || ownRange
  const wh = useCubbyFacts(range.start, range.end, property)   // Cubby's warehouse: ad rentals, calls
  const setRange = onLiveRangeChange || setOwnRange
  const properties = useProperties()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [compare, setCompare] = useState(null)
  const topRef = useRef(null)
  const facility = property === ALL_PROPERTIES ? '' : property
  const { group } = useMarketingScope()

  // Auto sync re-reads in place (shared/marketingSync.js); a new range or
  // filter starts from blank.
  const [rereads, setRereads] = useState(0)
  useOnMarketingRefresh(() => setRereads((n) => n + 1))
  const shown = useRef('')
  useEffect(() => {
    let live = true
    const asked = `${range.start}|${range.end}|${facility}|${group}|${reload}`
    if (asked !== shown.current) setData(null)
    shown.current = asked
    setError('')
    api.getMarketingInsights(range.start, range.end, facility, group)
      .then((d) => { if (live) setData(d) })
      .catch((e) => { if (live) setError(e?.message || 'Insights could not be loaded.') })
    return () => { live = false }
  }, [range.start, range.end, facility, group, reload, rereads])

  function download() {
    const t = data.totals
    downloadCSV(`insights_${range.start}_${range.end}.csv`, [
      ['Insights'], [`Range: ${formatRangeLabel(range)}`], [`Property: ${property}`], [],
      ['Figure', 'Value'],
      ['Leads (Cubby)', t.leads], ['Move-Ins (Cubby)', t.moveIns], ['Ad Spend (Google Ads)', t.spend.toFixed(2)],
      ['Ad Clicks', t.clicks], ['Ad Conversions', t.conversions], ['Ad Spend per Lead', perLead(t).toFixed(2)],
      ['Calls (Business Profile)', t.calls], ['Direction Requests', t.directions], ['Website Clicks', t.websiteClicks], [],
      ['Lead Source', 'Leads'], ...data.sources.map((s) => [s.source, s.leads]), [],
      ['Property', ...PROPERTY_COLUMNS.map((c) => c.label)],
      ...data.properties.map((r) => [r.name, ...PROPERTY_COLUMNS.map((c) => c.value(r))]),
    ])
  }

  const t = data?.totals
  const p = data?.prevTotals
  const prevLabel = data ? `${formatDate(data.prevStart)} - ${formatDate(data.prevEnd)}` : ''
  const leadTotal = data ? data.sources.reduce((a, s) => a + s.leads, 0) : 0
  const { gbp = null, ads = null, monthlyBudget = 0, leadSummary = null, leadsLoading = false, leadsFailed = false, retryLeads } = sources || {}
  const findings = useMemo(
    () => generateFindings(findingsInput({ leadSummary, gbp, ads, monthlyBudget, today })),
    [leadSummary, gbp, ads, monthlyBudget, today],
  )
  // What the findings cover, said truthfully. They do not follow the range or
  // property above: Cubby's leads are this month so far against the same days
  // of last month, the Google summaries this month - every property.
  const cubby = leadSummary?.connected ? leadSummary : null
  const scope = [
    'From connected sources only, all properties.',
    cubby && `Leads: this month so far (${formatDate(cubby.from)} - ${formatDate(cubby.today)}) against the same days of ${formatMonthName(cubby.prevFrom)}.`,
    gbp?.connected && 'Reviews: the Google rating against the start of this month.',
    ads?.connected && 'Ad spend: Google Ads this month so far.',
  ].filter(Boolean).join(' ')
  const connected = !!(cubby || gbp?.connected || ads?.connected)

  return (
    <div ref={topRef}>
      <InsightsHeader
        range={range}
        onRangeChange={setRange}
        dates={{ today, min: '2020-01-01', max: today }}
        property={property}
        properties={properties}
        onPropertyChange={onPropertyChange}
        onDownload={data ? download : undefined}
        compareOptions={data ? data.properties.map((r) => r.name) : undefined}
        onCompare={setCompare}
        onNavigate={onNavigate}
      />

      {error && <ErrorBanner message={error} onRetry={() => setReload((n) => n + 1)} />}
      {!data && !error && <SkeletonBlocks count={5} height={48} />}

      {data && (
        <div>
          <p style={{ fontSize: FS.page, fontWeight: 600, color: C.gray900, margin: '4px 0 6px', lineHeight: 1.25 }}>
            {plural(t.leads, 'lead')} - {plural(t.moveIns, 'move-in')}
            {t.spend > 0 && <> - {formatCurrency(t.spend)} on ads{perLead(t) > 0 && <>, {formatCurrency(perLead(t))} a lead</>}</>}
          </p>
          <p style={{ ...quiet, margin: 0 }}>
            Against {prevLabel}: leads <Moved now={t.leads} before={p.leads} />, move-ins <Moved now={t.moveIns} before={p.moveIns} />
            {(t.spend > 0 || p.spend > 0) && <>, ad spend per lead <Moved now={perLead(t)} before={perLead(p)} kind="rate" lowerIsBetter up="higher" down="lower" /></>}.
          </p>
          {data.status.cubbySyncedAt && <p style={{ fontSize: FS.label, color: C.gray500, margin: '6px 0 0' }}>Leads and move-ins from Cubby, synced {formatPacificDateTime(data.status.cubbySyncedAt)}.</p>}
          {!data.status.cubby && <p style={{ fontSize: FS.body, color: C.amber700, margin: '6px 0 0' }}>Cubby has not synced yet, so there are no leads or move-ins to show.</p>}

          <TrendChart days={data.days} />

          <h2 style={h2}>Where Leads Came From</h2>
          {data.sources.length === 0 && <p style={quiet}>No leads in this range.</p>}
          {data.sources.map((s) => (
            <div key={s.source} style={{ ...hair, display: 'flex', alignItems: 'baseline', gap: 12, padding: '9px 0', fontSize: FS.body }}>
              <span style={{ flex: 1, color: C.gray900 }}>{s.source}</span>
              <span style={{ fontVariantNumeric: 'tabular-nums', color: C.gray800 }}>{formatNumber(s.leads)}</span>
              <span style={{ width: 56, textAlign: 'right', color: C.gray500, fontVariantNumeric: 'tabular-nums' }}>{leadTotal ? Math.round((s.leads / leadTotal) * 100) : 0}%</span>
            </div>
          ))}

          <h2 style={h2}>Google</h2>
          <p style={{ fontSize: FS.read, color: C.gray800, margin: 0 }}>
            {data.status.ads
              ? <>Ads: {formatCurrency(t.spend)} spent, {plural(t.clicks, 'click')}, {plural(Math.round(t.conversions), 'conversion')}.</>
              : <span style={{ color: C.gray500 }}>Google Ads is not connected.</span>}
          </p>
          <p style={{ fontSize: FS.read, color: C.gray800, margin: '4px 0 0' }}>
            {data.status.gbp
              ? <>Business Profile: {plural(t.calls, 'call')}, {plural(t.directions, 'direction request')}, {plural(t.websiteClicks, 'website click')}.</>
              : <span style={{ color: C.gray500 }}>Google Business Profile is not connected.</span>}
          </p>
          {wh?.adsKnown && (
            <p style={{ fontSize: FS.read, color: C.gray800, margin: '4px 0 0' }}>
              From Google ads in Cubby: {plural(wh.adRentals, 'rental')} from {plural(wh.adLeads, 'lead')} whose visit started with an ad click.
            </p>
          )}
          <p style={{ ...quiet, margin: '6px 0 0' }}>Website visits show here once Google Analytics is connected.</p>

          {wh?.configured && wh.syncedAt && (
            <>
              <h2 style={h2}>Calls</h2>
              <p style={{ fontSize: FS.read, color: C.gray800, margin: 0 }}>
                {plural(wh.total.calls, 'call')} to the stores - {plural(wh.total.missed, 'missed call')}
                {wh.total.missedOpen > 0 && <span style={{ color: C.red600 }}>, {formatNumber(wh.total.missedOpen)} never returned</span>}.
              </p>
              {wh.places.filter((x) => x.calls).length > 1 && (
                <p style={{ ...quiet, margin: '4px 0 0' }}>
                  {wh.places.filter((x) => x.calls).map((x) => `${x.place} ${formatNumber(x.calls)}`).join(', ')}
                </p>
              )}
              <p style={{ fontSize: FS.label, color: C.gray500, margin: '6px 0 0' }}>From Cubby's call records, spam left out, read {formatPacificDateTime(wh.syncedAt)}.</p>
            </>
          )}

          <ReviewsLine property={property} />

          {data.properties.length > 0 && (
            <>
              <h2 style={h2}>By Property</h2>
              <PropertyTable rows={data.properties} onPick={(name) => { onPropertyChange(name); topRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }) }} />
            </>
          )}
        </div>
      )}

      <div style={{ marginTop: 32 }}>
        <InsightsPanel insights={findings} scope={scope} connected={connected}
          loading={leadsLoading} loadError={leadsFailed} onRetry={retryLeads} onNavigate={onNavigate} onViewMetric={() => topRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })} />
      </div>

      {compare && data && (
        <PropertyComparisonModal
          title="Compare Properties - Insights"
          rows={data.properties.filter((r) => compare.includes(r.name))}
          columns={PROPERTY_COLUMNS}
          onClose={() => setCompare(null)}
        />
      )}
    </div>
  )
}
