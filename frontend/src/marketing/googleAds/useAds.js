import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import { useConnectionStatus } from '../gbp/useGbp'
import { ALL_PROPERTIES } from '../shared/facilities'
import { useMarketingScope } from '../shared/locationScope'

// The Google Ads connection (backend/routers/marketing_ads.py).
// Connected -> the real spend per campaign, mapped to facilities in Nexus.
// Not connected -> the sample page on dev / local, a plain line elsewhere.

const loadAdsStatus = () => api.getAdsStatus()
export function useAdsStatus() {
  return useConnectionStatus({
    param: 'ads', load: loadAdsStatus, label: 'Google Ads',
    connectedText: 'Google Ads is connected and the spend figures are synced.',
  })
}

// A sync or a new campaign mapping changes the spend picture -> the
// Marketing screens that read it (Insights' Findings) refresh.
export const ADS_CHANGED = 'nexus:ads-changed'
export function announceAdsChange() {
  window.dispatchEvent(new CustomEvent(ADS_CHANGED))
}

export const ADS_BAR = {
  title: 'Google Ads',
  start: () => api.startAdsConnect(),
  sync: () => api.syncAds(),
  disconnect: () => api.disconnectAds(),
  announce: announceAdsChange,
  adminBlurb: 'Connect the Google account that has access to the Google Ads manager account. Nexus reads the figures, and Managers and above change campaigns, keywords and ads from Nexus.',
  forbidden: 'You are seeing sample data. Real Google Ads figures need the Marketing access grant - ask an administrator.',
  syncedText: (out) => out?.errors?.length
    ? `Synced, but ${out.errors.length} account${out.errors.length === 1 ? '' : 's'} could not be read: ${out.errors.join('; ')}`
    : `Synced ${out?.accounts ?? 0} Google Ads account${out?.accounts === 1 ? '' : 's'}.`,
  disconnectedText: 'Google Ads is disconnected here. The synced figures, facility mapping and budgets are kept. To end Nexus\'s access for good, remove it in the Google account\'s third-party access.',
  countText: (st) => {
    const n = st.accounts?.length || 0
    return `${n} account${n === 1 ? '' : 's'}, ${st.campaignCount} campaign${st.campaignCount === 1 ? '' : 's'}`
  },
}

// Real spend for the module's Findings; null when not connected,
// without the grant, or while loading - callers keep the sample figures.
export function useAdsSummary() {
  const [summary, setSummary] = useState(null)
  useEffect(() => {
    let live = true
    const load = () => api.getAdsSummary()
      .then((s) => { if (live) setSummary(s?.connected ? s : null) })
      .catch(() => { if (live) setSummary(null) })
    load()
    window.addEventListener(ADS_CHANGED, load)
    return () => { live = false; window.removeEventListener(ADS_CHANGED, load) }
  }, [])
  return summary
}

// The report for the selected range and property (GET /marketing/ads/report).
export function useAdsReport(range, property, reloadKey) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const facility = property === ALL_PROPERTIES ? '' : property
  const { group } = useMarketingScope()   // the picked location group (Neil, 12/04/2026)
  // Only the latest request may land: a quick range or property change must
  // not leave the slower, older answer on screen.
  const latest = useRef(0)

  const load = useCallback(async () => {
    const mine = ++latest.current
    setLoading(true)
    setError('')
    try {
      const out = await api.getAdsReport({ start: range.start, end: range.end, facility, group })
      if (mine === latest.current) setData(out)
    } catch (e) {
      if (mine === latest.current) setError(e?.message || 'The Google Ads figures could not be loaded.')
    } finally {
      if (mine === latest.current) setLoading(false)
    }
  }, [range.start, range.end, facility, group])

  useEffect(() => { load() }, [load, reloadKey])
  return { data, error, loading, reload: load }
}
