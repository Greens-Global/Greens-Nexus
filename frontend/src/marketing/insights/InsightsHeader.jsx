import { Download } from 'lucide-react'
import DateRangePicker from '../shared/DateRangePicker'
import PropertyFilter from '../shared/PropertyFilter'
import MarketingTabBar from '../shared/MarketingTabBar'
import ScopeBadge from '../shared/ScopeBadge'
import { ALL_PROPERTIES } from '../shared/facilities'
import { C } from '../theme'

export default function InsightsHeader({
  range,
  onRangeChange,
  dates,
  property,
  properties,
  compareOptions,
  onPropertyChange,
  onDownload,
  onCompare,
  onNavigate,
}) {
  return (
    <div style={{ marginBottom: 20 }}>
      <MarketingTabBar active="insights" onNavigate={onNavigate} />

      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginTop: 16, gap: 16, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 320px', minWidth: 0 }}>
          <ScopeBadge label={property === ALL_PROPERTIES ? 'All Properties' : property} />
          <p style={{ fontSize: 13, color: C.gray500, margin: 0 }}>
            Leads and move-ins from Cubby, with what Google Ads and Business Profile brought in.
          </p>
        </div>

        <div className="mktg-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {onDownload && <button
            onClick={onDownload}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13, fontWeight: 500, color: C.gray600, background: 'transparent', cursor: 'pointer' }}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <Download size={13} />
            Download Report
          </button>}
          <DateRangePicker range={range} onChange={onRangeChange} {...dates} />
          <PropertyFilter value={property} options={properties} compareOptions={compareOptions} onChange={onPropertyChange} onCompare={onCompare} />
        </div>
      </div>
    </div>
  )
}
