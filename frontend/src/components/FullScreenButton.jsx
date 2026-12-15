// Full Width for a working surface (Neil, 10/31/2026: "a larger almost full
// screen mode" for the workflow builder and Operations; renamed Full Width on
// 12/14/2026: "it really isn't a Full Screen"). On a computer it folds the
// left navigation away and trims the page margins, so the module gets the
// whole width of the window; the header stays, because it carries the
// module's tabs. Phones are full width already, so the button does not show
// there.
//
// While it is on (Neil, 12/14/2026: "the idea is to really get a great view
// when reading reports"):
//   - the menu button (the three lines) stands at the left of the header,
//     only in Full Width: one click brings the navigation back and turns Full
//     Width off (TopHeader's `.nx-fw-menu`, the `nexus:exit-full-width` event);
//   - moving the mouse to the left edge of the window slides the navigation
//     in over the page for a quick jump, and it slides away when the mouse
//     leaves it (or Escape). Keyboard focus reaching the menu opens it too.
//
// Each module remembers its own choice for the person - with their ACCOUNT
// (Neil, 12/14/2026), in the profile prefs every table arrangement uses
// (`tasks/tableCols.jsx`, table "view-size", one true / false per module), so
// a laptop opens the way the desk was left. This browser keeps a copy for the
// first paint and for a choice made before the account answered. A module may
// start ON (`defaultOn`, Accounting) - turning it off is then remembered as
// off. Nothing is saved to the account while acting as someone else (the prefs
// on the wire are theirs). Leaving the module puts the navigation back.
//
//   const [full, toggleFull] = useFullScreen('workflows');
//   const [full, toggleFull] = useFullScreen('accounting', { defaultOn: true });
//   <FullScreenButton on={full} onToggle={toggleFull} />
//
// The CSS is the `html.nx-fullscreen` block in style.css. The class and the
// storage keys keep their old names so every saved choice still holds.
import { useCallback, useEffect, useRef, useState } from 'react';
import { FoldHorizontal, UnfoldHorizontal } from 'lucide-react';
import { useIsMobile } from '../lib/useIsMobile';
import { useTableValue } from '../tasks/tableCols';
import { getActAsSessionId } from '../api';

const KEY = 'nexus.fullScreen.';
const CLASS = 'nx-fullscreen';
const PEEK = 'nx-rail-peek';
export const EXIT_EVENT = 'nexus:exit-full-width';
// How close to the window's left edge the mouse must come, and how long it
// rests there, before the navigation slides in (a pass on the way to the
// browser's own back button must not open it).
const EDGE_PX = 6;
const EDGE_WAIT_MS = 140;
// How far past the navigation's right edge the mouse may wander before it slides away.
const LEAVE_SLACK_PX = 32;

function read(module, defaultOn) {
  try {
    const v = localStorage.getItem(KEY + module);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch { /* private window */ }
  return defaultOn;
}
function write(module, on, defaultOn) {
  try {
    if (on === defaultOn) localStorage.removeItem(KEY + module);
    else localStorage.setItem(KEY + module, on ? '1' : '0');
  } catch { /* private window */ }
}

/** The navigation sliding in from the left edge while Full Width is on. */
function useRailPeek(active) {
  useEffect(() => {
    if (!active) return undefined;
    const root = document.documentElement;
    let wait = null;
    const open = () => root.classList.add(PEEK);
    const close = () => { clearTimeout(wait); wait = null; root.classList.remove(PEEK); };
    const onMove = (e) => {
      if (!root.classList.contains(PEEK)) {
        if (e.clientX <= EDGE_PX) { if (!wait) wait = setTimeout(() => { wait = null; open(); }, EDGE_WAIT_MS); }
        else if (wait) { clearTimeout(wait); wait = null; }
        return;
      }
      const rail = document.querySelector('.sidebar');
      const right = rail ? rail.getBoundingClientRect().right : 200;
      // A flyout of the menu (More, a tooltip) stands past its edge: keep it open over one.
      if (e.clientX > right + LEAVE_SLACK_PX && !e.target?.closest?.('.sidebar, .navtip')) close();
    };
    const onKey = (e) => { if (e.key === 'Escape' && root.classList.contains(PEEK)) close(); };
    const onFocus = (e) => { if (e.target?.closest?.('.sidebar')) open(); else if (root.classList.contains(PEEK)) close(); };
    document.addEventListener('mousemove', onMove, { passive: true });
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
      close();
    };
  }, [active]);
}

// Guarded like lib/appearancePrefs.js: a screen test that mocks the api module
// without this export must not throw.
function actingAs() {
  try { return !!getActAsSessionId(); } catch { return false; }
}

export const PREFS_TABLE = 'view-size';

export function useFullScreen(module, { defaultOn = false } = {}) {
  const [local, setLocal] = useState(() => read(module, defaultOn));
  const [account, setAccount] = useTableValue(PREFS_TABLE, module, undefined);
  // While acting as someone, this browser's choice is the one that counts.
  const on = !actingAs() && typeof account === 'boolean' ? account : local;
  const onRef = useRef(on);
  onRef.current = on;
  const isPhone = useIsMobile('(max-width: 900px)');
  const active = on && !isPhone;
  useEffect(() => {
    if (!active) return undefined;
    const root = document.documentElement;
    root.classList.add(CLASS);
    return () => root.classList.remove(CLASS);
  }, [active]);
  useRailPeek(active);
  const set = useCallback((next) => {
    const want = typeof next === 'function' ? next(onRef.current) : next;
    write(module, want, defaultOn);
    setLocal(want);
    if (!actingAs()) setAccount(want);
  }, [module, defaultOn, setAccount]);
  const toggle = useCallback(() => set((v) => !v), [set]);
  // The header's menu button (Full Width only) brings the navigation back.
  useEffect(() => {
    if (!active) return undefined;
    const onExit = () => set(false);
    window.addEventListener(EXIT_EVENT, onExit);
    return () => window.removeEventListener(EXIT_EVENT, onExit);
  }, [active, set]);
  return [active, toggle];
}

/** The menu button's click: bring the navigation back and leave Full Width. */
export const exitFullWidth = () => window.dispatchEvent(new CustomEvent(EXIT_EVENT));

// `labelClass`: a class for the words (an Accounting control bar folds them with the row's other words).
// `iconOnly`: a square icon button with the words in its tooltip (Accounting's header, beside the ledger search).
export default function FullScreenButton({ on, onToggle, className, style, labelClass, iconOnly = false }) {
  const isPhone = useIsMobile('(max-width: 900px)');
  if (isPhone) return null;
  const Icon = on ? FoldHorizontal : UnfoldHorizontal;
  const words = on ? 'Exit Full Width' : 'Full Width';
  const title = on ? 'Exit Full Width - bring back the navigation' : 'Full Width - hide the navigation and use the whole width (the menu slides in from the left edge)';
  return (
    <button type="button" className={className} onClick={onToggle} aria-pressed={on} aria-label={iconOnly ? words : undefined} title={title}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, ...style }}>
      <Icon size={14} aria-hidden="true" /> {iconOnly ? null : labelClass ? <span className={labelClass}>{words}</span> : words}
    </button>
  );
}
