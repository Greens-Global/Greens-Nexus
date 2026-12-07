import { Download } from 'lucide-react'
import MarketingTabBar from '../shared/MarketingTabBar'
import MarketingFilters from '../shared/MarketingFilters'
import MoreMenu from '../shared/MoreMenu'
import { formatCurrency } from './utils'
import { C } from '../theme'

// Ad Performance's top: ONE row - Location and date on the left, the page's
// actions and the module's on the right (Neil, 12/04/2026: no title block, no
// "Connected to Google" line, no wasted space). The budget is one quiet line
// under it, colored only when it needs attention.
export default function GoogleAdsHeader({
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
  monthlyBudget = 0,
  monthSpend = 0,
  dates,
  actions = null,
  more = [],
  note = null,
}) {
  const pct = monthlyBudget > 0 ? (monthSpend / monthlyBudget) * 100 : 0
  const isOver = monthlyBudget > 0 && pct >= 100
  const isWarning = monthlyBudget > 0 && pct >= 90 && pct < 100
  const budgetColor = isOver ? C.red600 : isWarning ? C.amber700 : C.gray500
  const budgetLine = monthlyBudget > 0
    ? `${formatCurrency(monthSpend)} of the ${formatCurrency(monthlyBudget)} monthly budget spent this month (${pct.toFixed(0)}%)${isOver ? ' - used up' : isWarning ? ' - nearly used up' : ''}.`
    : 'No monthly budget set'

  return (
    <MarketingTabBar
      active="google-ads"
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
          {actions}
          <MoreMenu items={[{ label: 'Download Report', Icon: Download, onClick: onDownload }, ...more]} />
        </>
      )}
      note={(
        <p style={{ margin: '8px 0 0', fontSize: 13, color: C.gray500 }}>
          <span style={{ color: budgetColor, fontWeight: isOver || isWarning ? 500 : 400 }}>{budgetLine}</span>
          {note}
        </p>
      )}
    />
  )
}
