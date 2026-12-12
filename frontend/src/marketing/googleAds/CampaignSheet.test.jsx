import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// Changing Google Ads from Nexus (Neil, 12/10/2026): a campaign read live
// from Google; Managers and above pause it, set its daily budget, add
// keywords and write ads; everyone else reads it. A new campaign is made in
// one step from "+ New".

const api = {
  getAdsCampaign: vi.fn(), changeAdsCampaign: vi.fn(), addAdsKeywords: vi.fn(),
  getAdsNewCampaignChoices: vi.fn(), createAdsCampaign: vi.fn(),
}
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }))

const { default: CampaignSheet } = await import('./CampaignSheet')
const { default: NewCampaignSheet } = await import('./NewCampaignSheet')

const LIMITS = { headline: 30, description: 90, path: 15, dailyBudget: 10000, bid: 1000, radius: 100 }
const detail = (over = {}) => ({
  campaign: {
    customerId: '100', campaignId: '1', key: '100|1', name: 'Murrieta - Search', facility: 'Greens Murrieta',
    status: 'ENABLED', statusWords: 'Active', platform: 'Google Search', biddingWords: 'Maximize Clicks',
    manualBids: false, dailyBudget: 50, budgetShared: false, searchParts: true,
  },
  adGroups: [{ id: '5', name: 'Main', status: 'ENABLED', bid: 0 }],
  keywords: [{ adGroupId: '5', adGroup: 'Main', id: '11', text: 'storage murrieta', match: 'PHRASE', status: 'ENABLED', bid: 0 }],
  negatives: [{ id: '40', text: 'jobs', match: 'BROAD' }],
  ads: [{ adGroupId: '5', adGroup: 'Main', id: '900', type: 'RESPONSIVE_SEARCH_AD', editable: true, status: 'ENABLED',
          approval: 'Approved', finalUrl: 'https://greensstorage.com', headlines: ['Storage in Murrieta', 'Climate Control', 'Rent Online'],
          descriptions: ['Clean, secure units.', 'Reserve in minutes.'], path1: '', path2: '' }],
  changes: [{ id: 'c1', summary: 'Daily budget $40.00 to $50.00', ok: true, by: 'Pat Lee', at: '2026-12-10T18:00:00Z' }],
  currency: 'USD', canChange: true, limits: LIMITS, ...over,
})

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset())
})

describe('Campaign sheet', () => {
  it('pauses the campaign and saves the daily budget, showing what Google answers', async () => {
    api.getAdsCampaign.mockResolvedValue(detail())
    api.changeAdsCampaign.mockImplementation(async (_c, _k, body) => detail(body.status
      ? { campaign: { ...detail().campaign, status: 'PAUSED', statusWords: 'Paused' } }
      : { campaign: { ...detail().campaign, dailyBudget: 75 } }))
    const onChanged = vi.fn()
    render(<CampaignSheet campaignKey="100|1" onClose={() => {}} onChanged={onChanged} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Pause' }))[0])   // the campaign's own, first
    await waitFor(() => expect(api.changeAdsCampaign).toHaveBeenCalledWith('100', '1', { status: 'PAUSED' }))
    expect((await screen.findAllByRole('button', { name: 'Turn On' })).length).toBe(1)
    fireEvent.change(screen.getByLabelText('Daily Budget'), { target: { value: '75' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Budget' }))
    await waitFor(() => expect(api.changeAdsCampaign).toHaveBeenCalledWith('100', '1', { dailyBudget: '75' }))
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Daily budget $40.00 to $50.00')).toBeTruthy()
  })

  it('adds keywords to the only ad group and says what Google refused', async () => {
    api.getAdsCampaign.mockResolvedValue(detail())
    api.addAdsKeywords.mockRejectedValue(new Error('Google Ads said: keyword has invalid characters'))
    render(<CampaignSheet campaignKey="100|1" onClose={() => {}} />)
    fireEvent.change(await screen.findByLabelText(/Add Keywords/), { target: { value: 'boat storage' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Keywords' }))
    await waitFor(() => expect(api.addAdsKeywords).toHaveBeenCalledWith('100', '1', { adGroupId: '5', keywords: 'boat storage', matchType: 'PHRASE' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/invalid characters/)
  })

  it('reads only for someone below Manager', async () => {
    api.getAdsCampaign.mockResolvedValue(detail({ canChange: false }))
    render(<CampaignSheet campaignKey="100|1" onClose={() => {}} />)
    expect(await screen.findByText(/Changing Google Ads is for Managers and above/)).toBeTruthy()
    expect(screen.getByText('storage murrieta')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByLabelText('Daily Budget')).toBeNull()
  })

  it('a failed read says so with Retry, never a blank sheet', async () => {
    api.getAdsCampaign.mockRejectedValue(new Error('No Google Ads account is connected yet.'))
    render(<CampaignSheet campaignKey="100|1" onClose={() => {}} />)
    expect(await screen.findByText(/No Google Ads account is connected yet/)).toBeTruthy()
  })
})

describe('New Campaign sheet', () => {
  it('leads with the picked property and makes the campaign in one step', async () => {
    api.getAdsNewCampaignChoices.mockResolvedValue({
      accounts: [{ id: '100', name: 'Greens Storage', currency: 'USD' }],
      properties: [{ name: 'Greens Fresno', hasPoint: true }, { name: 'Greens Murrieta', hasPoint: true }, { name: 'Greens Nowhere', hasPoint: false }],
      bidding: [{ key: 'clicks', label: 'Maximize Clicks' }, { key: 'manual', label: 'Manual Cost Per Click' }],
      limits: LIMITS,
    })
    api.createAdsCampaign.mockResolvedValue({ customerId: '100', campaignId: '555', key: '100|555' })
    const onClose = vi.fn()
    render(<NewCampaignSheet property="Greens Murrieta" onClose={onClose} />)
    expect((await screen.findByLabelText('Property')).value).toBe('Greens Murrieta')
    expect(screen.getByLabelText('Name').value).toBe('Greens Murrieta - Search')
    const make = screen.getByRole('button', { name: 'Make the Campaign' })
    expect(make.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Daily Budget ($)'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('One per line'), { target: { value: 'storage murrieta' } })
    ;['Storage in Murrieta', 'Climate Control', 'Rent Online'].forEach((h, i) =>
      fireEvent.change(screen.getByLabelText(`Headline ${i + 1}`), { target: { value: h } }))
    ;['Clean, secure units.', 'Reserve in minutes.'].forEach((d, i) =>
      fireEvent.change(screen.getByLabelText(`Description ${i + 1}`), { target: { value: d } }))
    fireEvent.change(screen.getByLabelText('Landing Page'), { target: { value: 'https://greensstorage.com/murrieta' } })
    expect(make.disabled).toBe(false)
    fireEvent.click(make)
    await waitFor(() => expect(api.createAdsCampaign).toHaveBeenCalledTimes(1))
    const body = api.createAdsCampaign.mock.calls[0][0]
    expect(body).toMatchObject({ facility: 'Greens Murrieta', dailyBudget: '25', status: 'PAUSED', keywords: 'storage murrieta', bid: null })
    expect(body.headlines).toHaveLength(3)
    fireEvent.click(await screen.findByRole('button', { name: 'Open the Campaign' }))
    expect(onClose).toHaveBeenCalledWith('100|555')
  })
})
