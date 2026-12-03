import { thisMonth } from './utils'
import { filterRange as gaFilterRange, sumTotals as gaSumTotals } from '../googleAds/aggregate'
import { dailyMetrics } from '../googleAds/data'
import { allReviews } from '../reputation/data'
import { hoursSince } from '../reputation/aggregate'
import { initialQuestions, initialPhotos } from '../reputation/gbpContentData'
import { unansweredCount, stalePhotoProperties } from '../reputation/gbpContentAggregate'
import { ALL_PROPERTIES } from './facilities'
import { dailyLeadMetrics } from '../insights/data'
import { filterByRange as insFilterByRange, sumLeadTotals } from '../insights/aggregate'

// Alerts are always computed account-wide (all properties) for the current
// calendar month, independent of whatever date range/property filter the
// user currently has selected - a notification backlog should be stable,
// not change every time you tweak a report filter.
//
// `gbp` is the real Google Business Profile summary (GET /marketing/gbp/summary).
// When Google is connected, the review and listing alerts come from it
// instead of the sample reviews; Google retired Business Profile Q&A, so
// that alert only exists for the sample data.
//
// `ads` is the real Google Ads summary (GET /marketing/ads/summary): when
// Google Ads is connected, budget pacing uses this month's real spend.
//
// Sample and real never mix: with anything connected, or with `samples` off
// (production), an alert comes from real figures or not at all. Leads have no
// real source yet, so the lead goal alert is sample-only.
//
// `leads` is Cubby's lead summary (GET /marketing/insights/summary): leads still
// New in Cubby after a few days ring the bell.
export function computeAlerts({ monthlyBudget, leadGoal, gbp = null, ads = null, leads = null, samples = true }) {
  const real = gbp?.connected ? gbp : null
  const realAds = ads?.connected ? ads : null
  const realLeads = leads?.connected ? leads : null
  const sample = samples && !real && !realAds && !realLeads
  const alerts = []
  const month = thisMonth()

  const gaTotals = realAds ? { spend: realAds.monthSpend || 0 } : sample ? gaSumTotals(gaFilterRange(dailyMetrics, month)) : { spend: 0 }
  const budgetPct = monthlyBudget > 0 ? (gaTotals.spend / monthlyBudget) * 100 : 0
  if (budgetPct >= 100) {
    alerts.push({
      id: 'budget-over',
      severity: 'critical',
      title: 'Monthly budget exceeded',
      message: `Google Ads spend is $${Math.round(gaTotals.spend).toLocaleString()}, ${Math.round(budgetPct - 100)}% over your $${monthlyBudget.toLocaleString()} budget.`,
      tab: 'google-ads',
    })
  } else if (budgetPct >= 90) {
    alerts.push({
      id: 'budget-warning',
      severity: 'warning',
      title: 'Budget nearly exhausted',
      message: `You've used ${Math.round(budgetPct)}% of this month's $${monthlyBudget.toLocaleString()} Google Ads budget.`,
      tab: 'google-ads',
    })
  }

  const samplePending = !sample ? [] : allReviews.filter((r) => r.status !== 'Posted')
  const pendingReviews = { length: real ? real.unreplied : samplePending.length }
  const agingPending = { length: real ? real.overdueUnreplied : samplePending.filter((r) => hoursSince(r.date) > 48).length }
  const lowRatingPending = { length: real ? real.lowStarUnreplied : samplePending.filter((r) => r.rating <= 2).length }

  if (lowRatingPending.length > 0) {
    alerts.push({
      id: 'low-rating-pending',
      severity: 'critical',
      title: 'Low-rating review awaiting reply',
      message: `${lowRatingPending.length} review${lowRatingPending.length === 1 ? '' : 's'} at 2★ or below ${
        lowRatingPending.length === 1 ? 'is' : 'are'
      } still unanswered.`,
      tab: 'reputation',
    })
  }
  if (agingPending.length > 0) {
    alerts.push({
      id: 'pending-aging',
      severity: 'warning',
      title: 'Replies overdue',
      message: `${agingPending.length} review${agingPending.length === 1 ? '' : 's'} ${
        agingPending.length === 1 ? 'has' : 'have'
      } been waiting over 48 hours for a reply.`,
      tab: 'reputation',
    })
  } else if (pendingReviews.length > 0) {
    alerts.push({
      id: 'pending-open',
      severity: 'info',
      title: 'Reviews awaiting reply',
      message: `${pendingReviews.length} review${pendingReviews.length === 1 ? '' : 's'} ${
        pendingReviews.length === 1 ? 'is' : 'are'
      } awaiting a response.`,
      tab: 'reputation',
    })
  }

  const unansweredQuestions = !sample ? 0 : unansweredCount(initialQuestions, ALL_PROPERTIES)
  if (unansweredQuestions > 0) {
    alerts.push({
      id: 'qna-unanswered',
      severity: 'warning',
      title: 'Q&A questions awaiting an answer',
      message: `${unansweredQuestions} question${unansweredQuestions === 1 ? '' : 's'} on your Business Profile listings ${
        unansweredQuestions === 1 ? 'has' : 'have'
      } no answer yet.`,
      tab: 'listings',
    })
  }

  const staleProperties = real ? real.stalePhotoLocations || [] : sample ? stalePhotoProperties(initialPhotos) : []
  if (staleProperties.length > 0) {
    alerts.push({
      id: 'photos-stale',
      severity: 'info',
      title: 'Listing photos need refreshing',
      message: `${staleProperties.length} propert${staleProperties.length === 1 ? 'y hasn\'t' : 'ies haven\'t'} added a new Business Profile photo in 60+ days.`,
      tab: 'listings',
    })
  }

  const waiting = realLeads?.staleNew?.count || 0
  if (waiting > 0) {
    alerts.push({
      id: 'leads-waiting',
      severity: realLeads.staleNew.oldestDays >= 7 ? 'critical' : 'warning',
      title: 'Leads waiting for a first reply',
      message: `${waiting} lead${waiting === 1 ? ' is' : 's are'} still New in Cubby after ${realLeads.staleNew.days}+ days - the oldest ${realLeads.staleNew.oldestDays} days.`,
      tab: 'leads',
    })
  }

  if (!sample) return alerts
  const monthRows = insFilterByRange(dailyLeadMetrics, month)
  const monthTotals = sumLeadTotals(monthRows)
  const goalPct = leadGoal > 0 ? (monthTotals.leads / leadGoal) * 100 : 0
  if (goalPct < 90) {
    alerts.push({
      id: 'goal-miss',
      severity: 'warning',
      title: 'Lead goal at risk',
      message: `${Math.round(monthTotals.leads)} of ${leadGoal.toLocaleString()} monthly leads reached (${Math.round(goalPct)}%).`,
      tab: 'insights',
    })
  } else if (goalPct >= 100) {
    alerts.push({
      id: 'goal-hit',
      severity: 'info',
      title: 'Lead goal reached',
      message: `${Math.round(monthTotals.leads)} leads this month, ${Math.round(goalPct - 100)}% above your ${leadGoal.toLocaleString()} goal.`,
      tab: 'insights',
    })
  }

  return alerts
}
