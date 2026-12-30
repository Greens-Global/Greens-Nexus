import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// Render-smoke for Marketing > Google Ads on real Google Ads data (plan
// Phase 3, read-only): not connected -> the sample page on dev / local only
// (Neil, 12/02/2026), a plain line on production; connected -> the server's
// figures as two sentences, read-only campaign statuses, the
// campaign-to-property mapping and budgets saved on the server by editors.
// Google is never called - the API is mocked.

const flags = vi.hoisted(() => ({ samples: true }))
// The Nexus date box as a plain one, so a test can set a day (the real one: ui/DateInput.test.jsx).
vi.mock('../../ui/DateInput', () => ({
  DateInput: ({ value, onChange, ariaLabel }) => <input aria-label={ariaLabel} value={value || ''} onChange={(e) => onChange(e.target.value)} />,
}))
vi.mock('../shared/samples', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, get SHOW_SAMPLES() { return flags.samples } }
})

vi.mock('../../api', () => ({
  api: {
    getAdsStatus: vi.fn(),
    getAdsReport: vi.fn(),
    getAdsCampaigns: vi.fn(),
    mapAdsCampaigns: vi.fn(),
    startAdsConnect: vi.fn(),
  },
}))
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => true, canAccessModule: () => true }),
}))

import { api } from '../../api'
import GoogleAdsPage from './GoogleAdsPage'
import { formatMoney } from './format'
import MetricDetailModal from './MetricDetailModal'
import { MarketingLive } from '../shared/liveContext'
import { suggestFacility } from '../shared/facilities'

const range = { start: '2026-10-01', end: '2026-10-06' }
const budgets = { 'Greens Valley Center': 1000, 'Greens Escondido': 0, 'Greens Temecula': 0, 'Greens Fairfield': 0, 'Greens Murrieta': 0 }
const baseProps = {
  range, onRangeChange: () => {}, liveRange: range, onLiveRangeChange: () => {}, savedBudgets: budgets, property: 'All Properties', onPropertyChange: () => {}, onNavigate: () => {},
  monthlyBudgetByProperty: budgets,
  action: null, onClearAction: () => {},
}
const connected = {
  configured: true, connected: true, accountEmail: 'nexus@kadakia.com', accountLabel: 'Greens Global MCC',
  lastSyncAt: '2026-10-06T12:00:00Z', lastError: '', needsReconnect: false, accounts: [{ id: '100', name: 'Greens Storage' }],
  campaignCount: 2, unmappedCount: 1,
}
const day = (date, spend) => ({ date, impressions: 1000, clicks: 40, conversions: 3, spend })
const report = {
  rows: [day('2026-10-05', 120.5), day('2026-10-06', 80)], prevRows: [day('2026-10-03', 50), day('2026-10-04', 50)],
  campaigns: [
    { id: '100|1', name: 'Valley Center - Brand', platform: 'Google Search', facility: 'Greens Valley Center', status: 'Active', spend: 150.5, clicks: 60, conversions: 4, impressions: 1500 },
    { id: '100|2', name: 'Escondido - Local', platform: 'Google Local', facility: 'Unassigned', status: 'Paused', spend: 50, clicks: 20, conversions: 2, impressions: 500 },
  ],
  geoRows: [{ location: 'Greens Valley Center', impressions: 1500, clicks: 60, conversions: 4, spend: 150.5 },
            { location: 'Unassigned', impressions: 500, clicks: 20, conversions: 2, spend: 50 }],
  keywordRows: [{ keyword: 'storage near me', clicks: 30, impressions: 800, conversions: 2, spend: 70 }],
  monthSpend: 200.5, firstDate: '2025-08-01', currency: 'USD', syncedAt: '2026-10-06T12:00:00Z', error: '',
}

beforeEach(() => {
  vi.clearAllMocks()
  flags.samples = true
  api.getAdsReport.mockResolvedValue(report)
  api.getAdsCampaigns.mockResolvedValue([
    { id: '100|1', name: 'Valley Center - Brand', facility: 'Greens Valley Center', status: 'Active', platform: 'Google Search', account: 'Greens Storage' },
    { id: '100|2', name: 'Escondido - Local', facility: '', status: 'Paused', platform: 'Google Local', account: 'Greens Storage' },
  ])
})

describe('GoogleAdsPage', () => {
  it('on dev keeps the sample page, with the connect bar saying so', async () => {
    api.getAdsStatus.mockResolvedValue({ ...connected, connected: false })
    render(<GoogleAdsPage {...baseProps} />)
    expect(await screen.findByRole('button', { name: /Connect Google/ })).toBeTruthy()
    expect(screen.getByText('Storage - Branded')).toBeTruthy()          // a sample campaign
    expect(api.getAdsReport).not.toHaveBeenCalled()
  })

  it('on production never shows a sample figure: not connected is the bar, said once', async () => {
    flags.samples = false
    api.getAdsStatus.mockResolvedValue({ ...connected, connected: false })
    render(<GoogleAdsPage {...baseProps} />)
    expect(await screen.findByText('Google Ads Is Not Connected')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Connect Google/ })).toBeTruthy()
    expect(screen.getAllByText(/not connected/i)).toHaveLength(1)
    expect(screen.queryByText('Storage - Branded')).toBeNull()
    expect(screen.queryByText(/spent/)).toBeNull()
    expect(screen.queryByText(/sample (data|figures)/i)).toBeNull()
    expect(api.getAdsReport).not.toHaveBeenCalled()
  })

  it('on production without the grant says the grant is needed, and nothing else', async () => {
    flags.samples = false
    api.getAdsStatus.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    render(<GoogleAdsPage {...baseProps} />)
    expect(await screen.findByText(/Google Ads needs the Marketing access grant/)).toBeTruthy()
    expect(screen.queryByText('Storage - Branded')).toBeNull()
    expect(screen.queryByText(/sample data/i)).toBeNull()
  })

  it('shows the real figures once connected, with read-only campaign statuses', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    render(<GoogleAdsPage {...baseProps} />)
    expect(await screen.findByText('Valley Center - Brand')).toBeTruthy()
    expect(api.getAdsReport).toHaveBeenCalledWith({ start: '2026-10-01', end: '2026-10-06', facility: '', group: '' })
    expect(screen.queryByText('Storage - Branded')).toBeNull()
    expect(screen.queryByText(/Connected to Google/)).toBeNull()   // in Settings > Connections now (Neil, 12/04/2026)
    expect(screen.getByText(/1 campaign is not mapped to a property yet/)).toBeTruthy()
    expect(screen.getByText('storage near me')).toBeTruthy()
    // Map Campaigns, Open Google Ads and Download Report sit under the filter row's "..." (12/08/2026).
    fireEvent.click(screen.getByRole('button', { name: 'More Actions' }))
    expect(screen.getByRole('menuitem', { name: /Open Google Ads/ }).getAttribute('href')).toContain('ads.google.com')
    expect(screen.getByRole('menuitem', { name: /Download Report/ })).toBeTruthy()
  })

  it('a property asks the server for that property only', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    render(<GoogleAdsPage {...baseProps} property="Greens Valley Center" />)
    await waitFor(() => expect(api.getAdsReport).toHaveBeenCalledWith({ start: '2026-10-01', end: '2026-10-06', facility: 'Greens Valley Center', group: '' }))
  })

  it('maps an unmapped campaign to its suggested property', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    api.mapAdsCampaigns.mockResolvedValue([])
    render(<GoogleAdsPage {...baseProps} />)
    fireEvent.click(await screen.findByRole('button', { name: 'More Actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Map Campaigns/ }))
    const select = await screen.findByLabelText('Property for Escondido - Local')
    expect(select.value).toBe('Greens Escondido')
    expect(screen.getByText(/Suggested/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Save 1 Change/ }))
    await waitFor(() => expect(api.mapAdsCampaigns).toHaveBeenCalledWith([{ id: '100|2', facility: 'Greens Escondido' }]))
  })

  it('says the figures in two sentences, each figure opening its Metric sheet', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    render(<GoogleAdsPage {...baseProps} />)
    const spend = await screen.findByRole('button', { name: 'Total Spend: $200.50' })
    expect(spend.closest('p').textContent).toBe('$200.50 spent - 80 clicks - 6 conversions at $33.42 each')
    const line2 = screen.getByRole('button', { name: 'Impressions: 2,000' }).closest('p').textContent
    expect(line2).toContain('2,000 impressions - 4.00% click rate - $2.51 a click.')
    expect(line2).toContain('Against 10/03/2026 - 10/04/2026: spend up 100.5%, cost per conversion up 100.5%')
    expect(screen.getByText('cost per conversion up 100.5%').style.color).not.toBe(screen.getByText('spend up 100.5%').style.color)
    expect(screen.queryByText(/Total Spend/)).toBeNull()
    fireEvent.click(spend)
    expect(await screen.findByText('Trend Over This Range')).toBeTruthy()
    expect(screen.getByText('Top Campaigns by Total Spend')).toBeTruthy()
  })

  it('prints money in the account currency', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    api.getAdsReport.mockResolvedValue({ ...report, currency: 'EUR' })
    render(<GoogleAdsPage {...baseProps} />)
    expect(await screen.findByRole('button', { name: 'Total Spend: \u20ac200.50' })).toBeTruthy()
    expect(screen.getAllByText('\u20ac150.50').length).toBeGreaterThan(0)     // a campaign's spend
  })

  it('money takes the currency\'s own decimals, and no currency is dollars', () => {
    expect(formatMoney(1234, 'JPY')).toBe('\u00a51,234')
    expect(formatMoney(12.5, '')).toBe('$12.50')
    expect(formatMoney(12.5, undefined)).toBe('$12.50')
    expect(formatMoney(12450.75, 'USD', 0)).toBe('$12,451')
  })

  it('a period of zeros before has nothing to compare with, and no clicks has no cost a click', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    const zero = (date) => ({ date, impressions: 0, clicks: 0, conversions: 0, spend: 0 })
    api.getAdsReport.mockResolvedValue({
      ...report,
      rows: [{ date: '2026-10-05', impressions: 1, clicks: 0, conversions: 0, spend: 4 }],
      prevRows: [zero('2026-10-03'), zero('2026-10-04')],
    })
    render(<GoogleAdsPage {...baseProps} />)
    const line2 = (await screen.findByRole('button', { name: 'Impressions: 1' })).closest('p').textContent
    expect(line2).toBe('1 impression - 0.00% click rate. Against 10/03/2026 - 10/04/2026: nothing to compare with')
    expect(screen.queryByText(/ up /)).toBeNull()
  })

  it('a reload that fails says so with Retry instead of keeping the old figures', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    const { rerender } = render(<GoogleAdsPage {...baseProps} />)
    await screen.findByText('Valley Center - Brand')
    api.getAdsReport.mockRejectedValueOnce(new Error('Google Ads did not answer.'))
    rerender(<GoogleAdsPage {...baseProps} property="Greens Valley Center" />)
    expect(await screen.findByText(/Google Ads did not answer\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText('Valley Center - Brand')).toBeNull()
  })

  it('while a new range loads the old figures leave the screen', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    const { rerender } = render(<GoogleAdsPage {...baseProps} />)
    await screen.findByText('Valley Center - Brand')
    api.getAdsReport.mockImplementationOnce(() => new Promise(() => {}))
    rerender(<GoogleAdsPage {...baseProps} liveRange={{ start: '2026-09-01', end: '2026-09-30' }} />)
    await waitFor(() => expect(screen.queryByText('Valley Center - Brand')).toBeNull())
    expect(screen.queryByRole('button', { name: /Total Spend/ })).toBeNull()
  })

  it('keeps only the latest report when the property changes quickly', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    let finishFirst
    api.getAdsReport
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
      .mockResolvedValueOnce({ ...report, campaigns: [{ ...report.campaigns[0], name: 'Newest Report' }] })
    const { rerender } = render(<GoogleAdsPage {...baseProps} />)
    await waitFor(() => expect(api.getAdsReport).toHaveBeenCalledTimes(1))
    rerender(<GoogleAdsPage {...baseProps} property="Greens Valley Center" />)
    expect(await screen.findByText('Newest Report')).toBeTruthy()
    finishFirst({ ...report, campaigns: [{ ...report.campaigns[0], name: 'Stale Report' }] })
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText('Stale Report')).toBeNull()
    expect(screen.getByText('Newest Report')).toBeTruthy()
  })

  it('ignores Create Campaign on the real figures - campaigns change in Google Ads', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    const onClearAction = vi.fn()
    render(<GoogleAdsPage {...baseProps} action="create-campaign" onClearAction={onClearAction} />)
    await screen.findByText('Valley Center - Brand')
    expect(onClearAction).toHaveBeenCalled()
    expect(screen.queryByText('New Campaign')).toBeNull()
  })

  it('Set Budget, beside the budget line, saves every property through the server', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    const onSaveBudgets = vi.fn().mockResolvedValue(undefined)
    render(<GoogleAdsPage {...baseProps} onSaveBudgets={onSaveBudgets} />)
    await screen.findByText('Valley Center - Brand')
    expect(screen.getByText(/Monthly budget/).textContent).toBe('Monthly budget $1,000 - $201 spent (20%)')
    fireEvent.click(screen.getByRole('button', { name: 'Set Budget' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }))
    await waitFor(() => expect(onSaveBudgets).toHaveBeenCalledWith(budgets))
  })

  it('a viewer sees the budgets read-only and cannot save them', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    render(<GoogleAdsPage {...baseProps} action="set-budget" onSaveBudgets={undefined} />)
    expect(await screen.findByText('Only people with the Marketing editor grant can change budgets.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull()
    expect(screen.queryByRole('spinbutton')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Set Budget' })).toBeNull()
  })
})

describe('Google Ads on the real calendar', () => {
  beforeEach(() => api.getAdsStatus.mockResolvedValue(connected))

  it('takes a range after the sample data ends, up to today', async () => {
    const onLiveRangeChange = vi.fn()
    render(<GoogleAdsPage {...baseProps} onLiveRangeChange={onLiveRangeChange} />)
    await screen.findByText('Valley Center - Brand')
    fireEvent.click(screen.getByRole('button', { name: /Filter/ }))
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2025-10-01' } })
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2025-10-31' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onLiveRangeChange).toHaveBeenCalledWith({ start: '2025-10-01', end: '2025-10-31' })
  })

  it('shows no budget until one is saved, never the sample one', async () => {
    render(<GoogleAdsPage {...baseProps} savedBudgets={null} monthlyBudgetByProperty={{ 'Greens Escondido': 18000 }} />)
    expect(await screen.findByText('No monthly budget set')).toBeTruthy()
    expect(screen.queryByText(/18,000/)).toBeNull()
  })
})

describe('Google Ads properties', () => {
  it('maps to the real list, and an old name stays visible on its campaign', async () => {
    api.getAdsStatus.mockResolvedValue(connected)
    api.getAdsCampaigns.mockResolvedValue([
      { id: '100|1', name: '25698 Adams Avenue, Murrieta, CA $300', facility: '', status: 'Active', platform: '', account: '' },
      { id: '100|2', name: 'Old', facility: 'Greens Georgetown', status: 'Active', platform: '', account: '' },
    ])
    render(
      <MarketingLive.Provider value={{ gbp: false, properties: ['Greens Austin', 'Greens Murrieta'] }}>
        <GoogleAdsPage {...baseProps} />
      </MarketingLive.Provider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'More Actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Map Campaigns/ }))
    const murrieta = await screen.findByLabelText(/Property for 25698 Adams/)
    expect(murrieta.value).toBe('Greens Murrieta')
    expect([...murrieta.options].map((o) => o.textContent)).toEqual(['Unassigned', 'Greens Austin', 'Greens Murrieta'])
    expect(screen.getByLabelText('Property for Old').value).toBe('Greens Georgetown')
  })
})

describe('Metric sheet ranking', () => {
  const campaigns = [
    { id: 'a', name: 'Cheap', spend: 100, clicks: 50, conversions: 10, impressions: 1000 },
    { id: 'b', name: 'Dear', spend: 300, clicks: 50, conversions: 10, impressions: 1000 },
    { id: 'c', name: 'No Results', spend: 80, clicks: 0, conversions: 0, impressions: 900 },
  ]
  const names = () => ['Cheap', 'Dear', 'No Results'].filter((n) => screen.queryByText(n))
    .sort((x, y) => (screen.getByText(x).compareDocumentPosition(screen.getByText(y)) & 4 ? -1 : 1))

  it('ranks a cost cheapest first and leaves out campaigns with nothing to divide by', () => {
    render(<MetricDetailModal metricKey="costPerConv" label="Cost Per Conversion" rows={[]} campaigns={campaigns} format={String} onClose={() => {}} />)
    expect(screen.getByText('Campaigns With the Lowest Cost Per Conversion')).toBeTruthy()
    expect(names()).toEqual(['Cheap', 'Dear'])
  })

  it('ranks a count largest first', () => {
    render(<MetricDetailModal metricKey="spend" label="Total Spend" rows={[]} campaigns={campaigns} format={String} onClose={() => {}} />)
    expect(names()).toEqual(['Dear', 'Cheap', 'No Results'])
  })
})

describe('Google Ads helpers', () => {
  it('suggests a property from the campaign name', () => {
    expect(suggestFacility('Storage - Valley Center Brand')).toBe('Greens Valley Center')
    expect(suggestFacility('Brand awareness')).toBe('')
  })

})
