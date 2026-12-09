import { Download } from 'lucide-react'
import DateRangePicker from './DateRangePicker'
import PropertyFilter from './PropertyFilter'
import { C } from '../theme'
import { ModuleActions } from '../../components/ModuleTabs'
import { useIsMobile } from '../../lib/useIsMobile'
import { PHONE_QUERY } from '../../lib/keys'

// The common filter bar on every Marketing page (Neil, 12/04/2026: "like
// Accounting ... no wasted space"): ONE row under the module's tabs -
// Location first (All, the location groups, the properties), then the date,
// on the left; the page's buttons on the right. No title block. A page with
// no dated figures leaves the date out (`range` null).
export default function FilterRow({
  property, properties, onPropertyChange, onCompare, compareOptions,
  range = null, onRangeChange, dates,
  onDownload, children = null, note = null,
}) {
  // On a computer the row IS the module's actions row (ModuleActionsSlot), so
  // the filters, the page's buttons and "+ New" stand on one line instead of
  // "+ New" alone above them (12/08/2026). `order: 0` keeps it left of
  // "+ New" (order 1, MarketingTabBar) whichever portal mounts first. Phones
  // keep it in the page, under the in-page tab strip.
  const narrow = useIsMobile(PHONE_QUERY)
  const row = (
    <div className="mktg-filterbar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', flex: '1 1 auto', minWidth: 0, order: 0 }}>
      <div className="mktg-filters">
        <PropertyFilter value={property} options={properties || []} compareOptions={compareOptions} onChange={onPropertyChange} onCompare={onCompare} />
        {range && <DateRangePicker range={range} onChange={onRangeChange} {...(dates || {})} />}
      </div>
      <div className="mktg-header-actions">
        {children}
        {onDownload && (
          <button
            onClick={onDownload}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13, fontWeight: 500, color: C.gray600, background: C.white, cursor: 'pointer' }}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
            onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
          >
            <Download size={13} />
            Download Report
          </button>
        )}
      </div>
    </div>
  )
  if (!narrow) {
    return (
      <>
        <ModuleActions>{row}</ModuleActions>
        {note}
      </>
    )
  }
  return (
    <div style={{ marginTop: 16 }}>
      {row}
      {note}
    </div>
  )
}
