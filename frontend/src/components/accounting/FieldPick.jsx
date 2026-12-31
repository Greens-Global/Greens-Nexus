import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { glMatches, useDimension, useGlAccounts, usePartners } from './AmaReclass';
import { AMA_GL_PICKER_LIMIT } from './assumptions';
import { bestFirst } from './entryEditor/entryModel';

// One field's new value, typed where it stands (Neil, 12/22/2026): the box
// takes the place of the words, the list drops from it, a pick ends it. The
// line's slide-out and the journal entry's cells use the same box. The list
// is drawn over the page, so no table ever cuts it off or grows a scroll bar
// for it.

const plain = (v) => String(v || '').toLowerCase();
const hits = (o, q) => !q || q.split(/\s+/).filter(Boolean).every((w) => plain(`${o.id} ${o.name}`).includes(w));

/** `given` = a list the caller read itself: {list, error}, null while it is on its way. */
export function useChoices(source, q, skip, given) {
  const partner = source === 'vendor' || source === 'customer';
  const partners = usePartners(partner ? source : '', q);
  const gl = useGlAccounts(source === 'gl');
  const dim = useDimension(source, !partner && source !== 'gl' && given === undefined);
  return useMemo(() => {
    if (given !== undefined) return { list: bestFirst((given?.list || []).filter((o) => hits(o, plain(q.trim()))), q), error: given?.error || '', loading: given === null };
    if (source === 'gl') return { list: bestFirst(glMatches(gl?.accounts, q, { skip, limit: Infinity }), q).slice(0, AMA_GL_PICKER_LIMIT), error: gl?.error || '', loading: gl === null };
    if (partner) return { list: bestFirst(partners.list.map((p) => ({ id: String(p.id), name: p.displayName || p.name || '' })), q), error: partners.error, loading: partners.loading };
    return { list: bestFirst((dim?.list || []).filter((o) => !skip.has(o.id) && hits(o, plain(q.trim()))), q).slice(0, AMA_GL_PICKER_LIMIT), error: dim?.error || '', loading: dim === null };
  }, [source, partner, partners, gl, dim, q, skip, given]);
}

const NONE = new Set();

/** A search box for one of the line's fields. `onPick({id, name})`, `onDone()` when it is left. */
export function FieldPick({ source, label, skip = NONE, onPick, onDone }) {
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const [box, setBox] = useState(null);
  const [at, setAt] = useState(null);
  const { list, error, loading } = useChoices(source, q, skip);
  useEffect(() => { box?.focus({ preventScroll: true }); }, [box]);
  useEffect(() => {
    if (!box) return undefined;
    const place = () => {
      const r = box.getBoundingClientRect();
      const below = window.innerHeight - r.bottom;
      const up = below < 240 && r.top > below;
      const width = Math.min(Math.max(r.width, 300), window.innerWidth - 16);
      setAt({ left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), width, ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [box]);
  const pick = (o) => { onPick(o); onDone(); };
  const keys = (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, list.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (list[hi]) pick(list[hi]); }
    else if (e.key === 'Escape') onDone();
  };
  const typed = q.trim();
  const drop = at && (
    <div role="listbox" aria-label={`${label} choices`} className="acct-pick-list" onMouseDown={(e) => e.preventDefault()} onClick={(e) => e.stopPropagation()}
      style={{ left: at.left, width: at.width, ...(at.top != null ? { top: at.top } : { bottom: at.bottom }) }}>
      {loading ? <div className="nx-skel" style={{ height: 30, margin: 8 }} />
        : error ? (
          <div style={{ padding: 8, display: 'grid', gap: 6 }}>
            <span style={{ color: 'var(--text-secondary)' }}>{error}</span>
            {typed && source !== 'gl' && <button type="button" className="secondary-btn" onClick={() => pick({ id: typed, name: '' })} style={{ justifySelf: 'start', fontSize: 13, height: 28, padding: '0 10px' }}>Use {typed} As The ID</button>}
          </div>
        ) : !list.length ? <div style={{ padding: 8, color: 'var(--text-muted)' }}>Nothing matches{typed ? ` "${typed}"` : ''}.</div>
          : list.map((o, i) => (
            <div key={o.id} role="option" aria-selected={i === hi} tabIndex={-1} onMouseEnter={() => setHi(i)} onClick={() => pick(o)}>
              <span className="acct-code">{o.id}</span>{o.name}
            </div>
          ))}
    </div>
  );
  return (
    <>
      <input ref={setBox} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-label={label} autoComplete="off" spellCheck={false} className="acct-pick-box"
        value={q} placeholder={`Search ${label === 'Project-Job' ? 'Project-Jobs' : `${label === 'GL Account' ? 'GL account' : label.toLowerCase()}s`}`}
        onChange={(e) => { setQ(e.target.value); setHi(0); }} onKeyDown={keys} onBlur={() => setTimeout(onDone, 120)} onClick={(e) => e.stopPropagation()} />
      {typeof document !== 'undefined' && drop ? createPortal(drop, document.body) : null}
    </>
  );
}

/** The memo, typed where it stands: Enter or leaving the box keeps it, Escape drops it. */
export function MemoBox({ value, onKeep, onDone, label = 'Memo' }) {
  const [v, setV] = useState(value);
  const [box, setBox] = useState(null);
  const [off, setOff] = useState(false);
  useEffect(() => { box?.focus({ preventScroll: true }); box?.select?.(); }, [box]);
  const end = (keep) => { if (off) return; setOff(true); if (keep) onKeep(v); onDone(); };
  return (
    <input ref={setBox} type="text" aria-label={label} className="acct-pick-box" value={v} maxLength={1000} placeholder="Type a memo"
      onChange={(e) => setV(e.target.value)} onBlur={() => end(true)} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') end(true); else if (e.key === 'Escape') end(false); }} />
  );
}
