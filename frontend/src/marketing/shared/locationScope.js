import { createContext, useContext, useEffect, useState } from 'react'
import { api } from '../../api'

// The location groups a person sees (Neil, 12/04/2026: "filter by locations
// and location groups" - Storage, Medical, Greens Global). The SERVER decides
// what each person reaches (backend/marketing_reach.py); the picked group here
// only narrows further, and every live request carries it as `group`.
//
// Marketing.jsx provides { group, groups, onGroupChange }; pages and hooks
// read it so a group pick reaches the Ads report, Insights, Leads and Reviews
// without threading it through every component.
// `shared` is true only under Marketing.jsx; a page rendered by itself (a
// test) keeps its own property state.
export const MarketingScope = createContext({ shared: false, group: '', groups: [], onGroupChange: () => {} })

export function useMarketingScope() {
  return useContext(MarketingScope)
}

// GET /marketing/groups/mine - [] until it loads, without the grant, or
// before an administrator has set any group up.
export function useMyLocationGroups() {
  const [groups, setGroups] = useState([])
  useEffect(() => {
    let live = true
    api.getMyMarketingGroups()
      .then((out) => { if (live) setGroups(Array.isArray(out?.groups) ? out.groups : []) })
      .catch(() => {})
    return () => { live = false }
  }, [])
  return groups
}

// The picked group's places, or null when no group is picked.
export function groupPlaces(groups, group) {
  if (!group) return null
  return (groups || []).find((g) => g.id === group)?.places || []
}
