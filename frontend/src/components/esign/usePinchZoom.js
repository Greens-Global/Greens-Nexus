import { useCallback, useEffect, useRef } from 'react';

// Pinch and double-tap to zoom the document a signer is reading (Neil,
// 12/10/2026: "Allow pinch to zoom on things on mobile so older folks can
// read the thing they are signing"). The phone's own pinch magnifies the
// whole screen - the header and Finish with it - and leaves the page as
// blurry as it was drawn. This drives the SAME zoom the +/- buttons do:
// while the fingers move, the page is scaled live around them (a transform,
// nothing re-laid out); when they lift, the zoom is set, the page is drawn
// again at that size (sharp - PdfDoc renders more pixels when it needs
// them), and the spot that was under the fingers is scrolled back under
// them. One finger still scrolls; a double tap jumps to 200% and back.
//
// Touch only: a mouse and a trackpad keep the buttons.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function scrollerOf(el) {
  for (let n = el?.parentElement; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return null;   // the window scrolls
}

export const DOUBLE_TAP_ZOOM = 2;

export default function usePinchZoom({ zoom, setZoom, min, max, enabled = true }) {
  const els = useRef(new Set());
  const zoomRef = useRef(zoom);
  useEffect(() => { zoomRef.current = zoom; }, [zoom]);
  const pending = useRef(null);   // { el, fx, fy, ratio } - re-anchored after the render

  // After the new zoom has been drawn, put the point that was under the
  // fingers back under them: the page grew by `ratio` around its own top left.
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    const { el, fx, fy, ratio } = p;
    if (!el.isConnected) return;
    const dy = fy * ratio - fy;
    const sc = scrollerOf(el);
    if (sc) sc.scrollTop += dy; else window.scrollBy(0, dy);
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft = (el.scrollLeft + fx) * ratio - fx;
    }
  }, [zoom]);

  // Read through a ref, so the listeners are attached once per element and
  // never torn down and put back while a finger is on the glass.
  const opts = useRef({ min, max, setZoom });
  useEffect(() => { opts.current = { min, max, setZoom }; });
  const settle = useCallback((el, nextZoom, clientX, clientY) => {
    const { min: lo, max: hi, setZoom: set } = opts.current;
    const now = zoomRef.current;
    const z = clamp(+nextZoom.toFixed(2), lo, hi);
    if (z === now) return;
    const r = el.getBoundingClientRect();
    pending.current = { el, fx: clientX - r.left, fy: clientY - r.top, ratio: z / now };
    set(z);
  }, []);

  const attach = useCallback((el) => {
    if (!el || els.current.has(el)) return;
    for (const old of [...els.current]) if (!old.isConnected) old._nxPinchOff?.();
    els.current.add(el);
    const lim = () => opts.current;
    let start = null;     // { dist, midX, midY }
    let scale = 1;
    let lastTap = null;   // { t, x, y }
    const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const reset = () => {
      el.style.transform = '';
      el.style.transformOrigin = '';
      el.style.willChange = '';
      start = null; scale = 1;
    };
    const onStart = (e) => {
      if (e.touches.length !== 2) return;
      const [a, b] = e.touches;
      const r = el.getBoundingClientRect();
      start = { dist: dist(e.touches) || 1, midX: (a.clientX + b.clientX) / 2, midY: (a.clientY + b.clientY) / 2 };
      el.style.willChange = 'transform';
      el.style.transformOrigin = `${start.midX - r.left}px ${start.midY - r.top}px`;
      lastTap = null;
    };
    const onMove = (e) => {
      if (!start || e.touches.length !== 2) return;
      e.preventDefault();   // the page, not the screen
      const z0 = zoomRef.current;
      const { min: lo, max: hi } = lim();
      scale = clamp(dist(e.touches) / start.dist, lo / z0, hi / z0);
      el.style.transform = `scale(${scale})`;
    };
    const onEnd = (e) => {
      if (start && e.touches.length < 2) {
        const { midX, midY } = start;
        const next = zoomRef.current * scale;
        reset();
        settle(el, next, midX, midY);
        return;
      }
      // A double tap on the page itself (never on a field or a button, which
      // have taps of their own): 200% around the tap, and back to fit.
      if (e.touches.length || e.changedTouches.length !== 1) return;
      if (e.target.closest?.('button, a, input, select, textarea, label, [role="button"]')) { lastTap = null; return; }
      const t = e.changedTouches[0];
      const now = Date.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30) {
        lastTap = null;
        e.preventDefault();
        const z = zoomRef.current;
        const { min: lo } = lim();
        settle(el, z < (lo + DOUBLE_TAP_ZOOM) / 2 ? DOUBLE_TAP_ZOOM : lo, t.clientX, t.clientY);
      } else {
        lastTap = { t: now, x: t.clientX, y: t.clientY };
      }
    };
    // Safari's own pinch event: kept off the page so it does not magnify
    // the screen while this one is scaling the document.
    const onGesture = (e) => e.preventDefault();
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: false });
    el.addEventListener('touchcancel', reset);
    el.addEventListener('gesturestart', onGesture);
    el._nxPinchOff = () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', reset);
      el.removeEventListener('gesturestart', onGesture);
      reset();
      els.current.delete(el);
    };
  }, [settle]);

  useEffect(() => () => {
    for (const el of [...els.current]) el._nxPinchOff?.();
  }, []);

  // A callback ref for each page container. One finger still scrolls both
  // ways; the browser's own pinch and double-tap stay off the page.
  return {
    pinchRef: useCallback((el) => { if (enabled) attach(el); }, [enabled, attach]),
    pinchStyle: enabled ? { touchAction: 'pan-x pan-y' } : undefined,
  };
}
