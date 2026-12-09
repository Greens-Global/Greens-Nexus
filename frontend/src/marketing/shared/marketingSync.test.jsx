import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

// Marketing auto sync (Sagar, 12/09/2026): an overdue Google connection syncs
// on open for an editor, the figures re-read every five minutes on screen,
// and the sync icon beside "+ New" syncs now (an editor) or re-reads.

const api = { getGbpStatus: vi.fn(), getAdsStatus: vi.fn(), syncGbp: vi.fn(), syncAds: vi.fn() }
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }))

const { MarketingSync, useMarketingAutoSync, overdue, lastSynced, MARKETING_REFRESH, REFRESH_MS } = await import('./marketingSync')
const { default: SyncButton } = await import('./SyncButton')

const NOW = Date.parse('2026-12-09T18:00:00Z')
const ago = (min) => new Date(NOW - min * 60000).toISOString()

function Shell({ canSync }) {
  const sync = useMarketingAutoSync(canSync)
  return <MarketingSync.Provider value={sync}><SyncButton /></MarketingSync.Provider>
}

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset())
  api.syncGbp.mockResolvedValue({ locations: 1, reviews: 2 })
  api.syncAds.mockResolvedValue({ accounts: 1 })
})

describe('Marketing auto sync', () => {
  it('a connection is overdue past its schedule plus slack', () => {
    const st = { gbp: { connected: true, lastSyncAt: ago(45) }, ads: { connected: true, lastSyncAt: ago(60) } }
    expect(overdue(st, NOW)).toEqual(['gbp'])
    expect(overdue({ gbp: { connected: false } }, NOW)).toEqual([])
    expect(lastSynced(st)).toBe(ago(45) < ago(60) ? ago(60) : ago(45))
  })

  it('an editor syncs what is overdue on open; a viewer never syncs', async () => {
    api.getGbpStatus.mockResolvedValue({ connected: true, lastSyncAt: '2020-01-01T00:00:00Z' })
    api.getAdsStatus.mockResolvedValue({ connected: true, lastSyncAt: new Date().toISOString() })
    const { unmount } = render(<Shell canSync />)
    await waitFor(() => expect(api.syncGbp).toHaveBeenCalledTimes(1))
    expect(api.syncAds).not.toHaveBeenCalled()
    unmount()
    api.syncGbp.mockClear()
    render(<Shell canSync={false} />)
    await waitFor(() => expect(api.getGbpStatus).toHaveBeenCalled())
    expect(api.syncGbp).not.toHaveBeenCalled()
  })

  it('the icon syncs both connections now and tells every page to re-read', async () => {
    api.getGbpStatus.mockResolvedValue({ connected: true, lastSyncAt: new Date().toISOString() })
    api.getAdsStatus.mockResolvedValue({ connected: true, lastSyncAt: new Date().toISOString() })
    const heard = vi.fn()
    window.addEventListener(MARKETING_REFRESH, heard)
    render(<Shell canSync />)
    const btn = await screen.findByRole('button', { name: 'Sync Now Marketing' })
    await waitFor(() => expect(btn.title).toMatch(/^Sync Now - Last synced/))
    fireEvent.click(btn)
    await waitFor(() => expect(api.syncGbp).toHaveBeenCalledTimes(1))
    expect(api.syncAds).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(heard).toHaveBeenCalled())
    window.removeEventListener(MARKETING_REFRESH, heard)
  })

  it('without the editor grant the icon re-reads and asks Google nothing', async () => {
    api.getGbpStatus.mockResolvedValue({ connected: true, lastSyncAt: new Date().toISOString() })
    api.getAdsStatus.mockResolvedValue({ connected: false })
    const heard = vi.fn()
    window.addEventListener(MARKETING_REFRESH, heard)
    render(<Shell canSync={false} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh Marketing' }))
    expect(heard).toHaveBeenCalledTimes(1)
    expect(api.syncGbp).not.toHaveBeenCalled()
    window.removeEventListener(MARKETING_REFRESH, heard)
  })

  it('re-reads every five minutes while on screen', async () => {
    vi.useFakeTimers()
    try {
      api.getGbpStatus.mockResolvedValue({ connected: false })
      api.getAdsStatus.mockResolvedValue({ connected: false })
      const heard = vi.fn()
      window.addEventListener(MARKETING_REFRESH, heard)
      render(<Shell canSync />)
      await act(async () => { vi.advanceTimersByTime(REFRESH_MS - 60 * 1000) })
      expect(heard).not.toHaveBeenCalled()
      await act(async () => { vi.advanceTimersByTime(90 * 1000) })
      expect(heard).toHaveBeenCalledTimes(1)
      window.removeEventListener(MARKETING_REFRESH, heard)
    } finally { vi.useRealTimers() }
  })

  it('draws nothing outside the Marketing shell', () => {
    const { container } = render(<SyncButton />)
    expect(container.innerHTML).toBe('')
  })
})
