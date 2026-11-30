import { ArrowDown, ArrowUp } from 'lucide-react'
import { C } from '../theme'

// How a card's figure moved (shared/utils comparison): an arrow and a color
// only when it really moved.
export default function Delta({ change }) {
  const color = change.good === null ? C.gray500 : change.good ? C.emerald600 : C.red500
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 2, fontSize: 11, fontWeight: 600, color, whiteSpace: 'nowrap' }}>
      {change.dir > 0 && <ArrowUp size={11} aria-label="Up" />}
      {change.dir < 0 && <ArrowDown size={11} aria-label="Down" />}
      {change.text}
    </span>
  )
}
