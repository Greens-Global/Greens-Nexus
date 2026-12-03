import { describe, expect, it } from 'vitest'
import { SAMPLE_TABS, samplesAllowed, tabAvailable } from './samples'
import { computeAlerts } from './alerts'
import { generateInsights, realInsights } from '../insights/insightEngine'
import { buildAccountWideInsightInput } from '../insights/buildAccountWideInsightInput'
import { tabForSub } from '../Marketing'

const gbp = {
  connected: true, reviewCount: 10, unreplied: 2, lowStarUnreplied: 1, overdueUnreplied: 2,
  rating: { current: 4.6, previous: 4.2 }, positivePct: { current: 88, previous: 80 },
  recentPositiveTexts: [], recentNegativeTexts: [], platformRatings: [], stalePhotoLocations: [],
}

describe('sample data', () => {
  it('shows on dev and locally, never on production or an unknown host', () => {
    for (const h of ['localhost', 'dev.nexus.greensglobal.com', 'abc.greens-nexus-dev.pages.dev']) expect(samplesAllowed(h)).toBe(true)
    for (const h of ['nexus.greensglobal.com', 'greens-nexus.pages.dev', 'evil-dev.nexus.greensglobal.com.example', '']) expect(samplesAllowed(h)).toBe(false)
  })

  it('hides exactly the sample tabs, and an old link to one lands on Ad Performance', () => {
    expect(SAMPLE_TABS.map((t) => tabAvailable(t, false))).toEqual([false])
    // Insights and Leads read real figures only (12/03/2026), so production has them.
    expect(['google-ads', 'reputation', 'listings', 'insights', 'leads'].every((t) => tabAvailable(t, false))).toBe(true)
    expect(tabForSub('marketing-seo', true)).toBe('seo')
    expect(tabForSub('marketing-seo', false)).toBe('google-ads')
    expect(tabForSub('marketing-leads', false)).toBe('leads')
    expect(tabForSub('marketing-listings', false)).toBe('listings')
  })

  it('raises no alert from sample figures once samples are off', () => {
    expect(computeAlerts({ monthlyBudget: 1, leadGoal: 99999, samples: false })).toEqual([])
    expect(computeAlerts({ monthlyBudget: 0, leadGoal: 99999, gbp }).map((a) => a.id)).toEqual(['low-rating-pending', 'pending-aging'])
  })

  it('keeps only the insights that rest on a connected source', () => {
    const all = generateInsights(buildAccountWideInsightInput({ monthlyBudgetByProperty: {}, leadGoalByProperty: {}, gbp }))
    expect(all.some((i) => i.id === 'traffic' || i.id === 'leads')).toBe(true)
    const ids = realInsights(all, { gbp }).map((i) => i.id)
    expect(ids).toContain('review-rating')
    expect(ids).not.toContain('traffic')
    expect(realInsights(all, {})).toEqual([])
  })

  it('speaks about Cubby leads once Cubby has synced, never about website traffic', () => {
    const leads = {
      connected: true, prevFrom: '2026-11-01', prevTo: '2026-11-03',
      leads: { current: 10, previous: 20 }, moveIns: { current: 2, previous: 5 }, spend: { current: 300, previous: 200 },
      propertyDays: 90, propertyRows: [{ name: 'Greens Murrieta', leads: 20, moveIns: 10 }, { name: 'Greens Fresno', leads: 20, moveIns: 2 }],
      staleNew: { count: 2, oldestDays: 9, days: 3 },
    }
    const all = generateInsights(buildAccountWideInsightInput({ monthlyBudgetByProperty: {}, leadGoalByProperty: {}, leads }))
    const got = Object.fromEntries(realInsights(all, { leads }).map((i) => [i.id, i]))
    expect(Object.keys(got).sort()).toEqual(['lead-response-time', 'leads', 'property-gap'])
    expect(got.leads.title).toBe('Leads are down 50%')
    expect(got.leads.whatHappened).toContain('11/01/2026 - 11/03/2026')
    expect(JSON.stringify(got.leads)).not.toMatch(/traffic|visitors/i)
    expect(got['property-gap'].whatHappened).toContain('Greens Fresno converts 10%')
    expect(got['property-gap'].whatHappened).toContain('over the last 90 days')
    expect(got['lead-response-time'].whatHappened).toBe('2 leads are still marked New in Cubby 3+ days after coming in - the oldest 9 days.')
    expect(got.leads.generatedAt.slice(0, 4)).not.toBe('2025')
    // Cost per lead needs Google Ads too: $300 / 10 leads now against $200 / 20 over the same days.
    const ads = { connected: true, monthSpend: 300, prevMonthSpend: 900, campaigns: [] }
    const withAds = realInsights(generateInsights(buildAccountWideInsightInput({ monthlyBudgetByProperty: {}, leadGoalByProperty: {}, leads, ads })), { leads, ads })
    const cpl = withAds.find((i) => i.id === 'cost-per-lead')
    expect(cpl.whatHappened).toBe('Cost per lead increased from $10.00 to $30.00.')
  })

  it('rings the bell for leads still New in Cubby', () => {
    const leads = { connected: true, staleNew: { count: 1, oldestDays: 8, days: 3 } }
    const got = computeAlerts({ monthlyBudget: 0, leadGoal: 0, leads, samples: true })
    expect(got.map((a) => [a.id, a.severity])).toEqual([['leads-waiting', 'critical']])
    expect(got[0].message).toBe('1 lead is still New in Cubby after 3+ days - the oldest 8 days.')
    expect(computeAlerts({ monthlyBudget: 0, leadGoal: 0, leads: { ...leads, staleNew: { count: 0, oldestDays: 0, days: 3 } }, samples: false })).toEqual([])
  })
})
