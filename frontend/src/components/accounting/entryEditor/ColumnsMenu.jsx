import { useRef, useState } from 'react';
import { Columns3 } from 'lucide-react';
import AnchoredMenu from '../../AnchoredMenu';
import { COLUMNS } from './entryModel';

const ALWAYS = ['account', 'debit', 'credit'];
/** Which columns the entry shows, and the way back to the standard order and widths. */
export default function ColumnsMenu({ view }) {
  const [open, setOpen] = useState(false);
  const at = useRef(null);
  const away = view.hidden.filter((k) => !view.used.has(k)).length;
  return (
    <>
      <button ref={at} type="button" className="ee-quiet" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}><Columns3 size={14} aria-hidden="true" /> Columns{away ? ` (${away} Hidden)` : ''}</button>
      <AnchoredMenu anchorRef={at} open={open} onClose={() => setOpen(false)} align="end" role="dialog" aria-label="Columns" className="ee-cols">
        <p>Drag a heading to move it, its edge to size it. Kept for you alone.</p>
        {view.order.map((k) => (
          <label key={k}><input type="checkbox" checked={!view.hidden.includes(k)} disabled={ALWAYS.includes(k)} onChange={() => view.toggle(k)} /> {COLUMNS.find((c) => c.key === k).label}{view.hidden.includes(k) && view.used.has(k) && <span>shown: this entry uses it</span>}</label>
        ))}
        <button type="button" className="ee-quiet is-set" disabled={!view.changed} onClick={view.reset}>Back to Standard</button>
      </AnchoredMenu>
    </>
  );
}
