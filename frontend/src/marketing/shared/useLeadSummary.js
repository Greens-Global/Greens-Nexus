import { useCallback, useEffect, useState } from 'react'
import { api } from '../../api'

// Cubby's lead figures for Findings on Insights (GET /marketing/insights/summary).
// `summary` is null before Cubby has synced, while loading and on a failure;
// `loading` and `failed` tell those apart so Findings never reads a failed
// load as "nothing to report".
export function useLeadSummary() {
  const [state, setState] = useState({ summary: null, loading: true, failed: false })
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let live = true
    api.getMarketingLeadSummary()
      .then((s) => { if (live) setState({ summary: s?.connected ? s : null, loading: false, failed: false }) })
      .catch(() => { if (live) setState({ summary: null, loading: false, failed: true }) })
    return () => { live = false }
  }, [tries])
  const retry = useCallback(() => {
    setState({ summary: null, loading: true, failed: false })
    setTries((n) => n + 1)
  }, [])
  return { ...state, retry }
}
