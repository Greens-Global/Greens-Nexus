import { useEffect, useState } from 'react'
import { api } from '../../api'

// Cubby's lead figures for the Marketing Analyst and the alerts bell
// (GET /marketing/insights/summary). null while loading, before Cubby has
// synced, without the grant or on any failure - the bell and the Analyst then
// simply leave the lead rules out.
export function useLeadSummary() {
  const [summary, setSummary] = useState(null)
  useEffect(() => {
    let live = true
    api.getMarketingLeadSummary()
      .then((s) => { if (live) setSummary(s?.connected ? s : null) })
      .catch(() => { if (live) setSummary(null) })
    return () => { live = false }
  }, [])
  return summary
}
