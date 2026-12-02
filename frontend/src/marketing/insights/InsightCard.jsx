import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import InsightAnalysisModal from './InsightAnalysisModal'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'
import { SEVERITY_COLOR, priorityLine } from './severity'

// One finding: its title, the priority in plain colored words, the summary,
// Read More - a row between hairlines, nothing boxed.
export default function InsightCard({ insight, onNavigate, onViewMetric }) {
  const clickable = (!!insight.tab && !!onNavigate) || (!!insight.metricKey && !!onViewMetric)
  const [showDetails, setShowDetails] = useState(false)

  function handleView() {
    if (insight.metricKey && onViewMetric) onViewMetric(insight.metricKey)
    else if (insight.tab && onNavigate) onNavigate(insight.tab)
  }

  const link = { display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: FS.label, fontWeight: 500, cursor: 'pointer', padding: 0 }
  return (
    <div style={{ borderTop: '1px solid ' + C.gray100, padding: '14px 0' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
        <h3 style={{ fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: 0 }}>{insight.title}</h3>
        {clickable && (
          <button type="button" onClick={handleView} aria-label={`View ${insight.title}`} style={{ ...link, color: C.gray500, flexShrink: 0 }}>
            View<ChevronRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <div style={{ fontSize: FS.label, fontWeight: 500, color: SEVERITY_COLOR[insight.severity], margin: '2px 0 6px' }}>{priorityLine(insight)}</div>
      <p style={{ fontSize: FS.body, color: C.gray700, lineHeight: 1.45, margin: '0 0 6px', maxWidth: 820 }}>{insight.summary}</p>
      <button type="button" onClick={() => setShowDetails(true)} style={{ ...link, color: C.emerald700 }}>Read More</button>
      {showDetails && <InsightAnalysisModal insight={insight} onClose={() => setShowDetails(false)} />}
    </div>
  )
}
