import { Sparkles } from 'lucide-react'
import InsightCard from './InsightCard'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

// The Analyst's findings as a list: a heading, one quiet line of counts, then
// one row per finding with hairlines between - no card, no chips, no colored
// bars (Neil, 11/17/2026). The rules behind them are insightEngine.js.
export default function InsightsPanel({ insights, onNavigate, onViewMetric }) {
  const counts = insights.reduce((acc, i) => ({ ...acc, [i.severity]: (acc[i.severity] || 0) + 1 }), {})
  const parts = ['High', 'Medium', 'Low'].filter((s) => counts[s]).map((s) => `${counts[s]} ${s.toLowerCase()}`)

  return (
    <section aria-label="Marketing Analyst" style={{ marginBottom: 16 }}>
      <h2 style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '0 0 4px' }}>
        <Sparkles size={16} style={{ color: C.purple500 }} aria-hidden="true" />
        Marketing Analyst
      </h2>
      <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 8px' }}>
        {insights.length === 0
          ? 'No notable changes this period - performance is holding steady across every connected source.'
          : `${insights.length} ${insights.length === 1 ? 'finding' : 'findings'} - ${parts.join(', ')}`}
      </p>
      {insights.map((insight) => (
        <InsightCard key={insight.id} insight={insight} onNavigate={onNavigate} onViewMetric={onViewMetric} />
      ))}
    </section>
  )
}
