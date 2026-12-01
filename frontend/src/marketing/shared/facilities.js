// The five storage sites: what the sample pages are built on, and the list
// until the real one loads. Real screens use the server's list
// (useProperties, GET /marketing/ads/properties - the sites in Cubby).
export const FACILITIES = ['Greens Valley Center', 'Greens Escondido', 'Greens Temecula', 'Greens Fairfield', 'Greens Murrieta']
export const ALL_PROPERTIES = 'All Properties'

// "Greens Valley Center" -> matches a campaign called "Valley Center - Brand".
export function suggestFacility(campaignName, properties = FACILITIES) {
  const name = (campaignName || '').toLowerCase()
  return properties.find((f) => name.includes(f.replace(/^Greens\s+/i, '').toLowerCase())) || ''
}

// Groups properties into the local metro areas they actually serve, so
// location-aware features (e.g. SEO keyword research) can scope down to
// "San Diego Area" and get every facility that competes in that market.
export const REGIONS = [
  { name: 'San Diego Area', facilities: ['Greens Valley Center', 'Greens Escondido', 'Greens Temecula', 'Greens Murrieta'] },
  { name: 'Sacramento / Bay Area', facilities: ['Greens Fairfield'] },
]
export const ALL_REGIONS = 'All Regions'
