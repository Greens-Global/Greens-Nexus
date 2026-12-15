import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, Minimize2 } from 'lucide-react';
import FullScreenButton, { useFullScreen } from './FullScreenButton';
import { FullScreenLine, useFullScreenEffects } from './accounting/fullScreen';

// Full Width and Full Screen for any big table (Neil, 12/14/2026: "Any full
// width table that would benefit from a larger view should have it" - icons,
// no words). One pair of icons, the same on every screen that takes it:
//   Full Width   the left menu folds away (kept per module, as before)
//   Full Screen  the header goes too; one line across the top names the page
//                and ends in Exit Full Screen, and Esc leaves. Never kept.
// Accounting draws the same pair beside its ledger search (views/Accounting.jsx).

const narrowNow = () => typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 900px)').matches;

/** The line's home: first in the page's own scroll box, so it stands above the toolbar. */
function useLineHost(on) {
  const [host, setHost] = useState(null);
  useEffect(() => {
    if (!on) return undefined;
    const view = document.querySelector('.viewport');
    if (!view) return undefined;
    const el = document.createElement('div');
    el.className = 'nx-fs-host';
    view.prepend(el);
    setHost(el);
    return () => { el.remove(); setHost(null); };
  }, [on]);
  return host;
}

export default function ViewSizeButtons({ module, trail, defaultOn = false, buttonStyle = {} }) {
  const [fullWidth, toggleFullWidth] = useFullScreen(module, { defaultOn });
  const [fullScreen, setFullScreen] = useState(false);
  const [narrow, setNarrow] = useState(narrowNow);
  useEffect(() => {
    const onResize = () => setNarrow(narrowNow());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const exit = useCallback(() => setFullScreen(false), []);
  const on = fullScreen && !narrow;
  useFullScreenEffects(on, exit);
  const host = useLineHost(on);
  if (narrow) return null;
  const base = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, padding: 0, borderRadius: 8,
    border: '1px solid var(--border, #e2e8f0)', background: 'var(--surface, #fff)', cursor: 'pointer', color: 'var(--text-secondary)', ...buttonStyle };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
      {!on && <FullScreenButton iconOnly on={fullWidth} onToggle={toggleFullWidth} style={{ ...base, color: fullWidth ? 'var(--text-primary)' : base.color }} />}
      <button type="button" onClick={() => setFullScreen((v) => !v)} aria-pressed={on}
        aria-label={on ? 'Exit Full Screen' : 'Full Screen'} title={on ? 'Exit Full Screen (Esc)' : 'Full Screen - the header goes too (Esc to come back)'} style={base}>
        {on ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
      </button>
      {on && host && createPortal(<FullScreenLine trail={trail} onExit={exit} />, host)}
    </span>
  );
}
