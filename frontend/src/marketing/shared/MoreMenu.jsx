import { useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import AnchoredMenu from '../../components/AnchoredMenu'
import { C } from '../theme'

// A page's less-used actions behind one "..." on the top row, so the row stays
// one line (Neil, 12/04/2026). items: [{ label, Icon, onClick | href }].
export default function MoreMenu({ items, label = 'More Actions' }) {
  const [open, setOpen] = useState(false)
  const btn = useRef(null)
  const shown = (items || []).filter(Boolean)
  if (!shown.length) return null
  const row = {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 10px', borderRadius: 6,
    fontSize: 13, color: C.gray700, textDecoration: 'none', textAlign: 'left',
  }
  return (
    <>
      <button ref={btn} type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} title={label}
        onClick={() => setOpen((o) => !o)}
        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 34, borderRadius: 8,
          border: '1px solid ' + C.gray200, background: C.white, color: C.gray600 }}>
        <MoreHorizontal size={16} />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} align="end" minWidth={220} style={{ padding: 6 }}>
        {shown.map(({ label: text, Icon, onClick, href }) => (href ? (
          <a key={text} role="menuitem" href={href} target="_blank" rel="noreferrer" style={row} onClick={() => setOpen(false)}>
            {Icon && <Icon size={14} />}{text}
          </a>
        ) : (
          <button key={text} type="button" role="menuitem" style={row} onClick={() => { setOpen(false); onClick?.() }}>
            {Icon && <Icon size={14} />}{text}
          </button>
        )))}
      </AnchoredMenu>
    </>
  )
}
