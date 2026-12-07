import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// Check Against Google (GET /marketing/ads/check): Google's totals beside
// Nexus's in words, the campaigns that differ, what counts as a conversion,
// and Sync Now and Check Again for an editor.

vi.mock('../../api', () => ({ api: { checkAds: vi.fn(), syncAds: vi.fn() } }))

import { api } from '../../api'
import AdsCheckSheet from './AdsCheckSheet'

const row = (measure, google, nexus) => ({ measure, google, nexus, difference: +(nexus - google).toFixed(2), matches: google === nexus })
const account = (o) => ({
  id: '100', name: 'Greens Storage', currency: 'USD', matches: true, campaigns: [], websiteTracked: false,
  totals: [row('impressions', 1000, 1000), row('clicks', 40, 40), row('conversions', 4, 4), row('spend', 120.5, 120.5)],
  actions: [{ name: 'Calls from ads', type: 'AD_CALL', typeLabel: 'Call from an ad', website: false, status: 'Enabled', primary: true, conversions: 4, allConversions: 5 }],
  ...o,
})
const ok = { start: '2026-11-01', end: '2026-11-30', checkedAt: '2026-12-04T20:00:00Z', syncedAt: '2026-12-04T19:00:00Z', matches: true, notRead: [], accounts: [account()] }
const range = { start: '2026-11-01', end: '2026-11-30' }

beforeEach(() => vi.clearAllMocks())

describe('AdsCheckSheet', () => {
  it('says the figures match and that the website sends nothing', async () => {
    api.checkAds.mockResolvedValue(ok)
    render(<AdsCheckSheet range={range} canSync onClose={() => {}} />)
    expect(await screen.findByText('Nexus matches Google Ads for 11/01/2026 - 11/30/2026.')).toBeTruthy()
    expect(api.checkAds).toHaveBeenCalledWith('2026-11-01', '2026-11-30')
    expect(screen.getAllByText('Matches')).toHaveLength(4)
    expect(screen.getByText(/Nothing on the website sends conversions/)).toBeTruthy()
    expect(screen.getByText('4 counted')).toBeTruthy()
    expect(screen.queryByText(/Sync Now and Check Again/)).toBeNull()
  })

  it('names a difference, the campaign, and syncs then checks again', async () => {
    const off = account({ matches: false, totals: [row('impressions', 1000, 1000), row('clicks', 40, 40), row('conversions', 5.5, 4), row('spend', 120.5, 120.5)],
      campaigns: [{ id: '1', name: 'Valley Center - Brand', rows: [row('conversions', 5.5, 4)] }] })
    api.checkAds.mockResolvedValueOnce({ ...ok, matches: false, accounts: [off] }).mockResolvedValue(ok)
    api.syncAds.mockResolvedValue({})
    const onSynced = vi.fn()
    render(<AdsCheckSheet range={range} canSync onClose={() => {}} onSynced={onSynced} />)
    expect(await screen.findByText(/Nexus differs from Google Ads/)).toBeTruthy()
    expect(screen.getByText('-1.5')).toBeTruthy()
    expect(screen.getByText(/Valley Center - Brand - conversions 5.5 in Google, 4 in Nexus/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sync Now and Check Again' }))
    await waitFor(() => expect(api.syncAds).toHaveBeenCalled())
    expect(await screen.findByText(/Nexus matches Google Ads/)).toBeTruthy()
    expect(onSynced).toHaveBeenCalled()
  })

  it('a failed check says so with Retry', async () => {
    api.checkAds.mockRejectedValueOnce(new Error('Google Ads said: quota')).mockResolvedValue(ok)
    render(<AdsCheckSheet range={range} onClose={() => {}} />)
    expect(await screen.findByText(/quota/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(await screen.findByText(/Nexus matches Google Ads/)).toBeTruthy()
  })
})
