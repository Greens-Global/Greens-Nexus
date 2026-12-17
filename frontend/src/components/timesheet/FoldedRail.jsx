import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PanelLeftOpen } from 'lucide-react';
import ReviewMark, { REVIEW_MARK } from './ReviewMark';
import { railTip } from './railFold';

// People > Time, the folded people list (Neil, 12/10/2026: "make the name list
// on the left side collapsible and only show the profile pic circle so we get a
// larger view of the time card and we can quickly swap"). The same people in
// the same order as the open list, one picture each; a click swaps the Time
// Sheet and the list stays folded. Hover or focus names the person beside the
// picture; a small red dot is a missing punch. Show Names opens the list again
// (not drawn on a window too narrow for the names - onExpand null).

export default function FoldedRail({ people, email, onPick, onExpand, avatar }) {
  const listRef = useRef(null);
  const [tip, setTip] = useState(null);   // { name, line, top, left }
  // The person on screen stays in view as ↑ ↓ step through the list.
  useEffect(() => {
    const el = listRef.current?.querySelector('[aria-current="true"]');
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [email]);
  const show = (p) => (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    setTip({ name: p.name, line: railTip(p), top: r.top + r.height / 2, left: r.right + 10 });
  };
  const hide = () => setTip(null);
  return (
    <div className="ts-rail-folded" data-testid="rail-folded">
      {/* No Show Names where the window has no room for the names (onExpand null). */}
      {onExpand && (
        <button type="button" className="ts-rail-toggle" onClick={onExpand}
          aria-label="Show Names" title="Show Names">
          <PanelLeftOpen size={16} aria-hidden="true" />
        </button>
      )}
      <div ref={listRef} className="ts-rail-faces nx-scroll" role="list" aria-label="People" onScroll={hide}>
        {!people.length && <div className="ts-rail-none">Nobody</div>}
        {people.map(p => {
          const sel = p.email === email;
          const line = railTip(p);
          return (
            <div key={p.email} role="listitem" className="ts-rail-face-row">
              <button type="button" className={`ts-rail-face${sel ? ' is-on' : ''}`}
                aria-current={sel ? 'true' : undefined}
                aria-label={line ? `${p.name}, ${line}` : p.name}
                onClick={() => { hide(); onPick(p); }}
                onMouseEnter={show(p)} onMouseLeave={hide} onFocus={show(p)} onBlur={hide}>
                {avatar(p, 34)}
                {p.missing > 0 && <span className="ts-rail-dot" aria-hidden="true" />}
                {REVIEW_MARK[p.review] && <span className="ts-rail-rv" aria-hidden="true"><ReviewMark status={p.review} /></span>}
              </button>
            </div>
          );
        })}
      </div>
      {tip && createPortal(
        <div className="ts-rail-tip" role="tooltip" style={{ top: tip.top, left: tip.left }}>
          <b>{tip.name}</b>
          {tip.line && <span>{tip.line}</span>}
        </div>, document.body)}
    </div>
  );
}
