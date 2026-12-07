// One Vendor (Neil, 12/05/2026, the integration pass - backend/routers/vendor_book.py).
// The ONE vendor box a ticket's Resolve and Log Maintenance, a property's
// vendor and warranty rows and a purchase request share. It is a name box
// first: whatever is typed is kept, as before. For someone who may pick from
// the books (a manager, the service desk, an Asset Management editor,
// Accounting) the matching Intacct vendors are offered under it, each with
// its papers in words - current, expiring, expired or nothing on file - and
// picking one keeps its id beside the name. Papers WARN, they never block
// (Neil's call): the words are on the row's own line, never a pill.
// Construction's own picker (construction/job/SubsTab.jsx) stays as it is: a
// sub MUST be one of Intacct's vendors, so that one refuses a typed name.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

const TONE = { expired: 'hsl(var(--color-red))', expiring: '#a16207', ok: 'var(--text-secondary)', missing: 'var(--text-secondary)' };

/** The papers as one plain line, and the color it is said in. */
export function papersWords(papers) {
  const state = papers?.state || 'missing';
  if (state === 'ok') return { text: 'Papers current.', color: TONE.ok };
  if (state === 'missing') return { text: 'No insurance certificate on file.', color: TONE.missing };
  return { text: (papers.issues || []).join(' ') || (state === 'expired' ? 'Papers expired.' : 'Papers expiring soon.'), color: TONE[state] };
}

const quiet = { fontSize: 12, color: 'var(--text-secondary)' };
const rowBtn = { width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '7px 8px', fontFamily: 'inherit', fontSize: 13, cursor: 'pointer', color: 'var(--text-primary)', display: 'block' };

/**
 * `name` / `vendorId` are the caller's; `onChange({ name, vendorId })` gets
 * every change. A typed name has no id. `className` / `style` dress the input
 * like the form it sits in; `inputProps` are extra attributes for it.
 */
export default function VendorPick({ name = '', vendorId = '', onChange, placeholder = 'e.g. ABC Plumbing', ariaLabel = 'Vendor',
  className, style, maxLength = 200, disabled = false, id, inputProps }) {
  const [mayPick, setMayPick] = useState(false);
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState(null);       // null = not asked yet
  const [papers, setPapers] = useState(null);     // the picked vendor's
  const wrap = useRef(null);

  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.vendorBookMe?.()).then((d) => { if (live) setMayPick(!!d?.mayPick); }).catch(() => {});
    return () => { live = false; };
  }, []);

  // The matches for what is typed - only while the list is open, only for a
  // name that is not already a pick.
  const text = String(name || '').trim();
  useEffect(() => {
    if (!mayPick || !open || vendorId || text.length < 2) { setFound(null); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      Promise.resolve().then(() => api.findVendors?.(text)).then((d) => { if (live) setFound(d?.vendors || []); }).catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [mayPick, open, vendorId, text]);

  // A vendor picked earlier (a saved record): its papers as they stand now.
  useEffect(() => {
    if (!mayPick || !vendorId) { setPapers(null); return undefined; }
    let live = true;
    Promise.resolve().then(() => api.getVendorPapers?.([vendorId])).then((d) => { if (live) setPapers(d?.papers?.[vendorId] || null); }).catch(() => {});
    return () => { live = false; };
  }, [mayPick, vendorId]);

  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (wrap.current && !wrap.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const pick = (v) => { setPapers(v.papers || null); setOpen(false); setFound(null); onChange?.({ name: v.name, vendorId: v.id }); };
  const said = vendorId && papers ? papersWords(papers) : null;

  return (
    <div ref={wrap} style={{ position: 'relative', width: '100%' }}>
      <input {...inputProps} id={id} className={className} style={style} value={name || ''} maxLength={maxLength} disabled={disabled}
        aria-label={ariaLabel} placeholder={placeholder} autoComplete="off"
        role={mayPick ? 'combobox' : undefined} aria-expanded={mayPick ? !!(open && found?.length) : undefined}
        aria-autocomplete={mayPick ? 'list' : undefined}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => { if (e.key === 'Escape' && open && found?.length) { e.stopPropagation(); setOpen(false); } }}
        onChange={(e) => { setOpen(true); onChange?.({ name: e.target.value, vendorId: '' }); }} />
      {mayPick && open && found && found.length > 0 && (
        <ul role="listbox" aria-label="Vendors on the Intacct list" style={{ listStyle: 'none', margin: '4px 0 0', padding: 4, border: '1px solid var(--border-color)', borderRadius: 8, background: 'var(--bg-card)', position: 'absolute', left: 0, right: 0, zIndex: 20, boxShadow: 'var(--shadow-md)', maxHeight: 260, overflowY: 'auto' }}>
          {found.map((v) => {
            const w = papersWords(v.papers);
            return (
              <li key={v.id}>
                <button type="button" role="option" aria-selected={false} style={rowBtn} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(v)}>
                  <span>{v.name}</span> <span style={quiet}>{v.id}{v.inactive ? ' - Inactive in Intacct' : ''}</span>
                  <span style={{ display: 'block', fontSize: 12, color: w.color }}>{w.text}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {mayPick && vendorId && (
        <div style={{ ...quiet, marginTop: 4 }}>
          On the Intacct vendor list ({vendorId}).{said && <> <span style={{ color: said.color }}>{said.text}</span></>}
        </div>
      )}
      {mayPick && !vendorId && text.length >= 2 && open && found && found.length === 0 && (
        <div style={{ ...quiet, marginTop: 4 }}>Not on the Intacct vendor list - kept as typed.</div>
      )}
    </div>
  );
}
