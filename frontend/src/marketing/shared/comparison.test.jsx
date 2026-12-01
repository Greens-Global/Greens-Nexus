import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { comparison } from './utils'
import { ratingTrend } from '../reputation/aggregate'
import ManageButton from './ManageButton'
import { MarketingLive } from './liveContext'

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

describe('Manage', () => {
  const open = (gbp) => {
    render(<MarketingLive.Provider value={{ gbp, properties: [] }}><ManageButton onNavigate={() => {}} /></MarketingLive.Provider>)
    fireEvent.click(screen.getByRole('button', { name: /Manage/ }))
  }

  it('offers Facebook and Instagram only on the sample page', () => {
    open(true)
    expect(screen.getByText('Google Posts')).toBeTruthy()
    expect(screen.queryByText('Facebook Posts')).toBeNull()
    expect(screen.queryByText('Instagram Posts')).toBeNull()
  })

  it('keeps them while Google is not connected', () => {
    open(false)
    expect(screen.getByText('Facebook Posts')).toBeTruthy()
  })
})
