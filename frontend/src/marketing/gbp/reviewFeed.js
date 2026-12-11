import { addDays, monthRange, toISO } from '../shared/utils'
import { zoneClock } from '../../lib/datetime'
import { dayOf } from '../reputation/aggregate'

// The real Google reviews (GET /marketing/gbp/reviews/feed), in the shape the
// sample reviews have (reputation/data.js), so the same math in
// reputation/aggregate.js and the same cards chart them. Sentiment comes from
// the stars - Google gives no sentiment, and a rule this simple is one anyone
// can check. The sample module runs on a frozen 2025 clock (shared/utils
// ANCHOR_DATE); real reviews are dated by the real calendar, see realMonths.

export function sentimentOf(rating) {
  return rating >= 4 ? 'Positive' : rating === 3 ? 'Neutral' : 'Negative'
}

export function toReputationReviews(rows) {
  return (rows || [])
    .filter((r) => r.rating >= 1 && r.rating <= 5 && r.createdAt)
    .map((r) => {
      const hours = r.replied && r.repliedAt
        ? (new Date(r.repliedAt).getTime() - new Date(r.createdAt).getTime()) / 3_600_000
        : null
      return {
        id: r.id,
        platform: 'Google',
        customer: r.reviewer || 'Google User',
        reviewer: r.reviewer || '',   // the real name only - what the list's search can find
        rating: r.rating,
        text: r.text || '',
        facility: r.facility || '',
        date: r.createdAt,
        // Google stamps UTC; the day is California's, so a review left at
        // 6 PM on the 30th is the 30th's, not the 1st's (12/09/2026).
        day: r.createdAt ? zoneClock('America/Los_Angeles', r.createdAt).date : '',
        sentiment: sentimentOf(r.rating),
        status: r.replied ? 'Posted' : 'Awaiting Reply',
        // A reply edited later in Google moves its time; never below zero.
        responseHours: hours === null || Number.isNaN(hours) ? null : Math.max(0, Math.round(hours * 10) / 10),
      }
    })
}

// This calendar month and the one before, from a real day (default today).
// `previousToDate` is the same days of last month (11/18 -> 10/01 - 10/18), so
// a month still under way is never compared with a whole one.
export function realMonths(today = new Date()) {
  const y = today.getUTCFullYear()
  const m = today.getUTCMonth()
  const previous = monthRange(y, m - 1)
  const sameDay = addDays(previous.start, today.getUTCDate() - 1)
  return {
    current: monthRange(y, m), previous, today: toISO(today),
    previousToDate: { start: previous.start, end: sameDay < previous.end ? sameDay : previous.end },
  }
}

// The last `months` calendar months up to `todayISO`, for the rating trend.
export function trailingMonths(todayISO, months = 12) {
  const [y, m] = todayISO.split('-').map(Number)
  return { start: monthRange(y, m - 1 - (months - 1)).start, end: todayISO }
}

// The shortest window with enough to say: 90 days, else a year, else every
// review, counting only words more than one review used. A quiet quarter
// otherwise fills the cloud with words (and typos) one person wrote once.
const CLOUD_MIN_WORDS = 12
export function cloudWords(reviews, todayISO, countWords) {
  let pick = null
  for (const [days, label] of [[90, 'in the last 90 days'], [365, 'in the last 12 months'], [0, 'in all their reviews']]) {
    const inWindow = days ? reviews.filter((r) => dayOf(r) >= lastDaysFrom(todayISO, days).start) : reviews
    pick = { words: countWords(inWindow).filter((w) => w.reviews > 1), label }
    if (pick.words.length >= CLOUD_MIN_WORDS) break
  }
  return pick
}

// Days back from a real day, for the word cloud's window.
export function lastDaysFrom(todayISO, days) {
  return { start: addDays(todayISO, -(days - 1)), end: todayISO }
}
