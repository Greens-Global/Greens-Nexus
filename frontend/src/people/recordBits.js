// What the People screens share: the words and small rules about a person.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect } from 'react';

const STATUS_META = {
  onboarding: { label: 'Onboarding', bg: 'hsla(var(--color-blue),0.1)',    fg: 'hsl(var(--color-blue))' },
  active:     { label: 'Active',     bg: 'hsla(var(--color-green),0.1)',   fg: 'hsl(var(--color-green))' },
  inactive:   { label: 'Inactive',   bg: 'hsla(var(--color-orange),0.12)', fg: 'hsl(var(--color-orange))' },
  offboarded: { label: 'Left',       bg: 'var(--mist)',                    fg: 'var(--muted)' },
};
// A staged external (an unreleased test account, hr.py) is its own badge,
// never "Active" (11/16/2026). Kept out of STATUS_META so the status filter
// does not offer it.
const STAGED_META = { label: 'Staged', bg: 'var(--mist)', fg: 'var(--muted)' };
export const statusMetaOf = (e) => STATUS_META[e?.status] || (e?.status === 'staged' ? STAGED_META : STATUS_META.active);

// INACTIVE_STATUSES (the Inactive tab's statuses) and peopleTallies (every
// people count on this screen) live in people/lib.js.
// Guest (Microsoft 365 guest) and external (no M365 login) rows - one
// predicate for the whole screen.
export const isExternalPerson = (e) => ['guest', 'external'].includes(e?.identityType || 'internal');
// Search text: lowercased with accents folded, so "jose" finds José (11/16/2026).
export const foldText = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export const FL = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', display: 'block', marginBottom: 6, letterSpacing: '.04em' };

export const AVATAR_HUES = ['215,75%,45%', '142,60%,35%', '30,80%,48%', '271,60%,48%', '350,65%,48%'];
export const fullName = e => [e.firstName, e.lastName].filter(Boolean).join(' ');

export function useIsMobile(bp = 900) {
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia(`(max-width: ${bp}px)`).matches);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${bp}px)`);
    const h = e => setMobile(e.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, [bp]);
  return mobile;
}

// The record's Actions menu (11/08/2026): every action HR can take, the
// ones that cannot be taken back last and in red. `null` is a divider.
// The buttons in a person's header stand at one height.
export const HEAD_BTN = { height: 36, padding: '0 14px', borderRadius: 8, fontSize: 13, boxSizing: 'border-box', flex: 'none' };
