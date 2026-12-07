import { createContext, useContext } from 'react'
import { C } from '../theme'

// Money in the Google Ads account's own currency (the report's `currency`);
// shared/utils formatCurrency always prints "$".
export const AdsCurrency = createContext('USD')

// `digits` left out = the currency's own (2 for USD, 0 for JPY).
export function formatMoney(n, currency = 'USD', digits) {
  const v = Number(n) || 0
  const opts = digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }
  try {
    return v.toLocaleString('en-US', { ...opts, style: 'currency', currency: currency || 'USD' })
  } catch {
    // An unknown code still reads as money rather than throwing.
    const d = digits ?? 2
    return `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
  }
}

export function useMoney() {
  const currency = useContext(AdsCurrency)
  return (n, digits) => formatMoney(n, currency, digits)
}

// A campaign's state is a colored word on its row (Neil, 11/17/2026): Active
// green, everything else (Paused, Removed, Ended, Completed) muted.
export const statusColor = (status) => (status === 'Active' ? C.emerald700 : C.gray500)
