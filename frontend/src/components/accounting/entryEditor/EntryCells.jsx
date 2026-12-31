import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useChoices } from '../FieldPick';
import { formatDate } from '../../../lib/datetime';
import { matchChoice, money, parseAmount } from './entryModel';

// The cells of the journal entry grid (Neil, 12/23/2026: "make editing an
// entry feel like the Intacct standard journal entry"). Every cell is a box
// that is already open: Tab goes across, Enter goes down, the arrows move.
// The box lies over its own words, so a long name still wraps and shows whole
// until the box is being typed in.

const NONE = new Set();

/** Move from a cell: across comes from Tab itself; this is up and down. */
export function step(el, by) {
  const cell = el.closest('td');
  const row = cell?.parentElement;
  const at = cell?.cellIndex;
  for (let r = by > 0 ? row?.nextElementSibling : row?.previousElementSibling; r; r = by > 0 ? r.nextElementSibling : r.previousElementSibling) {
    const box = r.cells[at]?.querySelector('input.ee-box:not(:disabled)');
    if (box) { box.focus(); return true; }
  }
  return false;
}
const atEdge = (el, key) => (key === 'ArrowLeft' ? el.selectionStart === 0 && el.selectionEnd === 0 : el.selectionStart === el.value.length && el.selectionEnd === el.value.length);
function sideways(el, by) {
  const boxes = [...el.closest('tr').querySelectorAll('input.ee-box:not(:disabled)')];
  boxes[boxes.indexOf(el) + by]?.focus();
}

/** What is being typed (null = nothing), and the same to read at once: Enter
 *  settles a cell and then moves on, and leaving it must not settle it twice. */
function useTyped() {
  const [q, set] = useState(null);
  const now = useRef(null);
  const setQ = useCallback((v) => { now.current = v; set(v); }, []);
  return [q, setQ, now];
}

function Box({ text, was, label, disabled, title, invalid, onPaste, children = null, under = null, inputRef, ...input }) {
  return (
    <>
      <span className="ee-words" aria-hidden="true">{text || '\u00a0'}{was != null && <s>{was || 'None'}</s>}{under && <span className="ee-under-gap" />}</span>
      <input ref={inputRef} type="text" className="ee-box" aria-label={label} title={title} disabled={disabled} aria-invalid={invalid || undefined} autoComplete="off" spellCheck={false} onPaste={onPaste} {...input} />
      {under}
      {children}
    </>
  );
}

/** The list under a box, drawn over the page so no table cuts it off. */
function Choices({ anchor, source, given, label, q, hi, setHi, listRef, onPick, before }) {
  const [at, setAt] = useState(null);
  const { list, error, loading } = useChoices(source, q, NONE, given);
  const evidence = !q.trim() && before?.length ? before : [];
  const all = [...evidence.map((e) => ({ id: e.account, name: e.title, said: `${e.count} ${e.count === 1 ? 'time' : 'times'}, last ${formatDate(e.last)}` })), ...list];
  useLayoutEffect(() => { listRef.current = all; });
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const below = window.innerHeight - r.bottom;
      const up = below < 260 && r.top > below;
      const width = Math.min(Math.max(r.width, 340), window.innerWidth - 16);
      setAt({ left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), width, ...(up ? { bottom: window.innerHeight - r.top + 2 } : { top: r.bottom + 2 }) });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [anchor]);
  const box = useRef(null);
  useEffect(() => { box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }); }, [hi]);
  if (!at) return null;
  return createPortal(
    <div ref={box} role="listbox" aria-label={`${label} choices`} className="acct-pick-list" onMouseDown={(e) => e.preventDefault()} onClick={(e) => e.stopPropagation()} style={at}>
      {evidence.length > 0 && <div className="ee-list-head">Where this vendor went before</div>}
      {all.map((o, i) => (
        <div key={`${i < evidence.length ? 'e' : 'l'}${o.id}`}>
          {i === evidence.length && evidence.length > 0 && <div className="ee-list-head">All accounts</div>}
          <div role="option" aria-selected={i === hi} tabIndex={-1} onMouseEnter={() => setHi(i)} onClick={() => onPick(o)}>
            <span className="acct-code">{o.id}</span>{o.name}{o.said && <span className="ee-said">{o.said}</span>}
          </div>
        </div>
      ))}
      {loading && !list.length && <div className="nx-skel" style={{ height: 30, margin: 8 }} />}
      {error && <div className="ee-list-head">{error}</div>}
      {!loading && !error && !all.length && <div className="ee-list-head">{q.trim() ? `Nothing matches "${q.trim()}".` : 'Nothing to pick.'}</div>}
    </div>, document.body);
}

/** An account, location, vendor ... : typed by code or name, picked from a list that drops from it. */
export function CodeCell({ value, name, words, was, source, label, disabled, title, before, onPick, onPaste, under, placeholder, look = null, given, onOpen = null, clears = true }) {
  const [q, setQ, now] = useTyped();
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const [bad, setBad] = useState('');
  const [finding, setFinding] = useState('');
  const [box, setBox] = useState(null);
  const list = useRef([]);
  const show = () => { onOpen?.(); setOpen(true); };
  const full = value ? `${value}${name ? ` ${name}` : ''}` : '';
  const done = () => { setQ(null); setOpen(false); setHi(0); };
  const pick = (o) => { setBad(''); onPick(o); done(); };
  /** What was typed, settled. Leaving never guesses: an exact code or the one match, else the line keeps what it had and says so. */
  const settle = (byKey) => {
    if (now.current === null) { done(); return true; }
    const typed = now.current.trim();
    if (!typed) { if (value && clears) pick({ id: '', name: '' }); else done(); return true; }
    if (typed === full) { done(); return true; }
    const hits = list.current;
    const hit = (hi === 0 && matchChoice(hits, typed)) || (byKey && open ? hits[hi] : hits.length === 1 ? hits[0] : null);
    if (hit) { pick(hit); return true; }
    done();
    // The list had not answered yet (typed fast): the exact code is looked up, and only an exact one is taken.
    const miss = () => setBad(`"${typed}" was not picked`);
    if (!look) { miss(); return false; }
    setFinding(typed);
    look(source, typed).then((o) => { if (o) { setBad(''); onPick(o); } else miss(); }).catch((e) => { if (!e?.dropped) miss(); }).finally(() => setFinding(''));
    return true;
  };
  const keys = (e) => {
    const n = list.current.length;
    if (e.key === 'Escape') { if (open || q !== null) { e.stopPropagation(); done(); } return; }
    if (e.key === 'Tab') { if (q !== null) settle(true); else done(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); if (open) setHi((h) => Math.min(h + 1, n - 1)); else if (e.altKey) show(); else step(e.target, 1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (open) setHi((h) => Math.max(h - 1, 0)); else step(e.target, -1); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const el = e.target;
      if (open && q === null && list.current[hi]) pick(list.current[hi]); else settle(true);
      if (!e.shiftKey) step(el, 1); else step(el, -1);
      return;
    }
    if (!open && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && atEdge(e.target, e.key)) { e.preventDefault(); sideways(e.target, e.key === 'ArrowLeft' ? -1 : 1); }
  };
  return (
    <Box inputRef={setBox} text={finding || words} was={was} label={label} disabled={disabled || !!finding} title={bad || title} invalid={!!bad} under={under} placeholder={placeholder}
      role="combobox" aria-expanded={open} aria-autocomplete="list" value={q ?? full} onPaste={onPaste && ((e) => { onPaste(e); if (e.defaultPrevented) done(); })}
      onFocus={(e) => e.target.select()} onClick={show} onChange={(e) => { setQ(e.target.value); show(); setHi(0); setBad(''); }} onKeyDown={keys} onBlur={() => settle(false)}>
      {bad && <span className="ee-bad" role="alert">{bad}</span>}
      {finding && <span className="ee-finding" role="status">Looking for it</span>}
      {open && box && <Choices anchor={box} source={source} given={given} label={label} q={q === null || q === full ? '' : q} hi={hi} setHi={setHi} listRef={list} onPick={pick} before={before} />}
    </Box>
  );
}

/** Debit or Credit: a number or a sum; it is kept when the box is left. */
export function MoneyCell({ cents, was, label, disabled, title, onAmount, onPaste }) {
  const [q, setQ, now] = useTyped();
  const [bad, setBad] = useState(false);
  const shown = cents ? money(cents) : '';
  const settle = () => {
    const typed = now.current;
    if (typed === null || typed === shown) { setQ(null); setBad(false); return true; }
    const c = parseAmount(typed);
    if (c === null) { setBad(true); return false; }
    setQ(null); setBad(false);
    onAmount(c);
    return true;
  };
  const keys = (e) => {
    if (e.key === 'Escape') { if (q !== null) { e.stopPropagation(); setQ(null); setBad(false); } }
    else if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (settle()) step(e.target, e.key === 'ArrowUp' || e.shiftKey ? -1 : 1); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && q === null && atEdge(e.target, e.key)) { e.preventDefault(); sideways(e.target, e.key === 'ArrowLeft' ? -1 : 1); }
  };
  return (
    <Box text={shown} was={was} label={label} disabled={disabled} title={bad ? 'Type an amount, or a sum like =750/3' : title} invalid={bad} inputMode="decimal" value={q ?? shown} onPaste={onPaste}
      onFocus={(e) => e.target.select()} onChange={(e) => { setQ(e.target.value); setBad(false); }} onKeyDown={keys} onBlur={settle}>
      {bad && <span className="ee-bad" role="alert">Not an amount</span>}
    </Box>
  );
}

export function TextCell({ value, was, label, disabled, title, onText, onPaste }) {
  const [q, setQ, now] = useTyped();
  const settle = () => { const typed = now.current; setQ(null); if (typed !== null && typed !== value) onText(typed); };
  const keys = (e) => {
    if (e.key === 'Escape') { if (q !== null) { e.stopPropagation(); setQ(null); } }
    else if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); settle(); step(e.target, e.key === 'ArrowUp' || e.shiftKey ? -1 : 1); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && q === null && atEdge(e.target, e.key)) { e.preventDefault(); sideways(e.target, e.key === 'ArrowLeft' ? -1 : 1); }
  };
  return <Box text={value} was={was} label={label} disabled={disabled} title={title} maxLength={1000} value={q ?? value} onPaste={onPaste} onFocus={(e) => e.target.select()} onChange={(e) => setQ(e.target.value)} onKeyDown={keys} onBlur={settle} />;
}
