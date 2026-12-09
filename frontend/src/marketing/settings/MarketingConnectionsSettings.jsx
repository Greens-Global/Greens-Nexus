// Settings > Connections > Google (Neil, 12/04/2026): "Remove the connected
// to Google message and tuck that away in a place that is relevant ...
// Settings, connections." The Marketing pages show a Google connection only
// when it is not established or needs attention; here it is always shown -
// the account, the last sync, Sync Now (Marketing editors) and Connect /
// Disconnect (administrators).
import GbpConnectionBar from '../gbp/GbpConnectionBar'
import { useGbpStatus } from '../gbp/useGbp'
import { useAdsStatus, ADS_BAR, announceAdsChange } from '../googleAds/useAds'
import { announceGbpChange } from '../gbp/useGbp'

export default function MarketingConnectionsSettings() {
  const gbp = useGbpStatus()
  const ads = useAdsStatus()
  const title = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', margin: '0 0 8px' }
  return (
    <div>
      <p style={title}>Google Business Profile</p>
      <GbpConnectionBar gbp={gbp} full onSynced={announceGbpChange} />
      <p style={{ ...title, marginTop: 16 }}>Google Ads</p>
      <GbpConnectionBar gbp={ads} config={ADS_BAR} full onSynced={announceAdsChange} />
    </div>
  )
}
