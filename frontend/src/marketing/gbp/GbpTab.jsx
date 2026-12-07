import { useMemo, useRef, useState } from 'react'
import { SkeletonBlocks } from '../../components/AsyncState'
import MarketingTabBar from '../shared/MarketingTabBar'
import MarketingFilters from '../shared/MarketingFilters'
import { useMarketingScope } from '../shared/locationScope'
import { ALL_PROPERTIES } from '../shared/facilities'
import { todayISO } from '../shared/utils'
import GbpConnectionBar from './GbpConnectionBar'
import GoogleReviewsPanel from './GoogleReviewsPanel'
import GoogleListingsPanel from './GoogleListingsPanel'
import ReputationOverview from './ReputationOverview'
import { useGbpStatus, useGbpPermissions, useGbpReviewFeed } from './useGbp'

// Connected Reputation: the charts over every real review, then the review
// list. A word picked in the cloud searches the whole list (All Reviews) and
// brings it into view.
// The charts follow the common bar's Location and dates; the review list
// follows its Location (and group) on the server, every date - an old review
// still waiting for a reply must not drop out of the list.
function ConnectedReputation({ canReply, reloadKey }) {
  const feed = useGbpReviewFeed(reloadKey)
  const { property, liveRange } = useMarketingScope()
  const [filter, setFilter] = useState('no')
  const [query, setQuery] = useState('')
  const listRef = useRef(null)
  const reviews = useMemo(() => (feed.reviews || []).filter((r) => {
    const day = String(r.date || '').slice(0, 10)
    return (!property || property === ALL_PROPERTIES || r.facility === property)
      && (!liveRange || (day >= liveRange.start && day <= liveRange.end))
  }), [feed.reviews, property, liveRange])
  const charts = !feed.loading && reviews.length > 0
  const locationNames = useMemo(() => [...new Set(reviews.map((r) => r.facility))], [reviews])

  function pickWord(word) {
    setQuery(word || '')
    if (word) {
      setFilter('')
      listRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    }
  }

  return (
    <>
      {feed.loading && <div style={{ marginBottom: 16 }}><SkeletonBlocks count={2} height={120} /></div>}
      {charts && (
        <ReputationOverview reviews={reviews} locationNames={locationNames} activeWord={query.trim()} onSelectWord={pickWord} />
      )}
      <div ref={listRef}>
        <GoogleReviewsPanel canReply={canReply} reloadKey={reloadKey} showStats={!charts && !feed.loading}
                            filter={filter} onFilterChange={setFilter} query={query} onQueryChange={setQuery} />
      </div>
    </>
  )
}

// Reputation and Business Profile both start here. Connected to Google ->
// the real locations and reviews. Not connected (or no Marketing grant) ->
// the existing sample page, with the connection bar above it saying so.
export default function GbpTab({ tab, tabBarProps, renderSample, action, onClearAction }) {
  const gbp = useGbpStatus()
  const perms = useGbpPermissions()
  const [reloadKey, setReloadKey] = useState(0)
  const scope = useMarketingScope()
  const bar = <GbpConnectionBar gbp={gbp} onSynced={() => setReloadKey((k) => k + 1)} />
  const today = todayISO()
  const filters = (
    <MarketingFilters property={scope.property} properties={scope.properties} onPropertyChange={scope.onPropertyChange}
      range={scope.liveRange} onRangeChange={scope.onLiveRangeChange} dates={{ today, min: '2020-01-01', max: today }} />
  )

  if (gbp.loading) {
    return (
      <div>
        <MarketingTabBar active={tab} {...tabBarProps} />
        <SkeletonBlocks count={3} height={120} />
      </div>
    )
  }

  if (!gbp.status?.connected) return renderSample(bar)

  return (
    <div>
      <MarketingTabBar active={tab} {...tabBarProps} filters={filters} />
      {bar}
      {tab === 'reputation'
        ? <ConnectedReputation canReply={perms.canReply} reloadKey={reloadKey} />
        : <GoogleListingsPanel canEdit={perms.canEditListing} canPost={perms.canReply} reloadKey={reloadKey}
                              action={action} onClearAction={onClearAction} />}
    </div>
  )
}
