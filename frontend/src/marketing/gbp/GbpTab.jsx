import { useMemo, useRef, useState } from 'react'
import { SkeletonBlocks } from '../../components/AsyncState'
import MarketingTabBar from '../shared/MarketingTabBar'
import { C } from '../theme'
import { SHOW_SAMPLES } from '../shared/samples'
import GbpConnectionBar, { Notice } from './GbpConnectionBar'
import GoogleReviewsPanel from './GoogleReviewsPanel'
import GoogleListingsPanel from './GoogleListingsPanel'
import ReputationOverview from './ReputationOverview'
import { useGbpStatus, useGbpPermissions, useGbpReviewFeed } from './useGbp'

const retryBtn = {
  marginLeft: 8, padding: '2px 8px', borderRadius: 6, border: '1px solid ' + C.gray200,
  background: C.white, color: C.gray700, fontSize: 12, cursor: 'pointer',
}

const INTRO = {
  reputation: 'Every Google review across the locations. Reply, edit or delete from here - Nexus records who answered, which Google does not show.',
  listings: 'How each location performs on Google, and its listing: description, phone, website, hours, posts and photos, plus the link that asks customers for a review.',
}

// Connected Reputation: the charts over every real review, then the review
// list. A word picked in the cloud searches the whole list (All Reviews) and
// brings it into view.
function ConnectedReputation({ canReply, reloadKey }) {
  const feed = useGbpReviewFeed(reloadKey)
  const [filter, setFilter] = useState('no')
  const [query, setQuery] = useState('')
  const [locationKey, setLocationKey] = useState('')
  const listRef = useRef(null)
  const charts = !feed.loading && feed.reviews?.length > 0
  const locationNames = useMemo(() => [...new Set((feed.reviews || []).map((r) => r.facility))], [feed.reviews])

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
    setLocationKey('')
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
        <ReputationOverview reviews={feed.reviews} locationNames={locationNames} activeWord={query.trim()} onSelectWord={pickWord} onPickReview={pickReview} />
      )}
      <div ref={listRef}>
        <GoogleReviewsPanel canReply={canReply} reloadKey={reloadKey} showStats={!charts && !feed.loading}
                            filter={filter} onFilterChange={setFilter} query={query} onQueryChange={setQuery}
                            locationKey={locationKey} onLocationChange={setLocationKey} />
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
        <p style={{ fontSize: 13, color: C.gray500, marginTop: 16 }}>{INTRO[tab]}</p>
      </div>
      {bar}
      {tab === 'reputation'
        ? <ConnectedReputation canReply={perms.canReply} reloadKey={reloadKey} />
        : <GoogleListingsPanel canEdit={perms.canEditListing} canPost={perms.canReply} reloadKey={reloadKey}
                              action={action} onClearAction={onClearAction} property={property} />}
    </div>
  )
}
