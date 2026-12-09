// A word on the Nexus Map with one plain sentence behind it (Round 2, Neil
// 12/09/2026: "every term explained where it appears"). A dotted underline;
// the sentence shows on hover, focus or tap, and Escape or a tap elsewhere
// puts it away. The sentences live in about.js GLOSSARY.
import { useEffect, useId, useRef, useState } from 'react';
import { GLOSSARY } from './about';

export default function Term({ word, children }) {
  const text = GLOSSARY[String(word || children || '').toLowerCase()];
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const ref = useRef(null);
  const id = useId();
  useEffect(() => {
    if (!pinned) return undefined;
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) { setPinned(false); setOpen(false); } };
    const key = (e) => { if (e.key === 'Escape') { setPinned(false); setOpen(false); } };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key); };
  }, [pinned]);
  const [at, setAt] = useState(null);
  // Placed on the page itself (fixed), kept inside the window: the panel it
  // sits in scrolls and would cut it off at its edge.
  const place = () => {
    const r = ref.current?.getBoundingClientRect?.();
    if (!r) return;
    const room = document.documentElement?.clientWidth || window.innerWidth || 320;
    const width = Math.min(280, room - 24);
    setAt({ left: Math.max(12, Math.min(r.left, room - width - 12)), top: r.bottom + 6, width });
  };
  if (!text) return children;
  const shown = open || pinned;
  return (
    <span ref={ref} style={{ position: 'relative', display: 'inline' }}>
      <button type="button" className="nxmap-term" aria-describedby={shown ? id : undefined} aria-expanded={shown}
        onMouseEnter={() => { place(); setOpen(true); }} onMouseLeave={() => setOpen(false)}
        onFocus={() => { place(); setOpen(true); }} onBlur={() => { if (!pinned) setOpen(false); }}
        onClick={() => { place(); setPinned((v) => !v); setOpen(true); }}>
        {children}
      </button>
      {shown && (
        <span role="tooltip" id={id} className="nxmap-term-pop"
          style={at ? { position: 'fixed', left: at.left, top: at.top, maxWidth: at.width, marginTop: 0 } : { left: 0, top: '100%' }}>
          {text}
        </span>
      )}
    </span>
  );
}
