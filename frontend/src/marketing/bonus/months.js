import { COMPANY_TIME_ZONE, zonedInputValue } from '../../lib/datetime'

// Months as YYYY-MM, California's calendar (the server's too).
export const currentMonth = (now = new Date()) => zonedInputValue(now, COMPANY_TIME_ZONE).slice(0, 7)

export function shiftMonth(month, by) {
  const n = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + by
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`
}

export const monthText = (month) => `${month.slice(5)}/${month.slice(0, 4)}`

export const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// "12.5" -> 1250; null when it is not an amount.
export function toCents(text) {
  const s = String(text).replace(/[$,\s]/g, '')
  if (!s) return 0
  return /^\d+(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null
}
