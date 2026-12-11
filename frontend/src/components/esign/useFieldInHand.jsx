import { useEffect, useState } from 'react';

// A field is placed only when one is IN HAND (Neil, 12/10/2026, B1 of the
// Nexus Sign review): pick Signature in the panel, the pointer carries a
// ghost of it over the page, one click drops it there and the hand is empty
// again; Escape or a second press on the same type puts it back. A plain
// click on the page places nothing - it used to drop whatever type was
// selected (Signature by default) over the body text, and that stray box
// went out with the envelope. Dragging a type onto the page still works.
//
// Shared by the send wizard and the template attachment placer so the two
// editors behave the same.
export default function useFieldInHand(meta) {
  const [inHand, setInHand] = useState(null);       // a FIELD_META key, or null
  const [ghost, setGhost] = useState(null);         // { page, x, y } under the pointer

  useEffect(() => {
    if (!inHand) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setInHand(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [inHand]);

  // The panel's button: press to pick it up, press again to put it back.
  const pick = (type) => { setGhost(null); setInHand(t => (t === type ? null : type)); };

  const at = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };

  // Spread on the page overlay. `place(page, x, y, type)` adds the field.
  const pageProps = (pageIdx, place) => ({
    onClick: (e) => {
      if (!inHand) return;
      const { x, y } = at(e);
      place(pageIdx, x, y, inHand);
      setInHand(null);
    },
    onPointerMove: inHand ? (e) => { const { x, y } = at(e); setGhost({ page: pageIdx, x, y }); } : undefined,
    onPointerLeave: inHand ? () => setGhost(g => (g?.page === pageIdx ? null : g)) : undefined,
    style: { cursor: inHand ? 'copy' : 'default' },
  });

  // The outline that follows the pointer while a field is in hand.
  const ghostOn = (pageIdx, color) => {
    if (!inHand || ghost?.page !== pageIdx) return null;
    const M = meta[inHand];
    if (!M) return null;
    const x = Math.min(0.98 - M.w, Math.max(0, ghost.x - M.w / 2));
    const y = Math.min(0.98 - M.h, Math.max(0, ghost.y - M.h / 2));
    return (
      <div data-field-ghost aria-hidden="true"
        style={{ position: 'absolute', left: `${x * 100}%`, top: `${y * 100}%`, width: `${M.w * 100}%`, height: `${M.h * 100}%`,
          border: `2px dashed ${color}`, borderRadius: 5, background: 'rgba(255,255,255,0.55)', pointerEvents: 'none',
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4, fontFamily: 'Inter,sans-serif',
          fontSize: 11, fontWeight: 700, color, whiteSpace: 'nowrap', overflow: 'hidden' }}>
        <M.Icon size={10} /> {M.label}
      </div>
    );
  };

  return { inHand, pick, putBack: () => setInHand(null), pageProps, ghostOn };
}
