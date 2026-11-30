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
import { formatMonthLabel } from '../shared/utils'
import { cloudWords, realMonths, trailingMonths } from './reviewFeed'

// The charts the sample Reputation page has, drawn from the real Google
// reviews once Google is connected (gbp/reviewFeed.js) and dated by the real
// calendar: this month against the same days last month, every review still
// waiting for a reply, the last 12 months of ratings, and what customers
// wrote lately. A cloud word searches the
// review list below (GbpTab holds that search).
export default function ReputationOverview({ reviews, locationNames = [], activeWord, onSelectWord }) {
  const [selectedStat, setSelectedStat] = useState(null)
  const months = useMemo(() => realMonths(), [])

  const asOfToday = useMemo(() => asOf(reviews, months.today), [reviews, months])
  const lifetime = useMemo(() => computeLifetimeStats(asOfToday), [asOfToday])
  const lifetimePrev = useMemo(() => computeLifetimeStats(asOf(reviews, months.previous.end)), [reviews, months])
  const inMonth = useMemo(() => filterByRange(reviews, months.current), [reviews, months])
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
        <div className="mktg-cols-2" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,minmax(0,1fr))', gap: 12, marginBottom: 16 }}>
          <StatCards
            overallRating={lifetime.overallRating}
            prevOverallRating={lifetimePrev.overallRating || lifetime.overallRating}
            totalReviews={lifetime.totalReviews}
            prevTotalReviews={lifetimePrev.totalReviews}
            newReviews={monthStats.newReviews}
            prevNewReviews={prevMonthStats.newReviews}
            newReviewsLabel={`same days in ${formatMonthLabel(months.previous.start)}`}
            pending={pendingReviews.length}
            previousMonthLabel={formatMonthLabel(months.previous.start)}
            onSelectStat={(key, label) => setSelectedStat({ key, label })}
          />
        </div>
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
          onClose={() => setSelectedStat(null)}
        />
      )}
    </div>
  )
}
