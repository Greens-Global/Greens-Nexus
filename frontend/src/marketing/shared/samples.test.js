import { describe, expect, it } from 'vitest'
import { samplesAllowed } from './samples'
import { formatMonthLabel } from './utils'
import { newItems } from './MarketingTabBar'
import { findingsInput, generateFindings, leadsComparable } from '../insights/insightEngine'
import { tabForSub } from '../Marketing'

const gbp = {
  connected: true, reviewCount: 10, unreplied: 2, lowStarUnreplied: 1, overdueUnreplied: 2,
  rating: { current: 4.6, previous: 4.2 }, positivePct: { current: 88, previous: 80 },
  recentPositiveTexts: [], recentNegativeTexts: [], platformRatings: [], stalePhotoLocations: ['Greens Escondido'],
}
const blank = { leads: 0, moveIns: 0, spend: 0 }

describe('sample data', () => {
  it('shows on dev and locally, never on production or an unknown host', () => {
    for (const h of ['localhost', 'dev.nexus.greensglobal.com', 'abc.greens-nexus-dev.pages.dev']) expect(samplesAllowed(h)).toBe(true)
    for (const h of ['nexus.greensglobal.com', 'greens-nexus.pages.dev', 'evil-dev.nexus.greensglobal.com.example', '']) expect(samplesAllowed(h)).toBe(false)
  })
})

describe('tabs (12/02/2026: no SEO Research or Leads)', () => {
  it('an old SEO Research or Leads link lands on Ad Performance', () => {
    expect(tabForSub('marketing-seo')).toBe('google-ads')
    expect(tabForSub('marketing-leads')).toBe('google-ads')
    expect(tabForSub('marketing-listings')).toBe('listings')
    expect(tabForSub('marketing-insights')).toBe('insights')
    expect(tabForSub(undefined)).toBe('google-ads')
  })
})

describe('+ New', () => {
  const keys = (live, samples, canPost = true) => newItems(live, samples, canPost).map((i) => i.key)
  it('holds create actions only - never Set Budget or Edit Campaign', () => {
    for (const s of [true, false]) {
      expect(keys({ gbp: true }, s)).toContain('google-posts')
      expect(keys({}, s)).not.toContain('set-budget')
      expect(keys({}, s)).not.toContain('edit-campaign')
    }
  })
  it('offers a campaign and Facebook / Instagram posts only on the sample pages', () => {
    expect(keys({ gbp: false, ads: false }, true)).toEqual(['google-posts', 'create-campaign', 'facebook-posts', 'instagram-posts'])
    expect(keys({ gbp: true, ads: true }, true)).toEqual(['google-posts'])
    expect(keys({ gbp: true, ads: false }, false)).toEqual(['google-posts'])
  })
  it('offers a Google Post only to those who may post, and only where Business Profile is connected or samples show', () => {
    expect(keys({ gbp: true, ads: true }, true, false)).toEqual([])
    expect(keys({ gbp: false, ads: true }, false)).toEqual([])
    expect(keys({ gbp: false, ads: true }, true)).toEqual(['google-posts', 'facebook-posts', 'instagram-posts'])
  })
})

describe('Findings', () => {
  const find = (args) => generateFindings(findingsInput(args))
  const ids = (args) => find(args).map((f) => f.id)
  const report = {
    start: '2026-11-01', end: '2026-11-30',
    status: { cubby: true, ads: false }, properties: [],
    totals: { ...blank, leads: 40, moveIns: 12 }, prevTotals: { ...blank, leads: 30, moveIns: 10 },
  }
  const today = '2026-12-02'

  it('say nothing with nothing connected', () => {
    expect(ids({})).toEqual([])
    expect(ids({ gbp: { connected: false }, ads: { connected: false } })).toEqual([])
  })

  it('read the real review summary once Business Profile is connected', () => {
    const found = find({ gbp })
    expect(found.map((f) => f.id).sort()).toEqual(['gbp-photos', 'review-backlog', 'review-rating', 'sentiment'])
    const rating = found.find((f) => f.id === 'review-rating')
    expect(rating.title).toBe('Review Rating Improved to 4.6★')
    expect(found.find((f) => f.id === 'review-backlog').title).toBe('2 Reviews Waiting for a Reply')
    expect(found.every((f) => !/\bAI\b/.test(JSON.stringify(f)))).toBe(true)
  })

  it('good news is never high priority and is marked good (green)', () => {
    const rating = find({ gbp }).find((f) => f.id === 'review-rating')
    expect(rating.severity).toBe('Low')
    expect(rating.good).toBe(true)
    const up = find({ report, today })[0]
    expect([up.id, up.severity, up.good]).toEqual(['leads', 'Low', true])
    const down = find({ report: { ...report, totals: { ...blank, leads: 10 }, prevTotals: { ...blank, leads: 30 } }, today })[0]
    expect([down.title, down.severity, !!down.good]).toEqual(['Leads Are Down 67%', 'High', false])
  })

  it('pace the real spend against the saved budgets only, never in the first 2 days of a month', () => {
    const ads = { connected: true, monthSpend: 900, campaigns: [] }
    expect(ids({ ads, monthlyBudget: 0, today: '2026-12-15' })).toEqual([])
    expect(ids({ ads, monthlyBudget: 1000, today: '2026-12-15' })).toEqual(['budget-pacing'])
    expect(find({ ads, monthlyBudget: 1000, today: '2026-12-15' })[0].whatHappened).toMatch(/saved monthly budgets/)
    expect(ids({ ads, monthlyBudget: 1000, today: '2026-12-01' })).toEqual([])
    expect(ids({ ads, monthlyBudget: 1000, today: '2026-12-02' })).toEqual([])
  })

  it('read leads from the Cubby report only when Cubby has synced', () => {
    expect(ids({ report, today })).toEqual(['leads'])
    expect(ids({ report: { ...report, status: { cubby: false } }, today })).toEqual([])
  })

  it('never compare against fewer than 10 leads before', () => {
    expect(ids({ report: { ...report, prevTotals: { ...blank, leads: 0 } }, today })).toEqual([])
    expect(ids({ report: { ...report, prevTotals: { ...blank, leads: 2 } }, today })).toEqual([])
  })

  it('say nothing about spend while Google Ads is not connected', () => {
    const [f] = find({ report: { ...report, totals: { ...blank, leads: 31 } }, today })
    expect(f).toBeUndefined()
    const [down] = find({ report: { ...report, totals: { ...blank, leads: 20 } }, today })
    expect(down.why).not.toMatch(/spend/i)
  })

  it('leave leads out of a short range that ends today (a part day reads as a drop)', () => {
    const week = { ...report, start: '2026-11-26', end: today, totals: { ...blank, leads: 20 }, prevTotals: { ...blank, leads: 30 } }
    expect(ids({ report: week, today })).toEqual([])
    expect(leadsComparable(week, today)).toBe(false)
    expect(leadsComparable({ ...week, start: '2026-11-03' }, today)).toBe(true)
    expect(leadsComparable({ ...week, end: '2026-12-01' }, today)).toBe(true)
  })

  it('never claim a lead converted - the property gap rule is gone', () => {
    const properties = [{ name: 'A', leads: 6, moveIns: 14 }, { name: 'B', leads: 20, moveIns: 2 }]
    expect(ids({ report: { ...report, properties }, today })).not.toContain('property-gap')
  })

  it('are stamped with the moment they were made, not a sample date', () => {
    const [f] = generateFindings(findingsInput({ gbp }), new Date('2026-12-02T18:00:00Z'))
    expect(f.generatedAt).toBe('2026-12-02T18:00:00.000Z')
  })
})

describe('formatMonthLabel', () => {
  it('names the month of a bare date without rolling it back a day', () => {
    expect(formatMonthLabel('2025-06-01')).toBe('June')
    expect(formatMonthLabel('2025-07-31')).toBe('July')
  })
})
