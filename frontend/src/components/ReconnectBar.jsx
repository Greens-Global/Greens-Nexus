// "Service is reconnecting": the red line across the very top while the API does
// not answer. Fixed, so the page has to make room for it - by its measured
// height (--nx-down-h, which style.css adds into --nx-announce-h with the other
// top bars), never a number: on a phone the words take two lines, and the 34px
// the page moved down left the bar over the menu, the bolt and the bell
// (01/01/2027).
import { useLayoutEffect, useRef } from 'react';
import OutsideStatus from '../status/OutsideStatus';

export default function ReconnectBar({ active }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!active || !el) return undefined;
    const set = () => root.style.setProperty('--nx-down-h', `${el.offsetHeight}px`);
    set();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.removeProperty('--nx-down-h'); };
  }, [active]);

  if (!active) return null;
  return (
    <div ref={ref} role="status" className="nx-down-bar">
      <span aria-hidden="true" className="nx-down-dot" />
      <span>Service is reconnecting - data may be delayed. Retrying automatically…</span>
      {/* Nexus Status's copy outside Nexus (Neil, 12/10/2026): what IT already knows. */}
      <OutsideStatus active={active} />
    </div>
  );
}
