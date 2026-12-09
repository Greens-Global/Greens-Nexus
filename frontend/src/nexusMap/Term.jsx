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
  if (!text) return children;
  const shown = open || pinned;
  return (
    <span ref={ref} style={{ position: 'relative', display: 'inline' }}>
      <button type="button" className="nxmap-term" aria-describedby={shown ? id : undefined} aria-expanded={shown}
        onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)} onBlur={() => { if (!pinned) setOpen(false); }}
        onClick={() => { setPinned((v) => !v); setOpen(true); }}>
        {children}
      </button>
      {shown && <span role="tooltip" id={id} className="nxmap-term-pop" style={{ left: 0, top: '100%' }}>{text}</span>}
    </span>
  );
}
