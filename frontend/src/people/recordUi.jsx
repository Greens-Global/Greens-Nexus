// What the People screens share on screen: the photo, a company's logo, the menu.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import PersonHover from '../components/PersonHoverCard';
import { AVATAR_HUES, HEAD_BTN, fullName } from './recordBits';
const initials = e => `${(e.firstName || '?')[0]}${(e.lastName || '')[0] || ''}`.toUpperCase();
const hueFor = e => AVATAR_HUES[(e.employeeCode || e.id || '').split('').reduce((n, c) => n + c.charCodeAt(0), 0) % AVATAR_HUES.length];

// `card={false}` for avatars already inside a clickable row (the People table,
// org-chart nodes) - those rows select the person themselves, so a nested click
// target and a floating card would fight the row.
export function Avatar({ e, size = 38, card = true }) {
  const img = e.photoUrl
    ? <img src={e.photoUrl} alt="" draggable={false} style={{ width: size, height: size, borderRadius: size * 0.28, objectFit: 'cover', flexShrink: 0 }} />
    : (
      <div style={{ width: size, height: size, borderRadius: size * 0.28, background: `hsla(${hueFor(e)},0.13)`, color: `hsl(${hueFor(e)})`, fontSize: size * 0.34, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {initials(e)}
      </div>
    );
  return <PersonHover email={e.workEmail} name={fullName(e)} disabled={!card}>{img}</PersonHover>;
}
// The person's Actions menu is the green button on their page and in the side
// panel alike (Neil, 12/28/2026: "the actions button should be green on the
// page here") - it was a quiet outline on the page for round 1.
export function ActionsMenu({ items, label = 'Actions', icon = null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (ev) => { if (ref.current && !ref.current.contains(ev.target)) setOpen(false); };
    const key = (ev) => { if (ev.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      {icon ? (
        <button type="button" className="ppl-more" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>{icon}</button>
      ) : (
        <button type="button" className="primary-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)} style={HEAD_BTN}>
          {label} <ChevronDown size={15} />
        </button>
      )}
      {open && (
        <div role="menu" aria-label={label} className="header-user-dropdown" style={{ width: 250 }}>
          {items.map((it, i) => it.divider
            ? <div key={`d${i}`} className="hud-divider" role="separator" />
            : (
              <button key={it.label} type="button" role="menuitem" className="hud-item" disabled={it.disabled} title={it.title}
                onClick={() => { setOpen(false); it.onClick(); }}
                style={it.danger ? { color: 'hsl(var(--color-red))' } : undefined}>
                <it.Icon size={15} style={{ flexShrink: 0, color: it.danger ? 'hsl(var(--color-red))' : 'var(--muted)' }} aria-hidden="true" /> {it.label}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
