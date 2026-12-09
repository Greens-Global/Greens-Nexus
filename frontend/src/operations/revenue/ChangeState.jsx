// One rent change's place on its way to Cubby, on the row's own lines: the
// state in its color (a warning yellow with its icon), the server's reason
// under it, then the date Cubby holds. Words only - no pill (12/09/2026).
import { AlertTriangle } from 'lucide-react';
import { formatDate } from '../../lib/datetime';
import { FS } from '../../lib/typeScale';
import { stateOf } from './cubbyPush';

const COLOR = { ok: 'var(--ok-fg)', warn: 'var(--warn-fg)', bad: 'var(--bad-fg)', muted: 'var(--muted)' };
const quiet = { fontSize: FS.label, color: 'var(--muted)' };

export default function ChangeState({ change }) {
  const s = stateOf(change.status);
  return (
    <>
      <div data-state={change.status}
        style={{ fontSize: FS.label, fontWeight: 600, color: COLOR[s.tone] || 'var(--ink)', display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        {s.tone === 'warn' && <AlertTriangle size={12} aria-hidden="true" />}
        {s.words}
      </div>
      {change.pushDetail && change.status !== 'removed' && <div style={quiet}>{change.pushDetail}</div>}
      {change.cubbyChangeDate && (
        <div style={quiet}>
          Rent changes {formatDate(change.cubbyChangeDate)}{change.cubbyNoticeDate ? ` - notice ${formatDate(change.cubbyNoticeDate)}` : ''}
        </div>
      )}
    </>
  );
}
