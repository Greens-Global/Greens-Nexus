import { useId, useMemo, useState } from 'react';
import { control } from './reportControls';
import { formatAmount } from './Amount';

const plain = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const LIMIT = 60;

/** The accounts a typed number or name finds: numbers that start with it
 *  first, then every account that has all the typed words somewhere. */
export function accountsFor(list, typed) {
  const q = plain(typed);
  if (!q) return list || [];
  const words = q.split(' ');
  const hits = (list || []).filter((a) => { const t = plain(`${a.code} ${a.title}`); return words.every((w) => t.includes(w)); });
  const lead = hits.filter((a) => plain(a.code).startsWith(q));
  return [...lead, ...hits.filter((a) => !lead.includes(a))];
}

const nameOf = (a) => `${a.code}${a.title ? ` ${a.title}` : ''}`;

/**
 * A GL account, typed or picked (Charmi, 12/18/2026: "we should have the
 * ability to enter the number and select the account"). `accounts`:
 * [{ code, title, balance, group, unused }], drawn under their `group` titles in
 * the order given. `none` is the row that takes the account off. Only an
 * account on the list is ever picked: words left in the box are dropped.
 */
export default function GlAccountPick({ id, accounts = [], value, onChange, none = '', disabled = false, loading = false }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const current = accounts.find((a) => a.code === value);
  const found = useMemo(() => accountsFor(accounts, q), [accounts, q]);
  const shown = useMemo(() => {
    // Typing looks across every group by best match; the open list is the groups.
    const rows = q.trim() ? found.slice(0, LIMIT) : found;
    return none && !q.trim() ? [{ code: '', title: none }, ...rows] : rows;
  }, [found, none, q]);
  const close = () => { setOpen(false); setQ(''); setHi(0); };
  const pick = (a) => { onChange(a.code); close(); };
  const move = (n) => {
    const at = Math.max(0, Math.min(shown.length - 1, n));
    setHi(at);
    document.getElementById(`${uid}-${at}`)?.scrollIntoView?.({ block: 'nearest' });
  };
  const keys = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (open) move(hi + 1); else setOpen(true); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(hi - 1); }
    else if (e.key === 'Enter' && open) { e.preventDefault(); if (shown[hi]) pick(shown[hi]); }
    // Escape closes the list, not the form behind it.
    else if (e.key === 'Escape' && open) { e.stopPropagation(); close(); }
  };
  const heading = (i) => (!q.trim() && shown[i].group && shown[i].group !== shown[i - 1]?.group ? shown[i].group : '');
  return (
    <div style={{ position: 'relative' }}>
      <input id={id} type="text" role="combobox" aria-expanded={open} aria-controls={open ? `${uid}-list` : undefined} aria-autocomplete="list" autoComplete="off" spellCheck={false}
        aria-activedescendant={open && shown[hi] ? `${uid}-${hi}` : undefined}
        value={open ? q : value ? nameOf(current || { code: value }) : ''} disabled={disabled}
        placeholder={open ? 'Type a GL number or name' : none || 'Type a GL number or name'}
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={close}
        onChange={(e) => { setQ(e.target.value); setHi(0); setOpen(true); }} onKeyDown={keys} style={{ ...control, width: '100%' }} />
      {open && (
        <div id={`${uid}-list`} role="listbox" aria-label="GL accounts" onMouseDown={(e) => e.preventDefault()}
          style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, width: 'max(100%, min(400px, 80vw))', zIndex: 5, maxHeight: 300, overflowY: 'auto', padding: '4px 0',
            background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 8, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(15, 23, 42, 0.14))' }}>
          {loading ? <div className="nx-skel" style={{ height: 30, margin: 8 }} />
            : !shown.length ? <div style={{ padding: '8px 12px', fontSize: 13, color: 'var(--text-muted)' }}>No account here matches &quot;{q.trim()}&quot;.</div>
              : shown.map((a, i) => (
                <div key={a.code || 'none'} role="presentation">
                  {heading(i) && <div role="presentation" style={{ padding: '10px 12px 4px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{heading(i)}</div>}
                  <div id={`${uid}-${i}`} role="option" tabIndex={-1} aria-selected={i === hi} onMouseEnter={() => setHi(i)} onClick={() => pick(a)}
                    style={{ display: 'flex', gap: 10, padding: '6px 12px', fontSize: 13, cursor: 'pointer', background: i === hi ? 'var(--bg-secondary)' : undefined }}>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: a.code === (value || '') ? 600 : 400 }}>{a.code ? nameOf(a) : a.title}</span>
                    {a.code && <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{a.unused ? 'Nothing posted' : a.balance != null ? formatAmount(a.balance) : ''}</span>}
                  </div>
                </div>
              ))}
          {q.trim() && found.length > LIMIT && <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--text-muted)' }}>{found.length - LIMIT} more - keep typing.</div>}
        </div>
      )}
    </div>
  );
}
