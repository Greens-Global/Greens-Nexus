// Operations: each page's own filters, for the one bar (OpsFilterBar.jsx).
// A filter narrows the page's DATA, so the sentence at the top, the charts and
// the lists under them always count the same rows. A new page adds an entry
// to PAGE_FILTERS and, when it draws from the summary, a case to `narrow`.
import { AGING, OFF_MARKET_REASON } from './model';

const names = (rows, pick) => [...new Set(rows.map(pick).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'en-US', { numeric: true })).map((n) => [n, n]);

// Each filter: its name and its choices ([key, words]), any number ticked; none = all.
export const PAGE_FILTERS = {
  collections: [
    { key: 'age', label: 'Days Past Due', options: () => AGING.map((x) => [x.key, x.label]) },
    { key: 'autopay', label: 'Autopay', options: () => [['on', 'On Autopay'], ['off', 'Not on Autopay']] },
    { key: 'lock', label: 'Overlock', options: () => [['on', 'Overlocked'], ['off', 'Not Overlocked']] },
    { key: 'who', label: 'Tenant', options: () => [['current', 'Current Tenants'], ['former', 'Moved Out']] },
  ],
  units: [
    { key: 'type', label: 'Unit Type', options: (d) => names(d.unitTypes, (t) => t.name) },
    { key: 'reason', label: 'Off-Market Reason', options: () => Object.entries(OFF_MARKET_REASON) },
  ],
  worklist: [
    { key: 'list', label: 'List', options: () => ['Overlocks to Place', 'Locks to Remove', 'Open Tasks', 'Open Leads', 'Scheduled Move-Outs', 'Upcoming Move-Ins'].map((n) => [n, n]) },
    { key: 'due', label: 'Task Due', options: () => [['overdue', 'Overdue Tasks'], ['open', 'Not Overdue']] },
  ],
  tenants: [
    { key: 'which', label: 'Tenant', options: () => [['current', 'Current Tenants'], ['former', 'Former Tenants']] },
  ],
};
// What a page opens on, before anything is picked.
export const PAGE_DEFAULTS = { tenants: { which: ['current'] } };

export const activeCount = (picked) => Object.values(picked || {}).filter((v) => v?.length).length;
const has = (list, v) => !list?.length || list.includes(v);
const onOff = (v) => (v ? 'on' : 'off');
// Owes something that old: what a bar of Past Due by Age counts, so a click on one lists exactly its tenants.
const owes = (r, ages) => !ages?.length || ages.some((k) => (r.buckets?.[k] || 0) > 0);

const sum = (rows, pick) => rows.reduce((a, r) => a + (pick(r) || 0), 0);

/** The combined figures with a page's filters applied, totals counted again. */
export function narrow(page, data, picked) {
  if (!activeCount(picked)) return data;
  if (page === 'collections') {
    // Autopay and the lock belong to whoever rents the unit now, so a former tenant has neither.
    const anyAge = data.pastDue.rows.filter((r) => (!picked.autopay?.length || (!r.movedOut && has(picked.autopay, onOff(r.autoPay))))
      && (!picked.lock?.length || (!r.movedOut && has(picked.lock, onOff(r.overlocked))))
      && has(picked.who, r.movedOut ? 'former' : 'current'));
    const rows = anyAge.filter((r) => owes(r, picked.age));
    const byAge = (list) => Object.fromEntries(AGING.map((a) => [a.key, sum(list, (r) => r.buckets?.[a.key])]));
    // The chart keeps every age (`chart`), so the next bar can be picked from it.
    return { ...data, pastDue: { ...data.pastDue, rows, total: sum(rows, (r) => r.amount), tenants: rows.length,
      buckets: byAge(rows), chart: byAge(anyAge) } };
  }
  if (page === 'units') {
    const ofType = (rows, pick) => (picked.type?.length ? rows.filter((r) => picked.type.includes(pick(r))) : rows);
    const unitTypes = ofType(data.unitTypes, (t) => t.name);
    const belowStreet = ofType(data.belowStreet, (r) => r.type);
    const offMarket = ofType(data.offMarket, (r) => r.type).filter((r) => has(picked.reason, r.reason));
    if (!picked.type?.length) return { ...data, offMarket };
    const storage = unitTypes.filter((t) => t.kind !== 'mailbox');
    const units = Object.fromEntries(['total', 'rented', 'vacant', 'unavailable', 'movingIn'].map((k) => [k, sum(storage, (t) => t[k])]));
    return { ...data, unitTypes, belowStreet, offMarket, units, area: { total: 0, rented: 0 },
      rent: { ...data.rent, vacantPotential: sum(storage, (t) => t.vacantPotential), belowStreetCount: belowStreet.length, belowStreetGap: sum(belowStreet, (r) => r.street - r.rent) } };
  }
  if (page === 'worklist' && picked.due?.length) {
    const rows = data.tasks.rows.filter((t) => has(picked.due, t.overdue ? 'overdue' : 'open'));
    return { ...data, tasks: { open: rows.length, overdue: rows.filter((t) => t.overdue).length, rows } };
  }
  return data;
}
