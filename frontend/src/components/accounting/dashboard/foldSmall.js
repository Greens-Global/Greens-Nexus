// The Income and Expenses widgets list the accounts that matter and fold the
// rest into one Other row that opens in place (Neil, 12/05/2026: "combine and
// collapse items that are relatively insignificant into ... other that can be
// expanded"). Ask My Accountant never folds, however small (Neil: "that one is
// important").

/** An account may fold under this share of the total, this period AND the prior one. */
export const FOLD_MIN_SHARE = 0.02;
/** Other never grows past this share of the total: it is the tail, never a block bigger than the rows above it. */
export const FOLD_MAX_OTHER = 0.10;
/** The accounts past this many in a list draw in gray, so the chart keeps its few colors. */
export const FOLD_COLORS = 6;
/** The backend's AMA title hints (routers/accounting_ask.py TITLE_HINTS) - the fallback while the AMA settings load. */
export const AMA_TITLE_HINTS = ['ask my accountant', 'ask accountant', 'suspense'];

/** Whether a row is on an Ask My Accountant account: the AMA settings' codes, else its title. */
export function isAmaRow(row, codes) {
  if (codes && codes.size) return codes.has(String(row.gl));
  const t = String(row.name || '').toLowerCase();
  return AMA_TITLE_HINTS.some((h) => t.includes(h));
}

/**
 * rows: [{ amt, prev, ... }] largest first. Returns { shown, pinned, other }:
 * `shown` the accounts that stand on their own (largest first), `pinned` the
 * Ask My Accountant rows (always on their own), `other` { rows, amt, prev } or
 * null. Other takes the smallest accounts first, each under FOLD_MIN_SHARE now
 * and before, while it stays within FOLD_MAX_OTHER of the total - never an
 * Other of one account (it just shows).
 */
export function foldSmall(rows, { isPinned = () => false, minShare = FOLD_MIN_SHARE, maxOther = FOLD_MAX_OTHER } = {}) {
  const tot = rows.reduce((t, r) => t + r.amt, 0);
  const ptot = rows.reduce((t, r) => t + (r.prev || 0), 0);
  const small = (r) => (tot <= 0 || r.amt / tot < minShare) && (ptot <= 0 || (r.prev || 0) / ptot < minShare);
  const pinned = rows.filter(isPinned);
  const rest = rows.filter((r) => !isPinned(r));
  const folded = new Set();
  let sum = 0;
  for (const r of [...rest].sort((a, b) => a.amt - b.amt)) {
    if (!small(r)) continue;   // tiny now but big last period: it stays, the change is the story
    if (sum + r.amt > maxOther * tot) break;
    folded.add(r);
    sum += r.amt;
  }
  if (folded.size < 2) return { shown: rest, pinned, other: null };
  const out = rest.filter((r) => folded.has(r));
  return { shown: rest.filter((r) => !folded.has(r)), pinned, other: { rows: out, amt: sum, prev: out.reduce((t, r) => t + (r.prev || 0), 0) } };
}
