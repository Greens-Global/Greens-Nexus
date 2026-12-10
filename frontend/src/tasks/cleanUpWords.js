// Clean Up's words (Tasks Round 4, 12/10/2026).

export const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** What Clean Up did, as one sentence ("3 done, 2 moved and 1 skipped."). */
export function cleanUpSummary(tally) {
  const parts = [
    tally.done && `${tally.done} done`,
    tally.moved && `${tally.moved} moved to a new date`,
    tally.handed && `${tally.handed} handed off`,
    tally.deleted && `${tally.deleted} deleted`,
    tally.skipped && `${tally.skipped} skipped`,
  ].filter(Boolean);
  if (!parts.length) return 'Nothing was changed.';
  const last = parts.pop();
  const text = parts.length ? `${parts.join(', ')} and ${last}` : last;
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
}
