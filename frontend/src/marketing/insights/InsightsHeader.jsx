import MarketingTabBar from '../shared/MarketingTabBar'
import FilterRow from '../shared/FilterRow'

// Insights' top: the module's tabs, then the one filter row (Neil,
// 12/04/2026: compact, no title block).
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
      <FilterRow property={property} properties={properties} compareOptions={compareOptions} onPropertyChange={onPropertyChange} onCompare={onCompare}
        range={range} onRangeChange={onRangeChange} dates={dates} onDownload={onDownload} />
    </div>
  )
}
