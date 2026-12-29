// A person's locations, picked in one go (Neil, 12/28/2026: "make that a
// multi-select dropdown so we don't have to keep selecting"). It was a list
// that closed after every pick - 17 locations meant opening it 17 times. The
// ONE picker for it: the person's Time & Scheduling tab and the offer.
//
//   <LocationsPicker options={[{ id, name, address }]} value={ids} onCommit={(ids) => ...} />
//
// It stays open while locations are ticked, finds one by name or address, and
// has Select All / Clear. `onCommit` hears once, when the list closes (Done, a
// click outside, Escape, or the screen going away) and only if something
// changed - one save, not one per tick. `onChange` instead hears every tick,
// for a form that saves by itself (the offer). `text` replaces the names in the
// closed box where the page already lists them.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, MapPin } from 'lucide-react';
import { SelectMenu } from '../tasks/components';
import { useListNav, openPickerOnKey } from '../lib/listNav';
import { noteEdit } from '../lib/dialogGuard';
import './locationsPicker.css';

const nameOf = (o) => o?.name || 'Unnamed location';

/** What the closed box says: two names, then how many more. */
export function locationsText(options, ids, none = 'Pick locations') {
  const on = options.filter((o) => ids.includes(o.id));
  if (!on.length) return none;
  if (on.length === options.length && on.length > 2) return `All ${on.length} locations`;
  if (on.length <= 2) return on.map(nameOf).join(', ');
  return `${on.slice(0, 2).map(nameOf).join(', ')} and ${on.length - 2} more`;
}

const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

export default function LocationsPicker({ options = [], value = [], onChange, onCommit, placeholder = 'Pick locations', label = 'Locations', text = '', disabled = false, id }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState(value);
  const box = useRef(null);
  const ids = open ? draft : value;
  const says = text || locationsText(options, ids, placeholder);

  // What is ticked and not handed on yet - read when the list closes or goes away.
  const pending = useRef(null);
  const commit = useRef(onCommit);
  useEffect(() => { commit.current = onCommit; });
  const flush = useCallback(() => {
    const next = pending.current;
    pending.current = null;
    if (next) commit.current?.(next);
  }, []);
  useEffect(() => flush, [flush]);

  const close = useCallback(() => { setOpen(false); setQ(''); flush(); }, [flush]);
  const start = (typed = '') => { setDraft(value); setQ(typed); setOpen(true); };
  const set = (next) => {
    noteEdit(box.current, draft, next);
    setDraft(next);
    pending.current = onCommit && !same(next, value) ? next : null;
    onChange?.(next);
  };
  const toggle = (oid) => set(draft.includes(oid) ? draft.filter((x) => x !== oid) : [...draft, oid]);

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = options.filter((o) => words.every((w) => `${o.name || ''} ${o.address || ''}`.toLowerCase().includes(w)));
  const allShown = shown.length > 0 && shown.every((o) => draft.includes(o.id));
  const nav = useListNav(shown, { open, query: q, onPick: (o) => toggle(o.id) });

  return (
    <div ref={box} className="nx-locp">
      <button type="button" id={id} className="form-input nx-locp-box" disabled={disabled} aria-haspopup="listbox" aria-expanded={open}
        aria-label={`${label}: ${says}`}
        onClick={() => (open ? close() : start())} onKeyDown={(e) => { if (!open) openPickerOnKey(e, start); }}>
        <MapPin size={14} aria-hidden="true" />
        <span className={ids.length ? undefined : 'is-none'}>{says}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open && (
        <SelectMenu anchorRef={box} onClose={close} minWidth={340} tallest={460}>
          <div className="nx-locp-top">
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search locations" {...nav.inputProps} aria-label="Search locations"
              onKeyDown={(e) => { nav.onKeyDown(e); }} />
          </div>
          <div role="listbox" aria-label={label} aria-multiselectable="true">
            {shown.map((o, i) => {
              const on = draft.includes(o.id);
              return (
                <div key={o.id} className="nx-menu-row nx-locp-row" {...nav.optionProps(i)} aria-selected={on} onClick={() => toggle(o.id)}>
                  <span className={`nx-locp-tick${on ? ' is-on' : ''}`} aria-hidden="true">{on && <Check size={12} strokeWidth={3} />}</span>
                  <span className="nx-locp-name">{nameOf(o)}{o.address && <small>{o.address}</small>}</span>
                </div>
              );
            })}
            {!shown.length && <div className="nx-locp-empty">No location matches &quot;{q}&quot;.</div>}
          </div>
          <div className="nx-locp-foot">
            <span>{draft.length} of {options.length} picked</span>
            {shown.length > 1 && (
              <button type="button" className="pr-quiet" onClick={() => {
                const seen = shown.map((o) => o.id);
                set(allShown ? draft.filter((x) => !seen.includes(x)) : [...new Set([...draft, ...seen])]);
              }}>{allShown ? 'Clear' : words.length ? `Select These ${shown.length}` : 'Select All'}</button>
            )}
            <button type="button" className="primary-btn" data-nx-keeps="" onClick={close}>Done</button>
          </div>
        </SelectMenu>
      )}
    </div>
  );
}
