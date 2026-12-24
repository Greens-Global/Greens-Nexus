import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, FlaskConical, ExternalLink, GitMerge, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { useDevSite } from '../lib/devSite';
import { markDevTab } from '../lib/devTab';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { useIsMobile } from '../lib/useIsMobile';

// On a phone the bar is one thin line; the rest opens from its name.
const DevSheet = lazy(() => import('./DevSheet'));
import { formatDate } from '../lib/datetime';

// The Development Environment bar ("You Are in Dev" until Neil, 12/21/2026:
// "seems a little unprofessional") (Neil, call of 12/18/2026: "a very clear bar at the
// top ... anytime you're in dev that people don't accidentally think that
// they're in prod"; plan https://claude.ai/artifact/PLVN511e18kSZ8v9QXxQsQ).
// Fixed across the very top of the window, above the Act As bar and the news
// bar, on every screen - only where the server says it is the dev API, never
// on production. Its height goes to --nx-dev-h, which style.css adds into
// --nx-announce-h like the bars under it. No close button: it lasts as long as
// dev. The 12/21/2026 pass (Neil: "fully featured like ... New in Nexus ...
// keep it blue") gives it the news bar's look in blue and two ways on:
// Open in Production (this same page on the live site, a new tab) and, for
// those who may read the dev guard (Administrators), the alerts it held back
// in the last 7 days (routers/dev_guard.py alerts_this_week).
// It also says how many updates are on dev and not in production (the Map's own
// count, GET /nexus-map/pulls testingTotal) and marks the browser tab
// (lib/devTab.js).
export const PROD_ORIGIN = 'https://nexus.greensglobal.com';

// "7 days ago" - the exact day rides in the title.
export function copiedWords(at, now = new Date()) {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const days = Math.floor((now - d) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

export default function DevBar() {
  const { dev, copiedAt } = useDevSite();
  const barRef = useRef(null);
  const [held, setHeld] = useState(null);
  const [ahead, setAhead] = useState(null);
  const isPhone = useIsMobile('(max-width: 900px)');
  const [open, setOpen] = useState(false);

  useEffect(() => (dev ? markDevTab() : undefined), [dev]);

  // No answer (no GitHub token, an outside guest) = no count, never an error.
  useEffect(() => {
    if (!dev) return undefined;
    let live = true;
    const ask = () => api.nexusMapPulls().then((a) => { if (live && a?.testingTotal != null) setAhead(a.testingTotal); }).catch(() => {});
    ask();
    const stop = pollWhileVisible(ask, 10 * 60 * 1000);
    return () => { live = false; stop(); };
  }, [dev]);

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

  // Administrators only (the route's own gate); anyone else gets a 403 and
  // simply sees no count.
  useEffect(() => {
    if (!dev) return undefined;
    let live = true;
    api.getDevGuard(1).then((g) => { if (live) setHeld(Number(g?.alertsThisWeek) || 0); }).catch(() => {});
    return () => { live = false; };
  }, [dev]);

  if (!dev) return null;
  const when = copiedWords(copiedAt);
  const data = when
    ? <span title={`Copied from production ${formatDate(copiedAt)}`}>Data copied {when}.</span>
    : 'Data not copied from production yet.';
  const openProd = () => {
    const { pathname, search, hash } = window.location;
    window.open(PROD_ORIGIN + pathname + search + hash, '_blank', 'noopener');
  };
  const openHeld = () => window.dispatchEvent(new CustomEvent('nexus:navigate',
    { detail: { view: 'admin-console', sub: 'access:dev-testers' } }));
  // The Release tab for a Super Administrator, the Map's Changes for the rest.
  const openAhead = () => window.dispatchEvent(new CustomEvent('nexus:navigate',
    { detail: { view: 'whats-new', sub: 'release' } }));

  return (
    <div ref={barRef} role="region" aria-label="Development Environment" className="nx-dev-bar">
      <div className="nx-dev-row">
        <FlaskConical size={16} aria-hidden="true" className="nx-dev-icon" />
        {isPhone ? (
          <button type="button" className="nx-dev-label nx-dev-more" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}>
            <span>Development Environment</span><ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : <b className="nx-dev-label">Development Environment</b>}
        <span className="nx-dev-rule" aria-hidden="true" />
        <p className="nx-dev-text">
          What you enter stays in dev. Alerts reach only Dev Testers. {data}
        </p>
        {ahead > 0 && (
          <button type="button" className="nx-dev-btn is-quiet" onClick={openAhead}
            title="Updates on the dev site that are not in production yet - see them on What's New">
            <GitMerge size={14} aria-hidden="true" />{ahead} {ahead === 1 ? 'Update' : 'Updates'} Not in Production
          </button>
        )}
        {held > 0 && (
          <button type="button" className="nx-dev-btn is-quiet" onClick={openHeld}
            title="Email, Teams and phone alerts dev did not send in the last 7 days - see them under Settings > People & Access">
            <ShieldCheck size={14} aria-hidden="true" />{held} {held === 1 ? 'Alert' : 'Alerts'} Held This Week
          </button>
        )}
        <button type="button" className="nx-dev-btn" onClick={openProd} aria-label="Open This Page in Production">
          <span className="nx-dev-btn-word">Open in Production</span><ExternalLink size={14} aria-hidden="true" />
        </button>
      </div>
      {isPhone && open && (
        <Suspense fallback={null}>
          <DevSheet copied={data} ahead={ahead} held={held} onAhead={openAhead} onHeld={openHeld} onProd={openProd} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
