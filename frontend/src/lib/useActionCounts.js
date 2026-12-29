// What is waiting on me (Pranshu, Oct 18 2026): the red dot on a sidebar
// module and the count on the tab inside it. ONE fetch for the whole app
// (GET /me/action-counts, routers/action_counts.py) shared by every screen
// that shows a badge: loaded when the first one mounts, every minute while
// the tab is visible, and shortly after any write the app makes (api.js
// fires DATA_WRITTEN) - so approving a request clears its badge right away.
//
//   const counts = useActionCounts();      // {view: {tab: n}}
//   moduleCount(counts, 'myhr')           // the sidebar dot
//   tabCount(counts, 'myhr', 'timesheet') // the tab's number
import { useSyncExternalStore } from 'react';
import { api } from '../api';
import { pollWhileVisible } from './pollWhileVisible';

export const DATA_WRITTEN = 'nexus:data-written';
const EVERY = 60000;

let counts = {};
let answered = false;   // the server has answered once - an empty answer is then a real zero
const subs = new Set();
let stop = null;
let timer = null;
let inflight = false;
let again = false;
let againFresh = false;

// fresh: after the app's own write - the server otherwise answers from a 30 s cache.
function load(fresh = false) {
  if (inflight) { again = true; againFresh = againFresh || fresh; return; }
  inflight = true;
  Promise.resolve().then(() => api.actionCounts(fresh))   // a throw, too, lands in catch
    .then((r) => { counts = r?.counts || {}; answered = true; subs.forEach((f) => f()); })
    .catch(() => { /* a badge is never worth an error - keep the last counts */ })
    .finally(() => { inflight = false; if (again) { const f = againFresh; again = false; againFresh = false; load(f); } });
}

// Writes come in bursts (save, then a reload of the list) - wait for the dust.
function soon() {
  clearTimeout(timer);
  timer = setTimeout(() => load(true), 800);
}

function subscribe(fn) {
  subs.add(fn);
  if (subs.size === 1) {
    load();
    const unpoll = pollWhileVisible(() => load(), EVERY);
    window.addEventListener(DATA_WRITTEN, soon);
    stop = () => { unpoll(); window.removeEventListener(DATA_WRITTEN, soon); clearTimeout(timer); };
  }
  return () => {
    subs.delete(fn);
    if (!subs.size) { stop?.(); stop = null; }
  };
}

export function useActionCounts() {
  return useSyncExternalStore(subscribe, () => counts);
}

// Read beside useActionCounts(): it turns true with the answer that repaints.
export const actionCountsKnown = () => answered;

export const moduleCount = (c, view) => Object.values(c?.[view] || {}).reduce((a, n) => a + n, 0);
// A count as a badge shows it: never wider than "99+".
export const countText = (n) => (n > 99 ? '99+' : String(n));
// Where a module's count comes from, in the words of its tabs - for the
// sidebar's tooltip ("2 in Time, 1 in People"). Keys are the server's
// (routers/action_counts.py); a tab not listed here just adds to the total.
const TAB_NAMES = {
  myhr: { timesheet: 'Time Sheet', overview: 'Overview', timeoff: 'Time Off' },
  shifts: { headcount: 'Headcount' },
  hr: { 'hr-time': 'Time', 'hr-people': 'People' },
  accounting: { partners: 'Partners' },
  support: { kb: 'Knowledge Base', open: 'My Tickets' },
  dashboard: { approvals: 'Approvals' },   // announcements to acknowledge are in Approvals (12/05/2026)
  workflows: { overview: 'Needs Attention' },   // Oct 28 2026: paused by the system + approvals waiting on me
};
export function countDetail(c, view) {
  return Object.entries(c?.[view] || {})
    .filter(([tab, n]) => n > 0 && TAB_NAMES[view]?.[tab])
    .map(([tab, n]) => `${n} in ${TAB_NAMES[view][tab]}`)
    .join(', ');
}
export const tabCount = (c, view, tab) => c?.[view]?.[tab] || 0;
// A module's ModuleTabs list with each tab's count as its `badge`.
export const withBadges = (tabs, c, view) => tabs.map((t) => {
  // A dropdown tab (ModuleTabs `items`) counts on each item and adds them up
  // on the tab itself, so a count never hides inside a closed menu.
  if (t.items) {
    const items = withBadges(t.items, c, view);
    const sum = items.reduce((s, i) => s + (Number(i.badge) || 0), 0);
    return sum ? { ...t, items, badge: sum } : { ...t, items };
  }
  const n = tabCount(c, view, t.key);
  return n ? { ...t, badge: n } : t;
});
