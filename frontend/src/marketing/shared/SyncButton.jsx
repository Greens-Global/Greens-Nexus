import { RefreshCw } from 'lucide-react'
import { formatDateTime } from '../../lib/datetime'
import { useMarketingSync } from './marketingSync'

// The sync icon beside "+ New" (Sagar, 12/09/2026). An editor syncs both
// Google connections now; everyone else re-reads the figures (syncing Google
// is the editor grant's, the server's rule). The tooltip says when Google
// last synced; a failed sync says so in it and tints the icon. Nothing is
// drawn outside Marketing's shell (no MarketingSync provider).
export default function SyncButton() {
  const sync = useMarketingSync()
  if (!sync) return null
  const { busy, error, canSync, lastSyncAt, syncNow } = sync
  const verb = canSync ? 'Sync Now' : 'Refresh'
  const when = lastSyncAt ? `Last synced ${formatDateTime(lastSyncAt)}` : 'Not synced yet'
  const title = busy ? 'Syncing...' : error ? `The last sync did not finish: ${error}` : `${verb} - ${when}`
  return (
    <button type="button" className="secondary-btn" onClick={syncNow} disabled={busy}
      aria-label={busy ? 'Syncing Marketing' : `${verb} Marketing`} title={title} data-testid="marketing-sync"
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch', minWidth: 34, minHeight: 32, padding: '0 9px' }}>
      <RefreshCw size={15} aria-hidden="true"
        style={{ color: error ? 'var(--danger-fg, #b91c1c)' : undefined, animation: busy ? 'spin 0.9s linear infinite' : undefined }} />
      <span className="dk-sr-only" role="status">{busy ? 'Syncing' : error ? 'The last sync did not finish' : ''}</span>
    </button>
  )
}
