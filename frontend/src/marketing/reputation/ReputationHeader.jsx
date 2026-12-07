import MarketingTabBar from '../shared/MarketingTabBar'
import FilterRow from '../shared/FilterRow'

// The sample Reputation and Business Profile pages' top (`active` picks the
// tab): the module's tabs, then the one filter row (Neil, 12/04/2026:
// compact, no title block).
export default function ReputationHeader({
  active = 'reputation',
  range,
  onRangeChange,
  property,
  properties,
  onPropertyChange,
  onDownload,
  onCompare,
  onNavigate,
}) {
  return (
    <div style={{ marginBottom: 20 }}>
      <MarketingTabBar active={active} onNavigate={onNavigate} />
      <FilterRow property={property} properties={properties} onPropertyChange={onPropertyChange} onCompare={onCompare}
        range={range} onRangeChange={onRangeChange} onDownload={onDownload} />
    </div>
  )
}
