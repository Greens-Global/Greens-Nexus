import { useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import AnchoredMenu from '../../components/AnchoredMenu'
import { C } from '../theme'

// A Marketing page's extras behind ONE "..." (Neil, 12/04/2026: compact tops,
// extras under "..."). `items`: { key, label, Icon, onClick } or
// { key, label, Icon, href } for a link that opens in a new tab.
// One item is its own button - a "..." holding one thing is a wasted click.
export default function MoreMenu({ items = [], label = 'More Actions' }) {
  const btn = useRef(null)
  const [open, setOpen] = useState(false)
  const rows = items.filter(Boolean)
  if (rows.length === 0) return null
  const row = {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 10px', borderRadius: 6,
    fontSize: 13, color: C.gray700, background: 'transparent', border: 'none', cursor: 'pointer',
    textAlign: 'left', textDecoration: 'none',
  }
  if (rows.length === 1) {
    const { label: text, Icon, onClick, href } = rows[0]
    const solo = {
      display: 'inline-flex', alignItems: 'center', gap: 6, height: 34, padding: '0 12px', borderRadius: 8,
      border: '1px solid ' + C.gray200, background: C.white, color: C.gray700, fontSize: 13, fontWeight: 500,
      cursor: 'pointer', textDecoration: 'none', whiteSpace: 'nowrap',
    }
    const inner = <>{Icon && <Icon size={14} color={C.gray500} />}{text}</>
    return href
      ? <a href={href} target="_blank" rel="noreferrer" style={solo}>{inner}</a>
      : <button type="button" style={solo} onClick={() => onClick?.()}>{inner}</button>
  }
  const hover = {
    onMouseEnter: (e) => { e.currentTarget.style.background = C.gray50 },
    onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
  }
  return (
    <>
      <button ref={btn} type="button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 34, borderRadius: 8,
          border: '1px solid ' + C.gray200, background: C.white, color: C.gray600, cursor: 'pointer' }}>
        <MoreHorizontal size={16} />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} align="end" minWidth={200}
        style={{ background: C.white, border: '1px solid ' + C.gray200, borderRadius: 10, padding: 4,
          boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)' }}>
        <div>
          {rows.map(({ key, label: text, Icon, onClick, href }) => {
            const inner = <>{Icon && <Icon size={14} color={C.gray500} />}{text}</>
            return href ? (
              <a key={key} role="menuitem" href={href} target="_blank" rel="noreferrer" style={row} {...hover}
                onClick={() => setOpen(false)}>{inner}</a>
            ) : (
              <button key={key} role="menuitem" type="button" style={row} {...hover}
                onClick={() => { setOpen(false); onClick?.() }}>{inner}</button>
            )
          })}
        </div>
      </AnchoredMenu>
    </>
  )
}
