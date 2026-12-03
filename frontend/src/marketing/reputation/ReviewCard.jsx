import { useState } from 'react'
import { RefreshCw, Pencil, Check, CheckCircle2 } from 'lucide-react'
import PlatformBadge from './PlatformBadge'
import StarRating from '../shared/StarRating'
import { formatDateTime } from '../../lib/datetime'
import { C } from '../theme'
import { formatHoursWords } from '../../lib/hoursText'

// States are plain colored words on the row's own line (Neil, 11/17/2026).
const SENTIMENT_COLOR = { Positive: C.emerald700, Neutral: C.gray500, Negative: C.red600 }

function formatDate(iso) {
  return formatDateTime(iso)
}

// Highlights every occurrence of `term` in `text` - same substring match the
// feed's own search filter uses (ReviewsFeedCard/filterReviews), so what's
// highlighted is exactly what made this review match, whether `term` came
// from typing in the search box or clicking a word in the cloud above.
function highlightMatches(text, term) {
  if (!term || !term.trim()) return text
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'ig'))
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      // color is a fixed dark shade, not 'inherit' (Sep 19 dark-mode audit) -
      // the highlight's own yellow background stays the same bright shade in
      // both themes, but 'inherit' picked up the surrounding paragraph text
      // colour, which is near-white in dark mode - illegible on bright
      // yellow.
      <mark key={i} style={{ background: '#fde047', color: '#1f2937', borderRadius: 2, padding: '0 1px' }}>{part}</mark>
    ) : (
      part
    ),
  )
}

export default function ReviewCard({ review, onApprove, onRegenerate, highlightWord }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(review.suggestedReply)

  const isPosted = review.status === 'Posted'

  function startEdit() {
    setDraft(review.suggestedReply)
    setEditing(true)
  }

  function saveEdit() {
    setEditing(false)
    onApprove(review.id, draft)
  }

  function approveAsIs() {
    onApprove(review.id, review.suggestedReply)
  }

  const emeraldBtn = {
    display: 'flex', alignItems: 'center', gap: 4, padding: '6px 10px', borderRadius: 6,
    background: C.emerald600, color: C.white, fontSize: 12, fontWeight: 500, border: 'none', cursor: 'pointer',
  }
  const grayBorderBtn = {
    display: 'flex', alignItems: 'center', gap: 4, padding: '6px 10px', borderRadius: 6,
    border: '1px solid ' + C.gray200, fontSize: 12, fontWeight: 500, color: C.gray600, background: C.white, cursor: 'pointer',
  }

  return (
    <div style={{ borderTop: '1px solid ' + C.gray100, padding: '14px 0' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 8 }}>
        <PlatformBadge platform={review.platform} size={26} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
            <span style={{ fontWeight: 500, color: C.gray900, fontSize: 13 }}>{review.customer}</span>
            <span style={{ fontSize: 11, color: C.gray400, fontWeight: 500 }}>via {review.platform}</span>
            <StarRating value={review.rating} size={12} />
            <span style={{ fontSize: 11, fontWeight: 500, color: SENTIMENT_COLOR[review.sentiment] }}>{review.sentiment}</span>
            {review.status === 'Awaiting Reply' && <span style={{ fontSize: 11, fontWeight: 500, color: C.amber700 }}>Awaiting Reply</span>}
          </div>
          <p style={{ fontSize: 13, color: C.gray600, marginBottom: 4 }}>{highlightMatches(review.text, highlightWord)}</p>
          <p style={{ fontSize: 12, color: C.gray400 }}>
            {review.facility} &middot; {formatDate(review.date)}
          </p>
        </div>
      </div>

      <div style={{ marginLeft: 38, paddingTop: 4 }}>
        <div style={{ marginBottom: 6, fontSize: 12, fontWeight: 500, color: C.gray500 }}>Suggested Reply</div>

        {editing ? (
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            style={{ width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid ' + C.gray200, fontSize: 13, color: C.gray700, marginBottom: 8 }}
          />
        ) : (
          <p style={{ fontSize: 13, color: C.gray700, marginBottom: 8 }}>{review.suggestedReply}</p>
        )}

        {isPosted ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: C.emerald600, fontWeight: 500 }}>
            <CheckCircle2 size={13} />
            Posted{review.responseHours != null ? ` • replied in ${formatHoursWords(review.responseHours, { compact: true })}` : ''}
            {review.wasEdited && <span style={{ color: C.gray400, fontWeight: 400 }}>(edited before posting)</span>}
          </div>
        ) : (
          <div className="mktg-review-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {editing ? (
              <>
                <button
                  onClick={saveEdit}
                  style={emeraldBtn}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.emerald700)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = C.emerald600)}
                >
                  <Check size={12} />
                  Save &amp; Post
                </button>
                <button
                  onClick={() => setEditing(false)}
                  style={{ padding: '6px 10px', borderRadius: 6, fontSize: 12, fontWeight: 500, color: C.gray500, background: 'transparent', border: 'none', cursor: 'pointer' }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.gray100)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={approveAsIs}
                  style={emeraldBtn}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.emerald700)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = C.emerald600)}
                >
                  <Check size={12} />
                  Post Reply
                </button>
                <button
                  onClick={startEdit}
                  style={grayBorderBtn}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.gray100)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
                >
                  <Pencil size={12} />
                  Edit Reply
                </button>
                <button
                  onClick={() => onRegenerate(review.id)}
                  style={grayBorderBtn}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.gray100)}
                  onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
                >
                  <RefreshCw size={12} />
                  Another Wording
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
