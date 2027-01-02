import { incomeStatementRange, isRevenue, priorRange } from '../../../accounting/dashboard/model/ledger';

// The Income and Expenses widgets (Neil, 12/05/2026, plan
// https://claude.ai/artifact/HxoEMRA39BT3qZqDb7eFzR).
//
// PLACED AS THE INCOME STATEMENT PLACES THEM (Neil: "Learn accounting"): an
// account is income or expense by its TYPE, never by the sign of its balance.
// Each side reads in its normal sign - income as credits less debits, an
// expense as debits less credits - so a refund that leaves an expense account
// in credit is a negative expense (in parentheses, lowering the total), never
// an income source, and a return or concession on a revenue account lowers
// income. Both totals then tie to Revenue and Expenses on the Income
// Statement and on Revenue vs Expense. An account with activity only in the
// prior period stays on the list, so the prior total ties to that period's
// statement too and a source that stopped does not vanish.
//
// FOLDED: the accounts that matter stand on their own; the rest fold into one
// Other row that opens in place ("combine and collapse items that are
// relatively insignificant into ... other that can be expanded"). Ask My
// Accountant never folds, however small ("that one is important").

/** An account may fold under this share of the total, this period AND the prior one. */
export const FOLD_MIN_SHARE = 0.02;
/** Other never grows past this share of the total: it is the tail, never a block bigger than the rows above it. */
export const FOLD_MAX_OTHER = 0.10;
/** The accounts past this many in a list draw in gray, so the chart keeps its few colors. */
export const FOLD_COLORS = 6;
/** The backend's AMA title hints (routers/accounting_ask.py TITLE_HINTS) - the fallback while the AMA settings load. */
export const AMA_TITLE_HINTS = ['ask my accountant', 'ask accountant', 'suspense'];

const EPS = 0.005;
const abs = Math.abs;

/** Whether a row is on an Ask My Accountant account: the AMA settings' codes, else its title. */
export function isAmaRow(row, codes) {
  if (codes && codes.size) return codes.has(String(row.gl));
  const t = String(row.name || '').toLowerCase();
  return AMA_TITLE_HINTS.some((h) => t.includes(h));
}

/**
 * One side of the income statement over [from, to] (month keys): kind
 * 'income' = revenue and other income accounts, 'expenses' = every other P&L
 * account. Rows carry `amt` (this period) and `prev` (the equal run of months
 * before it) in the side's normal sign, largest first by size.
 */
export function breakdownRows(L, from, to, kind) {
  const inc = kind === 'income';
  const side = (l) => isRevenue(l.account) === inc;
  const sign = inc ? 1 : -1;
  const p = priorRange(from, to);
  // The WHOLE run before it, or nothing: part of it read as a fall that never happened.
  const hasPrev = L.months.includes(p.from) && L.months.includes(p.to);
  const byId = new Map();
  for (const l of incomeStatementRange(L, from, to).filter(side)) byId.set(l.id, { ...l, amt: sign * l.actual, prev: 0 });
  if (hasPrev) {
    for (const l of incomeStatementRange(L, p.from, p.to).filter(side)) {
      const r = byId.get(l.id) ?? { ...l, actual: 0, amt: 0 };
      r.prev = sign * l.actual;
      byId.set(l.id, r);
    }
  }
  const rows = [...byId.values()]
    .filter((r) => abs(r.amt) >= EPS || abs(r.prev) >= EPS)
    .sort((a, b) => abs(b.amt) - abs(a.amt) || abs(b.prev) - abs(a.prev));
  return { rows, hasPrev };
}

/**
 * rows: [{ amt, prev, ... }] largest first. Returns { shown, pinned, other }:
 * `shown` the accounts that stand on their own, `pinned` the Ask My
 * Accountant rows (always on their own), `other` { rows, amt, prev } or null.
 * Size is the amount's SIZE, so a large credit stays in sight. Other takes the
 * smallest accounts first, each under FOLD_MIN_SHARE of the side now and
 * before, while it stays within FOLD_MAX_OTHER of it - never an Other of one
 * account (it just shows).
 */
export function foldSmall(rows, { isPinned = () => false, minShare = FOLD_MIN_SHARE, maxOther = FOLD_MAX_OTHER } = {}) {
  const base = rows.reduce((t, r) => t + abs(r.amt), 0);
  const pbase = rows.reduce((t, r) => t + abs(r.prev || 0), 0);
  const small = (r) => (base <= 0 || abs(r.amt) / base < minShare) && (pbase <= 0 || abs(r.prev || 0) / pbase < minShare);
  const pinned = rows.filter(isPinned);
  const rest = rows.filter((r) => !isPinned(r));
  const folded = new Set();
  let size = 0;
  for (const r of [...rest].sort((a, b) => abs(a.amt) - abs(b.amt))) {
    if (!small(r)) continue;   // tiny now but big last period: it stays, the change is the story
    if (size + abs(r.amt) > maxOther * base) break;
    folded.add(r);
    size += abs(r.amt);
  }
  if (folded.size < 2) return { shown: rest, pinned, other: null };
  const out = rest.filter((r) => folded.has(r));
  return {
    shown: rest.filter((r) => !folded.has(r)),
    pinned,
    other: { rows: out, amt: out.reduce((t, r) => t + r.amt, 0), prev: out.reduce((t, r) => t + (r.prev || 0), 0) },
  };
}
