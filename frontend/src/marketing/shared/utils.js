import { formatDate } from '../../lib/datetime'

export const ANCHOR_DATE = '2025-06-30'
export const DATA_START = '2025-01-01'
export const DATA_END = '2025-06-30'

export function toISO(d) {
  return d.toISOString().slice(0, 10)
}

export function parseISO(s) {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

export function addDays(iso, days) {
  const d = parseISO(iso)
  d.setUTCDate(d.getUTCDate() + days)
  return toISO(d)
}

export function daysBetween(start, end) {
  const ms = parseISO(end).getTime() - parseISO(start).getTime()
  return Math.round(ms / 86400000) + 1
}

export function clampToDataRange(iso) {
  if (iso < DATA_START) return DATA_START
  if (iso > DATA_END) return DATA_END
  return iso
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

// MM/DD/YYYY through the app's one date helper (lib/datetime), the format
// used everywhere across the Marketing module (filters, charts, tables,
// reviews, reports, and exports) - it printed YYYY/MM/DD until Oct 29 2026.
// `d` is a UTC-normalized calendar date, so its UTC day is read back as a
// local date before formatting (a UTC midnight would show the day before
// west of Greenwich).
export function formatDateFromDate(d) {
  return formatDate(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}

// Same format, for Date objects carrying a real local time (e.g. a review's
// post timestamp) rather than a UTC-normalized calendar date.
export function formatLocalDateUS(d) {
  return formatDate(d)
}

// MM/YYYY, for monthly chart buckets.
export function formatYearMonthFromDate(d) {
  return `${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`
}

export function formatDateUS(iso) {
  return formatDateFromDate(parseISO(iso))
}

export function formatDateLabel(iso) {
  return formatDateUS(iso)
}

export function formatRangeLabel(range) {
  return `${formatDateLabel(range.start)} - ${formatDateLabel(range.end)}`
}

export function formatDateShort(iso) {
  return formatDateUS(iso)
}

export function formatMonthLabel(iso) {
  const d = parseISO(iso)
  return d.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })
}

export function formatRangeLabelShort(range) {
  return `${formatDateShort(range.start)} - ${formatDateShort(range.end)}`
}

// Compact MM/YYYY range for the "vs …" helper on KPI cards - the full
// MM/DD/YYYY range is too wide for the narrow 7-column cards, so this drops the
// day and keeps just month/year on the card's own full-width line.
export function formatRangeLabelMonthYear(range) {
  const my = (iso) => {
    const d = parseISO(iso)
    return `${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`
  }
  return `${my(range.start)} - ${my(range.end)}`
}

export function daysInMonthOf(iso) {
  const d = parseISO(iso)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
}

// Fraction of the calendar month that `range` covers, used to extrapolate a
// partial-month total (e.g. "Last 7 Days") into a projected month-end value.
// Ranges spanning more than one calendar month return 1 (no extrapolation).
export function monthCoverageFraction(range) {
  const s = parseISO(range.start)
  const e = parseISO(range.end)
  if (s.getUTCFullYear() !== e.getUTCFullYear() || s.getUTCMonth() !== e.getUTCMonth()) return 1
  return Math.min(1, daysBetween(range.start, range.end) / daysInMonthOf(range.start))
}

function isFullCalendarMonth(range) {
  const s = parseISO(range.start)
  const e = parseISO(range.end)
  if (s.getUTCFullYear() !== e.getUTCFullYear() || s.getUTCMonth() !== e.getUTCMonth()) return false
  const lastDay = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() + 1, 0)).getUTCDate()
  return s.getUTCDate() === 1 && e.getUTCDate() === lastDay
}

export function getPreviousPeriod(range) {
  if (isFullCalendarMonth(range)) {
    const s = parseISO(range.start)
    return monthRange(s.getUTCFullYear(), s.getUTCMonth() - 1)
  }
  const len = daysBetween(range.start, range.end)
  const prevEnd = addDays(range.start, -1)
  const prevStart = addDays(prevEnd, -(len - 1))
  return { start: prevStart, end: prevEnd }
}

// The sample data runs on a frozen clock (ANCHOR_DATE); real figures pass
// the real day.
export function todayISO(now = new Date()) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

export function lastNDays(n, today = ANCHOR_DATE) {
  return { start: addDays(today, -(n - 1)), end: today }
}

export function monthRange(year, month) {
  const start = new Date(Date.UTC(year, month, 1))
  const end = new Date(Date.UTC(year, month + 1, 0))
  return { start: toISO(start), end: toISO(end) }
}

export function thisMonth(today = ANCHOR_DATE) {
  const d = parseISO(today)
  return monthRange(d.getUTCFullYear(), d.getUTCMonth())
}

export function lastMonth(today = ANCHOR_DATE) {
  const d = parseISO(today)
  return monthRange(d.getUTCFullYear(), d.getUTCMonth() - 1)
}

export function formatNumber(n) {
  return Math.round(n).toLocaleString('en-US')
}

export function formatCurrency(n) {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatPercent(n, digits = 2) {
  return `${n.toFixed(digits)}%`
}

export function pctChange(current, previous) {
  if (previous === 0) return current === 0 ? 0 : 100
  return ((current - previous) / previous) * 100
}

const SMALL_BASE = 10   // below this a percent says more than the numbers do

// How a figure moved, in words a card can show: { text, dir, good }.
//   kind 'count'  - from fewer than 10 it is the difference ("1" fewer), not a percent
//   kind 'rate'   - a percent; a cost or a ratio with nothing behind it says so
//   kind 'points' - the difference, to `digits` places
// dir 0 is no arrow and no color: no change, or nothing to compare with.
export function comparison(current, previous, { kind = 'count', lowerIsBetter = false, digits = 0 } = {}) {
  const flat = (text) => ({ text, dir: 0, good: null })
  const diff = current - previous
  const moved = (text) => ({ text, dir: diff > 0 ? 1 : -1, good: lowerIsBetter ? diff < 0 : diff > 0 })
  if (diff === 0) return flat('No Change')
  if (kind === 'points') {
    const text = Math.abs(diff).toFixed(digits)
    return Number(text) === 0 ? flat('No Change') : moved(text)
  }
  if (kind === 'count' && previous < SMALL_BASE) {
    const n = Math.round(Math.abs(diff) * 10) / 10
    return n === 0 ? flat('No Change') : moved(n.toLocaleString('en-US'))
  }
  if (previous === 0) return flat('None Before')
  // A cost per nothing is not a cost of zero.
  if (kind === 'rate' && lowerIsBetter && current === 0) return flat('None Now')
  const pct = Math.abs((diff / previous) * 100).toFixed(1)
  return Number(pct) === 0 ? flat('No Change') : moved(`${pct}%`)
}

export function downloadCSV(filename, rows) {
  const csv = rows
    .map((row) =>
      row
        .map((cell) => {
          const s = String(cell)
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
        })
        .join(','),
    )
    .join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}
