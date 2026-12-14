import { useMemo, useRef, useState } from 'react'
import { SkeletonBlocks } from '../../components/AsyncState'
import MarketingTabBar from '../shared/MarketingTabBar'
import FilterRow from '../shared/FilterRow'
import { useMarketingScope } from '../shared/locationScope'
import { ALL_PROPERTIES } from '../shared/facilities'
import { todayISO } from '../shared/utils'
import { C } from '../theme'
import { SHOW_SAMPLES } from '../shared/samples'
import GbpConnectionBar, { Notice } from './GbpConnectionBar'
import GoogleReviewsPanel from './GoogleReviewsPanel'
import GoogleListingsPanel from './GoogleListingsPanel'
import ReputationOverview from './ReputationOverview'
import { useGbpStatus, useGbpPermissions, useGbpReviewFeed } from './useGbp'
import { useOnMarketingRefresh } from '../shared/marketingSync'
import { useCubbyFacts } from '../shared/useCubbyFacts'
import { FS } from '../../lib/typeScale'

const retryBtn = {
  marginLeft: 8, padding: '2px 8px', borderRadius: 6, border: '1px solid ' + C.gray200,
  background: C.white, color: C.gray700, fontSize: 12, cursor: 'pointer',
}

// Cubby's automated review-request texts over the same dates and Location
// (cubby_marketing_wh, 12/10/2026): how many asked, beside the reviews that
// came. Nothing drawn until the warehouse has been read.
function ReviewRequestsLine({ range, property }) {
  const facts = useCubbyFacts(range?.start, range?.end, property)
  if (!facts?.configured || !facts.syncedAt) return null
  const n = (v) => v.toLocaleString('en-US')
  const t = facts.total.reviewTexts
  const by = facts.places.length > 1 ? `: ${facts.places.map((x) => `${x.place} ${n(x.reviewTexts)}`).join(', ')}` : ''
  return (
    <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 16px' }}>
      Cubby texted {n(t)} review request{t === 1 ? '' : 's'} to tenants in these dates{by}.
    </p>
  )
}

// Connected Reputation: the charts over every real review, then the review
// list. A word picked in the cloud searches the whole list (All Reviews) and
// brings it into view.
// The charts follow the common bar's Location and dates (Neil, 12/04/2026);
// the review list follows its Location (and group) on the server, every
// date - an old review still waiting for a reply must not drop out of it.
function ConnectedReputation({ canReply, reloadKey }) {
  const feed = useGbpReviewFeed(reloadKey)
  const scope = useMarketingScope()
  const { property, liveRange } = scope
  const [filter, setFilter] = useState('no')
  const [query, setQuery] = useState('')
  const listRef = useRef(null)
  // The picked Location only. The dates are the overview's to apply
  // (12/08/2026): its rating and review count are every review UP TO the
  // range's end, so cutting the reviews to the range here made "5.0 stars
  // from 2 reviews" out of a 30-day window and 0 for most single properties.
  const reviews = useMemo(() => (feed.reviews || []).filter((r) => (
    !property || property === ALL_PROPERTIES || r.facility === property
  )), [feed.reviews, property])
  const charts = !feed.loading && reviews.length > 0
  const locationNames = useMemo(() => [...new Set(reviews.map((r) => r.facility))], [reviews])

  function pickWord(word) {
    setQuery(word || '')
    if (word) {
      setFilter('')
      listRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    }
  }

  // A review picked in a stat sheet: every location, searched by its reviewer
  // (a review with no name has nothing to search by, so the split alone).
  function pickReview(review) {
    setFilter(review.status === 'Posted' ? '' : 'no')
    if (scope.shared) { scope.onGroupChange(''); scope.onPropertyChange(ALL_PROPERTIES) }
    setQuery(review.reviewer || '')
    listRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  return (
    <>
      {feed.loading && <div style={{ marginBottom: 16 }}><SkeletonBlocks count={2} height={120} /></div>}
      {feed.error && (
        <Notice kind="error">
          The review summary could not be loaded: {feed.error}
          <button onClick={feed.retry} style={retryBtn}>Retry</button>
        </Notice>
      )}
      {charts && (
        <ReputationOverview reviews={reviews} range={liveRange} locationNames={locationNames} activeWord={query.trim()} onSelectWord={pickWord} onPickReview={pickReview} />
      )}
      <ReviewRequestsLine range={liveRange} property={property} />
      <div ref={listRef}>
        <GoogleReviewsPanel canReply={canReply} reloadKey={reloadKey} showStats={!charts && !feed.loading}
                            filter={filter} onFilterChange={setFilter} query={query} onQueryChange={setQuery} />
      </div>
    </>
  )
}

// Reputation and Business Profile both start here. Connected to Google ->
// the real locations and reviews. Not connected, no Marketing grant, or the
// status call failed -> production shows the connection bar alone, a plain
// state (Neil, 12/02/2026, reversing 10/01); dev and local keep the sample
// page under it (shared/samples.js).
export default function GbpTab({ tab, tabBarProps, renderSample, action, onClearAction, property }) {
  const gbp = useGbpStatus()
  const perms = useGbpPermissions()
  const [reloadKey, setReloadKey] = useState(0)
  const bar = <GbpConnectionBar gbp={gbp} samples={SHOW_SAMPLES} onSynced={() => setReloadKey((k) => k + 1)} />
  // Auto sync and the header's sync icon (shared/marketingSync.js).
  useOnMarketingRefresh(() => { setReloadKey((k) => k + 1); gbp.refresh() })
  const scope = useMarketingScope()
  const today = todayISO()

  if (gbp.loading) {
    return (
      <div>
        <div style={{ marginBottom: 20 }}><MarketingTabBar active={tab} {...tabBarProps} /></div>
        <SkeletonBlocks count={3} height={120} />
      </div>
    )
  }

  if (!gbp.status?.connected) {
    if (SHOW_SAMPLES) return renderSample(bar)
    return (
      <div>
        <div style={{ marginBottom: 20 }}><MarketingTabBar active={tab} {...tabBarProps} /></div>
        {bar}
      </div>
    )
  }

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <MarketingTabBar active={tab} {...tabBarProps} />
        {scope.shared && (
          <FilterRow property={scope.property} properties={scope.properties} onPropertyChange={scope.onPropertyChange}
            range={scope.liveRange} onRangeChange={scope.onLiveRangeChange} dates={{ today, min: '2020-01-01', max: today }} />
        )}
      </div>
      {bar}
      {tab === 'reputation'
        ? <ConnectedReputation canReply={perms.canReply} reloadKey={reloadKey} />
        : <GoogleListingsPanel canEdit={perms.canEditListing} canPost={perms.canReply} reloadKey={reloadKey}
                              action={action} onClearAction={onClearAction} property={property} />}
    </div>
  )
}
