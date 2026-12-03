import InsightCard from './InsightCard'
import { SkeletonBlocks } from '../../components/AsyncState'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

// Findings (Neil, 12/02/2026; the Marketing Analyst before): a heading, one
// quiet line saying what they cover, one line of counts, then one row per
// finding with hairlines between - no card, no chips, no colored bars, no AI
// wording. The rules behind them are insightEngine.js, over connected sources
// only. `connected` = some source has figures; `scope` = what they cover.
// While the Cubby report loads the rows are a skeleton; when it fails the
// findings say so (Retry) and go on with the Google sources alone.
export default function InsightsPanel({ insights, onNavigate, onViewMetric, scope, connected, loading = false, loadError = false, onRetry }) {
  const counts = insights.reduce((acc, i) => ({ ...acc, [i.severity]: (acc[i.severity] || 0) + 1 }), {})
  const parts = ['High', 'Medium', 'Low'].filter((s) => counts[s]).map((s) => `${counts[s]} ${s.toLowerCase()}`)
  const quiet = { fontSize: FS.body, color: C.gray500, margin: '0 0 8px' }

  return (
    <section aria-label="Findings" style={{ marginBottom: 16 }}>
      <h2 style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '0 0 4px' }}>Findings</h2>
      {loading ? (
        <SkeletonBlocks count={3} height={48} />
      ) : (
        <>
          {scope && <p style={quiet}>{scope}</p>}
          {loadError && (
            <p style={{ ...quiet, color: C.gray700 }}>
              The Cubby figures could not load, so leads are left out.{' '}
              {onRetry && <button type="button" onClick={onRetry} style={{ color: C.emerald700, fontWeight: 500, fontSize: FS.body, cursor: 'pointer' }}>Retry</button>}
            </p>
          )}
          {(insights.length > 0 || !loadError) && (
            <p style={{ ...quiet, color: insights.length ? C.gray500 : C.gray700 }}>
              {insights.length > 0
                ? `${insights.length} ${insights.length === 1 ? 'finding' : 'findings'} - ${parts.join(', ')}`
                : connected
                  ? 'Nothing notable to report - no figure moved enough to call out.'
                  : 'Nothing to report yet. Findings appear here once Cubby, Google Ads or Business Profile have figures for this range.'}
            </p>
          )}
          {insights.map((insight) => (
            <InsightCard key={insight.id} insight={insight} onNavigate={onNavigate} onViewMetric={onViewMetric} />
          ))}
        </>
      )}
    </section>
  )
}
