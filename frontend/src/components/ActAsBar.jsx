import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LogOut, Users } from 'lucide-react';
import { useRole } from '../contexts/RoleContext';
import { formatTime } from '../lib/datetime';
import { titleFor } from '../lib/actAsTitle';
import { leftWords, useTimeLeft } from '../lib/actAsEnd';
import LoadingButton from '../ui/LoadingButton';
import ActAsEnded from './ActAsEnded';
import { ActAsFinder } from './ToolsMenu';

// The Act As bar (Neil, 12/02/2026: "a full width bar at the top of the
// screen similar to the new in nexus bar but it should remain at the top of
// the screen and very clear so we know we are acting as"). While a session
// is open it is fixed across the very top of the window - above the left
// menu, the header and the New in Nexus bar - on EVERY screen, PDF Tools with
// a file open included (it used to live inside the top header, which PDF
// Tools hides). Solid live accent (DESIGN.md "Live accent": Act As is a live
// mode; cobalt for an orange / red brand through --wk-live-bar), white words,
// one white Exit Act As button (orange is never a button). It has no close
// button: it lasts as long as the session.
//
// Switch Person (Neil, 12/02/2026: "I do like the switch person function")
// opens the profile menu's own Act As finder in a panel under the bar, in
// its switching mode: the list is the REAL person's, and a pick ends this
// session and starts the next in one step (RoleContext switchActAs).
//
// The end (Neil, 12/30/2026: "show that it is expiring soon without being
// obnoxious"): for the last five minutes the end time becomes "Ends in 4
// minutes" with Keep Acting beside it - words that change once a minute, no
// popup, no sound, nothing that moves. When the time is up the bar and the
// tab's title go at once and ActAsEnded asks whose account to go on in.
//
// Its height goes to --nx-actas-h; style.css adds it to the news bar's into
// --nx-announce-h, which the menu, the header and every full-height screen
// already follow. The browser tab's title starts with "Acting As <name> - "
// for as long as it shows.
function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

export default function ActAsBar() {
  const { actingAs: session, actAsRefused, stopActAs, keepActingAs } = useRole();
  const { over, minutes } = useTimeLeft(session?.expiresAt || '');
  const ended = !!session && (over || !!actAsRefused);
  const actingAs = ended ? null : session;                 // nothing here says "Acting As" a moment longer than it is true
  const [failed, setFailed] = useState('');
  const [stopping, setStopping] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const barRef = useRef(null);
  const popRef = useRef(null);
  const switchRef = useRef(null);
  const name = session?.targetName || session?.targetEmail || '';
  const first = String(name).trim().split(/\s+/)[0] || name;
  const soon = minutes ? leftWords(minutes) : '';
  const ends = actingAs?.expiresAt && !soon ? formatTime(actingAs.expiresAt) : '';

  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = barRef.current;
    if (!actingAs || !el) return undefined;
    const set = () => root.style.setProperty('--nx-actas-h', `${el.offsetHeight}px`);
    set();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.removeProperty('--nx-actas-h'); };
  }, [actingAs]);

  // The tab says it too. Anything that retitles the page later (a recorder's
  // flash) gets the prefix put back; leaving restores the plain title.
  useEffect(() => {
    if (!actingAs || !name) return undefined;
    const plain = document.title;
    const apply = () => {
      const next = titleFor(name, document.title);
      if (next !== document.title) document.title = next;
    };
    apply();
    const titleEl = document.querySelector('title');
    const mo = titleEl && typeof MutationObserver !== 'undefined' ? new MutationObserver(apply) : null;
    mo?.observe(titleEl, { childList: true, characterData: true, subtree: true });
    return () => { mo?.disconnect(); document.title = plain; };
  }, [actingAs, name]);

  // The panel closes on Escape and on a click anywhere outside it.
  useEffect(() => {
    if (!switchOpen) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setSwitchOpen(false);
      switchRef.current?.focus();
    };
    const onDown = (e) => {
      if (popRef.current?.contains(e.target) || switchRef.current?.contains(e.target)) return;
      setSwitchOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [switchOpen]);

  if (ended) return <ActAsEnded name={name} first={first} expiresAt={session.expiresAt} onBack={stopActAs} onKeep={keepActingAs} />;
  if (!actingAs) return null;

  const exit = async () => {
    setStopping(true);
    try { await stopActAs(); } finally { setStopping(false); }
  };

  const keep = async () => {
    setFailed('');
    try { await keepActingAs(); } catch (e) { setFailed(e?.message || 'Could not start it again.'); throw e; }
  };

  return (
    <div ref={barRef} role="region" aria-label="Acting As" className="nx-actas-bar">
      <div className="nx-actas-row">
        <span className="nx-actas-avatar" aria-hidden="true">{initials(name)}</span>
        <span className="nx-actas-label nx-actas-long">Acting As</span>
        <span className="nx-actas-rule nx-actas-long" aria-hidden="true" />
        <p className="nx-actas-text">
          <span className="nx-actas-long">
            <b>{name}</b>
            {actingAs.targetEmail && actingAs.targetEmail !== name && <span className="nx-actas-dim"> {actingAs.targetEmail}</span>}
            {` - everything you do is recorded as ${first}'s.`}
            {ends && ` Ends ${ends}.`}
          </span>
          <span className="nx-actas-short">
            Acting as <b>{name}</b>
            <span className="nx-actas-dim nx-actas-line">{`Recorded as ${first}'s${ends ? ` - ends ${ends}` : ''}`}</span>
          </span>
        </p>
        {soon && <span className="nx-actas-soon" role="status">{failed || soon}</span>}
        {soon && <LoadingButton className="nx-actas-switch nx-actas-keep" onClick={keep} disabled={stopping} busyLabel="Starting…" doneLabel="Started">Keep Acting</LoadingButton>}
        <button type="button" ref={switchRef} className="nx-actas-switch" onClick={() => setSwitchOpen((o) => !o)}
          disabled={stopping} aria-label="Switch Person" aria-expanded={switchOpen} aria-haspopup="dialog">
          <Users size={15} aria-hidden="true" />
          <span className="nx-actas-long">Switch Person</span>
        </button>
        <button type="button" className="nx-actas-exit" onClick={exit} disabled={stopping} aria-label="Exit Act As">
          <LogOut size={15} aria-hidden="true" />
          {stopping ? 'Exiting…' : (
            <>
              <span className="nx-actas-long">Exit Act As</span>
              <span className="nx-actas-short">Exit</span>
            </>
          )}
        </button>
      </div>
      {switchOpen && (
        <div ref={popRef} className="header-user-dropdown nx-actas-pop" role="dialog" aria-label="Switch Person">
          <ActAsFinder switching onBack={() => setSwitchOpen(false)} />
        </div>
      )}
    </div>
  );
}
