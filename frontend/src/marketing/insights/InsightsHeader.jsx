import { Download, Sparkles } from 'lucide-react'
import MarketingTabBar from '../shared/MarketingTabBar'
import MarketingFilters from '../shared/MarketingFilters'
import MoreMenu from '../shared/MoreMenu'
import { C } from '../theme'

// Insights' top: ONE row like every Marketing page (Neil, 12/04/2026) -
// Location and date on the left, Marketing Analyst and "..." on the right.
export default function InsightsHeader({
  range,
  onRangeChange,
  dates,
  property,
  properties,
  onPropertyChange,
  onDownload,
  onCompare,
  onNavigate,
  alerts,
  insights,
  onClearAlert,
}) {
  return (
    <MarketingTabBar
      active="insights"
      onNavigate={onNavigate}
      alerts={alerts}
      insights={insights}
      onClearAlert={onClearAlert}
      filters={(
        <MarketingFilters property={property} properties={properties} onPropertyChange={onPropertyChange} onCompare={onCompare}
          range={range} onRangeChange={onRangeChange} dates={dates} />
      )}
      actions={(
        <>
          <button
            onClick={() => onNavigate('insights', 'view-ai-analysis')}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13, fontWeight: 500, color: C.purple700, background: C.white, cursor: 'pointer' }}
          >
            <Sparkles size={13} />
            Marketing Analyst
          </button>
          {onDownload && <MoreMenu items={[{ label: 'Download Report', Icon: Download, onClick: onDownload }]} />}
        </>
      )}
    />
  )
}
