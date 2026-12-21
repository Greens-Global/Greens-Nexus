import { useLayoutEffect, useRef } from 'react';
import { FlaskConical } from 'lucide-react';
import { useDevSite } from '../lib/devSite';
import { formatDate } from '../lib/datetime';

// The "You Are in Dev" bar (Neil, call of 12/18/2026: "a very clear bar at the
// top ... anytime you're in dev that people don't accidentally think that
// they're in prod"; plan https://claude.ai/artifact/PLVN511e18kSZ8v9QXxQsQ).
// Fixed across the very top of the window, above the Act As bar and the news
// bar, on every screen - only where the server says it is the dev API, never
// on production. Its height goes to --nx-dev-h, which style.css adds into
// --nx-announce-h like the bars under it. No button: it lasts as long as dev.
export default function DevBar() {
  const { dev, copiedAt } = useDevSite();
  const barRef = useRef(null);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = barRef.current;
    if (!dev || !el) return undefined;
    const set = () => root.style.setProperty('--nx-dev-h', `${el.offsetHeight}px`);
    set();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.removeProperty('--nx-dev-h'); };
  }, [dev]);

  if (!dev) return null;
  const copied = copiedAt ? `Copied from production ${formatDate(copiedAt)}.` : 'Not copied from production yet.';

  return (
    <div ref={barRef} role="region" aria-label="You Are in Dev" className="nx-dev-bar">
      <FlaskConical size={16} aria-hidden="true" className="nx-dev-icon" />
      <b className="nx-dev-label">You Are in Dev</b>
      <span className="nx-dev-rule" aria-hidden="true" />
      <p className="nx-dev-text">
        <span className="nx-dev-long">Changes here never reach production. Email, Teams and phone alerts go only to Dev Testers. {copied}</span>
        <span className="nx-dev-short">Nothing here reaches production.</span>
      </p>
    </div>
  );
}
