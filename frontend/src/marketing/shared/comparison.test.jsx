import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { comparison } from './utils'
import { ratingTrend } from '../reputation/aggregate'
import MarketingTabBar from './MarketingTabBar'
import PropertyFilter from './PropertyFilter'
import DateRangePicker from './DateRangePicker'
import { MarketingLive } from './liveContext'

vi.mock('../gbp/useGbp', () => ({ useGbpPermissions: () => ({ canReply: true }) }))
vi.mock('../gbp/NewPostSheet', () => ({ default: () => <div role="dialog" aria-label="New Google Post" /> }))

describe('comparison', () => {
  it('shows no arrow or color when nothing moved', () => {
    for (const c of [comparison(0, 0), comparison(129, 129), comparison(4.02, 4, { kind: 'points', digits: 1 }), comparison(100001, 100000)]) {
      expect(c).toEqual({ text: 'No Change', dir: 0, good: null })
    }
  })

  it('a small count moves by the difference, a large one by percent', () => {
    expect(comparison(0, 1)).toEqual({ text: '1', dir: -1, good: false })
    expect(comparison(3, 0)).toEqual({ text: '3', dir: 1, good: true })
    expect(comparison(14, 13)).toEqual({ text: '7.7%', dir: 1, good: true })
    expect(comparison(5, 8, { lowerIsBetter: true })).toEqual({ text: '3', dir: -1, good: true })
  })

  it('never calls a cost with nothing behind it an improvement', () => {
    const cost = { kind: 'rate', lowerIsBetter: true }
    expect(comparison(0, 40, cost)).toEqual({ text: 'None Now', dir: 0, good: null })
    expect(comparison(40, 0, cost)).toEqual({ text: 'None Before', dir: 0, good: null })
    expect(comparison(30, 40, cost)).toEqual({ text: '25.0%', dir: -1, good: true })
  })
})

describe('ratingTrend', () => {
  const r = (date, rating) => ({ date: `${date}T00:00:00Z`, rating })
  const reviews = [r('2026-03-05', 1), r('2025-11-10', 5), r('2025-11-11', 5), r('2025-12-01', 5)]

  it('weighs a month against every review before it, and keeps quiet months', () => {
    expect(ratingTrend(reviews).map((d) => [d.month, d.rating, d.total, d.count])).toEqual([
      ['2025-11', 5, 2, 2], ['2025-12', 5, 3, 1], ['2026-01', 5, 3, 0], ['2026-02', 5, 3, 0], ['2026-03', 4, 4, 1],
    ])
  })

  it('draws only the months asked for, still counting what came before', () => {
    const out = ratingTrend(reviews, { start: '2026-03-01', end: '2026-04-20' })
    expect(out).toEqual([
      { month: '2026-03', rating: 4, total: 4, count: 1, monthRating: 1 },
      { month: '2026-04', rating: 4, total: 4, count: 0, monthRating: null },
    ])
    expect(ratingTrend([], { start: '2026-03-01', end: '2026-04-20' })).toEqual([])
  })
})

describe('the tab bar (12/02/2026)', () => {
  const draw = (live = { gbp: true, ads: true, properties: [] }) => {
    const onNavigate = vi.fn()
    render(<MarketingLive.Provider value={live}><MarketingTabBar active="google-ads" onNavigate={onNavigate} alerts={[{ id: 'x', title: 'Old Alert' }]} insights={[]} onClearAlert={() => {}} /></MarketingLive.Provider>)
    return onNavigate
  }

  it('draws no Analyst, no Marketing bell and no SEO Research or Leads tab', () => {
    draw()
    expect(screen.queryByText(/Analyst/)).toBeNull()
    expect(screen.queryByRole('button', { name: /alert/i })).toBeNull()
    expect(screen.queryByText('Old Alert')).toBeNull()
    expect(screen.queryByText('SEO Research')).toBeNull()
    expect(screen.queryByText('Leads')).toBeNull()
    expect(screen.queryByText('Manage')).toBeNull()
  })

  it('"+ New" starts a Google Post, and never offers Set Budget', () => {
    const onNavigate = draw()
    // Connected: one thing to start, so the button starts it - over the
    // screen you are on, never a trip to Business Profile (12/09/2026).
    fireEvent.click(screen.getByRole('button', { name: 'New Google Post' }))
    expect(screen.getByRole('dialog', { name: 'New Google Post' })).toBeTruthy()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(screen.queryByText('Set Budget')).toBeNull()
  })
})

describe('the filters', () => {
  it('Compare lists only the properties with figures and says how many have none', () => {
    render(<PropertyFilter value="All Properties" options={['A', 'B', 'C']} compareOptions={['A', 'B']} onChange={() => {}} onCompare={() => {}} />)
    const trigger = screen.getByRole('button', { name: /All Properties/ })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /Compare Properties/ }))
    expect(screen.getByText('Select Properties')).toBeTruthy()
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    expect(screen.getByText('1 property has no figures in this range.')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Compare \(2\)/ })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('Select Properties')).toBeNull()
  })

  it('the date button names the range, and Escape closes it', () => {
    render(<DateRangePicker range={{ start: '2026-11-03', end: '2026-12-02' }} onChange={() => {}} />)
    const trigger = screen.getByRole('button', { name: /11\/03\/2026 - 12\/02\/2026/ })
    expect(trigger.textContent).toBe('11/03/2026 - 12/02/2026')
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Date Range' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

// One Place (Neil, 12/05/2026): with one property picked, Marketing offers the
// way to its page in Asset Management - only when it is connected and the
// person may open it.
describe('PropertyFilter - Open Property', () => {
  const index = { properties: [{ id: 'tem', name: 'Temecula Self Storage' }], byFacility: {}, byWorkSite: {}, byMarketingSite: { 'Greens Temecula': 'tem' }, byEntity: {} }

  it('opens the picked property, and offers nothing for All Properties or a site nobody connected', async () => {
    const { api } = await import('../../api')
    const { PlaceIndexProvider } = await import('../../lib/placeIndex')
    const read = vi.spyOn(api, 'getPlaceIndex').mockResolvedValue(index)
    const seen = []
    const on = (e) => seen.push(e.detail)
    window.addEventListener('nexus:navigate', on)
    const options = ['Greens Temecula', 'Greens Elsinore']
    const view = render(<PlaceIndexProvider><PropertyFilter value="Greens Temecula" options={options} onChange={() => {}} /></PlaceIndexProvider>)
    fireEvent.click(await view.findByRole('button', { name: 'Open Property' }))
    expect(seen).toEqual([{ view: 'property-asset', sub: 'a:tem:property' }])
    view.rerender(<PlaceIndexProvider><PropertyFilter value="Greens Elsinore" options={options} onChange={() => {}} /></PlaceIndexProvider>)
    expect(view.queryByRole('button', { name: 'Open Property' })).toBeNull()
    view.rerender(<PlaceIndexProvider><PropertyFilter value="All Properties" options={options} onChange={() => {}} /></PlaceIndexProvider>)
    expect(view.queryByRole('button', { name: 'Open Property' })).toBeNull()
    window.removeEventListener('nexus:navigate', on)
    read.mockRestore()
  })
})
