import MarketingTabs from './MarketingTabs'
import ManageButton from './ManageButton'
import AlertsBell from './AlertsBell'
import AiAnalystButton from './AiAnalystButton'

// The top of every Marketing page is ONE row (Neil, 12/04/2026: "the upper
// part of the page ... significantly more efficient and no wasted space"):
// the common filters on the left (Location, then the date - the same place on
// every page, like Accounting's bar), the page's own buttons and the module's
// on the right. The tabs ride the top header on a computer; on a phone they
// take their own swipe row above.
export default function MarketingTabBar({ active, onNavigate, alerts, insights, onClearAlert, filters = null, actions = null, note = null }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <div className="mktg-tabbar">
        <MarketingTabs active={active} onChange={onNavigate} />
        {filters && <div className="mktg-tabbar-filters">{filters}</div>}
        <div className="mktg-tabbar-actions">
          {actions}
          {active !== 'insights' && <AiAnalystButton insights={insights} onNavigate={onNavigate} />}
          <ManageButton onNavigate={onNavigate} />
          <AlertsBell alerts={alerts} onNavigate={onNavigate} onClearAlert={onClearAlert} />
        </div>
      </div>
      {note}
    </div>
  )
}
