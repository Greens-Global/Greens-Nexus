// Modal folder picker - the folder browser in pick mode. Kept dumb: the parent
// decides what the picked path means (a wiring value, a person's folder, ...).
// Shared by the Wiring tab and the People-card folder actions.
//
// Two ways in (Visesh, Aug 10): browse down the tree, or PASTE - either a plain
// /Shared/... path or a full Egnyte link copied from the Egnyte web app's
// address bar (the ...#storage/files/1/... form). Pasting jumps the browser to
// that folder rather than accepting it blind, so a typo shows up as "could not
// open that folder" here instead of a silently mis-wired surface.
//
// 12/02/2026 (Neil): the address is read by the one reader every folder box
// uses (lib.js readEgnytePaste / findEgnyteFolder) - every form Egnyte's web
// gives, the "%" codes included - and a pasted address jumps there at once,
// no second click. A click outside the picker no longer closes it ("if we
// click off the screen the window disappears I don't want that happening"):
// it nudges and Close lights up (lib/usePopupNudge.js).
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, FolderSearch, X } from 'lucide-react';
import EgnyteFolderBrowser from './EgnyteFolderBrowser';
import { BODY, CARD, HEADING } from './ui';
import { findEgnyteFolder, readEgnytePaste } from './lib';
import { usePopupNudge } from '../lib/usePopupNudge';

// Whether the box holds something to go to: an Egnyte address in any form, or
// a plain path as typed.
const canGo = (v) => { const s = (v || '').trim(); return !!s && (!!readEgnytePaste(s) || !/^https?:|egnyte\.com/i.test(s)); };

// showTree: the Files screen's folder tree on the left as well (Save to Files,
// Charmi 10/02: "use the same UI so it's familiar") - the picker grows to fit.
export default function FolderPickModal({ startPath = '', title = 'Pick a Folder', hint = 'Browse to the folder, or paste its path, then press "Use This Folder".', onPick, onClose, showTree = false }) {
  const [start, setStart] = useState(startPath);
  const [pasted, setPasted] = useState('');
  const [miss, setMiss] = useState('');
  const { nudge, popupClass, closeClass } = usePopupNudge();
  // Escape closes the picker, and only the picker: heard before the window under it, which closed instead.
  const closer = useRef(onClose);
  useEffect(() => { closer.current = onClose; }, [onClose]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); closer.current?.(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const go = (raw) => {
    const s = (raw || '').trim();
    if (!canGo(s)) return;
    setMiss('');
    const read = readEgnytePaste(s);
    if (!read) { setStart(s); return; }                // a plain path as typed
    if (read.path) setStart(read.path);                // at once; corrected below if Egnyte has the other reading
    findEgnyteFolder(s).then((f) => {
      if (f?.path && !f.missing) setStart(f.path);
      else if (f?.missing) setMiss(f.message || 'Could not open that folder in Egnyte. Check the address.');
    });
  };
  const jump = (e) => { e?.preventDefault(); go(pasted); };
  const onPaste = (e) => {
    const text = e.clipboardData?.getData('text') || '';
    if (!readEgnytePaste(text)) return;
    e.preventDefault();
    setPasted(text.trim());
    go(text);
  };

  return (
    <div
      data-nx-esc-layer=""
      onClick={e => { if (e.target === e.currentTarget) nudge(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 9000, background: 'rgba(15,18,24,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      {/* With the tree (11/18, Urmi: picking a folder scrolled the whole
          picker to its end, Use This Folder out of sight): a fixed height, and
          the tree and the folder each scroll in their own pane - the card
          itself never scrolls (egx-picker in style.css). */}
      <div className={`nx-popup${showTree ? ' egx-picker' : ''} ${popupClass}`} style={{ ...CARD, width: showTree ? 'max(72vw, min(1180px, 100%))' : undefined, height: showTree ? '90vh' : undefined, overflowY: showTree ? 'hidden' : 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ ...HEADING, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderSearch size={16} /> {title}
          </div>
          <button type="button" className={`secondary-btn ${closeClass}`} onClick={onClose} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <X size={13} /> Close
          </button>
        </div>
        <div style={{ ...BODY, fontSize: 13 }}>{hint}</div>
        <form onSubmit={jump} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            className="form-input"
            value={pasted}
            onChange={e => setPasted(e.target.value)}
            onPaste={onPaste}
            placeholder="Paste a folder path (/Shared/…) or an Egnyte link"
            style={{ flex: '1 1 320px', minWidth: 0, fontFamily: 'ui-monospace, monospace', fontSize: 13 }}
          />
          <button type="submit" className="secondary-btn" disabled={!canGo(pasted)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ArrowRight size={13} /> Go To Folder
          </button>
        </form>
        {miss && <div role="status" style={{ ...BODY, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{miss}</div>}
        <EgnyteFolderBrowser initialPath={start} showUpload={false} showTree={showTree} onPick={onPick} />
      </div>
    </div>
  );
}
