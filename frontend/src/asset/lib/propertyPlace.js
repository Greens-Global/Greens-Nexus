// The whole place on a property's page (One Place, Neil, 12/05/2026, merge 2).
// GET /property-assets/{id}/place answers { connected, operations, onSite,
// tasks, marketing }; the server reads each section by its own module's access
// rule and sends null for one the person may not see - a null section is not
// drawn at all, so the page never says "you may not see this". This file is
// the hook and the words; components/asset/PlaceLines.jsx draws them.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.js';
import { formatDate, formatHHMM, formatMonthName } from '../../lib/datetime.js';

/** `stamp` changes when the property's own connections change, so a save re-reads. */
export function usePropertyPlace(propertyId, stamp = '') {
  const [state, setState] = useState({ id: '', data: null, error: null });
  const load = useCallback(() => {
    if (!propertyId) return undefined;
    let alive = true;
    Promise.resolve().then(() => api.getPropertyPlace(propertyId))
      .then((data) => { if (alive) setState({ id: propertyId, data: data || null, error: null }); })
      .catch((error) => { if (alive) setState({ id: propertyId, data: null, error }); });
    return () => { alive = false; };
  }, [propertyId]);
  useEffect(() => load(), [load, stamp]);
  // Another property's answer is never shown while this one's is on its way.
  return state.id === propertyId ? state.data : null;
}

const count = (n) => Number(n || 0).toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${count(n)} ${Number(n) === 1 ? one : many}`;
const usd = (n) => Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** Operations, as lines: { rented, rest, pastDue, asOf } - '' for a line with nothing to say. */
export function operationsWords(o) {
  if (!o || !o.unitsTotal) return { rented: '', rest: '', pastDue: '', asOf: '' };
  const pct = typeof o.occupancyPct === 'number' ? ` (${o.occupancyPct}%)` : '';
  const rest = [o.unitsVacant ? `${count(o.unitsVacant)} vacant` : '', o.unitsUnavailable ? `${count(o.unitsUnavailable)} unavailable` : ''].filter(Boolean).join(', ');
  return {
    rented: `${count(o.unitsRented)} of ${plural(o.unitsTotal, 'unit')} rented${pct}`,
    rest,
    pastDue: o.pastDueTenants ? `${plural(o.pastDueTenants, 'tenant')} past due` : '',
    asOf: o.asOf ? `From Cubby, as of ${formatDate(o.asOf)}` : '',
  };
}

/** "2 here now - 3 on today's schedule"; '' when nobody is here or scheduled. */
export function onSiteSummary(o) {
  if (!o) return '';
  const bits = [];
  if (o.here) bits.push(`${count(o.here)} here now`);
  if (o.scheduled) bits.push(`${count(o.scheduled)} on today's schedule`);
  return bits.join(' - ');
}

/** One person's line: "Here now", "On break", "Scheduled 12:00 PM - 8:00 PM". */
export function onSiteState(p) {
  const hours = p.start ? `${formatHHMM(p.start)}${p.end ? ` - ${formatHHMM(p.end)}` : ''}` : '';
  if (p.state === 'in') return hours ? `Here now, scheduled ${hours}` : 'Here now';
  if (p.state === 'break') return hours ? `On break, scheduled ${hours}` : 'On break';
  return hours ? `Scheduled ${hours}` : 'Scheduled';
}

/** "Temecula Office" / "Temecula Office and Gate House". */
export const siteWords = (names = []) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** A task's own line: "TASK-12 - 3 days overdue" (overdue true) / "Due 12/08/2026" / "No due date". */
export function taskDue(t, today = new Date()) {
  if (!t.dueOn) return { text: 'No due date', overdue: false };
  if (!t.overdue) return { text: `Due ${formatDate(t.dueOn)}`, overdue: false };
  const [y, m, d] = String(t.dueOn).split('-').map(Number);
  const days = Math.max(1, Math.round((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(y, m - 1, d)) / 86400000));
  return { text: `${plural(days, 'day')} overdue`, overdue: true };
}

/** "4.8 stars from 212 reviews" / "No reviews yet". */
export const listingWords = (l) => (l.reviews ? `${Number(l.rating || 0).toFixed(1)} stars from ${plural(l.reviews, 'review')}` : 'No reviews yet');

/** "$150.75 of $1,200.00 spent in December - 1 campaign". */
export function adsWords(ads) {
  if (!ads) return '';
  const month = formatMonthName(`${ads.month}-01`) || 'this month';
  const spent = ads.budget ? `${usd(ads.spend)} of ${usd(ads.budget)} spent in ${month}` : `${usd(ads.spend)} spent in ${month}, no budget set`;
  return `${spent} - ${plural(ads.campaigns, 'campaign')}`;
}

/** Is the month's spend over its budget? (a state said in red, in the line itself) */
export const adsOver = (ads) => !!(ads && ads.budget && ads.spend > ads.budget);

/** Does the Connected To line have anything to say? Company rides the title's own line. */
export function hasConnections(c) {
  return !!(c && (c.facility || c.entity || (c.workSites || []).length || (c.deals || []).length));
}
