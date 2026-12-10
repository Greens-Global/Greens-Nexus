import { topicFrequency } from '../reputation/replyTemplates'
import { pctChange, formatCurrency, formatNumber, monthCoverageFraction, parseISO, thisMonth, todayISO } from '../shared/utils'
import { formatMonthName } from '../../lib/datetime'
import { fixed } from '../../lib/numberText'

// Findings on Marketing > Insights (Neil, 12/02/2026): rules, no AI, over
// CONNECTED sources only - never a sample figure, on any host.
//   Cubby (GET /marketing/insights/summary, Sagar's): leads, move-ins and ad
//     spend per lead this month so far against the same days of last month,
//     and the leads still New in Cubby after a few days - all properties.
//   Google Business Profile (GET /marketing/gbp/summary): the rating, the share
//     of positive reviews, replies overdue and stale photos - this month, all
//     properties.
//   Google Ads (GET /marketing/ads/summary): budget pacing and campaign cost
//     per conversion - this month so far, all properties.
// A source that is not connected leaves its part null and its rules say nothing.

// Materiality gate for percent-based deltas - small wobbles don't produce a
// finding, only genuinely notable shifts do.
function magnitudeSeverity(absPct) {
  if (absPct >= 20) return 'High'
  if (absPct >= 10) return 'Medium'
  if (absPct >= 5) return 'Low'
  return null
}

const SMALL = 10   // below this many leads before, a percent says more than the numbers do

function leadsFinding({ leads, spend }) {
  if (!leads || leads.previous < SMALL) return null
  const delta = pctChange(leads.current, leads.previous)
  const severity = magnitudeSeverity(Math.abs(delta))
  if (!severity) return null

  const isDrop = delta < 0
  // Without Google Ads connected nothing is said about spend.
  const spendDelta = spend ? pctChange(spend.current, spend.previous) : null
  let why
  let actions
  let impact
  if (isDrop) {
    why = spendDelta === null
      ? 'Where Leads Came From shows which source fell off.'
      : spendDelta <= -10
        ? `Google Ads spend fell ${Math.abs(spendDelta).toFixed(0)}% over the same period, the most likely driver.`
        : 'Ad spend held roughly steady, so look at Where Leads Came From for the source that fell off.'
    actions = ['Check which lead source dropped against the same days last month', 'Review the properties with the biggest drop in the table below']
    impact = 'Fewer leads now usually shows up as fewer move-ins 2-4 weeks out unless offset elsewhere.'
  } else {
    why = spendDelta === null
      ? 'Where Leads Came From shows which source grew.'
      : spendDelta >= 10
        ? `Google Ads spend rose ${spendDelta.toFixed(0)}% over the same period, the most likely driver.`
        : 'Ad spend held roughly steady, so more leads came in for the same money.'
    actions = ['Make sure lead follow-up keeps pace with the higher volume']
    impact = 'This should turn into more move-ins in the coming weeks if follow-up keeps pace.'
  }
  return {
    id: 'leads',
    severity: isDrop ? severity : 'Low',
    good: !isDrop,
    category: isDrop ? 'Risk' : 'Opportunity',
    title: isDrop ? `Leads Are Down ${Math.abs(delta).toFixed(0)}%` : `Leads Are Up ${delta.toFixed(0)}%`,
    whatHappened: `Cubby counted ${formatNumber(leads.current)} leads this month so far against ${formatNumber(leads.previous)} over ${leads.period}.`,
    why,
    impact,
    actions,
    metrics: [
      { label: 'Leads', value: `${formatNumber(leads.previous)} → ${formatNumber(leads.current)}` },
      { label: 'Move-Ins', value: `${formatNumber(leads.moveInsPrevious)} → ${formatNumber(leads.moveIns)}` },
    ],
    metricKey: 'leads',
  }
}

function costPerLeadFinding({ leads, spend }) {
  if (!leads || !spend || leads.current < SMALL || leads.previous < SMALL || !spend.current || !spend.previous) return null
  const cpl = { current: spend.current / leads.current, previous: spend.previous / leads.previous }
  const delta = pctChange(cpl.current, cpl.previous)
  const severity = magnitudeSeverity(Math.abs(delta))
  if (!severity) return null

  const isWorse = delta > 0
  const spendDelta = pctChange(spend.current, spend.previous)
  const leadsDelta = pctChange(leads.current, leads.previous)
  let why
  let actions
  let impact
  if (isWorse) {
    if (spendDelta > 5 && leadsDelta < spendDelta - 5) why = `Ad spend rose ${spendDelta.toFixed(0)}% but leads only moved ${fixed(leadsDelta, 0)}% - spend is outpacing the leads it brings.`
    else if (leadsDelta < -5) why = `Leads fell ${Math.abs(leadsDelta).toFixed(0)}% while spend held steady, so each remaining lead cost more.`
    else why = 'Spend and leads both shifted enough to raise the cost of each lead.'
    actions = ['Lower the budget on your lowest-converting campaigns', 'Move budget toward the campaigns that convert best', 'Review targeting and keywords for wasted spend']
    impact = 'A rising cost per lead takes margin from every new tenant unless move-in value rises with it.'
  } else {
    why = spendDelta < -5
      ? `Spend fell ${Math.abs(spendDelta).toFixed(0)}% while leads held up.`
      : 'Leads grew faster than spend.'
    actions = ['Keep the current budget split', 'Consider putting the savings into your best-performing campaigns']
    impact = 'A lower cost per lead means more leads for the same budget.'
  }
  return {
    id: 'cost-per-lead',
    severity: isWorse ? severity : 'Low',
    good: !isWorse,
    category: 'Efficiency',
    title: isWorse ? `Ad Spend per Lead Is Up ${Math.abs(delta).toFixed(0)}%` : `Ad Spend per Lead Is Down ${Math.abs(delta).toFixed(0)}%`,
    whatHappened: `Google Ads spend per Cubby lead went from ${formatCurrency(cpl.previous)} to ${formatCurrency(cpl.current)}.`,
    why,
    impact,
    actions,
    metrics: [
      { label: 'Ad spend per lead', value: `${formatCurrency(cpl.previous)} → ${formatCurrency(cpl.current)}` },
      { label: 'Google Ads spend', value: `${formatCurrency(spend.previous)} → ${formatCurrency(spend.current)}` },
    ],
    tab: 'google-ads',
  }
}

// Sagar's stale-leads check, as a finding (never a bell - Neil, 12/03/2026).
function staleLeadsFinding({ staleLeads }) {
  if (!staleLeads?.count) return null
  const n = staleLeads.count
  return {
    id: 'stale-leads',
    severity: staleLeads.oldestDays >= 7 ? 'High' : 'Medium',
    category: 'Risk',
    title: `${n} Lead${n === 1 ? '' : 's'} Still New in Cubby`,
    whatHappened: `${n} lead${n === 1 ? ' is' : 's are'} still marked New in Cubby ${staleLeads.days}+ days after coming in - the oldest waited ${staleLeads.oldestDays} days.`,
    why: 'Leads that sit untouched lose interest quickly - how fast someone replies is one of the strongest signs of whether a lead rents.',
    impact: 'Every day of delay lowers the odds this lead rents, and raises the odds a competitor reaches them first.',
    actions: ['Contact the oldest New leads today', 'Move each lead out of New in Cubby once someone has reached them', 'Agree a first-reply time for new leads'],
    metrics: [
      { label: 'Leads still New', value: formatNumber(n) },
      { label: 'Oldest', value: `${staleLeads.oldestDays} days` },
    ],
  }
}

function reviewRatingFinding({ reviews }) {
  if (!reviews) return null
  const { rating, positiveTexts, negativeTexts } = reviews
  const delta = rating.current - rating.previous
  const absDelta = Math.abs(delta)
  let severity = null
  if (absDelta >= 0.3) severity = 'High'
  else if (absDelta >= 0.15) severity = 'Medium'
  else if (absDelta >= 0.05) severity = 'Low'
  if (!severity) return null

  const isUp = delta > 0
  const topTopics = topicFrequency(isUp ? positiveTexts : negativeTexts).slice(0, 2).map((t) => t.label)
  const topicPhrase = topTopics.length > 0 ? topTopics.join(' and ') : 'a mix of things across recent reviews'
  return {
    id: 'review-rating',
    severity: isUp ? 'Low' : severity,
    good: isUp,
    category: 'Reputation',
    title: isUp ? `Review Rating Improved to ${rating.current.toFixed(1)}★` : `Review Rating Dropped to ${rating.current.toFixed(1)}★`,
    whatHappened: `The Google rating moved from ${rating.previous.toFixed(1)}★ at the start of the month to ${rating.current.toFixed(1)}★.`,
    why: isUp ? `This month's reviews praise ${topicPhrase}.` : `Several of this month's reviews raise ${topicPhrase}.`,
    impact: isUp
      ? 'A higher rating builds trust with people comparing you to competitors.'
      : 'A falling rating can cost you prospects who compare ratings before they call.',
    actions: isUp
      ? ['Recognize the team for the praise above', 'Ask recent happy customers for a review']
      : [`Take up the ${topTopics[0] ?? 'recurring'} concern with the team`, 'Reply to the reviews still waiting'],
    metrics: [{ label: 'Google rating', value: `${rating.previous.toFixed(1)}★ → ${rating.current.toFixed(1)}★` }],
    tab: 'reputation',
  }
}

function sentimentFinding({ reviews }) {
  if (!reviews) return null
  const { positivePct } = reviews
  const deltaPts = positivePct.current - positivePct.previous
  const abs = Math.abs(deltaPts)
  let severity = null
  if (abs >= 15) severity = 'High'
  else if (abs >= 8) severity = 'Medium'
  else if (abs >= 3) severity = 'Low'
  if (!severity) return null

  const isUp = deltaPts > 0
  return {
    id: 'sentiment',
    severity: isUp ? 'Low' : severity,
    good: isUp,
    category: 'Reputation',
    title: isUp ? `Positive Reviews Are Up ${deltaPts.toFixed(0)} Points` : `Positive Reviews Are Down ${abs.toFixed(0)} Points`,
    whatHappened: `The share of 4 and 5 star reviews ${isUp ? 'rose' : 'fell'} ${abs.toFixed(0)} points since the start of the month.`,
    why: isUp
      ? 'More of the recent reviews are positive, ahead of any change in the average rating.'
      : 'More of the recent reviews are neutral or negative - often a sign the average rating will follow.',
    impact: isUp ? 'An early sign recent service changes are landing.' : 'The average rating often drops next if the cause is not addressed.',
    actions: isUp ? ['Keep the current approach'] : ['Read the recent negative reviews for a common theme', 'Reply to the reviews still waiting'],
    metrics: [{ label: 'Positive review share', value: `${positivePct.previous.toFixed(0)}% → ${positivePct.current.toFixed(0)}%` }],
    tab: 'reputation',
  }
}

function stalePhotosFinding({ reviews }) {
  const stale = reviews?.stalePhotoLocations || []
  if (stale.length === 0) return null
  return {
    id: 'gbp-photos',
    severity: stale.length >= 3 ? 'Medium' : 'Low',
    category: 'Reputation',
    title: 'Listing Photos Need Refreshing',
    whatHappened: `${stale.length} propert${stale.length === 1 ? 'y has' : 'ies have'} no new Business Profile photo in 60+ days.`,
    why: 'A gallery that never changes makes a listing look inactive, which Google weighs in local ranking and prospects notice.',
    impact: 'Inactive-looking listings turn fewer viewers into calls, clicks and leads.',
    actions: [`Upload fresh photos for: ${stale.join(', ')}`],
    metrics: [{ label: 'Properties with stale photos', value: String(stale.length) }],
    tab: 'listings',
  }
}

function reviewBacklogFinding({ reviews }) {
  const agingCount = reviews?.overdue || 0
  if (agingCount === 0) return null
  return {
    id: 'review-backlog',
    severity: agingCount >= 5 ? 'High' : agingCount >= 2 ? 'Medium' : 'Low',
    category: 'Reputation',
    title: `${agingCount} Review${agingCount === 1 ? '' : 's'} Waiting for a Reply`,
    whatHappened: `${agingCount} review${agingCount === 1 ? ' has' : 's have'} been waiting more than 48 hours for a reply, whenever ${agingCount === 1 ? 'it' : 'they'} came in.`,
    why: 'People reading reviews check whether a business answers, and how fast - a backlog reads as inattentive even when the reviews are good.',
    impact: 'Slow replies cost trust with anyone comparing you to competitors.',
    actions: ['Reply to the oldest reviews first, from Reputation Management'],
    metrics: [{ label: 'Reviews overdue (48 hours+)', value: String(agingCount) }],
    tab: 'reputation',
  }
}

function budgetPacingFinding({ budget }) {
  // The server's month is UTC; in the first 2 days the browser's day can still
  // be paced against last month's spend, so nothing is said then.
  if (!budget || budget.amount <= 0 || budget.coverage <= 0 || budget.dayOfMonth <= 2) return null
  const projected = budget.spend / budget.coverage
  const projectedPct = (projected / budget.amount) * 100
  if (projectedPct < 110) return null
  return {
    id: 'budget-pacing',
    severity: projectedPct >= 130 ? 'High' : projectedPct >= 115 ? 'Medium' : 'Low',
    category: 'Risk',
    title: 'Google Ads Is on Pace to Overspend Its Monthly Budget',
    whatHappened: `At this month's pace Google Ads reaches ${formatCurrency(projected)} against your saved monthly budgets of ${formatCurrency(budget.amount)} (about ${Math.round(projectedPct)}%).`,
    why: "This month's daily spend, carried to the end of the month, passes the budgets saved for it.",
    impact: 'Without a change, spend passes the monthly budget before the month ends.',
    actions: ['Lower the daily budgets on the Google Ads campaigns', 'Pause the lowest-converting campaigns for the rest of the month', 'Raise the monthly budget if the extra spend is intended'],
    metrics: [
      { label: 'Spend so far this month', value: formatCurrency(budget.spend) },
      { label: 'Saved monthly budgets', value: formatCurrency(budget.amount) },
    ],
    tab: 'google-ads',
  }
}

function campaignEfficiencyFinding({ campaigns }) {
  const active = (campaigns || []).filter((c) => c.status === 'Active' && c.conversions > 0 && c.spend > 0)
  if (active.length < 3) return null
  const withCost = active.map((c) => ({ ...c, costPerConv: c.spend / c.conversions }))
  const avgCost = withCost.reduce((a, c) => a + c.costPerConv, 0) / withCost.length
  const worst = [...withCost].sort((a, b) => b.costPerConv - a.costPerConv)[0]
  const ratio = worst.costPerConv / avgCost
  if (ratio < 1.6) return null
  return {
    id: 'campaign-efficiency',
    severity: ratio >= 2.2 ? 'High' : ratio >= 1.8 ? 'Medium' : 'Low',
    category: 'Efficiency',
    title: `"${worst.name}" Has a High Cost per Conversion`,
    whatHappened: `"${worst.name}" (${worst.facility}) costs ${formatCurrency(worst.costPerConv)} per conversion this month, ${Math.round((ratio - 1) * 100)}% above the ${formatCurrency(avgCost)} average of your active campaigns.`,
    why: 'A cost this far above the other campaigns usually means broad targeting, weak ad copy or low-intent keywords.',
    impact: 'The same budget in a better campaign would bring more conversions.',
    actions: [`Review targeting and keywords on "${worst.name}"`, 'Lower its budget or pause it', 'Move the freed budget to your most efficient campaign'],
    metrics: [
      { label: 'Campaign cost per conversion', value: formatCurrency(worst.costPerConv) },
      { label: 'Account average', value: formatCurrency(avgCost) },
    ],
    tab: 'google-ads',
  }
}

const RULES = [
  leadsFinding,
  costPerLeadFinding,
  staleLeadsFinding,
  reviewRatingFinding,
  sentimentFinding,
  stalePhotosFinding,
  reviewBacklogFinding,
  budgetPacingFinding,
  campaignEfficiencyFinding,
]

const SEVERITY_ORDER = { High: 0, Medium: 1, Low: 2 }

// What changed, why it matters, and the single highest-priority action.
function buildSummary(draft) {
  const action = draft.actions[0]
  if (!action) return `${draft.whatHappened} ${draft.impact}`.trim()
  const actionText = action.charAt(0).toLowerCase() + action.slice(1)
  return `${draft.whatHappened} ${draft.impact} Recommended: ${actionText}${actionText.endsWith('.') ? '' : '.'}`
}

// The rules' input, from connected sources only.
//   leadSummary   Cubby's lead summary (GET /marketing/insights/summary) or null
//   gbp / ads     the connected summaries, else null
//   monthlyBudget the saved Google Ads budgets' total (0 = none saved)
export function findingsInput({ leadSummary = null, gbp = null, ads = null, monthlyBudget = 0, today = todayISO() } = {}) {
  const cubby = leadSummary?.connected ? leadSummary : null
  const realGbp = gbp?.connected ? gbp : null
  const realAds = ads?.connected ? ads : null
  return {
    leads: cubby
      ? { current: cubby.leads.current, previous: cubby.leads.previous, moveIns: cubby.moveIns.current, moveInsPrevious: cubby.moveIns.previous, period: `the same days of ${formatMonthName(cubby.prevFrom)}` }
      : null,
    // Cost per lead only with Google Ads connected (spend over the same days).
    spend: cubby && realAds ? { current: cubby.spend.current, previous: cubby.spend.previous } : null,
    staleLeads: cubby?.staleNew || null,
    reviews: realGbp
      ? {
          rating: realGbp.rating,
          positivePct: realGbp.positivePct,
          positiveTexts: realGbp.recentPositiveTexts || [],
          negativeTexts: realGbp.recentNegativeTexts || [],
          overdue: realGbp.overdueUnreplied || 0,
          stalePhotoLocations: realGbp.stalePhotoLocations || [],
        }
      : null,
    // Real spend is this calendar month SO FAR, so it is paced by today.
    budget: realAds
      ? { amount: monthlyBudget, spend: realAds.monthSpend || 0, coverage: monthCoverageFraction({ start: thisMonth(today).start, end: today }), dayOfMonth: parseISO(today).getUTCDate() }
      : null,
    campaigns: realAds ? realAds.campaigns || [] : null,
  }
}

export function generateFindings(input, now = new Date()) {
  const generatedAt = now.toISOString()
  return RULES.map((rule) => rule(input))
    .filter((draft) => draft !== null)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .map((draft) => ({ ...draft, summary: buildSummary(draft), generatedAt }))
}
