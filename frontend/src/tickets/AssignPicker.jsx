// Assign with what you need to know (Neil, 12/05/2026): who is carrying what
// and who is away, in the picker itself - "3 open, 1 needs a move", "Off
// until 12/08/2026" - and one optional line for the person taking it over.
// The numbers come from GET /task-tickets/assignees/load (the caller's own
// reach); until they arrive, or when the server has none, the picker is just
// the people list - never a spinner over the names.
//
// A computer gets this anchored to the Assign button; a phone keeps its
// bottom sheet (TicketAssignSheet).
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import AnchoredMenu from '../components/AnchoredMenu';
import { NX, FONT } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import Face from './Face';
import { useAssigneeLoad, assignChoices, loadWords } from './assignLoad';

// The picker's own state lives in PickerBody, which mounts with the menu -
// so every opening starts clean (no search left over, no note carried from
// the last ticket) without an effect to reset it.
function PickerBody({ people, me, onPick, onClose, current = '', onUnassign = null }) {
  const load = useAssigneeLoad(true);
  const [q, setQ] = useState('');
  const [note, setNote] = useState('');
  const [at, setAt] = useState(0);
  const inputRef = useRef(null);
  useEffect(() => {
    const id = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(id);
  }, []);
  const choices = useMemo(() => assignChoices(people, load, q), [people, load, q]);
  const pick = (p) => { if (!p) return; onPick?.(p.email, note.trim()); onClose?.(); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(choices.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(choices[Math.min(at, choices.length - 1)]); }
  };
  const field = { width: '100%', boxSizing: 'border-box', border: 0, background: 'transparent', fontFamily: FONT, fontSize: FS.body, color: NX.ink };
  return (
    <>
      <label className="tk-assign-search" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 34, padding: '0 10px', marginBottom: 6, border: `1px solid ${NX.primary}`, borderRadius: 9, boxShadow: '0 0 0 3px color-mix(in srgb, var(--nx-primary) 14%, transparent)' }}>
        <Search size={15} style={{ color: NX.faint, flexShrink: 0 }} />
        <input ref={inputRef} value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }} onKeyDown={onKey}
          placeholder="Assign to..." aria-label="Search people" className="tk-assign-input" style={field} />
      </label>
      <div role="listbox" aria-label="People">
        {choices.length === 0 && <div style={{ padding: '10px 9px', fontSize: FS.body, color: NX.faint }}>Nobody by that name.</div>}
        {choices.map((p, i) => {
          const w = loadWords(load?.[p.email]);
          const mine = p.email === (me || '').toLowerCase();
          const has = !!current && p.email === String(current).toLowerCase();
          return (
            <button key={p.email} type="button" role="option" aria-selected={i === at} data-on={i === at ? 'true' : undefined}
              className="tk-assign-row" onMouseEnter={() => setAt(i)} onClick={() => pick(p)} style={{ fontFamily: FONT }}>
              <Face email={p.email} name={p.name} size={30} />
              <span style={{ minWidth: 0, flex: 1 }}>
                <span style={{ display: 'block', fontSize: FS.body, fontWeight: 600, color: w.off ? NX.dim : NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}{mine ? ' (You)' : ''}</span>
                {(w.off || has) && <span style={{ display: 'block', fontSize: FS.label, color: NX.faint, marginTop: 1 }}>{[has ? 'Has it now' : '', w.off].filter(Boolean).join(' - ')}</span>}
              </span>
              {w.open && (
                <span style={{ fontSize: FS.label, color: w.off ? NX.faint : NX.dim, textAlign: 'right', fontVariantNumeric: 'tabular-nums', lineHeight: 1.4 }}>
                  {w.open}{w.yours && <><br /><span style={{ color: NX.faint }}>{w.yours}</span></>}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div style={{ borderTop: `1px solid ${NX.border2}`, margin: '6px 0 0', padding: '8px 9px 3px', display: 'flex', alignItems: 'center', gap: 10 }}>
        <input value={note} onChange={(e) => setNote(e.target.value.slice(0, 500))} onKeyDown={onKey}
          placeholder="Add a note for them (optional)" aria-label="A note for the person taking it" className="tk-assign-input" style={{ ...field, flex: 1, minWidth: 0, width: 'auto' }} />
        {/* The ticket's own Assignee field (the drawer) can also take it off its owner. */}
        {current && onUnassign && (
          <button type="button" className="tk-assign-un" onClick={() => { onUnassign(); onClose?.(); }}
            style={{ border: 0, background: 'transparent', padding: 0, flexShrink: 0, fontFamily: FONT, fontSize: FS.label, fontWeight: 600, color: NX.dim, cursor: 'pointer' }}>
            Unassign
          </button>
        )}
      </div>
    </>
  );
}

/** `ticketId` keys the body, so the picker opened for another ticket starts clean. */
export default function AssignPicker({ anchorRef, open, onClose, people, me = '', onPick, ticketId = null, current = '', onUnassign = null, align = 'end' }) {
  return (
    <AnchoredMenu anchorRef={anchorRef} open={open} onClose={onClose} align={align} role="dialog" aria-label="Assign To" className="tk-assign">
      <PickerBody key={ticketId || 'one'} people={people} me={me} onPick={onPick} onClose={onClose} current={current} onUnassign={onUnassign} />
    </AnchoredMenu>
  );
}
