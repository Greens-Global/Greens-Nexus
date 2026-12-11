import { describe, expect, it } from 'vitest'
import { cloudWords, lastDaysFrom, realMonths, sentimentOf, toReputationReviews, trailingMonths } from './reviewFeed'
import { computeLifetimeStats, computePeriodStats, computeWordFrequency, filterByRange } from '../reputation/aggregate'

const row = (over) => ({
  id: 'a', facility: 'Greens Fresno', reviewer: 'Ana B', rating: 5, text: 'Clean and safe',
  createdAt: '2026-11-02T10:00:00Z', replied: false, repliedAt: '', ...over,
})

describe('toReputationReviews', () => {
  it('maps a Google review into the sample review shape', () => {
    const [r] = toReputationReviews([row({ replied: true, repliedAt: '2026-11-03T16:00:00Z' })])
    expect(r).toEqual({
      id: 'a', platform: 'Google', customer: 'Ana B', reviewer: 'Ana B', rating: 5, text: 'Clean and safe', facility: 'Greens Fresno',
      date: '2026-11-02T10:00:00Z', day: '2026-11-02', sentiment: 'Positive', status: 'Posted', responseHours: 30,
    })
  })

  it('keeps unreplied reviews pending, names the anonymous and drops unrated rows', () => {
    const out = toReputationReviews([row({ reviewer: '', rating: 2 }), row({ id: 'b', rating: 0 }), row({ id: 'c', createdAt: '' })])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ customer: 'Google User', reviewer: '', sentiment: 'Negative', status: 'Awaiting Reply', responseHours: null })
  })

  it('never reports a negative response time', () => {
    const [r] = toReputationReviews([row({ replied: true, repliedAt: '2026-11-01T00:00:00Z' })])
    expect(r.responseHours).toBe(0)
  })

  it('feeds the existing reputation math', () => {
    const reviews = toReputationReviews([row(), row({ id: 'b', rating: 3, replied: true, repliedAt: '2026-11-02T12:00:00Z' })])
    expect(computeLifetimeStats(reviews).overallRating).toBe(4)
    expect(computePeriodStats(filterByRange(reviews, { start: '2026-11-01', end: '2026-11-30' }))).toMatchObject({ newReviews: 2, pending: 1 })
  })
})

describe('real calendar helpers', () => {
  it('sentiment follows the stars', () => {
    expect([5, 4, 3, 2, 1].map(sentimentOf)).toEqual(['Positive', 'Positive', 'Neutral', 'Negative', 'Negative'])
  })

  it('this month and last, across a year end', () => {
    expect(realMonths(new Date(Date.UTC(2026, 0, 15)))).toEqual({
      current: { start: '2026-01-01', end: '2026-01-31' },
      previous: { start: '2025-12-01', end: '2025-12-31' },
      today: '2026-01-15',
      previousToDate: { start: '2025-12-01', end: '2025-12-15' },
    })
  })

  it('last month to date stops at its last day', () => {
    expect(realMonths(new Date(Date.UTC(2026, 2, 31))).previousToDate).toEqual({ start: '2026-02-01', end: '2026-02-28' })
  })

  it('the word cloud widens until there is enough, and drops words one review used', () => {
    const count = (rs) => computeWordFrequency(rs)
    const text = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima'
    const recent = { id: 'n', date: '2026-11-01T00:00:00Z', text: 'atorage atorage alpha', sentiment: 'Positive' }
    const old = (id) => ({ id, date: '2026-03-01T00:00:00Z', text, sentiment: 'Positive' })
    const out = cloudWords([recent, old('a'), old('b')], '2026-11-18', count)
    expect(out.label).toBe('in the last 12 months')
    expect(out.words).toHaveLength(12)
    expect(out.words.map((w) => w.word)).not.toContain('atorage')
    expect(cloudWords([recent], '2026-11-18', count)).toEqual({ words: [], label: 'in all their reviews' })
  })

  it('trailing months and days', () => {
    expect(trailingMonths('2026-11-18', 12)).toEqual({ start: '2025-12-01', end: '2026-11-18' })
    expect(lastDaysFrom('2026-11-18', 90)).toEqual({ start: '2026-08-21', end: '2026-11-18' })
  })
})

describe('a review is counted on California\'s day', () => {
  it('a review at 6 PM on 11/30 in California is 11/30, not 12/01', async () => {
    const { filterByRange } = await import('../reputation/aggregate')
    const [r] = toReputationReviews([{ id: '1', rating: 5, createdAt: '2026-12-01T02:00:00Z', replied: false }])
    expect(r.day).toBe('2026-11-30')
    expect(filterByRange([r], { start: '2026-11-01', end: '2026-11-30' })).toHaveLength(1)
    expect(filterByRange([r], { start: '2026-12-01', end: '2026-12-31' })).toHaveLength(0)
  })
})
