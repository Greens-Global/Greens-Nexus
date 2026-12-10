// "92 accounts behind on reconciliation" on the Overview opens Close >
// Reconciliations showing those 92 accounts (Neil, 12/10/2026: it opened the
// Close checklist and every account). The Overview parks the request here; the
// Close tab opens on Reconciliations while one is parked, and the
// reconciliations list takes it (once) when it mounts.

/** Behind = what the Overview's attention line counts: Behind or Difference. */
export const isReconBehind = (r) => r?.status === 'Behind' || r?.status === 'Difference';

let pending = null;

/** Park a request: 'behind' shows the accounts behind, 'all' every account. */
export function requestReconFocus(show) {
  pending = show === 'behind' || show === 'all' ? show : null;
}

/** What is parked, without taking it (safe in a render or a state initializer). */
export const peekReconFocus = () => pending;

/** Take what is parked; it is cleared so a later visit opens as usual. */
export function takeReconFocus() {
  const p = pending;
  pending = null;
  return p;
}

/**
 * The line beside "N/M completed": what is left and how it splits, so the
 * count there and the Overview's "behind" count read as one story -
 * "100 remaining - 92 behind, 8 in progress" (in progress = reconciled through
 * the month before; the attention line does not count those).
 */
export function remainingParts(rows) {
  const list = rows || [];
  const remaining = list.filter((r) => r.status !== 'Reconciled').length;
  const behind = list.filter(isReconBehind).length;
  const inProgress = remaining - behind;
  return { remaining, behind, inProgress };
}
