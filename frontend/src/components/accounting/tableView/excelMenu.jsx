import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown01, ArrowDown10, ArrowDownAZ, ArrowDownZA, ArrowLeft, ArrowRight, CalendarArrowDown, CalendarArrowUp,
  ChevronDown, ChevronRight, Columns3, Eye, EyeOff, FoldHorizontal, FunnelX, ListFilter, MoveHorizontal, Search, X,
} from 'lucide-react';
import AnchoredMenu from '../../AnchoredMenu';
import { DateField } from '../../../tasks/components';
import { MAX_WIDTH, MIN_WIDTH, kindOf, opOf, opsFor } from './model';
import { measureColumn, nextFit } from '../columnFit';

// A column's menu, the way Excel's filter button works (Neil, 12/14/2026:
// "the dropdown button similar to excel in the top right of a column ... add
// the sort functions also that excel has as well as a better way to
// multiselect filters. Let's get this right"). ONE menu per heading - it
// replaces the heading's funnel (the value list) and its old column menu:
//
//   Sort          A to Z / Z to A, Smallest to Largest, Oldest to Newest - the
//                 words follow the column, as Excel's do
//   Clear Filter  From "<Column>": its values and its conditions
//   <Kind> Filters  a condition on this column (Contains, Greater Than, Is
//                 Between ...), the view's own rules - the Filters panel lists it
//   Values        search, (Select All), each value with its count, Only (just
//                 this one), Shift-click for a run, dates by year and month;
//                 nothing changes until OK (Cancel and Escape leave it as it was)
//   Column        width, move, hide, show a hidden one - at the foot
//
// Every change goes through the view (sortBy, setPick, addRule / setRule,
// setWidth, move, show), so the view, its Unsaved mark, the export and the
// Filters count are what they were.

const SHOW_MAX = 500;
const BLANK = '(Blanks)';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const panel = { width: 300, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 6, fontSize: 13, color: 'var(--text-primary)' };
const field = { height: 30, padding: '0 8px', borderRadius: 8, border: '1px solid var(--border-color)', fontSize: 13, fontFamily: 'inherit', background: 'var(--bg-card)', color: 'var(--text-primary)', boxSizing: 'border-box', minWidth: 0 };
const row = (on = false, disabled = false) => ({
  display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6,
  background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', padding: '6px 8px', font: 'inherit', fontSize: 13,
  color: disabled ? 'var(--text-muted)' : 'var(--text-primary)', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1,
});
const muted = { color: 'var(--text-muted)', flexShrink: 0 };
const hint = { fontSize: 12, color: 'var(--text-muted)' };
const rule = { height: 1, background: 'var(--border-color)', margin: '4px 2px' };
const tool = { border: 'none', background: 'none', padding: 6, borderRadius: 6, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5, font: 'inherit', fontSize: 12, color: 'var(--text-secondary)' };

/** The sort words Excel uses for a column of this kind. */
export function sortWords(col) {
  const kind = kindOf(col);
  if (kind === 'number') return { asc: 'Sort Smallest to Largest', desc: 'Sort Largest to Smallest', Asc: ArrowDown01, Desc: ArrowDown10 };
  if (kind === 'date') return { asc: 'Sort Oldest to Newest', desc: 'Sort Newest to Oldest', Asc: CalendarArrowUp, Desc: CalendarArrowDown };
  return { asc: 'Sort A to Z', desc: 'Sort Z to A', Asc: ArrowDownAZ, Desc: ArrowDownZA };
}
const filterWords = (col) => ({ number: 'Number Filters', date: 'Date Filters' }[kindOf(col)] || 'Text Filters');

/** "11/03/2026" -> { y: '2026', m: 10 } (the column's own text, MM/DD/YYYY). */
const dateParts = (t) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(t || '');
  return m ? { y: m[3], m: Number(m[1]) - 1 } : null;
};

/** The picks a set of ticked values makes: nothing when every value is ticked. */
export function pickFor(all, ticked) {
  if (all.every((t) => ticked.has(t))) return null;
  const out = all.filter((t) => !ticked.has(t));
  // The shorter list, so a value that turns up later follows the person's intent.
  return out.length <= ticked.size ? { out } : { in: all.filter((t) => ticked.has(t)) };
}

export default function ExcelMenu({ view, col, anchor, ...menu }) {
  const close = menu.onClose;
  const words = sortWords(col);
  const dir = view.sortOf(col.key);
  const values = useMemo(() => view.distinct(col.key), [view.state, view.all, col.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const all = useMemo(() => values.map((v) => v.text), [values]);
  const pick = view.state.picks[col.key] || null;
  const isOn = (t) => (!pick ? true : pick.in ? pick.in.includes(t) : !pick.out.includes(t));
  // The ticks are a draft until OK (Excel's way: tick, untick, then apply once).
  const [ticked, setTicked] = useState(() => new Set(all.filter(isOn)));
  const [q, setQ] = useState('');
  const last = useRef(null);
  const s = q.trim().toLowerCase();
  const matched = s ? values.filter((v) => (v.text || BLANK).toLowerCase().includes(s)) : values;
  const shown = matched.slice(0, SHOW_MAX);
  const allOn = matched.length > 0 && matched.every((v) => ticked.has(v.text));
  const someOn = matched.some((v) => ticked.has(v.text));
  const selectAll = useRef(null);
  useEffect(() => { if (selectAll.current) selectAll.current.indeterminate = someOn && !allOn; }, [someOn, allOn]);

  const setMany = (texts, on) => setTicked((cur) => { const n = new Set(cur); texts.forEach((t) => (on ? n.add(t) : n.delete(t))); return n; });
  const toggle = (t, e) => {
    const i = shown.findIndex((v) => v.text === t);
    // Shift-click ticks or unticks the run from the last one clicked.
    if (e?.shiftKey && last.current != null && last.current !== i) {
      const [a, b] = last.current < i ? [last.current, i] : [i, last.current];
      setMany(shown.slice(a, b + 1).map((v) => v.text), !ticked.has(t));
    } else setMany([t], !ticked.has(t));
    last.current = i;
  };
  const only = (texts) => setTicked(new Set(texts));
  const toggleAll = () => setMany(matched.map((v) => v.text), !allOn);

  // A condition on this column: the view's own rule (one here; the Filters panel holds more).
  const existing = view.state.rules.find((r) => r.col === col.key) || null;
  const [condOpen, setCondOpen] = useState(!!existing);
  const ops = opsFor(col);
  const [cond, setCond] = useState(() => ({ op: existing?.op || ops[0].key, a: existing?.a || '', b: existing?.b || '' }));
  const op = opOf(col, cond.op);
  const condReady = op.none || (String(cond.a).trim() && (!op.two || String(cond.b).trim()));

  const filtered = !!pick || !!existing;
  const apply = () => {
    // With a search, OK keeps only what was found and ticked (Excel's default).
    const keep = s ? new Set(matched.map((v) => v.text).filter((t) => ticked.has(t))) : ticked;
    view.setPick(col.key, pickFor(all, keep));
    if (condOpen && condReady) {
      if (existing) view.setRule(existing.id, { op: cond.op, a: cond.a, b: cond.b });
      else { const id = view.addRule(col.key); if (id) view.setRule(id, { op: cond.op, a: cond.a, b: cond.b }); }
    }
    close();
  };
  const clearFilter = () => {
    view.setPick(col.key, null);
    view.state.rules.filter((r) => r.col === col.key).forEach((r) => view.removeRule(r.id));
    close();
  };

  // Dates: by year, then month (Excel's tree), each with its own tick.
  const isDate = kindOf(col) === 'date' && !s;
  const [openYears, setOpenYears] = useState({});
  const tree = useMemo(() => {
    if (!isDate) return null;
    const years = new Map();
    values.forEach((v) => {
      const p = dateParts(v.text);
      const y = p ? p.y : '';
      if (!years.has(y)) years.set(y, new Map());
      const months = years.get(y);
      const m = p ? p.m : -1;
      if (!months.has(m)) months.set(m, []);
      months.get(m).push(v);
    });
    return [...years.entries()].sort(([a], [b]) => (b || '0').localeCompare(a || '0'));
  }, [isDate, values]);
  const group = (list) => {
    const texts = list.map((v) => v.text);
    const on = texts.filter((t) => ticked.has(t)).length;
    return { texts, state: on === 0 ? 'off' : on === texts.length ? 'on' : 'some', n: list.reduce((x, v) => x + v.n, 0) };
  };

  // Column tools at the foot.
  const [widthOpen, setWidthOpen] = useState(false);
  const measured = () => Math.round(anchor?.current?.getBoundingClientRect?.().width || 0);
  const width = view.state.widths[col.key] || measured() || col.width || 0;
  const [w, setW] = useState(String(width || ''));
  const hidden = view.arranged.filter((c) => c.hidden);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const act = (fn) => () => { fn(); close(); };

  const valueRow = (v, indent = 0) => (
    <div key={v.text || BLANK} className="xm-value" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: indent }}>
      <label style={{ ...row(), flex: 1, minWidth: 0, padding: '4px 6px' }} onClick={(e) => { if (e.target.tagName !== 'INPUT') return; e.preventDefault(); toggle(v.text, e); }}>
        <input type="checkbox" checked={ticked.has(v.text)} readOnly aria-label={v.text || BLANK} />
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontStyle: v.text ? 'normal' : 'italic' }} title={v.text || BLANK}>{v.text || BLANK}</span>
        <span style={{ ...hint, fontVariantNumeric: 'tabular-nums' }}>{v.n.toLocaleString('en-US')}</span>
      </label>
      <button type="button" className="xm-only" onClick={() => only([v.text])} aria-label={`Only ${v.text || BLANK}`}>Only</button>
    </div>
  );
  const groupRow = (key, label, list, indent, openState) => {
    const g = group(list);
    return (
      <div key={key} className="xm-value" style={{ display: 'flex', alignItems: 'center', gap: 2, paddingLeft: indent }}>
        <button type="button" onClick={openState.toggle} aria-expanded={openState.open} aria-label={`${openState.open ? 'Fold' : 'Open'} ${label}`} style={{ ...tool, padding: 2 }}>
          {openState.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <label style={{ ...row(), flex: 1, minWidth: 0, padding: '4px 6px' }}>
          <input type="checkbox" checked={g.state === 'on'} ref={(el) => { if (el) el.indeterminate = g.state === 'some'; }} onChange={() => setMany(g.texts, g.state !== 'on')} aria-label={label} />
          <span style={{ flex: 1 }}>{label}</span>
          <span style={{ ...hint, fontVariantNumeric: 'tabular-nums' }}>{g.n.toLocaleString('en-US')}</span>
        </label>
        <button type="button" className="xm-only" onClick={() => only(g.texts)} aria-label={`Only ${label}`}>Only</button>
      </div>
    );
  };

  return (
    <AnchoredMenu {...menu} anchorRef={anchor} role="dialog" aria-label={`${col.label} column`} style={{ ...panel, display: 'grid', gap: 1 }}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && !e.target.closest?.('form')) { e.preventDefault(); apply(); } }}>
      {!col.noSort && (
        <>
          <button type="button" role="menuitemradio" aria-checked={dir === 'asc'} style={row(dir === 'asc')} onClick={act(() => view.sortBy(col.key, 'asc'))}><words.Asc size={15} style={muted} /> {words.asc}</button>
          <button type="button" role="menuitemradio" aria-checked={dir === 'desc'} style={row(dir === 'desc')} onClick={act(() => view.sortBy(col.key, 'desc'))}><words.Desc size={15} style={muted} /> {words.desc}</button>
          {dir && <button type="button" style={row()} onClick={act(() => view.sortBy(col.key, null))}><X size={15} style={muted} /> Clear Sort</button>}
          <div style={rule} />
        </>
      )}
      {!col.noFilter && (
        <>
          <button type="button" disabled={!filtered} style={row(false, !filtered)} onClick={clearFilter}>
            <FunnelX size={15} style={muted} /> Clear Filter From &ldquo;{col.label}&rdquo;
          </button>
          <button type="button" aria-expanded={condOpen} style={row(condOpen)} onClick={() => setCondOpen((v) => !v)}>
            <ListFilter size={15} style={muted} /> <span style={{ flex: 1 }}>{filterWords(col)}</span>{condOpen ? <ChevronDown size={13} style={muted} /> : <ChevronRight size={13} style={muted} />}
          </button>
          {condOpen && (
            <div style={{ display: 'grid', gap: 6, padding: '2px 8px 8px 31px' }}>
              <select value={cond.op} onChange={(e) => setCond((c) => ({ ...c, op: e.target.value }))} aria-label={`${col.label} condition`} style={field}>
                {ops.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
              </select>
              {!op.none && <CondValue col={col} value={cond.a} onChange={(a) => setCond((c) => ({ ...c, a }))} label={`${col.label} value`} />}
              {op.two && <CondValue col={col} value={cond.b} onChange={(b) => setCond((c) => ({ ...c, b }))} label={`${col.label} second value`} />}
            </div>
          )}
          <div style={rule} />
          <div style={{ position: 'relative', margin: '2px 2px 4px' }}>
            <Search size={12} style={{ position: 'absolute', left: 8, top: 9, color: 'var(--text-muted)' }} />
            <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label={`Search ${col.label} values`} autoFocus
              style={{ ...field, width: '100%', paddingLeft: 26 }} />
          </div>
          <div className="xm-values" title="Shift-click ticks a run. Only keeps just that one." style={{ maxHeight: 'min(260px, calc(100vh - 440px))', overflowY: 'auto', display: 'grid', gap: 0, border: '1px solid var(--border-color)', borderRadius: 8, padding: 3 }}>
            {matched.length > 0 && (
              <label style={{ ...row(), padding: '4px 6px', fontWeight: 600, marginLeft: 0 }}>
                <input ref={selectAll} type="checkbox" checked={allOn} onChange={toggleAll} />
                <span style={{ flex: 1 }}>{s ? '(Select All Search Results)' : '(Select All)'}</span>
              </label>
            )}
            {tree ? tree.map(([y, months]) => {
              const yOpen = !!openYears[y];
              const yList = [...months.values()].flat();
              return [
                groupRow(`y${y}`, y || BLANK, yList, 0, { open: yOpen, toggle: () => setOpenYears((o) => ({ ...o, [y]: !yOpen })) }),
                ...(yOpen ? [...months.entries()].sort(([a], [b]) => b - a).flatMap(([m, list]) => {
                  const key = `${y}-${m}`;
                  const mOpen = !!openYears[key];
                  return [
                    groupRow(key, m >= 0 ? MONTHS[m] : BLANK, list, 18, { open: mOpen, toggle: () => setOpenYears((o) => ({ ...o, [key]: !mOpen })) }),
                    ...(mOpen ? list.map((v) => valueRow(v, 52)) : []),
                  ];
                }) : []),
              ];
            }) : shown.map((v) => valueRow(v))}
            {!matched.length && <div style={{ ...hint, padding: 6 }}>{values.length ? 'No value matches.' : 'No values in the rows shown.'}</div>}
            {!tree && matched.length > SHOW_MAX && <div style={{ ...hint, padding: 6 }}>The first {SHOW_MAX} of {matched.length.toLocaleString('en-US')} are listed. Search to find the others.</div>}
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '6px 4px 4px' }}>
            <button type="button" className="secondary-btn" onClick={close} style={{ fontSize: 13, padding: '4px 14px' }}>Cancel</button>
            <button type="button" className="primary-btn" onClick={apply} disabled={condOpen && !condReady && !!(cond.a || cond.b)} style={{ fontSize: 13, padding: '4px 18px' }}>OK</button>
          </div>
          <div style={rule} />
        </>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2, padding: '0 2px' }}>
        {!col.fixed && (
          <>
            <button type="button" style={tool} disabled={!view.canMove(col.key, -1)} onClick={act(() => view.move(col.key, -1))} title="Move Left" aria-label="Move Left"><ArrowLeft size={14} /> Left</button>
            <button type="button" style={tool} disabled={!view.canMove(col.key, 1)} onClick={act(() => view.move(col.key, 1))} title="Move Right" aria-label="Move Right"><ArrowRight size={14} /> Right</button>
          </>
        )}
        {/* Fit is the edge's double-click; Fit All its Shift + double-click (../columnFit). */}
        <button type="button" style={tool} onClick={act(() => { const m = measureColumn(anchor?.current); if (m) view.setWidth(col.key, nextFit(Math.round(anchor.current.getBoundingClientRect().width), m)); })}
          title="Fit the column to its contents" aria-label="Fit to Contents"><FoldHorizontal size={14} /> Fit</button>
        <button type="button" style={tool} onClick={act(() => anchor?.current?.parentElement?.querySelectorAll(':scope > * > .acct-col-resizer').forEach((el) => el.dispatchEvent(new CustomEvent('acct-col-fit'))))}
          title="Fit every column to its contents" aria-label="Fit Every Column"><Columns3 size={14} /> Fit All</button>
        <button type="button" style={tool} aria-expanded={widthOpen} onClick={() => setWidthOpen((v) => !v)} title="Manual Width" aria-label="Manual Width"><MoveHorizontal size={14} /> Width</button>
        {!col.fixed && <button type="button" style={tool} onClick={act(() => view.show(col.key, false))} title="Hide Column" aria-label="Hide Column"><EyeOff size={14} /> Hide</button>}
        {hidden.length > 0 && <button type="button" style={tool} aria-expanded={hiddenOpen} onClick={() => setHiddenOpen((v) => !v)} title="Show a hidden column" aria-label={`Show Hidden Column (${hidden.length})`}><Eye size={14} /> Hidden ({hidden.length})</button>}
      </div>
      {widthOpen && (
        <form onSubmit={(e) => { e.preventDefault(); const n = Math.round(Number(w)); if (n > 0) { view.setWidth(col.key, n); close(); } }} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 8px 6px' }}>
          <input type="number" min={MIN_WIDTH} max={MAX_WIDTH} step={1} value={w} onChange={(e) => setW(e.target.value)} aria-label={`${col.label} width in pixels`} autoFocus className="num" style={{ ...field, width: 80 }} />
          <span style={hint}>px</span>
          <button type="submit" className="primary-btn" style={{ fontSize: 12, padding: '3px 10px' }}>Set</button>
          {view.state.widths[col.key] && <button type="button" style={tool} onClick={act(() => view.setWidth(col.key, null))}>Reset</button>}
        </form>
      )}
      {hiddenOpen && hidden.map((c) => <button key={c.key} type="button" style={{ ...row(), paddingLeft: 30 }} onClick={act(() => view.show(c.key, true))}>{c.label}</button>)}
    </AnchoredMenu>
  );
}

function CondValue({ col, value, onChange, label }) {
  const kind = kindOf(col);
  if (kind === 'date') {
    return <div style={{ ...field, display: 'flex', alignItems: 'center' }}><DateField value={value || ''} onChange={(v) => onChange(v || '')} placeholder="MM/DD/YYYY" title={label} style={{ width: '100%' }} /></div>;
  }
  return <input type="text" inputMode={kind === 'number' ? 'decimal' : undefined} value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}
    placeholder={kind === 'number' ? '0.00' : 'Value'} className={kind === 'number' ? 'num' : undefined} style={{ ...field, textAlign: kind === 'number' ? 'right' : 'left' }} />;
}
