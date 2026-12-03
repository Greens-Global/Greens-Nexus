import { describe, expect, it } from 'vitest'
import { samplesAllowed } from './samples'
import { formatMonthLabel } from './utils'
import { newItems } from './MarketingTabBar'
import { findingsInput, generateFindings } from '../insights/insightEngine'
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
  const keys = (live, samples) => newItems(live, samples).map((i) => i.key)
  it('holds create actions only - never Set Budget or Edit Campaign', () => {
    for (const s of [true, false]) {
      expect(keys({}, s)).toContain('google-posts')
      expect(keys({}, s)).not.toContain('set-budget')
      expect(keys({}, s)).not.toContain('edit-campaign')
    }
  })
  it('offers a campaign and Facebook / Instagram posts only on the sample pages', () => {
    expect(keys({ gbp: false, ads: false }, true)).toEqual(['google-posts', 'create-campaign', 'facebook-posts', 'instagram-posts'])
    expect(keys({ gbp: true, ads: true }, true)).toEqual(['google-posts'])
    expect(keys({ gbp: false, ads: false }, false)).toEqual(['google-posts'])
  })
})

describe('Findings', () => {
  const ids = (args) => generateFindings(findingsInput(args)).map((f) => f.id)

  it('say nothing with nothing connected', () => {
    expect(ids({})).toEqual([])
    expect(ids({ gbp: { connected: false }, ads: { connected: false } })).toEqual([])
  })

  it('read the real review summary once Business Profile is connected', () => {
    const found = generateFindings(findingsInput({ gbp }))
    expect(found.map((f) => f.id).sort()).toEqual(['gbp-photos', 'review-backlog', 'review-rating', 'sentiment'])
    const rating = found.find((f) => f.id === 'review-rating')
    expect(rating.title).toBe('Review Rating Improved to 4.6★')
    expect(found.every((f) => !/\bAI\b/.test(JSON.stringify(f)))).toBe(true)
  })

  it('pace the real spend against the saved budget only', () => {
    const ads = { connected: true, monthSpend: 900, campaigns: [] }
    expect(ids({ ads, monthlyBudget: 0, today: '2026-12-15' })).toEqual([])
    expect(ids({ ads, monthlyBudget: 1000, today: '2026-12-15' })).toEqual(['budget-pacing'])
  })

  it('read leads from the Cubby report only when Cubby has synced', () => {
    const report = {
      status: { cubby: true, ads: false }, properties: [],
      totals: { ...blank, leads: 40, moveIns: 12 }, prevTotals: { ...blank, leads: 30, moveIns: 10 },
    }
    expect(ids({ report })).toEqual(['leads'])
    expect(ids({ report: { ...report, status: { cubby: false } } })).toEqual([])
    // A handful of leads either way is not a finding.
    expect(ids({ report: { ...report, totals: { ...blank, leads: 4 }, prevTotals: { ...blank, leads: 2 } } })).toEqual([])
  })

  it('are stamped with the day they were made, not a sample date', () => {
    const [f] = generateFindings(findingsInput({ gbp }), new Date('2026-12-02T18:00:00Z'))
    expect(f.generatedAt.slice(0, 10)).toBe('2026-12-02')
  })
})

describe('formatMonthLabel', () => {
  it('names the month of a bare date without rolling it back a day', () => {
    expect(formatMonthLabel('2025-06-01')).toBe('June')
    expect(formatMonthLabel('2025-07-31')).toBe('July')
  })
})
