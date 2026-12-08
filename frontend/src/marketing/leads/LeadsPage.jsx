import { useEffect, useRef, useState } from 'react'
import { useOnMarketingRefresh } from '../shared/marketingSync'
import { ExternalLink } from 'lucide-react'
import { api } from '../../api'
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState'
import { formatDate, formatPacificDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import TenantSheet from '../../operations/TenantSheet'
import MarketingTabBar from '../shared/MarketingTabBar'
import FilterRow from '../shared/FilterRow'
import { useMarketingScope } from '../shared/locationScope'
import { ALL_PROPERTIES } from '../shared/facilities'
import { useProperties } from '../shared/useProperties'
import { downloadCSV } from '../shared/utils'
import { C } from '../theme'

// Marketing > Leads: the leads in Cubby, read-only (backend/marketing_leads.py).
// Cubby is the one place a lead lives (Sagar, 12/03/2026) - nothing here adds,
// moves or assigns one; "Open in Cubby" is where that happens. A lead's name
// shows only where Operations' tenant-details rule allows it, and a named row
// opens the same tenant sheet Operations uses (its own access check and audit
// row). The look follows the house rule: one sentence of counts, hairline rows,
// a state as plain words.

const VIEWS = [
  { key: 'open', label: 'Open' },
  { key: 'converted', label: 'Moved In' },
  { key: 'lost', label: 'Lost' },
]
const n = (v, one, many = `${one}s`) => `${v.toLocaleString('en-US')} ${v === 1 ? one : many}`
const days = (d) => (d === 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`)

function summary(d) {
  const c = d.counts
  if (d.view === 'open') {
    const parts = [n(c.open, 'open lead')]
    const kinds = [['NEW', 'new'], ['IN_PROGRESS_HOT', 'hot'], ['IN_PROGRESS_COLD', 'cold'], ['ON_HOLD', 'on hold'], ['RESERVATION', 'reserved']]
      .filter(([k]) => c[k]).map(([k, w]) => `${c[k]} ${w}`)
    if (kinds.length) parts.push(kinds.join(', '))
    return parts.join(' - ')
  }
  return `${n(d.view === 'converted' ? c.converted : c.lost, 'lead')} ${d.view === 'converted' ? 'moved in' : 'lost'} over the last ${d.closedDays} days`
}

function LeadRow({ row, stale, onOpen }) {
  const meta = [row.property, row.source || 'No source', `created ${formatDate(row.created)}`]
  if (row.targetMoveIn) meta.push(`wants to move in ${formatDate(row.targetMoveIn)}`)
  const late = stale && row.ageDays >= stale
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 16, borderTop: '1px solid ' + C.gray100, padding: '12px 0', flexWrap: 'wrap' }}>
      <div style={{ flex: '1 1 320px', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          {row.customerId
            ? <button type="button" onClick={() => onOpen(row.customerId)} style={{ fontSize: FS.read, fontWeight: 600, color: C.gray900, cursor: 'pointer', padding: 0, textAlign: 'left' }}>{row.name || 'No Name'}</button>
            : <span style={{ fontSize: FS.read, fontWeight: 600, color: C.gray900 }}>Lead at {row.property}</span>}
          <span style={{ fontSize: FS.body, fontWeight: 500, color: C.gray700 }}>{row.statusLabel}</span>
          {stale > 0 && <span style={{ fontSize: FS.body, color: late ? C.red600 : C.gray500 }}>{days(row.ageDays)}</span>}
        </div>
        <div style={{ fontSize: FS.body, color: C.gray500, marginTop: 2 }}>{meta.join(' - ')}</div>
      </div>
      {row.cubbyUrl && (
        <a href={row.cubbyUrl} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: FS.label, color: C.emerald700 }}>
          Open in Cubby<ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
    </div>
  )
}

export default function LeadsPage({ onNavigate }) {
  const ownProperties = useProperties()
  const [ownProperty, setOwnProperty] = useState(ALL_PROPERTIES)
  // Under Marketing the Location is the common filter bar's (a property or a
  // location group, Neil 12/04/2026); a page rendered by itself keeps its own.
  const scope = useMarketingScope()
  const property = scope.shared ? scope.property : ownProperty
  const setProperty = scope.shared ? scope.onPropertyChange : setOwnProperty
  const properties = scope.shared ? scope.properties : ownProperties
  const group = scope.shared ? scope.group || '' : ''
  const [view, setView] = useState('open')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [openId, setOpenId] = useState('')
  const facility = property === ALL_PROPERTIES ? '' : property

  // Auto sync re-reads in place (shared/marketingSync.js): the rows on screen
  // stay until the new ones land; a new view or filter starts from blank.
  const [quiet, setQuiet] = useState(0)
  useOnMarketingRefresh(() => setQuiet((n) => n + 1))
  const shown = useRef('')
  useEffect(() => {
    let live = true
    const asked = `${view}|${facility}|${group}|${reload}`
    if (asked !== shown.current) setData(null)
    shown.current = asked
    setError('')
    api.getMarketingLeads(view, facility, group)
      .then((d) => { if (live) setData(d) })
      .catch((e) => { if (live) setError(e?.message || 'Leads could not be loaded.') })
    return () => { live = false }
  }, [view, facility, group, reload, quiet])

  function download() {
    downloadCSV(`leads_${view}.csv`, [
      ['Name', 'Property', 'Status', 'Source', 'Created', 'Target Move-In'],
      ...data.rows.map((r) => [r.name, r.property, r.statusLabel, r.source, formatDate(r.created), r.targetMoveIn ? formatDate(r.targetMoveIn) : '']),
    ])
  }

  const tab = (v) => ({
    fontSize: FS.body, fontWeight: view === v ? 600 : 500, color: view === v ? C.gray900 : C.gray500, cursor: 'pointer', padding: '4px 0',
  })

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <MarketingTabBar active="leads" onNavigate={onNavigate} />
        <FilterRow property={property} properties={properties} onPropertyChange={setProperty}
          note={<p style={{ fontSize: FS.body, color: C.gray500, margin: '10px 0 0', maxWidth: 720 }}>The leads in Cubby. Add, update and convert them in Cubby - this list follows within 15 minutes.</p>}>
          {data?.rows.length > 0 && <button type="button" className="secondary-btn" onClick={download}>Download</button>}
        </FilterRow>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
        <div role="tablist" aria-label="Which leads" style={{ display: 'flex', gap: 20 }}>
          {VIEWS.map((v) => (
            <button key={v.key} type="button" role="tab" aria-selected={view === v.key} onClick={() => setView(v.key)} style={tab(v.key)}>{v.label}</button>
          ))}
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => setReload((x) => x + 1)} />}
      {!data && !error && <SkeletonBlocks count={6} height={52} />}

      {data && (
        <div style={{ maxWidth: 1100 }}>
          {!data.cubby
            ? <p style={{ fontSize: FS.body, color: C.amber700 }}>Cubby has not synced yet, so there are no leads to show.</p>
            : (
              <>
                <p style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '4px 0 4px' }}>{summary(data)}</p>
                {data.view === 'open' && data.counts.waiting > 0 && (
                  <p style={{ fontSize: FS.body, color: C.red600, margin: '0 0 4px' }}>{n(data.counts.waiting, 'lead')} open for {data.staleDays} days or more</p>
                )}
                <p style={{ fontSize: FS.label, color: C.gray500, margin: '0 0 12px' }}>
                  {data.syncedAt && `From Cubby, synced ${formatPacificDateTime(data.syncedAt)}. `}
                  {!data.names && 'Names show for the facilities where Operations lets you see tenant details.'}
                </p>
                {data.rows.map((r) => <LeadRow key={r.id} row={r} stale={data.view === 'open' ? data.staleDays : 0} onOpen={setOpenId} />)}
                {data.rows.length === 0 && (
                  <p style={{ fontSize: FS.body, color: C.gray500, borderTop: '1px solid ' + C.gray100, padding: '20px 0' }}>
                    {data.view === 'open' ? 'No open leads.' : `No leads ${data.view === 'converted' ? 'moved in' : 'were lost'} in the last ${data.closedDays} days.`}
                  </p>
                )}
                {data.more > 0 && <p style={{ fontSize: FS.body, color: C.gray500 }}>{n(data.more, 'more lead')} not shown - pick a property to narrow the list.</p>}
              </>
            )}
        </div>
      )}

      {openId && <TenantSheet customerId={openId} onClose={() => setOpenId('')} />}
    </div>
  )
}
