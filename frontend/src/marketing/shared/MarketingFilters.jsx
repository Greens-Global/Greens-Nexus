import DateRangePicker from './DateRangePicker'
import PropertyFilter from './PropertyFilter'

// The common filters on every Marketing page (Neil, 12/04/2026, "like
// Accounting"): Location first - All, the location groups, the properties -
// then the date. Same controls, same place, every page; a page with no dated
// figures leaves the date out (`range` null).
export default function MarketingFilters({ property, properties, onPropertyChange, onCompare, range = null, onRangeChange, dates }) {
  return (
    <>
      <PropertyFilter value={property} options={properties || []} onChange={onPropertyChange} onCompare={onCompare} allLabel="All Properties" />
      {range && <DateRangePicker range={range} onChange={onRangeChange} {...(dates || {})} />}
    </>
  )
}
