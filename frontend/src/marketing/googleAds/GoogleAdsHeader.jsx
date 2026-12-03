import { Download } from 'lucide-react'
import DateRangePicker from '../shared/DateRangePicker'
import PropertyFilter from '../shared/PropertyFilter'
import MarketingTabBar from '../shared/MarketingTabBar'
import ScopeBadge from '../shared/ScopeBadge'
import { ALL_PROPERTIES } from '../shared/facilities'
import { FS } from '../../lib/typeScale'
import { useMoney } from './format'
import { C } from '../theme'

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
  // Editors only (the Marketing editor grant saves budgets); absent = no button.
  onSetBudget,
  dates,
}) {
  const money = useMoney()
  const pct = monthlyBudget > 0 ? (monthSpend / monthlyBudget) * 100 : 0
  const spentColor = pct >= 100 ? C.red600 : pct >= 90 ? C.amber700 : C.emerald700

  return (
    <div style={{ marginBottom: 20 }}>
      <MarketingTabBar active="google-ads" onNavigate={onNavigate} alerts={alerts} insights={insights} onClearAlert={onClearAlert} />

      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginTop: 16, gap: 16, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 320px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <ScopeBadge label={property === ALL_PROPERTIES ? 'All Properties' : property} />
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
          <p style={{ fontSize: FS.body, color: C.gray500, margin: 0 }}>
            Track, optimize, and analyze your Google Ads performance across all storage facilities.
          </p>
        </div>

        <div className="mktg-header-actions">
          <button
            onClick={onDownload}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13, fontWeight: 500, color: C.gray600, background: C.white }}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
            onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
          >
            <Download size={13} />
            Download Report
          </button>
          <DateRangePicker range={range} onChange={onRangeChange} {...dates} />
          <PropertyFilter value={property} options={properties} onChange={onPropertyChange} onCompare={onCompare} />
        </div>
      </div>
    </div>
  )
}
