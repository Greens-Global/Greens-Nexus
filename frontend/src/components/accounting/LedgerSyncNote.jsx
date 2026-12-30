import { useEffect } from 'react';
import { formatDateTime, formatTime } from '../../lib/datetime';
import { clearLedgerSync, useLedgerSync } from '../../lib/ledgerSync';

/** "4:54 PM", with the day in front when it is not today. */
export function syncTime(at, now = new Date()) {
  const d = new Date(at || NaN);
  if (Number.isNaN(d.getTime())) return '';
  return d.toDateString() === now.toDateString() ? formatTime(d) : formatDateTime(d);
}

function words({ phase, at }) {
  const when = syncTime(at);
  const old = when ? ` These figures are from ${when}.` : '';
  if (phase === 'syncing') return 'Syncing from Intacct, usually under a minute. You can keep working.';
  if (phase === 'done') return `Up to date with Intacct${when ? ` as of ${when}` : ''}.`;
  if (phase === 'failed') return `Could not sync from Intacct.${old} Try again in a few minutes.`;
  if (phase === 'slow') return `This sync is taking longer than usual.${old} Try again in a few minutes.`;
  if (phase === 'off') return `Syncing from Intacct is switched off.${old}`;
  return '';
}

/** What a Refresh is doing, on every Accounting screen (lib/ledgerSync.js). */
export default function LedgerSyncNote() {
  const sync = useLedgerSync();
  useEffect(() => {
    if (!sync.phase || sync.phase === 'syncing') return undefined;
    const t = setTimeout(clearLedgerSync, sync.phase === 'done' ? 5000 : 15000);
    return () => clearTimeout(t);
  }, [sync]);
  if (!sync.phase) return null;
  return (
    <div className="nx-undo" role="status">
      <span>{words(sync)}</span>
      {sync.phase !== 'syncing' && sync.phase !== 'done' && <button type="button" onClick={clearLedgerSync}>Dismiss</button>}
    </div>
  );
}
