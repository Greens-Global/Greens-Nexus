import { Download } from 'lucide-react'
import MarketingTabBar from '../shared/MarketingTabBar'
import FilterRow from '../shared/FilterRow'
import MoreMenu from '../shared/MoreMenu'
import { FS } from '../../lib/typeScale'
import { useMoney } from './format'
import { C } from '../theme'

// Ad Performance's top: the module's tabs, the one filter row (Neil,
// 12/04/2026: compact, no title block) and ONE quiet line under it - where
// the figures come from, then the budget. The row carries the page's one
// standing button (`actions`, Check Against Google) and "..." for the rest
// (`moreItems`, then Download Report).
export default function GoogleAdsHeader({
  range,
  onRangeChange,
  property,
  properties,
  onPropertyChange,
  onDownload,
  onCompare,
  onNavigate,
  monthlyBudget = 0,
  monthSpend = 0,
  // Editors only (the Marketing editor grant saves budgets); absent = no button.
  onSetBudget,
  dates,
  actions = null,
  moreItems = [],
  syncNote = null,
}) {
  const money = useMoney()
  const pct = monthlyBudget > 0 ? (monthSpend / monthlyBudget) * 100 : 0
  const spentColor = pct >= 100 ? C.red600 : pct >= 90 ? C.amber700 : C.emerald700

  return (
    <div style={{ marginBottom: 20 }}>
      <MarketingTabBar active="google-ads" onNavigate={onNavigate} />
      <FilterRow property={property} properties={properties} onPropertyChange={onPropertyChange} onCompare={onCompare}
        range={range} onRangeChange={onRangeChange} dates={dates}
        note={(
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginTop: 10 }}>
            {syncNote && <span style={{ fontSize: FS.body, color: C.gray500 }}>{syncNote}</span>}
            {monthlyBudget > 0 ? (
              <span style={{ fontSize: FS.body, color: C.gray500 }}>
                Monthly budget {money(monthlyBudget, 0)} -{' '}
                <span style={{ color: spentColor }}>{money(monthSpend, 0)} spent ({pct.toFixed(0)}%)</span>
              </span>
            ) : (
              <span style={{ fontSize: FS.body, color: C.gray500 }}>No monthly budget set</span>
            )}
            {onSetBudget && (
              <button type="button" onClick={onSetBudget}
                      style={{ fontSize: FS.body, fontWeight: 500, color: C.emerald700, background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                Set Budget
              </button>
            )}
          </div>
        )}
      >
        {actions}
        <MoreMenu items={[...moreItems, onDownload && { key: 'download', label: 'Download Report', Icon: Download, onClick: onDownload }]} />
      </FilterRow>
    </div>
  )
}
