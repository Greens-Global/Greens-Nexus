// Small menu primitives for the Shifts module (Oct 2026): a popover anchored
// to its button, and a context menu at a point. Both close on an outside
// press or Escape, trap Tab, and move with the arrow keys - the old shift
// menu was mouse-only (Shifts QA 24).
import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { FS } from '../../lib/typeScale';

export const POP = { position: 'absolute', zIndex: 1300, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10,
  boxShadow: '0 12px 32px rgba(0,0,0,0.16)', fontFamily: 'Inter,sans-serif', padding: '4px 0' };
export const ITEM = { display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '8px 12px', border: 'none', background: 'none',
  cursor: 'pointer', fontSize: 13, fontFamily: 'inherit', color: 'var(--ink)', textAlign: 'left', whiteSpace: 'nowrap' };
// A section's name inside a menu: Title Case at the label size - it was an
// uppercase eyebrow (12/29/2026, the no-rectangles rule).
export const HEAD = { fontSize: FS.label, fontWeight: 700, color: 'var(--muted)', padding: '8px 12px 4px' };

export function useDismiss(open, onClose) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [open, onClose]);
  return ref;
}

// Arrow keys between the items of a role="menu"; Home/End; Tab stays inside.
export function menuKeys(e) {
  const items = [...e.currentTarget.querySelectorAll('[role^="menuitem"]:not(:disabled)')];
  if (!items.length) return;
  const i = items.indexOf(document.activeElement);
  const go = (n) => { e.preventDefault(); items[(n + items.length) % items.length].focus(); };
  if (e.key === 'ArrowDown') go(i + 1);
  else if (e.key === 'ArrowUp') go(i - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(items.length - 1);
  else if (e.key === 'Tab') go(i + (e.shiftKey ? -1 : 1));
}

// A button that opens a menu under itself. `items` = [{ key, label, Icon,
// hint, danger, disabled, onClick, checked }] or 'sep' or { head: 'Section' }.
// An item with a boolean `checked` is a switch (menuitemcheckbox).
export function MenuButton({ label, Icon, items, className = 'secondary-btn', align = 'left', ariaLabel, badge, primary = false, disabled = false, style, width = 220, children }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const ref = useRef(null);
  const btnRef = useRef(null);
  const listRef = useRef(null);
  useDismissBoth(open, [ref, listRef], close);
  // Drawn in a portal at the button, so no clipped container cuts it off.
  const pos = useAnchor(open, btnRef, width, align);
  useEffect(() => { if (open && pos) listRef.current?.querySelector('[role^="menuitem"]:not(:disabled)')?.focus(); }, [open, !!pos]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <span ref={ref} style={{ position: 'relative', display: 'inline-flex' }}>
      <button ref={btnRef} type="button" className={primary ? 'primary-btn' : className} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} aria-label={ariaLabel} disabled={disabled}
        style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6, ...style }}>
        {Icon && <Icon size={14} />}{label}{badge}{children}{label && <ChevronDown size={13} />}
      </button>
      {open && pos && createPortal(
        <div ref={listRef} role="menu" aria-label={ariaLabel || label} onKeyDown={menuKeys} className={align === 'right' ? 'm-menu-r' : 'm-menu'}
          style={{ ...POP, ...pos, zIndex: 1350, maxHeight: `calc(100vh - ${Math.round(pos.top) + 12}px)`, overflowY: 'auto' }}>
          {items.map((it, i) => (it === 'sep' ? <div key={`sep${i}`} style={{ height: 1, background: 'var(--line)', margin: '4px 0' }} />
            : it.head ? <div key={`h${i}`} style={HEAD}>{it.head}</div>
              : (
                <button key={it.key || it.label} type="button" role={typeof it.checked === 'boolean' ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={typeof it.checked === 'boolean' ? it.checked : undefined} disabled={it.disabled} title={it.title}
                  onClick={() => { setOpen(false); it.onClick?.(); }} className="shift-menu-item"
                  style={{ ...ITEM, color: it.danger ? 'hsl(var(--color-red))' : it.disabled ? 'var(--muted)' : 'var(--ink)', opacity: it.disabled ? 0.55 : 1, cursor: it.disabled ? 'default' : 'pointer' }}>
                  {it.Icon && <it.Icon size={14} />} <span style={{ flex: 1 }}>{it.label}</span>
                  {it.hint && <span style={{ fontSize: 11, color: 'var(--muted)' }}>{it.hint}</span>}
                  {typeof it.checked === 'boolean' && <Switch on={it.checked} />}
                </button>
              )))}
        </div>,
        document.body,
      )}
    </span>
  );
}

// A menu at a point (right-click or long-press): a full-screen catcher
// closes it on any press outside.
// It grows to its longest line (11/04/2026: "Place Shift Type" labels were
// cut off with a sideways scrollbar at a fixed 230px), never past the
// window, and is placed by its MEASURED size so it stays fully on screen.
export function ContextMenu({ x, y, label, onClose, children, width = 230 }) {
  const ref = useRef(null);
  const [at, setAt] = useState({ left: x, top: y });
  useEffect(() => {
    ref.current?.querySelector('[role^="menuitem"]:not(:disabled)')?.focus();
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useLayoutEffect(() => {
    // Kept on screen (12/29/2026). Two things let a menu opened near the
    // right or bottom edge run past it and lose its last pixels ("Ctrl+V",
    // Paste, the end of a shift type's hours): its size was read from
    // getBoundingClientRect while it was still growing in (m-menu scales up
    // from 98%), so it was placed for a menu 2% smaller than it ends up; and
    // the room was window.innerWidth, which counts the page's scrollbar.
    // offsetWidth / offsetHeight are the laid-out size, whatever the scale.
    const vw = document.documentElement.clientWidth || window.innerWidth || 1000, vh = document.documentElement.clientHeight || window.innerHeight || 800;
    const w = ref.current?.offsetWidth || width, h = ref.current?.offsetHeight || 0;
    setAt({ left: Math.max(8, Math.min(x, vw - w - 8)), top: Math.max(8, Math.min(y, vh - h - 8)) });
  }, [x, y, width, children]);
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1500 }} onPointerDown={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }}>
      <div ref={ref} role="menu" aria-label={label} onPointerDown={(e) => e.stopPropagation()} onKeyDown={menuKeys} className="m-menu"
        style={{ ...POP, position: 'fixed', left: at.left, top: at.top, minWidth: width, width: 'max-content', maxWidth: 'calc(100vw - 16px)',
          maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', overflowX: 'hidden' }}>
        {children}
      </div>
    </div>
  );
}

export function MenuItem({ Icon, label, hint, danger, disabled, onClick, role = 'menuitem', checked }) {
  return (
    <button type="button" role={role} aria-checked={role === 'menuitemradio' ? !!checked : undefined} disabled={disabled} onClick={onClick} className="shift-menu-item"
      style={{ ...ITEM, color: danger ? 'hsl(var(--color-red))' : disabled ? 'var(--muted)' : 'var(--ink)', opacity: disabled ? 0.55 : 1, cursor: disabled ? 'default' : 'pointer' }}>
      {Icon ? <Icon size={14} /> : role === 'menuitemradio' ? <span style={{ width: 14, display: 'inline-flex', justifyContent: 'center', fontWeight: 800 }}>{checked ? '✓' : ''}</span> : null}
      <span style={{ flex: 1 }}>{label}</span>
      {hint && <span style={{ fontSize: 11, color: 'var(--muted)' }}>{hint}</span>}
    </button>
  );
}
export const MenuSep = () => <div style={{ height: 1, background: 'var(--line)', margin: '4px 0' }} />;
export const MenuHead = ({ children }) => <div style={HEAD}>{children}</div>;

// The small on/off switch a checkbox menu item wears.
export const Switch = ({ on }) => (
  <span aria-hidden="true" style={{ width: 26, height: 15, borderRadius: 999, background: on ? 'var(--wk-brand)' : 'var(--line)', position: 'relative', flexShrink: 0, transition: 'background .15s' }}>
    <span style={{ position: 'absolute', top: 2, left: on ? 13 : 2, width: 11, height: 11, borderRadius: '50%', background: '#fff', transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,.2)' }} />
  </span>
);

// A popover drawn in a portal at the anchor's position (10/02): a menu
// inside the page's clipped containers was cut off at the content's edge.
// Returns the fixed position under `anchorRef`, kept in place on scroll and
// resize, flipped left to stay on screen. `width` is the popover's width.
export function useAnchor(open, anchorRef, width = 320, align = 'left') {
  const [pos, setPos] = useState(null);
  useEffect(() => {
    if (!open) { setPos(null); return undefined; }
    const place = () => {
      const r = anchorRef.current?.getBoundingClientRect?.();
      if (!r) return;
      const vw = document.documentElement.clientWidth || window.innerWidth || 1024;   // without the page's scrollbar
      const w = Math.min(width, vw - 16);
      let left = align === 'right' ? r.right - w : r.left;
      left = Math.max(8, Math.min(left, vw - w - 8));
      setPos({ position: 'fixed', top: r.bottom + 6, left, width: w });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open, anchorRef, width, align]);
  return pos;
}

// Outside press or Escape closes a popover made of an anchor and a portal.
export function useDismissBoth(open, refs, onClose) {
  const cb = useRef(onClose);
  useEffect(() => { cb.current = onClose; });
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (!refs.some((r) => r.current?.contains(e.target))) cb.current(); };
    const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); cb.current(); } };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
}
