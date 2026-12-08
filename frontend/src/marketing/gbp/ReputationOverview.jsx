import { useMemo, useState } from 'react'
import StatCards from '../reputation/StatCards'
import StatDetailModal from '../reputation/StatDetailModal'
import WordCloudCard from '../reputation/WordCloudCard'
import SentimentDonut from '../reputation/SentimentDonut'
import RatingTrendCard from '../reputation/RatingTrendCard'
import {
  asOf,
  computeLifetimeStats,
  computePeriodStats,
  computeSentimentBreakdown,
  computeSourceSummary,
  computeWordFrequency,
  filterByRange,
} from '../reputation/aggregate'
import { addDays, formatDateLabel, formatMonthLabel, getPreviousPeriod } from '../shared/utils'
import { cloudWords, realMonths, trailingMonths } from './reviewFeed'

// The charts the sample Reputation page has, drawn from the real Google
// reviews once Google is connected (gbp/reviewFeed.js) and dated by the real
// calendar: this month against the same days last month, every review still
// waiting for a reply, the last 12 months of ratings, and what customers
// wrote lately. A cloud word searches the
// review list below (GbpTab holds that search).
//
// With `range` (the common bar's dates, Neil 12/04/2026) the same figures are
// read for those dates: the rating and review count as of the range's end,
// the new reviews inside it against the same number of days before it. The
// reviews passed in are EVERY review of the picked Location - never cut to
// the range, or the rating would be the window's alone.
export default function ReputationOverview({ reviews, range = null, locationNames = [], activeWord, onSelectWord, onPickReview }) {
  const [selectedStat, setSelectedStat] = useState(null)
  const rangeStart = range?.start || ''
  const rangeEnd = range?.end || ''
  const months = useMemo(() => {
    const real = realMonths()
    if (!rangeStart || !rangeEnd) return { ...real, period: real.current, label: formatMonthLabel(real.previous.start), newWords: 'new this month', compareLabel: `same days in ${formatMonthLabel(real.previous.start)}` }
    const current = { start: rangeStart, end: rangeEnd }
    const before = getPreviousPeriod(current)
    const span = `${formatDateLabel(before.start)} - ${formatDateLabel(before.end)}`
    return {
      today: rangeEnd < real.today ? rangeEnd : real.today, period: current,
      previous: { start: before.start, end: addDays(rangeStart, -1) }, previousToDate: before,
      label: span, newWords: 'new in these dates', compareLabel: span,
    }
  }, [rangeStart, rangeEnd])

  const asOfToday = useMemo(() => asOf(reviews, months.today), [reviews, months])
  const lifetime = useMemo(() => computeLifetimeStats(asOfToday), [asOfToday])
  const lifetimePrev = useMemo(() => computeLifetimeStats(asOf(reviews, months.previous.end)), [reviews, months])
  const inMonth = useMemo(() => filterByRange(reviews, months.period), [reviews, months])
  const monthStats = useMemo(() => computePeriodStats(inMonth), [inMonth])
  const prevMonthStats = useMemo(() => computePeriodStats(filterByRange(reviews, months.previousToDate)), [reviews, months])
  // The whole backlog, whenever the review was written - the same count as
  // the list's Unreplied.
  const pendingReviews = useMemo(() => reviews.filter((r) => r.status !== 'Posted'), [reviews])
  const sentiment = useMemo(() => computeSentimentBreakdown(asOfToday), [asOfToday])
  const trendMonths = useMemo(() => trailingMonths(months.today, 12), [months])
  const cloud = useMemo(
    () => cloudWords(reviews, months.today, (rs) => computeWordFrequency(rs, { exclude: locationNames })),
    [reviews, months, locationNames],
  )
  // Google is the only source connected - the other platforms would read as zero.
  const sources = useMemo(
    () => computeSourceSummary(asOfToday, asOf(reviews, months.previous.end)).filter((s) => s.reviews > 0),
    [asOfToday, reviews, months],
  )

  return (
    <div className="mktg-stack" style={{ display: 'grid', gridTemplateColumns: 'repeat(12,minmax(0,1fr))', gap: 16, alignItems: 'start', marginBottom: 16 }}>
      <div style={{ gridColumn: 'span 9', minWidth: 0 }}>
        <StatCards
          overallRating={lifetime.overallRating}
          prevOverallRating={lifetimePrev.overallRating || lifetime.overallRating}
          totalReviews={lifetime.totalReviews}
          prevTotalReviews={lifetimePrev.totalReviews}
          newReviews={monthStats.newReviews}
          prevNewReviews={prevMonthStats.newReviews}
          newReviewsLabel={months.compareLabel}
          newWords={months.newWords}
          pending={pendingReviews.length}
          sentiment={sentiment}
          previousMonthLabel={months.label}
          onSelectStat={(key, label) => setSelectedStat({ key, label })}
        />
        <WordCloudCard
          words={cloud.words}
          activeWord={activeWord || null}
          onSelectWord={onSelectWord}
          description={`What customers wrote most ${cloud.label}, across every location. Size = frequency; red leans negative, green leans positive. Click a word to search the reviews below.`}
        />
      </div>
      <div style={{ gridColumn: 'span 3', display: 'grid', gap: 16, alignContent: 'start', minWidth: 0 }}>
        <SentimentDonut breakdown={sentiment} />
        <RatingTrendCard reviews={asOfToday} shown={trendMonths} />
      </div>

      {selectedStat && (
        <StatDetailModal
          statKey={selectedStat.key}
          label={selectedStat.label}
          reviewsAsOfEnd={asOfToday}
          reviewsInMonth={inMonth}
          pendingReviews={pendingReviews}
          sourceSummary={sources}
          onPickReview={onPickReview && ((r) => { setSelectedStat(null); onPickReview(r) })}
          onClose={() => setSelectedStat(null)}
        />
      )}
    </div>
  )
}
