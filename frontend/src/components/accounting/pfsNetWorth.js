import { formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';

// Accounting > PFS > Net Worth (Neil, 11/28/2026): where each statement file
// stands, across the files and over time. The figures are the server's
// (backend/pfs_net_worth.py, from statements already kept); this file only
// says them. A locked file never has a figure to say.

export const usd = (v) => { const n = Math.round((Number(v) || 0) * 100) / 100; return n < 0 ? `-$${formatAmount(-n)}` : `$${formatAmount(n)}`; };
const day = (iso) => (iso ? formatDate(iso, iso) : '');
export const KIND = { individual: 'Individual', joint: 'Joint', trust: 'Trust' };

/** "Net worth $3,600,000.00 as of 09/30/2026 - assets $5,700,000.00, owed $2,100,000.00." */
export function standsWords(latest) {
  if (!latest) return '';
  return `Net worth ${usd(latest.netWorth)} as of ${day(latest.asOf)} - assets ${usd(latest.assets)}, owed ${usd(latest.liabilities)}.`;
}

/** { text: "Up $600,000.00 since 06/30/2026.", tone: 'up' | 'down' | 'flat' } or null. */
export function changeWords(change) {
  if (!change) return null;
  const v = Math.round((Number(change.netWorth) || 0) * 100) / 100;
  if (!v) return { text: `No change since ${day(change.since)}.`, tone: 'flat' };
  return { text: `${v > 0 ? 'Up' : 'Down'} ${usd(Math.abs(v))} since ${day(change.since)}.`, tone: v > 0 ? 'up' : 'down' };
}

/** What the hand-kept values mean for the figure - '' when none are kept by hand. */
export function byHandWords(byHand, staleDays = 365) {
  if (!byHand?.lines) return '';
  const kept = byHand.lines === 1 ? '1 value is kept by hand' : `${byHand.lines} values are kept by hand`;
  if (!byHand.stale) return `${kept}, all valued within a year of the statement.`;
  const years = staleDays >= 365 ? 'more than a year' : `more than ${staleDays} days`;
  return `${kept} - ${byHand.stale === 1 ? '1 was' : `${byHand.stale} were`} last valued ${years} before the statement, or carry no date.`;
}

/** The family total in one sentence, or why there is none. */
export function familyWords(family) {
  if (!family?.files) return '';
  if (!family.ready) return family.why || '';
  const files = family.files === 1 ? '1 file' : `${family.files} files`;
  const when = family.oldestAsOf === family.newestAsOf ? `as of ${day(family.newestAsOf)}` : `as of ${day(family.oldestAsOf)} to ${day(family.newestAsOf)}`;
  return `Family net worth ${usd(family.netWorth)} - assets ${usd(family.assets)} less ${usd(family.liabilities)} owed, across ${files} ${when}.`;
}
