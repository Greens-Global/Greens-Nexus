// Sheets on a phone (Neil, 12/01/2026). Documents got a real phone editor on
// 11/13 and Sheets did not: three rows of header, then the computer's toolbar
// sliding off the right edge. On a phone the sheet is one header row, the
// grid, and this bar riding on the keyboard - the Notes and Documents phone
// bar's look (notes.css `.nt-pb`) with what a sheet needs under a thumb:
// undo and redo, bold, currency and percent, fill, sum, a row below; Aa opens
// a second row with the rest (italic, underline, alignment, wrap, decimals, a
// column, Format Cells). Every button runs the SAME command the computer's
// toolbar runs - the bar owns no behavior of its own.
import { useState } from 'react';
import {
  Undo2, Redo2, Bold, Italic, Underline, DollarSign, Percent, PaintBucket, Sigma, ListPlus, BetweenVerticalEnd,
  AlignLeft, AlignCenter, AlignRight, WrapText, CaseSensitive, PanelTop, KeyboardOff, Ban,
} from 'lucide-react';
import { useKeyboardInset, keyboardUp } from '../lib/useVisualViewport';
import '../notes/notes.css';

function PBtn({ icon: Icon, label, active, disabled, onClick, children }) {
  return (
    <button type="button" className={`nt-pb-btn${active ? ' is-on' : ''}`} title={label} aria-label={label}
      aria-pressed={active === undefined ? undefined : String(!!active)} disabled={disabled} tabIndex={-1}
      // onMouseDown keeps the cell being edited and the keyboard; a click would blur it first.
      onMouseDown={(e) => { e.preventDefault(); if (!disabled) onClick(); }}>
      {Icon ? <Icon size={20} strokeWidth={1.9} aria-hidden="true" /> : children}
    </button>
  );
}

const ALIGNS = [['left', AlignLeft, 'Align Left'], ['center', AlignCenter, 'Align Center'], ['right', AlignRight, 'Align Right']];

/**
 * `s` is the active cell's style; `run` the editor's own commands:
 * { undo, redo, toggle(key), numberFormat(nf), style(patch), decimals(delta), sum(), row(), column(), format(), blur() }.
 */
export default function SheetPhoneBar({ canEdit, canUndo, canRedo, s = {}, colors = [], run }) {
  const [open, setOpen] = useState('');   // '' | 'more' | 'fill'
  const inset = useKeyboardInset(true);
  const off = !canEdit;
  const flip = (what) => setOpen((o) => (o === what ? '' : what));
  return (
    <div className="nt-pb doc-pb nxs-pb" role="toolbar" aria-label="Sheet tools"
      style={{ bottom: inset, ...(inset && keyboardUp() ? { paddingBottom: 0 } : null) }}>
      {open === 'fill' && (
        <div className="nt-pb-row is-more" role="group" aria-label="Fill Color">
          <PBtn icon={Ban} label="No Fill" disabled={off} onClick={() => { run.style({ bg: null }); setOpen(''); }} />
          {colors.map((hex) => (
            <PBtn key={hex} label={`Fill ${hex}`} active={(s.bg || '').toLowerCase() === hex.toLowerCase()} disabled={off}
              onClick={() => { run.style({ bg: hex.toLowerCase() }); setOpen(''); }}>
              <span aria-hidden="true" style={{ width: 22, height: 22, borderRadius: '50%', background: hex, border: '1px solid var(--line)' }} />
            </PBtn>
          ))}
        </div>
      )}
      {open === 'more' && (
        <div className="nt-pb-row is-more">
          <PBtn icon={Italic} label="Italic" active={!!s.i} disabled={off} onClick={() => run.toggle('i')} />
          <PBtn icon={Underline} label="Underline" active={!!s.u} disabled={off} onClick={() => run.toggle('u')} />
          {ALIGNS.map(([v, Icon, label]) => (
            <PBtn key={v} icon={Icon} label={label} active={s.ha === v} disabled={off} onClick={() => run.style({ ha: s.ha === v ? null : v })} />
          ))}
          <PBtn icon={WrapText} label="Wrap Text" active={!!s.wrap} disabled={off} onClick={() => run.toggle('wrap')} />
          <PBtn label="Fewer Decimal Places" disabled={off} onClick={() => run.decimals(-1)}><span className="nxs-dec" aria-hidden="true">.0</span></PBtn>
          <PBtn label="More Decimal Places" disabled={off} onClick={() => run.decimals(1)}><span className="nxs-dec" aria-hidden="true">.00</span></PBtn>
          <PBtn icon={BetweenVerticalEnd} label="Insert a Column to the Right" disabled={off} onClick={() => run.column()} />
          <PBtn icon={PanelTop} label="Format Cells - fonts, sizes, colors and borders" disabled={off} onClick={() => { setOpen(''); run.format(); }} />
          <PBtn icon={KeyboardOff} label="Hide Keyboard" onClick={() => { setOpen(''); run.blur(); }} />
        </div>
      )}
      <div className="nt-pb-main">
        <div className="nt-pb-row">
          <PBtn icon={Undo2} label="Undo" disabled={off || !canUndo} onClick={() => run.undo()} />
          <PBtn icon={Redo2} label="Redo" disabled={off || !canRedo} onClick={() => run.redo()} />
          <span className="nt-pb-sep" aria-hidden="true" />
          <PBtn icon={Bold} label="Bold" active={!!s.b} disabled={off} onClick={() => run.toggle('b')} />
          <PBtn icon={DollarSign} label="Currency" active={s.nf === 'currency'} disabled={off} onClick={() => run.numberFormat(s.nf === 'currency' ? '' : 'currency')} />
          <PBtn icon={Percent} label="Percent" active={s.nf === 'percent'} disabled={off} onClick={() => run.numberFormat(s.nf === 'percent' ? '' : 'percent')} />
          <span className="nt-pb-sep" aria-hidden="true" />
          <PBtn icon={PaintBucket} label="Fill Color" active={open === 'fill'} disabled={off} onClick={() => flip('fill')} />
          <PBtn icon={Sigma} label="Sum" disabled={off} onClick={() => run.sum()} />
          <PBtn icon={ListPlus} label="Insert a Row Below" disabled={off} onClick={() => run.row()} />
        </div>
        {/* Aa stays put at the right edge; the row beside it scrolls if it must. */}
        <PBtn icon={CaseSensitive} label="More Formatting" active={open === 'more'} onClick={() => flip('more')} />
      </div>
    </div>
  );
}
