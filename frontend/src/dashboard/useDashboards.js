import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api';
import { WIDGETS, clampToLimits } from './widgets.jsx';
import { toSignNow } from './signatures';

// Sensible starting layouts so a brand-new user never sees an empty screen.
// The dashboard default mirrors the designed Home (DeskHome) top to bottom -
// greeting + the one stat tile at the top, the attention feed wide left with
// the pulse/actions column on the right, agenda below - so entering
// Customize reads as "Home, now editable", not a different product.
const DEFAULT_PERSONAL = [
  // Row 1 mirrors Home's stat band - the page greeting renders above the
  // grid (DeskGreeting in CustomDashboard), so no clock/greeting card here.
  // hero: the one solid-gradient focal tile, the band shape Home has (w8,
  // over the attention feed). The three white KPI tiles that used to sit
  // beside it (checkouts, equipment, unread) left the default board (Neil,
  // 11/08/2026); the kpi widget stays in the gallery and boards that
  // already carry them keep them.
  { i: 'd3', type: 'kpi',           x: 0, y: 0, w: 8, h: 2, config: { metric: 'my_open_tasks', hero: true } },
  // w8: takes the space At a Glance had (retired - Neil, Oct 13 2026).
  { i: 'd7', type: 'notifications', x: 0, y: 2, w: 8, h: 5 },
  // Quick Actions is not on the default board any more (Neil, 11/05/2026:
  // it repeats the green + button). Boards that already carry one keep it,
  // and it stays in the gallery.
  // Calendar + My Agenda, merged (Outlook/Teams). Shows a quiet explainer for
  // non-M365 accounts. w8 so the month grid and the agenda list sit side by
  // side by default instead of wrapping to stacked.
  { i: 'd10', type: 'calendar',     x: 0, y: 7, w: 8, h: 5 },
  // h5: six link rows + header need ~260px - at h4 the last row clipped.
  // y2: top of the right column, beside Notifications.
  { i: 'd8', type: 'links',         x: 8, y: 2, w: 4, h: 5 },
  // My Work (Neil, 12/15/2026: "Go build"): the one list of what is mine,
  // beside the Calendar under Quick Links. It was on no default board, and
  // production had it on 2 of 11 saved ones - almost nobody saw it.
  { i: 'd11', type: 'my-work',      x: 8, y: 7, w: 4, h: 5 },
];

// Role-tiered starting extras (Sep 4, Pranshu: "give a few default widgets" so
// Supervisor/Manager don't land on an identical, purely-personal board and
// have to go hunting in Add Widget to discover Team widgets exist for them).
// Stacked below DEFAULT_PERSONAL, same minRole-gated widget types as the Add
// Widget gallery - these are just a starting point, not forced: anyone can
// remove/rearrange them like any other widget once they hit Customize.
// Manager's set is a superset of Supervisor's, matching canSeeWidget()'s tiering
// (role OR the 'manager-dashboard' grant, which unlocks the fuller set too).
// My Team leads them (Neil, 12/15/2026): who is in, out, on leave and late,
// and who slipped this week - in place of the lone Team Clocked-In tile, a
// stat box the 11/17 rule retired (it stays in the gallery).
const ROLE_EXTRAS = {
  supervisor: [
    { i: 'rs1', type: 'my-team',         x: 0, y: 12, w: 8, h: 5 },
    { i: 'rs2', type: 'who-has-what',    x: 0, y: 17, w: 8, h: 5 },
  ],
  manager: [
    { i: 'rm1', type: 'my-team',         x: 0, y: 12, w: 8, h: 5 },
    { i: 'rm2', type: 'who-has-what',    x: 0, y: 17, w: 8, h: 5 },
    { i: 'rm3', type: 'approvals',       x: 0, y: 22, w: 8, h: 5 },
  ],
};

export const defaultLayoutFor = (widgetTier) => [...DEFAULT_PERSONAL, ...(ROLE_EXTRAS[widgetTier] || [])];

// A retired tile's stand-in (Neil, 11/13/2026): Action Required ('my-day')
// is retired and My Work is the one list of what is mine, so a saved board
// that carried Action Required WITHOUT My Work shows My Work in the same
// place, the same size - nobody opens their board to a hole where "what
// needs me" used to be. A board that already has My Work keeps one: the
// retired tile just stays hidden (widgetHidden). Applied on load like
// clampToLimits; the board's next save keeps it.
const RETIRED_STAND_IN = { 'my-day': 'my-work' };
export function swapRetired(items) {
  const list = Array.isArray(items) ? items : [];
  const have = new Set(list.map((w) => w?.type));
  return list.map((w) => {
    const to = RETIRED_STAND_IN[w?.type];
    if (!to || have.has(to)) return w;
    have.add(to);                 // two retired tiles on one board become one stand-in
    return { ...w, type: to, config: undefined };
  });
}

const rid = () => `w${Math.random().toString(36).slice(2, 8)}`;

const COLS = 12;

const collides = (a, b) =>
  a.i !== b.i && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// Place items one by one at the topmost-leftmost free spot - unlike a plain
// "slide up/left", an item can jump across columns into a hole.
function placeAll(order) {
  const placed = [];
  for (const it of order) placed.push(firstFreeSpot(placed, it, 0));
  return placed;
}

// Auto-fit: true bin-packing. Tries several orderings - reading order (keeps
// the user's arrangement), biggest-area-first and tallest-first (pack better
// when sizes vary) - and picks the one with the shortest board; ties go to the
// result that moved widgets the least. Deterministic, never overlaps.
export function compactLayout(items) {
  if (!items.length) return items;
  const reading = [...items].sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const byArea  = [...items].sort((a, b) => (b.w * b.h - a.w * a.h) || (a.y - b.y) || (a.x - b.x));
  const byH     = [...items].sort((a, b) => (b.h - a.h) || (b.w - a.w) || (a.y - b.y) || (a.x - b.x));
  const score = (placed) => {
    const height = Math.max(...placed.map(p => p.y + p.h));
    const moved = placed.reduce((s, p) => {
      const o = items.find(i => i.i === p.i);
      return s + Math.abs(p.x - o.x) + Math.abs(p.y - o.y);
    }, 0);
    return height * 10000 + moved;   // height dominates; displacement tie-breaks
  };
  const best = [reading, byArea, byH].map(placeAll)
    .reduce((a, b) => (score(b) < score(a) ? b : a));
  return items.map(it => best.find(p => p.i === it.i) || it);
}

// The first free spot for `it` scanning from row `fromY` down, every column -
// what placeAll fills a board with, and where a duplicate lands: beside its
// original when there is room, else the next row with room.
export function firstFreeSpot(items, it, fromY = 0) {
  const w = Math.max(1, Math.min(it.w || 2, COLS));
  const h = Math.max(1, it.h || 2);
  for (let y = Math.max(0, fromY); y < fromY + 500; y++) {
    for (let x = 0; x <= COLS - w; x++) {
      const cand = { ...it, x, y, w, h };
      if (!items.some(p => collides(cand, p))) return cand;
    }
  }
  return { ...it, x: 0, y: items.reduce((m, p) => Math.max(m, p.y + p.h), 0), w, h };   // unreachable backstop
}

// Collisions (Oct 14). The board used to save whatever a drop or a resize
// left behind, so a tile dropped on another sat on top of it - and on a phone
// the two overlapping tiles then stacked in an arbitrary order. This settles
// the board the way a drag should feel: the tiles named in `first` (the one
// being dragged / resized / reconfigured) keep their spot, and everything
// else, in reading order, slides straight down only as far as it must to
// clear what is already settled. Tiles nothing touched never move, so a
// board without overlaps comes back unchanged (same objects).
export function resolveCollisions(items, first = []) {
  const firstSet = new Set(Array.isArray(first) ? first : [first]);
  const order = [
    ...readingOrder(items.filter(it => firstSet.has(it.i))),
    ...readingOrder(items.filter(it => !firstSet.has(it.i))),
  ];
  const settled = [];
  const moved = new Map();
  for (const it of order) {
    let y = Math.max(0, it.y);
    if (!firstSet.has(it.i)) {
      while (settled.some(p => collides({ ...it, y }, p))) y++;
    }
    const placed = y === it.y ? it : { ...it, y };
    if (placed !== it) moved.set(it.i, placed);
    settled.push(placed);
  }
  return moved.size ? items.map(it => moved.get(it.i) || it) : items;
}

// Reading order: the order a phone stacks widgets in (DashboardGrid's
// single column) - top to bottom, then left to right.
export const readingOrder = (items) => [...items].sort((a, b) => (a.y - b.y) || (a.x - b.x));

// Lay `order` out so its reading order is exactly `order`: each item goes at
// the first free spot at or after the previous item's (y, x). Unlike placeAll
// no item may jump back into an earlier hole - that would reorder the phone
// stack behind the user's back.
function flowInOrder(order) {
  const placed = [];
  let cy = 0, cx = 0;
  for (const it of order) {
    const w = Math.max(1, Math.min(it.w || 2, COLS));
    const h = Math.max(1, it.h || 2);
    let spot = null;
    for (let y = cy; y < cy + 500 && !spot; y++) {
      for (let x = y === cy ? cx : 0; x <= COLS - w && !spot; x++) {
        const cand = { ...it, x, y, w, h };
        if (!placed.some(p => collides(cand, p))) spot = cand;
      }
    }
    spot = spot || { ...it, x: 0, y: cy + 1, w, h };   // unreachable backstop
    placed.push(spot);
    cy = spot.y; cx = spot.x + 1;
  }
  return placed;
}

// Phone reordering (Sep 28): a phone shows the board as one column, so
// "move up/down" means swapping a widget with its neighbor in reading order.
// Same-size neighbors just trade places, leaving the desktop arrangement
// otherwise untouched; anything else re-flows the board in the new order so
// the desktop reading order always matches what the phone showed.
export function moveInOrder(items, id, dir) {
  const order = readingOrder(items);
  const idx = order.findIndex(it => it.i === id);
  const j = idx + dir;
  if (idx < 0 || j < 0 || j >= order.length) return items;
  const next = [...order];
  [next[idx], next[j]] = [next[j], next[idx]];
  const a = order[idx], b = order[j];
  const swapped = items.map(it => it.i === a.i ? { ...it, x: b.x, y: b.y }
    : it.i === b.i ? { ...it, x: a.x, y: a.y } : it);
  const clean = !swapped.some(p => swapped.some(q => collides(p, q)))
    && readingOrder(swapped).every((it, k) => it.i === next[k].i);
  if (clean) return swapped;
  const flowed = flowInOrder(next);
  return items.map(it => flowed.find(p => p.i === it.i) || it);
}

// Where the Dashboard opens: the person's own default view, else Home. Only
// someone who never saved a view of their own starts on their department's
// published one - and only THEIR department's: managers are sent every
// department's view, to manage. Home is null.
export function landingView(views = [], department = '') {
  const own = views.filter(v => v.scope === 'personal');
  if (own.length) return own.find(v => v.isDefault) || null;
  const dept = (department || '').trim();
  return (dept && views.find(v => v.scope === 'department' && (v.department || '').trim() === dept)) || null;
}

// One target now - see the DEFAULTS comment above. `widgetTier`: 'manager' |
// 'supervisor' | 'employee' - CustomDashboard.jsx computes it from role +
// the 'manager-dashboard' grant (same tiering canSeeWidget() uses). Drives
// both which role-tiered widgets seed a pristine board (defaultLayoutFor)
// and whether team-wide KPIs (clocked_in_now, time_off_pending) get pulled
// alongside the personal ones, so those widgets have data wherever they end
// up on the board.
const TARGET = 'dashboard';

export function useDashboards(widgetTier) {
  const [views, setViews] = useState([]);
  const [activeId, setActiveId] = useState(null);   // null = built-in default
  const [layout, setLayoutState] = useState(() => defaultLayoutFor(widgetTier));
  const [kpis, setKpis] = useState({});
  // A load that failed is said, never shown as empty data: `viewsError` (the
  // saved views did not load) and `kpisError` ({ kpis, signatures } - which
  // of the two count reads failed, null when both landed).
  const [viewsError, setViewsError] = useState(false);
  const [kpisError, setKpisError] = useState(null);
  const [department, setDepartment] = useState('');
  const [canPublish, setCanPublish] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const layoutRef = useRef(layout);
  useEffect(() => { layoutRef.current = layout; }, [layout]);
  // The layout as the server has it (what a widget's own save patches), and
  // the chain those saves run on - one at a time, so two Notes tiles saving
  // together can't overwrite each other, nor an old reply land last.
  const savedLayoutRef = useRef(null);
  const saveChain = useRef(Promise.resolve());

  const applyView = useCallback((view) => {
    // clampToLimits normalizes layouts saved before per-widget size caps existed
    // (e.g. a KPI tile stretched over half the page).
    const items = (view && Array.isArray(view.layout) && view.layout.length)
      ? view.layout : defaultLayoutFor(widgetTier);
    setActiveId(view?.id ?? null);
    savedLayoutRef.current = (view && Array.isArray(view.layout) && view.layout.length) ? view.layout : null;
    // Clamping can grow a tile into its neighbor, and boards saved before
    // collisions were settled may already overlap - settle on load.
    setLayoutState(resolveCollisions(swapRetired(items).map(clampToLimits)));
    setDirty(false);
  }, [widgetTier]);

  // The counts on their own, so Try Again on a tile re-reads them without
  // touching the layout. A count that did not load is left out (and named in
  // kpisError) - never a 0.
  const loadKpis = useCallback(async () => {
    const failed = { kpis: false, signatures: false };
    const [k, sigs] = await Promise.all([
      api.dashKpis(widgetTier !== 'employee' ? 'team' : 'self').catch(() => { failed.kpis = true; return { kpis: {} }; }),
      // Documents waiting on my signature - the KPI catalog's
      // signatures_needed metric (Sep 24); same count Home's tile shows.
      api.mySignatures().catch(() => { failed.signatures = true; return []; }),
    ]);
    setKpis({ ...(k.kpis || {}), ...(failed.signatures ? {} : { signatures_needed: toSignNow(sigs).length }) });
    setKpisError(failed.kpis || failed.signatures ? failed : null);
  }, [widgetTier]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let viewsFailed = false;
      const [v] = await Promise.all([
        api.dashViews(TARGET).catch(() => { viewsFailed = true; return { views: [] }; }),
        loadKpis(),
      ]);
      setViewsError(viewsFailed);
      setViews(v.views || []);
      setDepartment(v.department || '');
      setCanPublish(!!v.canPublish);
      applyView(landingView(v.views || [], v.department || ''));
    } finally {
      setLoading(false);
    }
  }, [applyView, loadKpis]);

  useEffect(() => { load(); }, [load]);

  const activeView = views.find(v => v.id === activeId) || null;
  const isOwnPersonal = activeView && activeView.scope === 'personal';

  const setLayout = (next) => { setLayoutState(next); setDirty(true); };

  const addWidget = (type, config) => {
    const def = WIDGETS[type]; if (!def) return;
    const maxY = layout.reduce((m, it) => Math.max(m, it.y + it.h), 0);
    const size = def.sizeWhen?.(config) || def.size;
    setLayout([...layout, { i: rid(), type, x: 0, y: maxY, w: size.w, h: size.h, ...(config ? { config } : {}) }]);
    setEditing(true);
  };
  const removeWidget = (i) => setLayout(layout.filter(w => w.i !== i));
  // Duplicate (Oct 11): a second copy with the same setup, in the nearest
  // free spot from the original's row - a row of Action Tiles in three clicks.
  const duplicateWidget = (i) => {
    const cur = layoutRef.current;
    const src = cur.find(w => w.i === i); if (!src) return;
    const copy = { ...src, i: rid(), ...(src.config ? { config: { ...src.config } } : {}) };
    setLayout([...cur, firstFreeSpot(cur, copy, src.y)]);
  };
  const autoFit = () => setLayout(compactLayout(layoutRef.current));
  // `hidden`: tiles not shown to this person (a punch tile for a salaried
  // person). The arrows reorder what they can SEE - a swap with an invisible
  // tile used to look like the button did nothing - and the hidden tiles are
  // then settled around the result.
  const moveWidget = (i, dir, hidden = []) => {
    const hiddenIds = new Set(hidden.map(h => h.i));
    const cur = layoutRef.current;
    const shown = cur.filter(w => !hiddenIds.has(w.i));
    const next = moveInOrder(shown, i, dir);
    if (!hiddenIds.size) { setLayout(next); return; }
    setLayout(resolveCollisions([...next, ...cur.filter(w => hiddenIds.has(w.i))], next.map(w => w.i)));
  };
  // The merged config may change the tile's bounds (a Quick Actions style
  // does), so the tile is clamped to them right away rather than on the
  // next drag.
  // ...and then the board is settled around it, since a bigger style can
  // grow it into the tile below.
  const updateWidgetConfig = (i, patch) => setLayout(resolveCollisions(
    layoutRef.current.map(w => w.i === i ? clampToLimits({ ...w, config: { ...(w.config || {}), ...patch } }) : w), [i]));

  // A widget's own content changed outside Customize (the Notes text, the
  // Weather tile's city) - saved straight to the view, never through the
  // layout's unsaved-changes flag (Oct 14: outside Customize there is no Save
  // button, so a note was lost on reload). In Customize it rides along with
  // the layout's Save like any other edit. Resolves { deferred } when it is
  // waiting on that Save, { local } when this person may not change the view.
  const canSaveInPlace = !!activeView && (activeView.scope === 'personal' || (activeView.scope === 'department' && canPublish));
  const saveWidgetConfig = (i, patch) => {
    const apply = (w) => (w.i === i ? { ...w, config: { ...(w.config || {}), ...patch } } : w);
    const next = layoutRef.current.map(apply);
    if (editing) { setLayout(next); return Promise.resolve({ deferred: true }); }
    setLayoutState(next);
    layoutRef.current = next;
    if (!canSaveInPlace) return Promise.resolve({ local: true });
    // Patch the SAVED layout, so a board normalized on load (clamped,
    // settled) is not saved behind the person's back by typing a note.
    const base = savedLayoutRef.current;
    const body = base && base.some(w => w.i === i) ? base.map(apply) : next;
    savedLayoutRef.current = body;
    const viewId = activeId;
    const run = saveChain.current.then(() => api.dashUpdateView(viewId, { layout: body }))
      .then((updated) => { setViews(vs => vs.map(v => v.id === updated.id ? updated : v)); return { saved: true }; });
    saveChain.current = run.catch(() => {});
    return run;
  };

  // Done (leaving Customize without saving): put back the view being edited.
  // It used to reload everything, which re-picked the DEFAULT view - editing
  // "Ops" and pressing Done (even with no changes) jumped to another board.
  const cancelEdit = () => {
    applyView(views.find(v => v.id === activeId) || null);
    setEditing(false);
  };

  const switchView = (id) => {
    const v = views.find(x => x.id === id);
    if (v) applyView(v);
    else { setActiveId(null); setLayoutState(defaultLayoutFor(widgetTier)); setDirty(false); }
    setEditing(false);
  };

  // Save: update your own personal view in place; otherwise fork into a new
  // personal view (you can't overwrite the built-in default or a dept template
  // unless you're editing the dept template as a manager).
  const save = async () => {
    const cur = layoutRef.current;
    savedLayoutRef.current = cur;
    if (isOwnPersonal) {
      const updated = await api.dashUpdateView(activeId, { layout: cur });
      setViews(vs => vs.map(v => v.id === updated.id ? updated : v));
    } else if (activeView && activeView.scope === 'department' && canPublish) {
      const updated = await api.dashUpdateView(activeId, { layout: cur });
      setViews(vs => vs.map(v => v.id === updated.id ? updated : v));
    } else {
      const created = await api.dashCreateView({ target: TARGET, name: 'My View', layout: cur, is_default: true });
      setViews(vs => [...vs, created]);
      setActiveId(created.id);
    }
    setDirty(false);
    setEditing(false);
  };

  const saveAsNew = async (name) => {
    const created = await api.dashCreateView({ target: TARGET, name: name || 'New view', layout: layoutRef.current });
    setViews(vs => [...vs, created]);
    setActiveId(created.id);
    savedLayoutRef.current = layoutRef.current;
    setDirty(false);
    return created;
  };

  // Brand-new view starting from the built-in default layout (vs. saveAsNew,
  // which copies whatever is currently on screen).
  const createNewView = async (name) => {
    const created = await api.dashCreateView({ target: TARGET, name: name || 'New view', layout: defaultLayoutFor(widgetTier) });
    setViews(vs => [...vs, created]);
    applyView(created);
    setEditing(true);
    return created;
  };

  const publishDepartment = async (name) => {
    const created = await api.dashCreateView({ target: TARGET, name: name || `${department || 'Department'} view`, layout: layoutRef.current, scope: 'department', department });
    setViews(vs => [...vs, created]);
    return created;
  };

  const setDefaultView = async (id) => {
    await api.dashSetDefault(id);
    setViews(vs => vs.map(v => ({ ...v, isDefault: v.id === id })));
  };

  // Back to the built-in Home as the landing view: un-default the personal view
  // that currently holds it. (Without this, anyone who ever saved a layout was
  // stuck landing on it forever - deleting the view was the only way out.)
  const clearDefaultView = async () => {
    const cur = views.find(v => v.scope === 'personal' && v.isDefault);
    if (!cur) return;
    await api.dashUpdateView(cur.id, { is_default: false });
    setViews(vs => vs.map(v => ({ ...v, isDefault: false })));
  };

  const removeView = async (id) => {
    await api.dashDeleteView(id);
    setViews(vs => vs.filter(v => v.id !== id));
    if (activeId === id) { setActiveId(null); setLayoutState(defaultLayoutFor(widgetTier)); setDirty(false); }
  };

  const renameView = async (id, name) => {
    const updated = await api.dashUpdateView(id, { name });
    setViews(vs => vs.map(v => v.id === updated.id ? updated : v));
  };

  return {
    views, activeId, activeView, layout, kpis, department, canPublish, dirty, loading, editing,
    viewsError, kpisError, reloadKpis: loadKpis,
    setEditing, setLayout, addWidget, removeWidget, duplicateWidget, autoFit, moveWidget, updateWidgetConfig, saveWidgetConfig, canSaveInPlace, cancelEdit,
    switchView, save, saveAsNew, createNewView, publishDepartment, setDefaultView, clearDefaultView, removeView, renameView, reload: load,
  };
}
