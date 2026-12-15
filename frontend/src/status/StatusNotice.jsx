// Nexus Status where people work (Neil, 12/10/2026).
//
//   StatusLine    the one quiet line at the top of a module a live post names
//                 (or a window that starts within a day), and on every screen
//                 of the people a location or job post told. Hide puts it
//                 away until the post's next update.
//   StatusNotice  the Help panel and the ticket form: every open incident,
//                 one line each, with Me Too - so nobody files a ticket for
//                 what IT already knows. It took over from Known Issues.
//   MeToo         count me in; one "Fixed" bell comes when it is resolved.
//
// The 11/17 look: words in their color and hairlines - no box, no tint, no
// colored edge, no pill.
import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleSlash, Info, Wrench, X } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { applyMeToo, useStatus } from './statusStore';
import { LEVELS, forView, lastUpdate, levelOf, oneLine, postWords, whereWords } from './statusModel';

const ICONS = { down: CircleSlash, slow: CircleAlert, maintenance: Wrench, info: Info };

export function MeToo({ post, compact = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (post?.kind !== 'incident' || post.phase !== 'open') return null;
  const press = async () => {
    setBusy(true); setError('');
    try { applyMeToo(await api.statusMeToo(post.id, !post.mine)); } catch (e) { setError(e?.message || 'Could not save that.'); } finally { setBusy(false); }
  };
  const others = Math.max(0, (post.meToo || 0) - (post.mine ? 1 : 0));
  const count = others ? `${others} ${others === 1 ? 'person has' : 'people have'} this too.` : '';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
      {post.mine ? (
        <>
          <span style={{ fontSize: 13, color: 'var(--ink)' }}>You are counted - we will tell you when it is fixed.</span>
          <button type="button" onClick={press} disabled={busy} style={LINK}>Undo</button>
        </>
      ) : (
        <button type="button" className="secondary-btn" onClick={press} disabled={busy}
          style={compact ? { padding: '3px 10px', fontSize: 12 } : { padding: '4px 12px', fontSize: 13 }}
          title="Tell IT this affects you too. You get one bell when it is fixed.">Me Too</button>
      )}
      {count && <span style={{ fontSize: 12, color: 'var(--muted)' }}>{count}</span>}
      {error && <span role="alert" style={{ fontSize: 12, color: 'var(--dk-red-ink, #dc2626)' }}>{error}</span>}
    </span>
  );
}
const LINK = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--nx-blue-ink, #2563eb)', cursor: 'pointer' };

function Mark({ level, size = 15 }) {
  const Icon = ICONS[level] || Info;
  return <Icon size={size} aria-hidden="true" style={{ color: LEVELS[level].color, flexShrink: 0, marginTop: 2 }} />;
}

/** The Help panel and the ticket form. */
export function StatusNotice({ style }) {
  const { isExternal } = useRole() || {};
  const { snap } = useStatus(!isExternal);
  if (isExternal) return null;
  const shown = (snap.open || []);
  if (!shown.length) return null;
  return (
    <div role="status" aria-label="Known Issues" style={{ display: 'flex', flexDirection: 'column', margin: '0 0 12px', ...style }}>
      {shown.map((i, idx) => {
        const lv = levelOf(i);
        return (
          <div key={i.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '8px 0', borderTop: idx ? '1px solid var(--line)' : 'none',
            fontSize: 13, lineHeight: 1.45, color: 'var(--ink)' }}>
            <Mark level={lv} size={14} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div>
                <b>Known Issue: {i.title}</b> <span style={{ color: LEVELS[lv].color, fontWeight: 600 }}>{LEVELS[lv].word}</span>
                {whereWords(i, snap) ? <span style={{ color: 'var(--muted)' }}> - {whereWords(i, snap)}</span> : null}
                {lastUpdate(i)?.body ? ` - ${oneLine(lastUpdate(i).body, 120)}` : ''}
                <span style={{ color: 'var(--muted)' }}> No need to file a ticket for this.</span>
              </div>
              <div style={{ marginTop: 4 }}><MeToo post={i} compact /></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Hidden lines are kept per post with the number of updates seen, so the
// next update brings the line back.
const HIDE_KEY = 'nx-status-hidden';
const readHidden = () => { try { return JSON.parse(localStorage.getItem(HIDE_KEY) || '{}') || {}; } catch { return {}; } };
const seenMark = (i) => `${(i.updates || []).length}|${i.phase}`;

/** The line at the top of a module a live post names. */
export function StatusLine({ view, onOpen }) {
  const { isExternal } = useRole() || {};
  const { snap } = useStatus(!isExternal);
  const [hidden, setHidden] = useState(readHidden);
  const ref = useRef(null);
  const posts = isExternal || !view || view === 'whats-new' ? [] : forView(view, snap).filter((i) => hidden[i.id] !== seenMark(i));
  const shown = posts.length > 0;
  // The full-height modules (Tickets, Tasks - `.viewport-flush`) take the
  // line's height off their own, as they do the priority notice's.
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    if (!shown || !el) return undefined;
    const set = () => root.style.setProperty('--nx-status-h', `${Math.round(el.getBoundingClientRect().height) + 8}px`);
    set();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(set) : null;
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.removeProperty('--nx-status-h'); };
  }, [shown]);
  if (!shown) return null;
  const hide = (i) => {
    const next = { ...readHidden(), [i.id]: seenMark(i) };
    // Keep only posts still on the page.
    const live = new Set([...(snap.open || []), ...(snap.planned || [])].map((x) => x.id));
    Object.keys(next).forEach((k) => { if (!live.has(k)) delete next[k]; });
    try { localStorage.setItem(HIDE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    setHidden(next);
  };
  return (
    <div ref={ref} role="status" aria-label="Nexus Status" data-nx-status-line="" className="nx-hdr-strip"
      style={{ display: 'flex', flexDirection: 'column', margin: '0 0 8px', borderBottom: '1px solid var(--line)' }}>
      {posts.map((i, idx) => {
        const lv = levelOf(i);
        return (
          <div key={i.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 2px', borderTop: idx ? '1px solid var(--line)' : 'none', fontSize: 13, lineHeight: 1.45 }}>
            <Mark level={lv} />
            <div style={{ flex: 1, minWidth: 0, color: 'var(--ink)' }}>
              <span style={{ color: LEVELS[lv].color, fontWeight: 700 }}>{i.kind === 'planned' ? 'Planned Work' : LEVELS[lv].word}</span>{' '}
              <b>{i.title}</b>
              {whereWords(i, snap) ? <span style={{ color: 'var(--ink)' }}> - {whereWords(i, snap)}</span> : null}
              <span style={{ color: 'var(--muted)' }}> - {postWords(i)}</span>{' '}
              <button type="button" onClick={() => onOpen?.(i)} style={LINK}>Details</button>
              {i.kind === 'incident' && <span style={{ marginLeft: 10 }}><MeToo post={i} compact /></span>}
            </div>
            <button type="button" onClick={() => hide(i)} aria-label={`Hide until the next update: ${i.title}`} title="Hide until the next update"
              style={{ border: 'none', background: 'none', padding: 2, color: 'var(--muted)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>
              <X size={15} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** What's New > Latest: one line while anything is being worked on, so the
 *  page people check first says it, with the way to the Status tab. */
export function StatusSummary({ onOpen }) {
  const { isExternal } = useRole() || {};
  const { snap } = useStatus(!isExternal);
  if (isExternal || !onOpen) return null;
  const live = [...(snap.open || []), ...(snap.planned || []).filter((p) => p.phase === 'in_progress')];
  if (!live.length) return null;
  const worst = live.reduce((w, i) => (LEVELS[levelOf(i)].rank > LEVELS[w].rank ? levelOf(i) : w), 'info');
  const names = live.slice(0, 2).map((i) => i.title).join('; ');
  return (
    <div role="status" aria-label="Nexus Status" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '0 0 10px', marginBottom: 12,
      borderBottom: '1px solid var(--line)', fontSize: 13, lineHeight: 1.45, color: 'var(--ink)' }}>
      <Mark level={worst} />
      <span>
        <span style={{ color: LEVELS[worst].color, fontWeight: 700 }}>Being worked on:</span> {names}
        {live.length > 2 ? ` and ${live.length - 2} more` : ''}.{' '}
        <button type="button" onClick={onOpen} style={LINK}>See Status</button>
      </span>
    </div>
  );
}
