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
})
