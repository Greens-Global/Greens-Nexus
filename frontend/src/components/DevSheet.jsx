// The dev bar's details on a phone (Neil, 12/21/2026: the bar stays one thin
// line, and "a few more things" open from it). The same facts and the same
// ways on as the computer's bar, handed down by DevBar - nothing is read here.
import { ChevronRight, ExternalLink } from 'lucide-react';
import { BottomSheet } from '../tasks/MobileTaskBar';
import { NX } from '../tasks/theme';
import { formatDateTime } from '../lib/datetime';
import { RUNNING_SINCE } from '../lib/useBuildVersion';

const row = {
  display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 52, padding: '8px 0', boxSizing: 'border-box',
  border: 'none', borderTop: `1px solid ${NX.border}`, background: 'none', font: 'inherit', fontSize: 15, color: NX.ink, textAlign: 'left',
};

function Go({ label, value, Icon = ChevronRight, onClick }) {
  return (
    <button type="button" onClick={onClick} style={{ ...row, cursor: 'pointer' }}>
      <span style={{ flex: 1, fontWeight: 500 }}>{label}</span>
      {value != null && <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{value}</span>}
      <Icon size={17} aria-hidden="true" style={{ color: NX.dim, flexShrink: 0 }} />
    </button>
  );
}

export default function DevSheet({ copied, ahead, held, onAhead, onHeld, onProd, onClose }) {
  // The way on first: the app's move takes the sheet's own Back entry with it.
  const go = (fn) => () => { fn(); onClose(); };
  return (
    <BottomSheet title="Development Environment" onClose={onClose}>
      <p style={{ margin: '0 0 14px', fontSize: 14, lineHeight: 1.55, color: NX.dim }}>
        What you enter stays in dev. Email, Teams and phone alerts reach only Dev Testers. {copied}
      </p>
      {ahead != null && <Go label="Updates Not in Production" value={ahead} onClick={go(onAhead)} />}
      {held != null && <Go label="Alerts Held This Week" value={held} onClick={go(onHeld)} />}
      <Go label="Open This Page in Production" Icon={ExternalLink} onClick={go(onProd)} />
      <div style={{ ...row, color: NX.dim }}>
        <span style={{ flex: 1 }}>This Version</span><span>{formatDateTime(RUNNING_SINCE)}</span>
      </div>
    </BottomSheet>
  );
}
