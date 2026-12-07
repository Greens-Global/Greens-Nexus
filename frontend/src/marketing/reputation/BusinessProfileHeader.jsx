import { Download } from 'lucide-react'
import MarketingTabBar from '../shared/MarketingTabBar'
import MarketingFilters from '../shared/MarketingFilters'
import MoreMenu from '../shared/MoreMenu'

// One row like every Marketing page (Neil, 12/04/2026): Location and date on
// the left, "..." and the module's buttons on the right.
export default function BusinessProfileHeader({
  range,
  onRangeChange,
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
      active="listings"
      onNavigate={onNavigate}
      alerts={alerts}
      insights={insights}
      onClearAlert={onClearAlert}
      filters={(
        <MarketingFilters property={property} properties={properties} onPropertyChange={onPropertyChange} onCompare={onCompare}
          range={range} onRangeChange={onRangeChange} />
      )}
      actions={onDownload ? <MoreMenu items={[{ label: 'Download Report', Icon: Download, onClick: onDownload }]} /> : null}
    />
  )
}
