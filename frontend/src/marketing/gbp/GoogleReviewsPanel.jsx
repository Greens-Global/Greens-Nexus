import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Search, Pencil, History, Send, MessageSquare, CornerDownRight } from 'lucide-react'
import { api } from '../../api'
import AsyncSection, { SkeletonBlocks } from '../../components/AsyncState'
import { formatDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton'
import StarRating from '../shared/StarRating'
import { templateReply, replyVariationCount } from '../reputation/replyTemplates'
import { C } from '../theme'
import { announceGbpChange, errorText } from './useGbp'
import { groupPlaces, useMarketingScope } from '../shared/locationScope'
import { ALL_PROPERTIES } from '../shared/facilities'
import { highlightMatches } from '../shared/highlight'

const PAGE = 50
const REPLY_MAX = 4096   // Google's limit (gbp.REPLY_MAX)

const btn = {
  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px', borderRadius: 6,
  border: '1px solid ' + C.gray200, fontSize: 12, fontWeight: 500, color: C.gray600, background: C.white, cursor: 'pointer',
}
const primaryBtn = { ...btn, border: 'none', background: C.emerald600, color: C.white }
// Delete Reply holds to confirm (ui/HoldButton) but stands the size of the
// buttons beside it; red because it is the one that cannot be undone.
const holdBtn = {
  height: 28, padding: '0 10px', borderRadius: 6, fontSize: 12, fontWeight: 500,
  border: '1px solid ' + C.gray200, color: C.red600, background: C.white,
}
// The reply's step in from the review's words (avatar 32 + gap 12 = 44).
const REPLY_INDENT = 44 + 28

const FILTERS = [
  { key: 'no', label: 'Unreplied', count: 'unreplied' },
  { key: 'yes', label: 'Replied', count: 'replied' },
  { key: '', label: 'All Reviews', count: 'all' },
]

const ACTION_LABEL = { reply: 'replied', edit: 'edited the reply', delete: 'deleted the reply' }

function sentimentOf(rating) {
  return rating >= 4 ? 'Positive' : rating === 3 ? 'Neutral' : 'Negative'
}

// A starting draft from the rule-based reply engine, with the location's
// real phone number (else "the office"). A person always
// reads and posts it - nothing is sent automatically.
function suggestReply(review, location, variant) {
  return templateReply({
    sentiment: sentimentOf(review.rating),
    facility: location?.facility || location?.title || review.location,
    name: (review.reviewer || '').split(' ')[0] || 'there',
    reviewText: review.comment || '',
    variantIndex: variant % replyVariationCount(),
    phone: location?.phone,
  })
}

const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

// The reviewer's Google profile photo (synced as reviewerPhoto), else their
// initial - also when Google's picture will not load (a removed account).
// no-referrer: Google's image host may refuse a picture asked for from
// another site.
function ReviewerFace({ name, photo }) {
  const [broken, setBroken] = useState(false)
  const box = {
    width: 32, height: 32, borderRadius: '50%', background: C.gray100, color: C.gray600, flexShrink: 0,
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 600, overflow: 'hidden',
  }
  if (photo && !broken) {
    return <img src={photo} alt="" aria-hidden="true" referrerPolicy="no-referrer" loading="lazy"
                onError={() => setBroken(true)} style={{ ...box, objectFit: 'cover' }} />
  }
  return <div aria-hidden="true" style={box}>{(name || '?').charAt(0).toUpperCase()}</div>
}

// Keyed on the reply itself (below), so a posted / edited / deleted reply
// starts the card fresh instead of syncing its form state in an effect.
function ReviewItem({ review, location, canReply, onChange, mark = '' }) {
  const [editing, setEditing] = useState(!review.replied)
  const [draft, setDraft] = useState(review.reply || '')
  const [variant, setVariant] = useState(0)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const [history, setHistory] = useState(null)

  async function post() {
    setBusy('post')
    setErr('')
    try {
      onChange(await api.replyGbpReview(review.id, draft))
      setEditing(false)
      setHistory(null)
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy('')
    }
  }

  // Held on the row (one record, gone from Google for good); a refusal shows
  // under the button.
  async function remove() {
    setErr('')
    await api.deleteGbpReply(review.id)
    onChange({ ...review, replied: false, reply: '', repliedBy: '', repliedByName: '', repliedVia: '', repliedAt: '', replyUpdatedAt: '' })
  }

  async function toggleHistory() {
    if (history) { setHistory(null); return }
    try {
      setHistory(await api.getGbpReviewHistory(review.id))
    } catch (e) {
      setErr(errorText(e))
    }
  }

  function suggest() {
    setDraft(suggestReply(review, location, variant))
    setVariant((v) => v + 1)
  }

  const tooLong = draft.trim().length > REPLY_MAX
  const unchanged = review.replied && draft.trim() === (review.reply || '').trim()

  return (
    <div style={{ borderTop: '1px solid ' + C.gray100, padding: '14px 0' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <ReviewerFace name={review.reviewer} photo={review.reviewerPhoto} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
            <span style={{ fontWeight: 500, color: C.gray900, fontSize: 13 }}>{review.reviewer ? highlightMatches(review.reviewer, mark) : 'Google User'}</span>
            <StarRating value={review.rating} size={12} />
            <span style={{ fontSize: 12, fontWeight: 500, color: review.replied ? C.emerald700 : C.amber700 }}>
              {review.replied ? 'Replied' : 'Awaiting Reply'}
            </span>
          </div>
          {review.comment
            ? <p style={{ fontSize: 13, color: C.gray700, marginBottom: 4, whiteSpace: 'pre-wrap' }}>{highlightMatches(review.comment, mark)}</p>
            : <p style={{ fontSize: 13, color: C.gray400, fontStyle: 'italic', marginBottom: 4 }}>Rating only - no written review.</p>}
          <p style={{ fontSize: 12, color: C.gray400 }}>{review.location} &middot; {formatDateTime(review.createdAt)}</p>
        </div>
      </div>

      {/* The reply sits UNDER the review, indented a step further than the
          review's words (12/09/2026: "the replies seem to be a part of the
          review"). Space and the reply arrow only - never a bar beside it. */}
      <div style={{ marginTop: 14, marginLeft: REPLY_INDENT }}>
        {review.replied && !editing && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500, color: C.gray500, marginBottom: 4 }}>
              <CornerDownRight size={13} aria-hidden="true" />Response From the Owner
            </div>
            <p style={{ fontSize: 13, color: C.gray700, marginBottom: 8, whiteSpace: 'pre-wrap' }}>{highlightMatches(review.reply, mark)}</p>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: C.gray500 }}>
                {review.repliedBy
                  ? `Replied by ${review.repliedByName || review.repliedBy}${review.repliedVia ? ` using ${review.repliedVia}` : ''} on ${formatDateTime(review.repliedAt)}`
                  : `Replied in Google directly${review.replyUpdatedAt ? ` on ${formatDateTime(review.replyUpdatedAt)}` : ''}`}
              </span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button onClick={toggleHistory} style={btn}><History size={12} />{history ? 'Hide History' : 'History'}</button>
                {canReply && (
                  <>
                    <button onClick={() => setEditing(true)} style={btn}><Pencil size={12} />Edit Reply</button>
                    <HoldButton label="Delete Reply" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS} disabled={!!busy} style={holdBtn}
                                fallbackMessage="Delete this reply from Google? It cannot be brought back." onConfirm={remove} />
                  </>
                )}
              </div>
            </div>
          </>
        )}

        {editing && canReply && (
          <>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              placeholder="Write a reply - it is posted publicly on Google as a response from the owner."
              style={{
                width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid ' + (tooLong ? C.red500 : C.gray200),
                fontSize: 13, color: C.gray700, background: C.white, marginBottom: 8, resize: 'vertical', fontFamily: 'inherit',
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button onClick={post} disabled={!draft.trim() || tooLong || unchanged || !!busy}
                      style={{ ...primaryBtn, opacity: !draft.trim() || tooLong || unchanged || busy ? 0.6 : 1 }}>
                <Send size={12} />
                {busy === 'post' ? 'Posting...' : review.replied ? 'Save Reply' : 'Post Reply'}
              </button>
              <button onClick={suggest} style={btn}>{draft ? 'Another Wording' : 'Suggest Reply'}</button>
              {review.replied && (
                <button onClick={() => { setEditing(false); setDraft(review.reply || '') }} style={{ ...btn, border: 'none', background: 'transparent' }}>Cancel</button>
              )}
              {!review.replied && (
                <button onClick={toggleHistory} style={{ ...btn, border: 'none', background: 'transparent' }}>{history ? 'Hide History' : 'History'}</button>
              )}
              <span style={{ marginLeft: 'auto', fontSize: 11, color: tooLong ? C.red600 : C.gray400 }}>
                {draft.trim().length} / {REPLY_MAX}
              </span>
            </div>
          </>
        )}

        {!review.replied && !canReply && (
          <span style={{ fontSize: 12, color: C.gray500 }}>Not replied yet. Replying needs Marketing editor access.</span>
        )}

        {err && <div role="alert" style={{ marginTop: 8, fontSize: 12, color: C.red600 }}>{err}</div>}

        {history && (
          <div style={{ marginTop: 10, borderTop: '1px solid ' + C.gray200, paddingTop: 8 }}>
            {history.length === 0
              ? <div style={{ fontSize: 12, color: C.gray400 }}>Nothing has been done to this review from Nexus yet.</div>
              : history.map((h, i) => (
                <div key={i} style={{ fontSize: 12, color: h.ok ? C.gray600 : C.red600, padding: '3px 0' }}>
                  <strong style={{ fontWeight: 500 }}>{h.byName || h.by}</strong> {ACTION_LABEL[h.action] || h.action}{h.via ? ` using ${h.via}` : ''}
                  {' '}&middot; {formatDateTime(h.at)}
                  {!h.ok && <> &middot; Google refused it: {h.error}</>}
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  )
}

const RATINGS = [
  { key: '', label: 'All Ratings' },
  ...[5, 4, 3, 2, 1].map((n) => ({ key: String(n), label: `${n} Star${n === 1 ? '' : 's'}` })),
]

const SORTS = [
  { key: 'newest', label: 'Newest First' },
  { key: 'oldest', label: 'Oldest First' },
  { key: 'highest', label: 'Highest Rating' },
  { key: 'lowest', label: 'Lowest Rating' },
]

// Real Google reviews (marketing_reviews, synced from Google) with the
// Replied / Unreplied split, reply / edit / delete, and the record of who
// in Nexus did each - Google itself shows every reply as the owner's.
// The split and the search may be held by the caller (the Reputation word
// cloud sets them); the search runs on the server, across every review.
export default function GoogleReviewsPanel({ canReply, reloadKey = 0, showStats = true, filter: filterProp, onFilterChange, query: queryProp, onQueryChange }) {
  const [locations, setLocations] = useState([])
  const [ownFilter, setOwnFilter] = useState('no')
  const [ownQuery, setOwnQuery] = useState('')
  const filter = filterProp ?? ownFilter
  const setFilter = onFilterChange || setOwnFilter
  const query = queryProp ?? ownQuery
  const setQuery = onQueryChange || setOwnQuery
  // The Location is the page's common filter bar (a property or a group, Neil 12/04/2026).
  const { group, groups, property } = useMarketingScope()
  const facility = property && property !== ALL_PROPERTIES ? property : ''
  const [search, setSearch] = useState(query.trim())
  // By date or by stars (12/08/2026); the server orders every page.
  const [sort, setSort] = useState('newest')
  // Only one number of stars (12/09/2026); '' = every rating. The split's counts follow it.
  const [rating, setRating] = useState('')
  const [data, setData] = useState({ total: 0, counts: { all: 0, unreplied: 0, replied: 0 }, reviews: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)
  const seq = useRef(0)

  // Typing waits a beat before it asks the server.
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 300)
    return () => clearTimeout(t)
  }, [query])

  const load = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const [locs, page] = await Promise.all([
        api.getGbpLocations(),
        api.getGbpReviews({ replied: filter, q: search, limit: PAGE, offset: 0, group, facility, sort, rating }),
      ])
      if (mine !== seq.current) return   // a newer filter or search is on its way
      setLocations(locs || [])
      setData(page)
    } catch (e) {
      if (mine === seq.current) setError(errorText(e, 'The Google reviews could not be loaded.'))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [filter, facility, search, group, sort, rating])

  useEffect(() => { load() }, [load, reloadKey])

  async function loadMore() {
    setLoadingMore(true)
    try {
      const page = await api.getGbpReviews({ replied: filter, q: search, limit: PAGE, offset: data.reviews.length, group, facility, sort, rating })
      setData((d) => ({ ...page, reviews: [...d.reviews, ...page.reviews] }))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoadingMore(false)
    }
  }

  // A reply / edit / delete updates its row in place and moves the counts,
  // without reloading - the review stays where the person was working.
  function replaceReview(next) {
    setData((d) => {
      const prev = d.reviews.find((r) => r.id === next.id)
      const counts = { ...d.counts }
      if (prev && prev.replied !== next.replied) {
        counts.replied += next.replied ? 1 : -1
        counts.unreplied += next.replied ? -1 : 1
      }
      return { ...d, counts, reviews: d.reviews.map((r) => (r.id === next.id ? next : r)) }
    })
    announceGbpChange()
  }

  const locationById = useMemo(() => Object.fromEntries(locations.map((l) => [l.id, l])), [locations])
  const inGroup = groupPlaces(groups, group)
  const scope = locations.filter((l) => {
    const place = l.facility || l.name
    return (!facility || place === facility) && (!inGroup || inGroup.includes(place))
  })
  const totalReviews = scope.reduce((a, l) => a + (l.reviewCount || 0), 0)
  const avgRating = totalReviews ? scope.reduce((a, l) => a + (l.avgRating || 0) * (l.reviewCount || 0), 0) / totalReviews : 0

  const shown = data.reviews

  return (
    <div>
      {/* Reputation's overview carries these once it has loaded. */}
      {showStats && (
        <p style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '0 0 16px', lineHeight: 1.4 }}>
          {totalReviews ? `${avgRating.toFixed(1)} stars from ${plural(totalReviews, 'review')}` : 'No reviews yet'}
          {' - '}
          <span style={{ color: data.counts.unreplied > 0 ? C.red600 : undefined }}>
            {data.counts.unreplied > 0 ? `${data.counts.unreplied.toLocaleString('en-US')} waiting for a reply` : 'nothing waiting for a reply'}
          </span>
          {' - '}{data.counts.replied.toLocaleString('en-US')} replied
        </p>
      )}

      <div style={{ borderTop: '1px solid ' + C.gray200, paddingTop: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
          <div className="scroll-tabs" style={{ display: 'flex', gap: 6 }}>
            {FILTERS.map((f) => {
              const active = filter === f.key
              return (
                <button key={f.label} onClick={() => setFilter(f.key)} style={{
                  ...btn, whiteSpace: 'nowrap',
                  ...(active ? { background: C.gray900, color: C.white, borderColor: C.gray900 } : {}),
                }}>
                  {f.label} <span style={{ opacity: 0.7 }}>{data.counts[f.count].toLocaleString('en-US')}</span>
                </button>
              )
            })}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select value={rating} onChange={(e) => setRating(e.target.value)} aria-label="Filter by rating"
                    style={{ ...btn, cursor: 'pointer', fontSize: 12, color: C.gray700 }}>
              {RATINGS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
            <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort reviews"
                    style={{ ...btn, cursor: 'pointer', fontSize: 12, color: C.gray700 }}>
              {SORTS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
            <label style={{ ...btn, cursor: 'text' }}>
              <Search size={12} />
              <input className="nx-inline-edit" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search reviews" aria-label="Search reviews"
                     style={{ border: 'none', fontSize: 12, color: C.gray700, width: 160 }} />
            </label>
          </div>
        </div>

        <AsyncSection
          loading={loading}
          error={!!error}
          errorMessage={error}
          onRetry={load}
          isEmpty={shown.length === 0}
          skeleton={<SkeletonBlocks count={3} height={110} />}
          emptyContent={(
            <div style={{ textAlign: 'center', padding: '32px 12px', color: C.gray400, fontSize: 13 }}>
              <MessageSquare size={22} style={{ marginBottom: 6 }} />
              <div>
                {search ? 'No review matches that search.'
                  : locations.length === 0 ? 'No locations have synced yet. Make sure the connected account is a Manager on the locations, then Sync Now.'
                  : data.counts.all === 0 ? 'No reviews for this selection yet.'
                  : filter === 'no' ? 'Every review has a reply.'
                  : 'No reviews here yet.'}
              </div>
            </div>
          )}
        >
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {shown.map((r) => (
              <ReviewItem key={`${r.id}:${r.replied}:${r.reply}`} review={r} location={locationById[r.locationId]} canReply={canReply} onChange={replaceReview} mark={search} />
            ))}
          </div>
          {data.reviews.length < data.total && (
            <div style={{ textAlign: 'center', marginTop: 14 }}>
              <button onClick={loadMore} disabled={loadingMore} style={btn}>
                {loadingMore ? 'Loading...' : `Load More (${(data.total - data.reviews.length).toLocaleString('en-US')} more)`}
              </button>
            </div>
          )}
        </AsyncSection>
      </div>
    </div>
  )
}
