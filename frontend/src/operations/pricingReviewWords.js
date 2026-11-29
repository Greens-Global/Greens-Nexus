// Operations > Pricing Review (Neil, 11/29/2026): the words the screen builds
// from the route's figures - a unit type's kind, where we rank, the summary
// sentence. Kept apart from PricingReview.jsx so that file exports only its
// component. Words only: no figure is worked out here.
import { formatDate } from '../lib/datetime';

const ordinal = (n) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
};

// "Climate controlled, not drive-up" from Cubby's own feature tags.
export function kindText(row) {
  if (row.parking) return 'Parking';
  const parts = [];
  if (row.climate === true) parts.push('Climate controlled');
  if (row.climate === false) parts.push('Not climate controlled');
  if (row.drive_up === true) parts.push(parts.length ? 'drive-up' : 'Drive-up');
  if (row.drive_up === false) parts.push(parts.length ? 'not drive-up' : 'Not drive-up');
  return parts.join(', ') || 'Storage';
}

export function rankText(position) {
  const { rank, of } = position || {};
  if (!rank || !of) return '';
  if (rank === 1) return `Cheapest of ${of}`;
  if (rank === of) return `Most expensive of ${of}`;
  return `${ordinal(rank)} cheapest of ${of}`;
}

export function summaryText(summary, listings) {
  const s = summary || {};
  const types = `${s.unitTypes || 0} unit ${s.unitTypes === 1 ? 'type' : 'types'}, ${s.units || 0} units, ${s.rented || 0} rented.`;
  const market = listings?.saved
    ? ` ${s.aboveMarket || 0} sit above the market and ${s.belowMarket || 0} below it, on competitor prices as of ${formatDate(listings.newestDay)}.`
    : ' No competitor listings are saved yet, so the market columns are empty.';
  const plan = ` The rate plan would raise ${s.planRaises || 0} and lower ${s.planLowers || 0}; ${s.leftToAPerson || 0} with 5 or fewer units are left to a person.`;
  return types + market + plan;
}
