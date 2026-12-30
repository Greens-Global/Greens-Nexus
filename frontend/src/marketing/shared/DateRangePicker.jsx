import { useEffect, useRef, useState } from 'react'
import { Calendar, ChevronDown } from 'lucide-react'
import { ANCHOR_DATE, DATA_END, DATA_START, formatRangeLabel, lastMonth, lastNDays, thisMonth } from './utils'
import { C, FONT } from '../theme'
import { DateInput } from '../../ui/DateInput'

const presets = [
  { label: 'Last 7 Days', get: (today) => lastNDays(7, today) },
  { label: 'Last 30 Days', get: (today) => lastNDays(30, today) },
  { label: 'This Month', get: (today) => ({ start: thisMonth(today).start, end: today }) },
  { label: 'Last Month', get: (today) => lastMonth(today) },
]

// Dates read MM/DD/YYYY and are picked from the calendar, never typed (Neil, 12/30/2026).
function toDisplay(iso) {
  const [y, mo, d] = iso.split('-')
  return `${mo}/${d}/${y}`
}

// `today`, `min` and `max` default to the sample data's frozen window; a
// screen on real figures passes the real ones.
export default function DateRangePicker({ range, onChange, today = ANCHOR_DATE, min = DATA_START, max = DATA_END, align = 'left' }) {
  const [open, setOpen] = useState(false)
  const [start, setStart] = useState(range.start)
  const [end, setEnd] = useState(range.end)
  const [error, setError] = useState('')
  const ref = useRef(null)

  useEffect(() => {
    function onClick(e) {
      // The calendar of a date box is drawn outside this panel: it is not a click away.
      if (ref.current && !ref.current.contains(e.target) && !e.target.closest?.('[data-nx-calendar]')) setOpen(false)
    }
    function onKey(e) {
      if (e.key === 'Escape' && !document.querySelector('[data-nx-calendar]')) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => {
    setStart(range.start)
    setEnd(range.end)
    setError('')
  }, [range])

  function applyCustomRange() {
    if (!start || !end) {
      setError('Pick both dates.')
      return
    }
    if (start > end) {
      setError('Start date must be before end date.')
      return
    }
    if (start < min || end > max) {
      setError(`Dates must be between ${toDisplay(min)} and ${toDisplay(max)}.`)
      return
    }
    onChange({ start, end })
    setOpen(false)
  }

  return (
    <div style={{ position: 'relative', fontFamily: FONT }} ref={ref}>
      {/* The button names the range it shows (Neil, 12/02/2026: not "Filter"). */}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Filter Dates: ${formatRangeLabel(range)}`}
        onClick={() => setOpen((o) => !o)}
        onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
        onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          borderRadius: 8,
          border: '1px solid ' + C.gray200,
          background: C.white,
          fontSize: 13,
          fontWeight: 500,
          color: C.gray700,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        <Calendar size={14} color={C.gray400} />
        {formatRangeLabel(range)}
        <ChevronDown size={14} color={C.gray400} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Date Range"
          style={{
            position: 'absolute',
            ...(align === 'right' ? { right: 0 } : { left: 0 }),
            marginTop: 8,
            width: 256,
            borderRadius: 12,
            border: '1px solid ' + C.gray200,
            background: C.white,
            boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)',
            zIndex: 20,
            padding: 12,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 12 }}>
            {presets.map((p) => (
              <button
                key={p.label}
                onClick={() => {
                  onChange(p.get(today))
                  setOpen(false)
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = C.gray100)}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                style={{
                  textAlign: 'left',
                  padding: '6px 10px',
                  borderRadius: 6,
                  fontSize: 13,
                  color: C.gray700,
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div style={{ borderTop: '1px solid ' + C.gray100, paddingTop: 12 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: C.gray600,
                marginBottom: 8,
              }}
            >
              Custom Range
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <DateInput ariaLabel="From" className="" value={start} max={end || max} min={min} onChange={setStart}
                style={{ flex: 1, minWidth: 0, padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.gray200, fontSize: 12, color: C.gray700, fontFamily: FONT }} />
              <span style={{ color: C.gray300, fontSize: 12 }}>-</span>
              <DateInput ariaLabel="To" className="" value={end} min={start || min} max={max} onChange={setEnd}
                style={{ flex: 1, minWidth: 0, padding: '6px 8px', borderRadius: 6, border: '1px solid ' + C.gray200, fontSize: 12, color: C.gray700, fontFamily: FONT }} />
            </div>
            {error && <div style={{ fontSize: 11, color: C.red500, marginBottom: 8 }}>{error}</div>}
            <button
              onClick={applyCustomRange}
              onMouseEnter={(e) => (e.currentTarget.style.background = C.gray800)}
              onMouseLeave={(e) => (e.currentTarget.style.background = C.gray900)}
              style={{
                width: '100%',
                padding: '6px 10px',
                borderRadius: 6,
                background: C.gray900,
                color: C.white,
                fontSize: 12,
                fontWeight: 500,
                border: 'none',
                cursor: 'pointer',
              }}
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
