import { dailyRowsForProperty, filterByRange, sumLeadTotals, propertyBreakdownInRange } from './aggregate'
import { filterRange as gaFilterRange, sumTotals as gaSumTotals } from '../googleAds/aggregate'
import { dailyMetrics, initialCampaigns } from '../googleAds/data'
import { allReviews } from '../reputation/data'
import { asOf, computeLifetimeStats, computeSentimentBreakdown, computeSourceSummary, hoursSince, filterByRange as repFilterByRange } from '../reputation/aggregate'
import { initialQuestions, initialPhotos } from '../reputation/gbpContentData'
import { unansweredCount, stalePhotoProperties } from '../reputation/gbpContentAggregate'
import { trackedKeywords, keywordDatabase } from '../seo/data'
import { computeTrackedStats, positionDelta } from '../seo/aggregate'
import { initialLeads } from '../leads/data'
import { computeLeadStats, daysInStage } from '../leads/aggregate'
import { ALL_PROPERTIES } from '../shared/facilities'
import { ANCHOR_DATE, formatDateUS, monthCoverageFraction, thisMonth, lastMonth, todayISO } from '../shared/utils'

// A self-contained, account-wide "this month vs. last month" snapshot -
// mirrors shared/alerts.ts's pattern exactly (always the current calendar
// month, always all properties) so the Marketing Analyst button in the tab bar can
// show something meaningful from anywhere in the app, independent of
// whatever range/property filter the interactive Insights page happens to
// have selected. Feeds the same generateInsights() rules used there.
export function buildAccountWideInsightInput(params) {
  const range = thisMonth()
  const previousRange = lastMonth()
  const monthCoverage = monthCoverageFraction(range)

  const rows = filterByRange(dailyRowsForProperty(null), range)
  const prevRows = filterByRange(dailyRowsForProperty(null), previousRange)
  const totals = sumLeadTotals(rows)
  const prevTotals = sumLeadTotals(prevRows)

  const gaRows = gaFilterRange(dailyMetrics, range)
  const gaPrevRows = gaFilterRange(dailyMetrics, previousRange)

  // Real Google Ads spend when Google Ads is connected (params.ads, GET
  // /marketing/ads/summary): this month so far and all of last month.
  const realAds = params.ads?.connected ? params.ads : null
  const gaSpend = realAds ? realAds.monthSpend || 0 : gaSumTotals(gaRows).spend
  const gaPrevSpend = realAds ? realAds.prevMonthSpend || 0 : gaSumTotals(gaPrevRows).spend

  // Leads are still sample data, so cost per lead stays on the sample spend -
  // real spend over sample leads would be a made-up number.
  const costPerLead = totals.leads > 0 ? gaSumTotals(gaRows).spend / totals.leads : 0
  const prevCostPerLead = prevTotals.leads > 0 ? gaSumTotals(gaPrevRows).spend / prevTotals.leads : 0

  const reviewsAsOfEnd = asOf(allReviews, range.end)
  const reviewsAsOfPrevEnd = asOf(allReviews, previousRange.end)
  const reviewRating = computeLifetimeStats(reviewsAsOfEnd).overallRating
  const prevReviewRating = computeLifetimeStats(reviewsAsOfPrevEnd).overallRating

  const sentimentCurrent = computeSentimentBreakdown(reviewsAsOfEnd)
  const sentimentPrev = computeSentimentBreakdown(reviewsAsOfPrevEnd)
  const positivePctCurrent = sentimentCurrent.total > 0 ? (sentimentCurrent.positive / sentimentCurrent.total) * 100 : 0
  const positivePctPrev = sentimentPrev.total > 0 ? (sentimentPrev.positive / sentimentPrev.total) * 100 : 0

  const reviewsInRange = repFilterByRange(allReviews, range)

  const trackedStats = computeTrackedStats(trackedKeywords)
  const worstDecliners = [...trackedKeywords]
    .map((tk) => ({ keyword: tk.keyword, delta: positionDelta(tk) }))
    .filter((d) => d.delta < 0)
    .sort((a, b) => a.delta - b.delta)
    .slice(0, 2)
    .map((d) => ({ keyword: d.keyword, delta: Math.abs(d.delta) }))

  const leadStats = computeLeadStats(initialLeads)

  const totalMonthlyBudget = Object.values(params.monthlyBudgetByProperty).reduce((a, b) => a + b, 0)
  const totalLeadGoal = Object.values(params.leadGoalByProperty).reduce((a, b) => a + b, 0)

  const seoOpportunityCandidate = (() => {
    const trackedNames = new Set(trackedKeywords.map((t) => t.keyword))
    const candidate = [...keywordDatabase].filter((k) => !trackedNames.has(k.keyword) && k.difficulty <= 40).sort((a, b) => b.volume - a.volume)[0]
    return candidate ? { keyword: candidate.keyword, volume: candidate.volume, difficulty: candidate.difficulty } : null
  })()

  const staleLeads = (() => {
    const stale = initialLeads.filter((l) => l.stage === 'New' && daysInStage(l, ANCHOR_DATE) >= 3)
    return { count: stale.length, oldestDays: stale.length > 0 ? Math.max(...stale.map((l) => daysInStage(l, ANCHOR_DATE))) : 0 }
  })()

  const reviewBacklog = (() => {
    const pending = allReviews.filter((r) => r.status !== 'Posted')
    return { agingCount: pending.filter((r) => hoursSince(r.date) > 48).length }
  })()

  const platformRatings = computeSourceSummary(reviewsAsOfEnd, reviewsAsOfEnd).map((s) => ({ platform: s.platform, rating: s.avgRating, reviews: s.reviews }))

  const campaigns = realAds
    ? realAds.campaigns || []
    : initialCampaigns.map((c) => ({ name: c.name, facility: c.facility, platform: 'Google Ads', spend: c.spend, conversions: c.conversions, status: c.status }))

  // Real Google review figures when Google Business Profile is connected
  // (params.gbp, GET /marketing/gbp/summary) - the rules below then talk
  // about the real rating, sentiment and backlog instead of the samples.
  const real = params.gbp?.connected ? params.gbp : null
  const reputation = real
    ? {
        reviewRating: real.rating,
        sentimentPositivePct: real.positivePct,
        recentPositiveReviewTexts: real.recentPositiveTexts,
        recentNegativeReviewTexts: real.recentNegativeTexts,
        gbp: { unansweredQuestions: 0, stalePhotoProperties: real.stalePhotoLocations || [] },
        reviewBacklog: { agingCount: real.overdueUnreplied },
        platformRatings: real.platformRatings,
      }
    : {}

  // Cubby's leads (params.leads, GET /marketing/insights/summary): this month
  // so far against the same days of last month, the property gap over 90
  // days, the leads still New. Website traffic has no source then, so
  // `sessions` is null and the leads rule never talks about it; cost per lead
  // is real only with real spend over the same days.
  const realLeads = params.leads?.connected ? params.leads : null
  const leadFigures = realLeads
    ? {
        sessions: null,
        leads: realLeads.leads,
        leadToMoveInRate: {
          current: realLeads.leads.current > 0 ? (realLeads.moveIns.current / realLeads.leads.current) * 100 : 0,
          previous: realLeads.leads.previous > 0 ? (realLeads.moveIns.previous / realLeads.leads.previous) * 100 : 0,
        },
        ...(realAds ? {
          gaSpend: realLeads.spend,
          costPerLead: {
            current: realLeads.leads.current > 0 ? realLeads.spend.current / realLeads.leads.current : 0,
            previous: realLeads.leads.previous > 0 ? realLeads.spend.previous / realLeads.leads.previous : 0,
          },
        } : {}),
        leadsPeriod: `${formatDateUS(realLeads.prevFrom)} - ${formatDateUS(realLeads.prevTo)}`,
        propertyRows: realLeads.propertyRows,
        propertyPeriod: `the last ${realLeads.propertyDays} days`,
        staleLeads: { count: realLeads.staleNew.count, oldestDays: realLeads.staleNew.oldestDays, days: realLeads.staleNew.days, cubby: true },
      }
    : {}

  return {
    generatedOn: realLeads || realAds || real ? todayISO() : ANCHOR_DATE,
    sessions: { current: totals.sessions, previous: prevTotals.sessions },
    organicSessions: { current: totals.organicSessions, previous: prevTotals.organicSessions },
    leads: { current: totals.leads, previous: prevTotals.leads },
    leadToMoveInRate: { current: totals.leadToMoveInRate, previous: prevTotals.leadToMoveInRate },
    costPerLead: { current: costPerLead, previous: prevCostPerLead },
    gaSpend: { current: gaSpend, previous: gaPrevSpend },
    reviewRating: { current: reviewRating, previous: prevReviewRating },
    sentimentPositivePct: { current: positivePctCurrent, previous: positivePctPrev },
    nps: { current: totals.npsAvg, previous: prevTotals.npsAvg },
    recentPositiveReviewTexts: reviewsInRange.filter((r) => r.sentiment === 'Positive').map((r) => r.text),
    recentNegativeReviewTexts: reviewsInRange.filter((r) => r.sentiment === 'Negative').map((r) => r.text),
    seo: {
      trackedCount: trackedStats.count,
      avgPosition: trackedStats.avgPosition,
      improved: trackedStats.improved,
      declined: trackedStats.declined,
      worstDecliners,
    },
    gbp: {
      unansweredQuestions: unansweredCount(initialQuestions, ALL_PROPERTIES),
      stalePhotoProperties: stalePhotoProperties(initialPhotos),
    },
    leadsPipeline: { total: leadStats.total, unassigned: leadStats.unassigned },
    budgetPacing: {
      google: { budget: totalMonthlyBudget, spendMonthToDate: gaSpend },
      // Real spend is this calendar month SO FAR, so it is paced by today.
      monthCoverage: realAds ? monthCoverageFraction({ start: thisMonth(todayISO()).start, end: todayISO() }) : monthCoverage,
    },
    goalPacing: { goal: totalLeadGoal, leadsMonthToDate: totals.leads, monthCoverage },
    propertyRows: propertyBreakdownInRange(range),
    campaigns,
    seoOpportunity: seoOpportunityCandidate,
    staleLeads,
    reviewBacklog,
    platformRatings,
    ...reputation,
    ...leadFigures,
  }
}
