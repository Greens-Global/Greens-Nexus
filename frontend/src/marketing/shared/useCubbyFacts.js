import { useEffect, useState } from 'react'
import { api } from '../../api'
import { ALL_PROPERTIES } from './facilities'
import { useMarketingScope } from './locationScope'

// What Cubby's reporting warehouse adds to Marketing (backend/cubby_marketing_wh.py,
// 12/10/2026): calls, review-request texts and the leads and rentals a Google
// Ads click led to, for one range and the page's Location. null while it
// loads or when it fails - these are extra lines, so a failure stays quiet
// rather than covering the page's own figures.
export function useCubbyFacts(start, end, property) {
  const { group } = useMarketingScope()
  const facility = property && property !== ALL_PROPERTIES ? property : ''
  const [facts, setFacts] = useState(null)
  useEffect(() => {
    if (!start || !end) return undefined
    let live = true
    setFacts(null)
    Promise.resolve().then(() => api.getMarketingCubbyFacts(start, end, facility, group))
      .then((d) => { if (live) setFacts(d) })
      .catch(() => { if (live) setFacts(null) })
    return () => { live = false }
  }, [start, end, facility, group])
  return facts
}
