import { useEffect, useState } from 'react'
import { api } from '../../api'
import { ADS_CHANGED } from '../googleAds/useAds'
import { GBP_CHANGED } from '../gbp/useGbp'
import { FACILITIES } from './facilities'

// The properties Marketing files real figures under: the sites in Cubby, plus
// any name something is still mapped to (google_ads.properties). The built-in
// five stand in until it loads, without the grant, or before Cubby has synced.
export function useProperties() {
  const [properties, setProperties] = useState(FACILITIES)
  useEffect(() => {
    let live = true
    const load = () => api.getMarketingProperties()
      .then((list) => { if (live && list?.length) setProperties(list) })
      .catch(() => {})
    load()
    window.addEventListener(ADS_CHANGED, load)
    window.addEventListener(GBP_CHANGED, load)
    return () => { live = false; window.removeEventListener(ADS_CHANGED, load); window.removeEventListener(GBP_CHANGED, load) }
  }, [])
  return properties
}
