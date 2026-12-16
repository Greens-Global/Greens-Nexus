// Task Module - "Extended N times" next to a due date (Neil, Sep 24).
//
// Once is yellow, twice orange, three or more red. It is a fact about the task,
// not a verdict on anyone: hovering shows every move - when, from what, to what,
// and who made it - so "extended 3 times" never has to be taken on trust. The
// count itself is kept by the server (backend task_due.py); this only reads it.
import { dueHistoryLines } from './dueHistory';

// Tints ride on the solid color so the pill reads in light and dark themes.
const LEVELS = [
  { color: '#ca8a04' },   // 1 - yellow
  { color: '#ea580c' },   // 2 - orange
  { color: '#dc2626' },   // 3+ - red
];

function extensionColor(count) {
  if (!count) return null;
  return LEVELS[Math.min(count, 3) - 1].color;
}

function timesLabel(n) {
  return n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`;
}

/**
 * compact - plain colored words beside the date in a dense list / board cell
 * ("extended twice"; Neil, 12/16/2026 - it was a yellow "Ext 2x" pill, which
 * the 11/17 look rule retired); the full "Extended twice" where there is room.
 */
export default function DueBadge({ task, count, nameOf, compact = false, style }) {
  const n = count ?? task?.dueExtensionCount ?? 0;
  if (!n) return null;
  const color = extensionColor(n);
  const lines = task ? dueHistoryLines(task, nameOf).filter((h) => h.extension).map((h) => h.text) : [];
  const title = [`Due date extended ${timesLabel(n)}`, ...lines].join('\n');
  return (
    <span title={title} aria-label={`Due date extended ${timesLabel(n)}`} style={{
      display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap', flexShrink: 0,
      cursor: 'help', lineHeight: 1.4, color,
      ...(compact
        ? { fontSize: 11, fontWeight: 500 }
        : { padding: '2px 8px', borderRadius: 999, fontSize: 12, fontWeight: 700, background: `${color}1f`, border: `1px solid ${color}59` }),
      ...style,
    }}>
      {compact ? `extended ${timesLabel(n)}` : `Extended ${timesLabel(n)}`}
    </span>
  );
}
