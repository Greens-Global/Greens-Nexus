import { useMemo } from 'react'
import Modal from '../shared/Modal'
import PlatformBadge from './PlatformBadge'
import StarRating from '../shared/StarRating'
import { formatLocalDateUS } from '../shared/utils'
import { C } from '../theme'

// A row picked here (`onPick`) shows that review in the list below the sheet.
function ReviewListTable({ reviews, onPick }) {
  if (reviews.length === 0) {
    return <div style={{ color: C.gray400, fontSize: 13, padding: '24px 0', textAlign: 'center' }}>No reviews in this view.</div>
  }
  return (
    <div className="nx-fill" style={{ gap: 8, overflowY: 'auto', paddingRight: 4 }}>
      {reviews.map((r) => (
        <div key={r.id} role={onPick ? 'button' : undefined} tabIndex={onPick ? 0 : undefined}
             aria-label={onPick ? `Show the review from ${r.customer}` : undefined}
             onClick={onPick ? () => onPick(r) : undefined}
             onKeyDown={onPick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(r) } } : undefined}
             style={{ display: 'flex', alignItems: 'center', gap: 12, borderBottom: '1px solid ' + C.gray100, paddingBottom: 8, cursor: onPick ? 'pointer' : undefined }}>
          <PlatformBadge platform={r.platform} size={22} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 500, color: C.gray900, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.customer}</span>
              <StarRating value={r.rating} size={10} />
            </div>
            <div style={{ fontSize: 12, color: C.gray400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {r.facility} &middot; via {r.platform}
            </div>
          </div>
          <div style={{ fontSize: 12, color: C.gray400, flexShrink: 0, textAlign: 'right' }}>
            {formatLocalDateUS(new Date(r.date))}
            <div style={{ color: r.status === 'Posted' ? C.gray400 : C.amber700 }}>{r.status === 'Posted' ? 'Replied' : 'Awaiting Reply'}</div>
          </div>
        </div>
      ))}
    </div>
  )
}

function BarBreakdown({ rows }) {
  const max = rows.length > 0 ? Math.max(...rows.map((r) => r.value)) : 0
  if (rows.length === 0) return <div style={{ color: C.gray400, fontSize: 13, padding: '24px 0', textAlign: 'center' }}>No data in this view.</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {rows.map((r) => (
        <div key={r.label} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 13, color: C.gray700, width: 128, flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
          <div style={{ flex: 1, height: 8, borderRadius: 9999, background: C.gray100, overflow: 'hidden' }}>
            <div style={{ height: '100%', borderRadius: 9999, background: '#fbbf24', width: max > 0 ? `${(r.value / max) * 100}%` : '0%' }} />
          </div>
          <span style={{ fontSize: 13, fontWeight: 500, color: C.gray900, width: 40, textAlign: 'right', flexShrink: 0 }}>{r.value}</span>
        </div>
      ))}
    </div>
  )
}

export default function StatDetailModal({ statKey, label, reviewsAsOfEnd, reviewsInMonth, pendingReviews, sourceSummary, onPickReview, onClose }) {
  const ratingDistribution = useMemo(() => {
    const counts = [0, 0, 0, 0, 0]
    for (const r of reviewsAsOfEnd) counts[r.rating - 1]++
    return [5, 4, 3, 2, 1].map((star) => ({ label: `${star} star`, value: counts[star - 1] }))
  }, [reviewsAsOfEnd])

  const platformCounts = useMemo(
    () => sourceSummary.map((s) => ({ label: s.platform, value: s.reviews })).sort((a, b) => b.value - a.value),
    [sourceSummary],
  )

  const newReviewsSorted = useMemo(() => [...reviewsInMonth].sort((a, b) => (a.date < b.date ? 1 : -1)), [reviewsInMonth])
  const pendingReviewsSorted = useMemo(
    () => (pendingReviews || reviewsInMonth.filter((r) => r.status !== 'Posted')).slice().sort((a, b) => (a.date < b.date ? 1 : -1)),
    [pendingReviews, reviewsInMonth],
  )

  const headingStyle = { fontSize: 13, fontWeight: 600, color: C.gray700, marginBottom: 12 }

  return (
    <Modal title={label} onClose={onClose} width="max-w-lg">
      {statKey === 'rating' && (
        <div>
          <h3 style={headingStyle}>Rating Distribution (All Time)</h3>
          <BarBreakdown rows={ratingDistribution} />
        </div>
      )}

      {statKey === 'total' && (
        <div>
          <h3 style={headingStyle}>Reviews by Platform (All Time)</h3>
          <BarBreakdown rows={platformCounts} />
        </div>
      )}

      {statKey === 'new' && (
        <div className="nx-fill">
          <h3 style={headingStyle}>
            New Reviews This Month ({newReviewsSorted.length})
          </h3>
          <ReviewListTable reviews={newReviewsSorted} onPick={onPickReview} />
        </div>
      )}

      {statKey === 'pending' && (
        <div className="nx-fill">
          <h3 style={headingStyle}>
            Waiting for a Reply{pendingReviews ? '' : ' This Month'} ({pendingReviewsSorted.length})
          </h3>
          <ReviewListTable reviews={pendingReviewsSorted} onPick={onPickReview} />
        </div>
      )}
    </Modal>
  )
}
