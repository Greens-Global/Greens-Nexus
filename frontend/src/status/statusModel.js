// Nexus Status (Neil, 12/10/2026, plan https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L):
// the pure rules the Status tab, the notice line, the Help panel and the
// ticket form share. The server (routers/status.py) keeps the incidents and
// works out each module's 90 days; this file only reads them.
//
// The modules are the left menu's (Sidebar NAV, in its order) - never a
// second list of places. "*" is All of Nexus.
import { NAV } from '../components/Sidebar';
import { orderNav } from '../components/navOrder';
import { formatDate, formatDateTime, formatTime } from '../lib/datetime';

export const ALL = '*';

/** [{ key, label }] - every module on the left menu, in its order. */
export const COMPONENTS = orderNav(NAV)
  .filter((n) => !n.divider && n.view)
  .map((n) => ({ key: n.view, label: n.label }));

const LABELS = Object.fromEntries(COMPONENTS.map((c) => [c.key, c.label]));
export const labelOf = (key) => (key === ALL ? 'All of Nexus' : LABELS[key] || key);

// A view the app opens under another name reads as that module.
const VIEW_ALIAS = { timeclock: 'myhr', 'manager-dashboard': 'dashboard' };
export const componentOf = (view) => VIEW_ALIAS[view] || view;

// Worst first. A planned window is "maintenance" whatever impact it carries.
export const LEVELS = {
  down:        { word: 'Down',        color: 'var(--dk-red-ink, #dc2626)',   rank: 4 },
  slow:        { word: 'Slow',        color: 'var(--dk-amber-ink, #b45309)', rank: 3 },
  maintenance: { word: 'Maintenance', color: 'var(--nx-blue-ink, #2563eb)', rank: 2 },
  info:        { word: 'Notice',      color: 'var(--nx-blue-ink, #2563eb)', rank: 1 },
  ok:          { word: 'Working',     color: 'var(--dk-green-ink, #15803d)', rank: 0 },
};
export const IMPACT_CHOICES = [
  { key: 'info', label: 'Info', hint: 'Worth knowing; nothing is broken' },
  { key: 'slow', label: 'Slow', hint: 'Works, but slowly or only partly' },
  { key: 'down', label: 'Down', hint: 'Not working. Sends the Teams message and email' },
];
export const STAGES = [
  { key: 'investigating', label: 'Investigating' },
  { key: 'identified',    label: 'Identified' },
  { key: 'monitoring',    label: 'Monitoring' },
  { key: 'resolved',      label: 'Resolved' },
];
export const stageWord = (s) => STAGES.find((x) => x.key === s)?.label || 'Investigating';

/** The level an incident or window shows as. */
export const levelOf = (i) => (i?.kind === 'planned' ? 'maintenance' : (LEVELS[i?.impact] ? i.impact : 'info'));

/** Does this post name the module (or all of Nexus)? */
export function touches(i, key) {
  const mods = i?.modules || [];
  return mods.includes(ALL) || mods.includes(componentOf(key));
}

/** What is going on right now: open incidents and windows under way. */
export function liveNow(snap) {
  return [...(snap?.open || []), ...(snap?.planned || []).filter((p) => p.phase === 'in_progress')];
}

/** A module's state now: the worst live post that names it. */
export function stateOf(key, snap) {
  let worst = 'ok';
  for (const i of liveNow(snap)) {
    if (!touches(i, key)) continue;
    const lv = levelOf(i);
    if (LEVELS[lv].rank > LEVELS[worst].rank) worst = lv;
  }
  return worst;
}

/** The posts the notice line shows on a screen: what is live there now, and
 *  a window that starts within the next 24 hours. */
export function forView(view, snap, now = Date.now()) {
  const key = componentOf(view);
  const soon = (snap?.planned || []).filter((p) => p.phase === 'upcoming' && Date.parse(p.startsAt) - now < 24 * 3600_000);
  return [...liveNow(snap), ...soon].filter((i) => touches(i, key));
}

/** The latest update's words, for one line. */
export const lastUpdate = (i) => {
  const u = (i?.updates || []).at(-1);
  return u ? { body: String(u.body || ''), at: u.at, stage: u.stage } : null;
};
export const oneLine = (s, max = 160) => {
  const first = String(s || '').trim().split('\n')[0].trim();
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}...` : first;
};

// ── the 90 days ──────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const isoAdd = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** [{ day: 'YYYY-MM-DD', level: 'ok'|'info'|... }] oldest first, ending on the
 *  company's today, with All of Nexus folded into every module. */
export function daysFor(key, snap) {
  const n = snap?.historyDays || 90;
  const today = snap?.today || new Date().toISOString().slice(0, 10);
  const own = snap?.history?.[key]?.days || {};
  const all = snap?.history?.[ALL]?.days || {};
  const out = [];
  for (let k = n - 1; k >= 0; k -= 1) {
    const day = isoAdd(today, -k);
    const a = own[day] || 'ok';
    const b = all[day] || 'ok';
    out.push({ day, level: LEVELS[a].rank >= LEVELS[b].rank ? a : b });
  }
  return out;
}

/** "99.98%" up over the window - Down time only; Slow and planned work count as up. */
export function uptime(key, snap) {
  const n = snap?.historyDays || 90;
  const mins = (snap?.history?.[key]?.downMinutes || 0) + (snap?.history?.[ALL]?.downMinutes || 0);
  const pct = Math.max(0, 100 - (mins / (n * 1440)) * 100);
  return `${pct >= 99.995 ? '100' : pct.toFixed(2)}%`;
}

/** "Down 2 days, slow 1 day" over the window, or "" when every day was clear. */
export function daysWords(days) {
  const c = { down: 0, slow: 0, maintenance: 0 };
  for (const d of days) if (c[d.level] != null) c[d.level] += 1;
  const part = (n, w) => (n ? `${w} ${n} ${n === 1 ? 'day' : 'days'}` : '');
  return [part(c.down, 'down'), part(c.slow, 'slow'), part(c.maintenance, 'planned work on')].filter(Boolean).join(', ');
}

/** The page's opening sentence. */
export function headline(snap) {
  const live = liveNow(snap);
  if (!live.length) return { level: 'ok', text: 'Everything in Nexus is working.' };
  const worst = live.reduce((w, i) => (LEVELS[levelOf(i)].rank > LEVELS[w].rank ? levelOf(i) : w), 'info');
  const n = live.length;
  return { level: worst, text: n === 1 ? `1 thing is being worked on: ${live[0].title}.` : `${n} things are being worked on.` };
}

// ── words ────────────────────────────────────────────────────────────────

/** "12/14/2026 10:00 PM - 11:30 PM" style words for a window, in the reader's own clock. */
export function windowWords(p) {
  if (!p?.startsAt) return '';
  const sd = formatDate(p.startsAt);
  const ed = p.endsAt ? formatDate(p.endsAt) : '';
  if (!p.endsAt) return `from ${formatDateTime(p.startsAt)}`;
  return sd === ed ? `${sd} ${formatTime(p.startsAt)} - ${formatTime(p.endsAt)}` : `${formatDateTime(p.startsAt)} - ${formatDateTime(p.endsAt)}`;
}

/** What a post's own line says after its title. */
export function postWords(i) {
  if (i.kind === 'planned') {
    const w = windowWords(i);
    return i.phase === 'upcoming' ? `Planned ${w}.` : `Under way, until ${i.endsAt ? formatDateTime(i.endsAt) : 'it is done'}.`;
  }
  const u = lastUpdate(i);
  const next = i.nextUpdateAt ? ` Next update by ${formatTime(i.nextUpdateAt)}.` : '';
  return `${u?.body ? `${oneLine(u.body)} ` : ''}${u?.at ? `Updated ${formatTime(u.at)}.` : ''}${next}`.trim();
}
