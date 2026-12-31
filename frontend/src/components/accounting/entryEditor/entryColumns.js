import { useMemo, useRef } from 'react';
import { useAccountingPrefs } from '../prefs';
import { useColumnWidths } from '../tableHooks';
import { COLUMNS } from './entryModel';

// Each person's own journal entry grid (Neil, 12/31/2026: "columns are not
// resizable or movable and each user can customize this as needed"): the
// order, the widths and the columns put away, kept with their other
// Accounting choices. A column added later joins at its own place.
const BY = Object.fromEntries(COLUMNS.map((c) => [c.key, c]));
const STANDARD = COLUMNS.map((c) => c.key);

export function useEntryColumns(tableRef, lines = null, { without = [] } = {}) {
  const [prefs, setPrefs] = useAccountingPrefs();
  const cw = useColumnWidths('acct-entry-grid', {}, { min: 40 });
  // A hidden column with something in it on THIS entry shows: nobody posts or reads past a value they cannot see.
  const used = useMemo(() => new Set((lines || []).filter((l) => !l.removed).flatMap((l) => STANDARD.filter((k) => l[k]))), [lines]);
  const kept = prefs.entryGrid || {};
  const order = useMemo(() => {
    const own = (kept.order || []).filter((k) => BY[k]);
    STANDARD.forEach((k, i) => { if (!own.includes(k)) own.splice(Math.min(i, own.length), 0, k); });
    return own;
  }, [kept.order]);
  const hidden = kept.hidden || [];
  const cols = order.filter((k) => !without.includes(k) && (!hidden.includes(k) || used.has(k))).map((k) => BY[k]);
  const save = (next) => setPrefs((cur) => ({ entryGrid: { ...(cur.entryGrid || {}), ...next } }));
  const own = cols.some((c) => cw.width(c.key));
  const seen = useRef(null);
  const resizer = (key, label) => {
    const r = cw.resizer(key, label);
    // The first drag holds every other column where it stands, so only the edge that is dragged moves.
    const hold = () => { if (!own) seen.current = Object.fromEntries([...(tableRef.current?.querySelectorAll('thead th[data-col]') || [])].map((th) => [th.dataset.col, th.offsetWidth])); };
    const settle = () => { Object.entries(seen.current || {}).forEach(([k, w]) => { if (k !== key) cw.setWidth(k, w); }); seen.current = null; };
    return { ...r, onStart: (w) => { hold(); r.onStart(w); }, onEnd: () => { r.onEnd(); settle(); }, onFit: (w) => { hold(); r.onFit(w); settle(); } };
  };
  const width = (c) => cw.width(c.key) || seen.current?.[c.key] || c.w;
  return {
    cols, order: order.filter((k) => !without.includes(k)), hidden: hidden.filter((k) => !without.includes(k)), used, own: own || !!cw.live, width, resizer, changed: own || order.join() !== STANDARD.join() || hidden.length > 0,
    toggle: (key) => save({ hidden: hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key] }),
    drop: (key, anchor, side) => { const next = order.filter((k) => k !== key); next.splice(next.indexOf(anchor) + (side === 'after' ? 1 : 0), 0, key); save({ order: next }); },
    reset: () => { cw.reset(); save({ order: [], hidden: [] }); },
  };
}
