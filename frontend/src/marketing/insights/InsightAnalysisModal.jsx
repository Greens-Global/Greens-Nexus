import Modal from '../shared/Modal'
import { formatDate } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'
import { SEVERITY_COLOR, priorityLine } from './severity'

const body = { fontSize: FS.read, color: C.gray700, lineHeight: 1.5, margin: '0 0 12px' }
const h = { fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: '20px 0 6px' }

// A finding in full, as reading text: what happened, why, the impact, what to
// do, and its figures in one line.
export default function InsightAnalysisModal({ insight, onClose }) {
  return (
    <Modal title={insight.title} onClose={onClose} width="max-w-lg">
      <div style={{ fontSize: FS.label, fontWeight: 500, color: SEVERITY_COLOR[insight.severity], marginBottom: 12 }}>{priorityLine(insight)}</div>
      <p style={body}>{insight.whatHappened}</p>
      <p style={body}><span style={{ fontWeight: 600, color: C.gray900 }}>Why: </span>{insight.why}</p>
      <p style={body}><span style={{ fontWeight: 600, color: C.gray900 }}>Impact: </span>{insight.impact}</p>

      {insight.actions.length > 0 && (
        <>
          <h3 style={h}>Recommended Actions</h3>
          <ul style={{ margin: '0 0 12px', paddingLeft: 18 }}>
            {insight.actions.map((action, i) => <li key={i} style={{ ...body, margin: '0 0 4px' }}>{action}</li>)}
          </ul>
        </>
      )}

      {insight.metrics.length > 0 && (
        <p style={{ fontSize: FS.body, color: C.gray600, margin: '16px 0 8px' }}>
          {insight.metrics.map((m) => `${m.label}: ${m.value}`).join(' - ')}
        </p>
      )}

      <p style={{ fontSize: FS.meta, color: C.gray500, margin: 0 }}>Generated {formatDate(insight.generatedAt.slice(0, 10))}</p>
    </Modal>
  )
}
