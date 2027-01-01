// Move Up / Move Down beside a row that is dragged into place: a finger cannot
// drag an HTML5 draggable, and neither can a keyboard (phone review, 01/01/2027).
import { ArrowDown, ArrowUp } from 'lucide-react';

const style = { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 28, minHeight: 28, padding: 4 };

/** `name`: what is moved, for screen readers. `onMove(-1 | 1)`. */
export default function MoveButtons({ name, first, last, onMove, size = 14 }) {
  const one = (by, Icon, word, off) => (
    <button type="button" aria-label={`Move ${name} ${word}`} title={by < 0 ? 'Move Up' : 'Move Down'} disabled={off}
      onClick={(e) => { e.stopPropagation(); onMove(by); }} style={{ ...style, opacity: off ? 0.35 : 1, cursor: off ? 'default' : 'pointer' }}><Icon size={size} /></button>
  );
  return <span style={{ display: 'inline-flex', flexShrink: 0 }}>{one(-1, ArrowUp, 'up', first)}{one(1, ArrowDown, 'down', last)}</span>;
}
