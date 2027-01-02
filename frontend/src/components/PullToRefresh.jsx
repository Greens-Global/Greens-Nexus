import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { hasUnsavedWork } from '../lib/dialogGuard';

const ARM_AT = 70; // indicator travel (px) that arms the refresh

// Is anything between the touch and the page scrolled down? Tasks, Tickets
// and What's New scroll in a container of their own (.viewport-flush), where
// window.scrollY stays 0 - dragging down to bring a list back up is a scroll,
// and it used to reload the page.
function scrolledAbove(el) {
  for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    if (n.scrollTop > 0) return true;
  }
  return false;
}

// A surface the finger draws on or pans (the org chart, a signature box, a
// board) says so with touch-action: none. The listeners here are on the window
// and passive, so they hear that drag too - and a stroke downward is not a pull.
function ownsTheDrag(el) {
  for (let n = el; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
    if (/^(none|pan-x|pinch-zoom)$/.test(getComputedStyle(n).touchAction || '')) return true;
  }
  return false;
}

// Someone is typing: a drag then is the text moving, or the keyboard going away.
function isTyping() {
  const a = document.activeElement;
  return !!a && (a.isContentEditable || a.matches?.('textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="button"])'));
}

// Phone-only pull-to-refresh. Reloads the page - the URL mirrors view/sub so
// the user lands back on the same screen with completely fresh data. Only a
// drag that starts on the page itself counts: every sheet, drawer and menu
// stands outside .main-content (an open task had no role="dialog" and did not
// lock the page, so a drag in it reloaded Nexus under what was being typed -
// 01/01/2027). It also stands down while work is unsaved or a field has the
// keyboard, and never preventDefaults (listeners are passive), so native
// scrolling is untouched.
export default function PullToRefresh() {
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const gesture = useRef(null);
  const pullRef = useRef(0);

  useEffect(() => {
    const setBoth = v => { pullRef.current = v; setPull(v); };

    const onStart = e => {
      if (!window.matchMedia('(max-width: 900px)').matches) return;
      if (window.scrollY > 0 || document.body.style.overflow === 'hidden') return;
      if (e.target.closest('[role="dialog"], .cart-drawer, .notif-drawer, .mobile-menu, .mobile-submenu, .gs-overlay, .swipe-row')) return;
      if (!e.target.closest('.main-content')) return;
      if (scrolledAbove(e.target) || ownsTheDrag(e.target)) return;
      if (isTyping() || hasUnsavedWork()) return;
      gesture.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, locked: null };
    };

    const onMove = e => {
      const g = gesture.current;
      if (!g) return;
      const dy = e.touches[0].clientY - g.y;
      const dx = e.touches[0].clientX - g.x;
      if (g.locked === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return; // not decided yet
        g.locked = dy > 0 && Math.abs(dy) > Math.abs(dx) ? 'pull' : 'off';
      }
      if (g.locked !== 'pull') return;
      if (window.scrollY > 0) { setBoth(0); return; } // page started scrolling instead
      setBoth(Math.min(120, Math.max(0, dy * 0.4))); // rubber-band damping
    };

    const onEnd = () => {
      if (!gesture.current) return;
      gesture.current = null;
      if (pullRef.current >= ARM_AT) {
        setBusy(true);
        setBoth(ARM_AT);
        setTimeout(() => window.location.reload(), 180);
      } else {
        setBoth(0);
      }
    };

    window.addEventListener('touchstart',  onStart, { passive: true });
    window.addEventListener('touchmove',   onMove,  { passive: true });
    window.addEventListener('touchend',    onEnd,   { passive: true });
    window.addEventListener('touchcancel', onEnd,   { passive: true });
    return () => {
      window.removeEventListener('touchstart',  onStart);
      window.removeEventListener('touchmove',   onMove);
      window.removeEventListener('touchend',    onEnd);
      window.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  if (pull <= 0 && !busy) return null;

  const armed = pull >= ARM_AT || busy;
  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, zIndex: 3000,
      display: 'flex', justifyContent: 'center', pointerEvents: 'none',
      transform: `translateY(${Math.max(pull - 34, 8)}px)`,
      transition: busy ? 'transform 0.2s ease' : 'none',
    }}>
      <div style={{
        width: 36, height: 36, borderRadius: '50%',
        background: 'var(--card)', border: '1px solid var(--line)',
        boxShadow: '0 4px 14px rgba(0,0,0,0.18)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <RefreshCw size={16} style={{
          color: armed ? 'hsl(var(--color-green))' : 'var(--muted)',
          transform: `rotate(${pull * 2.4}deg)`,
          animation: busy ? 'spin 0.8s linear infinite' : 'none',
        }} />
      </div>
    </div>
  );
}
