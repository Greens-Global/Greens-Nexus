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

describe('tabs (12/02/2026: no SEO Research; Leads from Cubby, 12/03/2026)', () => {
  it('an old SEO Research link lands on Ad Performance; Leads opens Leads', () => {
    expect(tabForSub('marketing-seo')).toBe('google-ads')
    expect(tabForSub('marketing-leads')).toBe('leads')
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
  it('offers a real Google Ads campaign to Managers and above once Google Ads is connected', () => {
    const k = (live, samples, canChange) => newItems(live, samples, true, canChange).map((i) => i.key)
    expect(k({ ads: true }, false, true)).toContain('ads-campaign')
    expect(k({ ads: true }, false, false)).not.toContain('ads-campaign')
    expect(k({ ads: false }, false, true)).not.toContain('ads-campaign')
    expect(k({ ads: true }, true, true)).not.toContain('create-campaign')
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
  // Sagar's lead summary (GET /marketing/insights/summary).
  const leadSummary = {
    connected: true, today: '2026-12-03', from: '2026-12-01', prevFrom: '2026-11-01', prevTo: '2026-11-03',
    leads: { current: 40, previous: 30 }, moveIns: { current: 12, previous: 10 }, spend: { current: 300, previous: 200 },
    propertyDays: 90, propertyRows: [{ name: 'A', leads: 6, moveIns: 14 }, { name: 'B', leads: 20, moveIns: 2 }],
    staleNew: { count: 0, oldestDays: 0, days: 3 },
  }
  const withLeads = (current, previous, extra = {}) => ({ ...leadSummary, leads: { current, previous }, ...extra })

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
    const up = find({ leadSummary })[0]
    expect([up.id, up.severity, up.good]).toEqual(['leads', 'Low', true])
    const down = find({ leadSummary: withLeads(10, 30) })[0]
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

  it('read leads from Cubby: this month so far against the same days of last month', () => {
    const [f] = find({ leadSummary })
    expect(f.id).toBe('leads')
    expect(f.whatHappened).toBe('Cubby counted 40 leads this month so far against 30 over the same days of November.')
    expect(JSON.stringify(f)).not.toMatch(/traffic|visitors/i)
    expect(ids({ leadSummary: { connected: false } })).toEqual([])
  })

  it('never compare against fewer than 10 leads before', () => {
    expect(ids({ leadSummary: withLeads(40, 0) })).toEqual([])
    expect(ids({ leadSummary: withLeads(40, 2) })).toEqual([])
  })

  it('say nothing about spend, and no cost per lead, while Google Ads is not connected', () => {
    const [down] = find({ leadSummary: withLeads(20, 30) })
    expect(down.why).not.toMatch(/spend/i)
    expect(ids({ leadSummary: withLeads(20, 30) })).not.toContain('cost-per-lead')
  })

  it('cost per lead over the same days once Google Ads is connected', () => {
    // $300 / 10 leads now against $200 / 20 over the same days (Sagar's case).
    const ads = { connected: true, monthSpend: 300, prevMonthSpend: 900, campaigns: [] }
    const cpl = find({ leadSummary: withLeads(10, 20), ads }).find((f) => f.id === 'cost-per-lead')
    expect(cpl.whatHappened).toBe('Google Ads spend per Cubby lead went from $10.00 to $30.00.')
  })

  it('leads still New in Cubby are a finding, never a bell', () => {
    const stale = find({ leadSummary: withLeads(20, 20, { staleNew: { count: 2, oldestDays: 9, days: 3 } }) })
    expect(stale.map((f) => [f.id, f.severity, f.title])).toEqual([['stale-leads', 'High', '2 Leads Still New in Cubby']])
    expect(stale[0].whatHappened).toBe('2 leads are still marked New in Cubby 3+ days after coming in - the oldest waited 9 days.')
    expect(stale[0].tab).toBeUndefined()
    const one = find({ leadSummary: withLeads(20, 20, { staleNew: { count: 1, oldestDays: 4, days: 3 } }) })[0]
    expect([one.title, one.severity]).toEqual(['1 Lead Still New in Cubby', 'Medium'])
  })

  it('never claim a lead converted - the property gap rule is gone (move-ins include walk-ins)', () => {
    expect(ids({ leadSummary })).not.toContain('property-gap')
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
