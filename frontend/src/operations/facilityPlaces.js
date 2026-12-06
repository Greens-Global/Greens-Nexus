// A facility's way out of Operations (One Place, Neil, 12/05/2026, merge 3).
// GET /facility-ops/places answers, per facility, its property, open tickets
// and jobs, tasks and who is on site - each read by its own module's rule on
// the server and null where this person could not open it there
// (backend/place_view.py for_facility). This file is the hook, the words and
// the Needs Attention rows; FacilityPlaceLine.jsx draws the line.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { openTaskProject } from '../tasks/openTask';

/** { [facilityId]: place } for the facilities asked for; {} until it answers or when it fails. */
export function useFacilityPlaces(ids) {
  const key = useMemo(() => [...new Set((ids || []).filter(Boolean))].sort().join(','), [ids]);
  const [state, setState] = useState({ key: '', byId: {} });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!key) return undefined;
    let alive = true;
    Promise.resolve().then(() => api.getFacilityPlaces(key.split(',')))   // a throw is a failed read, never a crash
      .then((r) => { if (alive) setState({ key, byId: Object.fromEntries(((r && r.places) || []).map((p) => [p.facilityId, p])) }); })
      .catch(() => { if (alive) setState({ key, byId: {} }); });   // the line is extra: a failed read draws nothing
    return () => { alive = false; };
  }, [key, tick]);
  // A ticket raised from here (Report a Problem) shows in the count at once.
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener('nexus:tickets-changed', again);
    return () => window.removeEventListener('nexus:tickets-changed', again);
  }, []);
  return state.key === key ? state.byId : {};
}

const go = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view, sub } : { view } }));
export const openProperty = (id) => go('property-asset', `a:${encodeURIComponent(id)}:property`);
// The property's Maintenance, on Open Tickets - the address a ticket's own property link uses (tickets/ticketPropertyLink.js).
export const openPropertyTickets = (id) => go('property-asset', `tickets:${id}`);
export const openJob = (id) => go('ops', `project:${id}`);
export const openTasks = (place) => openTaskProject(place?.tasks?.projectId);

const n = (count, one, many = `${one}s`) => `${Number(count).toLocaleString('en-US')} ${Number(count) === 1 ? one : many}`;

/** "3 open tickets" + what stands out about them: { text, flag } ('' when none are open). */
export function ticketWords(t) {
  if (!t || !t.open) return { text: '', flag: '' };
  const flags = [t.urgent ? `${t.urgent} urgent` : '', t.unassigned ? `${t.unassigned} not assigned` : ''].filter(Boolean);
  return { text: n(t.open, 'open ticket'), flag: flags.join(', ') };
}

/** "5 open tasks" + "1 overdue". */
export function taskWords(t) {
  if (!t || !t.open) return { text: '', flag: '' };
  return { text: n(t.open, 'open task'), flag: t.overdue ? `${t.overdue} overdue` : '' };
}

/** "2 on site now" / "3 scheduled today" / ''. */
export function onSiteWords(o) {
  if (!o) return '';
  if (o.here) return `${o.here} on site now`;
  if (o.scheduled) return `${o.scheduled} scheduled today`;
  return 'Nobody on site today';
}

/** Does the facility have anywhere to go from here? */
export function hasPlace(p) {
  return !!(p && (p.property || p.tickets || (p.jobs && p.jobs.open) || p.tasks || p.onSite));
}

/**
 * Rows for the dashboard's Needs Attention from the facilities' work in Nexus:
 * an urgent ticket, tickets nobody is assigned to, overdue tasks (only where
 * Cubby's own count has not already said so). Same shape as model.attentionItems
 * rows, with `open` in place of a tab to jump to.
 */
export function placeAttention(facilities, places) {
  const out = [];
  for (const f of facilities || []) {
    const p = places && places[f.id];
    if (!p) continue;
    const t = p.tickets;
    if (t && p.property) {
      const open = () => openPropertyTickets(p.property.id);
      if (t.urgent) out.push({ rank: 2, size: t.urgent, facility: f.shortName, open, text: `${n(t.urgent, 'urgent ticket')} open` });
      if (t.unassigned) out.push({ rank: 4, size: t.unassigned, facility: f.shortName, open, text: `${t.unassigned} ${t.unassigned === 1 ? 'ticket is' : 'tickets are'} not assigned` });
    }
    if (p.tasks && p.tasks.overdue && !(f.tasks && f.tasks.overdue)) {
      out.push({ rank: 5, size: p.tasks.overdue, facility: f.shortName, open: () => openTasks(p), text: `${n(p.tasks.overdue, 'overdue task')} in Nexus` });
    }
  }
  return out;
}

/** model.attentionItems rows and the place rows as one list, in its order. */
export const mergeAttention = (rows, extra) => [...(rows || []), ...(extra || [])].sort((a, b) => a.rank - b.rank || b.size - a.size);
