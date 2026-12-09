import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import { GBP_CHANGED } from '../gbp/useGbp'
import { ADS_CHANGED } from '../googleAds/useAds'

// Auto sync for Marketing (Sagar, 12/09/2026). The server already pulls
// Google on its own (gbp_sync_loop every 30 minutes, google_ads_sync_loop
// every 2 hours, Cubby every 15) - what was missing was the SCREEN: it read
// its figures once and never again, and Sync Now lived in Settings. Now:
//   * while Marketing is open and the browser tab is on screen, every page
//     re-reads its figures every REFRESH_MS (and when the tab comes back after
//     being away that long) - a read only, nothing is asked of Google;
//   * on open, for someone who may sync (the Marketing editor grant, the
//     server's rule), a Google connection whose last sync is overdue
//     (STALE_MS - the server's schedule plus slack) is synced once;
//   * the sync icon beside "+ New" syncs both Google connections now (an
//     editor) or re-reads the figures (everyone else).
// Pages hear it through the events they already listen to (GBP_CHANGED,
// ADS_CHANGED) plus MARKETING_REFRESH for what is neither (Cubby's leads).

export const MARKETING_REFRESH = 'nexus:marketing-refresh'
export const REFRESH_MS = 5 * 60 * 1000
export const STALE_MS = { gbp: 40 * 60 * 1000, ads: 2.5 * 3600 * 1000 }

export function refreshMarketing() {
  for (const name of [GBP_CHANGED, ADS_CHANGED, MARKETING_REFRESH]) window.dispatchEvent(new CustomEvent(name))
}

// Re-run `fn` whenever Marketing asks every page to re-read (auto sync, the
// sync icon). Only MARKETING_REFRESH by default: a reply or a mapping already
// announces GBP_CHANGED / ADS_CHANGED and its own panel updates itself, so a
// page that also reloaded on those would load twice and race the panel.
export function useOnMarketingRefresh(fn, events = [MARKETING_REFRESH]) {
  const ref = useRef(fn)
  useEffect(() => { ref.current = fn })
  const key = events.join('|')
  useEffect(() => {
    const on = () => ref.current?.()
    const names = key.split('|')
    names.forEach((n) => window.addEventListener(n, on))
    return () => names.forEach((n) => window.removeEventListener(n, on))
  }, [key])
}

const age = (iso, now) => (iso ? now - new Date(iso).getTime() : Infinity)

// Which connections to sync on open: connected, and overdue by the schedule.
export function overdue(statuses, now = Date.now()) {
  return ['gbp', 'ads'].filter((k) => statuses[k]?.connected && age(statuses[k].lastSyncAt, now) > STALE_MS[k])
}

// The newest sync of the connected sources, for the icon's tooltip.
export function lastSynced(statuses) {
  return ['gbp', 'ads'].map((k) => (statuses[k]?.connected ? statuses[k].lastSyncAt : '')).filter(Boolean).sort().pop() || ''
}

const SYNC = { gbp: () => api.syncGbp(), ads: () => api.syncAds() }
const STATUS = { gbp: () => api.getGbpStatus(), ads: () => api.getAdsStatus() }

export const MarketingSync = createContext(null)
export const useMarketingSync = () => useContext(MarketingSync)

// The shell's hook. `canSync` = the Marketing editor grant.
export function useMarketingAutoSync(canSync) {
  const [statuses, setStatuses] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const readAt = useRef(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    readAt.current = Date.now()
    return () => { alive.current = false }
  }, [])

  const loadStatuses = useCallback(async () => {
    const out = {}
    await Promise.all(Object.entries(STATUS).map(([k, load]) => load().then((s) => { out[k] = s }).catch(() => {})))
    if (alive.current) setStatuses(out)
    return out
  }, [])

  const reread = useCallback(() => {
    readAt.current = Date.now()
    refreshMarketing()
    loadStatuses()
  }, [loadStatuses])

  // Sync the given connections (default: every connected one), then re-read.
  const syncNow = useCallback(async (which) => {
    if (!canSync) { reread(); return }
    setBusy(true)
    setError('')
    try {
      const st = await loadStatuses()
      const keys = which || ['gbp', 'ads'].filter((k) => st[k]?.connected)
      const done = await Promise.allSettled(keys.map((k) => SYNC[k]()))
      const failed = done.find((d) => d.status === 'rejected')
      if (alive.current && failed) setError(failed.reason?.message || 'The sync did not finish.')
    } finally {
      if (alive.current) setBusy(false)
      reread()
    }
  }, [canSync, loadStatuses, reread])

  // On open: sync what is overdue (editors), else just read the statuses.
  useEffect(() => {
    let live = true
    loadStatuses().then((st) => {
      const due = canSync ? overdue(st) : []
      if (live && due.length) syncNow(due)
    })
    return () => { live = false }
  }, [canSync, loadStatuses, syncNow])

  // Every REFRESH_MS on screen, and on coming back after that long away.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible' && Date.now() - readAt.current >= REFRESH_MS) reread()
    }
    const id = setInterval(tick, 30 * 1000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick) }
  }, [reread])

  return useMemo(() => ({ busy, error, canSync, lastSyncAt: lastSynced(statuses), syncNow: () => syncNow() }),
    [busy, error, canSync, statuses, syncNow])
}
