import { comparison } from '../shared/utils'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

// The review summary as one sentence and one muted line (Neil, 11/17/2026:
// numbers as words, never stat tiles). Each figure is a text button that
// opens its detail sheet, as the tiles did.

const count = (n) => n.toLocaleString('en-US')
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? '' : 's'}`

const figureBtn = {
  font: 'inherit', color: 'inherit', background: 'none', border: 0, padding: 0, cursor: 'pointer',
  textDecoration: 'underline dotted', textDecorationColor: C.gray300, textUnderlineOffset: 4,
}

// "reviews up 24.2%" in green when good, red when bad, "rating unchanged" plain.
export function ChangeWords({ name, change }) {
  const color = change.good === null ? undefined : change.good ? C.emerald700 : C.red600
  const words = change.dir > 0 ? `up ${change.text}` : change.dir < 0 ? `down ${change.text}` : change.text === 'No Change' ? 'unchanged' : change.text.toLowerCase()
  return <span style={{ color }}>{name} {words}</span>
}

function joinWords(parts) {
  return parts.flatMap((p, i) => (i ? [', ', p] : [p]))
}

export default function StatCards(props) {
  const {
    overallRating, prevOverallRating,
    totalReviews, prevTotalReviews,
    newReviews, prevNewReviews,
    pending, prevPending,
    sentiment,
    previousMonthLabel, newReviewsLabel = previousMonthLabel, onSelectStat,
    newWords = 'new this month',
  } = props

  const open = (key, label) => () => onSelectStat(key, label)
  const changes = [
    <ChangeWords key="total" name="reviews" change={comparison(totalReviews, prevTotalReviews)} />,
    <ChangeWords key="rating" name="rating" change={comparison(overallRating, prevOverallRating, { kind: 'points', digits: 1 })} />,
  ]
  // A backlog as of now has no earlier figure to compare with.
  if (prevPending !== undefined) changes.push(<ChangeWords key="pending" name="waiting replies" change={comparison(pending, prevPending, { lowerIsBetter: true })} />)
  const sameLabel = newReviewsLabel === previousMonthLabel
  const newChange = <ChangeWords key="new" name="new reviews" change={comparison(newReviews, prevNewReviews)} />

  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: 0, lineHeight: 1.4 }}>
        <button type="button" style={figureBtn} onClick={open('rating', 'Overall Rating')}>{overallRating.toFixed(1)} stars</button>
        {' from '}
        <button type="button" style={figureBtn} onClick={open('total', 'Total Reviews')}>{plural(totalReviews, 'review')}</button>
        {' - '}
        <button type="button" style={figureBtn} onClick={open('new', 'New Reviews')}>{count(newReviews)} {newWords}</button>
        {' - '}
        <button type="button" style={{ ...figureBtn, color: pending > 0 ? C.red600 : 'inherit' }} onClick={open('pending', 'Waiting for a Reply')}>
          {pending > 0 ? `${count(pending)} waiting for a reply` : 'nothing waiting for a reply'}
        </button>
      </p>
      <p style={{ fontSize: FS.body, color: C.gray500, margin: '4px 0 0' }}>
        {sentiment && `${count(sentiment.positive)} positive, ${count(sentiment.neutral)} neutral, ${count(sentiment.negative)} negative. `}
        Against {previousMonthLabel}: {joinWords(sameLabel ? [...changes, newChange] : changes)}.
        {!sameLabel && <> Against the {newReviewsLabel}: {newChange}.</>}
      </p>
    </div>
  )
}
