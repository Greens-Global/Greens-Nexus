// One rent change's place on its way to Cubby, on the row's own lines: the
// state in its color (a warning yellow with its icon), the server's reason
// under it, then the date sent - and, in red, the date Cubby shows when it is
// another one. Words only - no pill (12/09/2026).
import { AlertTriangle } from 'lucide-react';
import { formatDate } from '../../lib/datetime';
import { FS } from '../../lib/typeScale';
import { stateOf } from './cubbyPush';

const COLOR = { ok: 'var(--ok-fg)', warn: 'var(--warn-fg)', bad: 'var(--bad-fg)', muted: 'var(--muted)' };
const quiet = { fontSize: FS.label, color: 'var(--muted)' };

export default function ChangeState({ change }) {
  const s = stateOf(change.status);
  // cubbyChangeDate is the date Nexus sent; cubbySeenDate what Cubby shows.
  const seenDiffers = !!change.cubbySeenDate && change.cubbySeenDate !== change.cubbyChangeDate;
  return (
    <>
      <div data-state={change.status}
        style={{ fontSize: FS.label, fontWeight: 600, color: COLOR[s.tone] || 'var(--ink)', display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        {s.tone === 'warn' && <AlertTriangle size={12} aria-hidden="true" />}
        {s.words}
      </div>
      {change.pushDetail && change.status !== 'removed' && <div style={quiet}>{change.pushDetail}</div>}
      {change.status === 'withdrawn' && change.withdrawnUntil && <div style={quiet}>Watching until {formatDate(change.withdrawnUntil)}</div>}
      {(change.cubbyChangeDate || seenDiffers) && (
        <div style={quiet}>
          {change.cubbyChangeDate && <>Rent changes {formatDate(change.cubbyChangeDate)}{change.cubbyNoticeDate ? ` - notice ${formatDate(change.cubbyNoticeDate)}` : ''}</>}
          {seenDiffers && change.cubbyChangeDate && ' - '}
          {seenDiffers && (
            <span data-testid="cubby-seen" style={{ color: 'var(--bad-fg)', fontWeight: 600 }}>
              Cubby shows {formatDate(change.cubbySeenDate)}
            </span>
          )}
        </div>
      )}
    </>
  );
}
