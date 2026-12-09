/* eslint-disable react-refresh/only-export-components */
import { Lock } from 'lucide-react';
import { MODULES, useRole } from '../contexts/RoleContext';
import { FS } from '../lib/typeScale';

// Act As never shows more than the actor's own access (Neil, 12/09/2026: "It
// should not allow screens that the actor can't open but it should be very
// clear that they can't open it because they don't have permission and not
// just because the actor doesn't have access. Make it clear.").
//
// A module the person being acted as can open and the actor cannot stays in
// the menu with a lock (/roles/me actAsWithheld); opening it - from the menu,
// a link or a refusal the API marked `act-as-own-access` (auth.act_as_refusal)
// - shows this panel: what is closed, why, and the way out. Plain words and
// type, no box, no colored bar.

export const ACT_AS_REASON = 'act-as-own-access';

export const isActAsRefusal = (err) => !!err && err.detail?.reason === ACT_AS_REASON;

export function moduleLabel(id) {
  return MODULES.find(m => m.id === id)?.label || String(id || '').replace(/[-_]/g, ' ');
}

export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'this person';
}

export function actAsLockedMessage(who, moduleName) {
  return `You are acting as ${who}. ${who} can open ${moduleName}, but you do not have ${moduleName} `
    + 'access yourself - Act As never shows more than your own access.';
}

export default function ActAsLockedPanel({ moduleId, message, onNavigate }) {
  const role = useRole() || {};
  const { actingAs, stopActAs } = role;
  const who = firstName(actingAs?.targetName || actingAs?.targetEmail?.split('@')[0]);
  const name = moduleId ? moduleLabel(moduleId) : '';
  const text = message || actAsLockedMessage(who, name || 'this screen');
  return (
    <div role="alert" data-testid="act-as-locked"
      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '50vh', gap: 14, textAlign: 'center', padding: '0 24px' }}>
      <Lock size={28} aria-hidden="true" style={{ color: 'var(--muted)' }} />
      <div style={{ fontWeight: 600, fontSize: FS.section, color: 'var(--ink)' }}>
        {name ? `${name} Is Not Open to You` : 'Not Open to You'}
      </div>
      <div style={{ fontSize: FS.read, color: 'var(--muted)', maxWidth: 460, lineHeight: 1.55 }}>{text}</div>
      <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
        {stopActAs && <button type="button" className="primary-btn" onClick={() => stopActAs()}>Exit Act As</button>}
        {onNavigate && <button type="button" className="secondary-btn" onClick={() => onNavigate('dashboard')}>Go to Dashboard</button>}
      </div>
    </div>
  );
}
