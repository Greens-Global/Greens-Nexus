import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ColumnResizer } from './reportControls';
import { useColumnWidths } from './tableHooks';

// The column edge for an Accounting table that draws its own plain headings
// (Neil, 12/16/2026: every Accounting table resizes the same way - the
// Allocations, Partners, the statements in Personal Financial Statements,
// Access, the imports, the dashboard's tables). It puts the ONE ColumnResizer
// (reportControls.jsx: drag, double-click to fit, Shift + double-click fits
// every column, the keys) on each heading of the tables it is handed and
// keeps each person's widths like every other table (useColumnWidths, prefs
// `colWidths['edges:<scope>']`). A table that draws its own edges
// (useColumnWidths / the standard table view) never needs this.
//
//   const edges = useColumnEdges('allocations');
//   <table ref={edges.table('rules')}>...</table>
//   {edges.node}
//
// A heading with no words (a tick box, a row's buttons) gets no edge. A width
// is applied by a rule written for the table (heading and body cells, clipped
// with "..." like headStyle / cellStyle), so the screen's own markup is not
// touched; a row whose cells span columns (a total line, an empty state)
// keeps its own layout.
// The edge lives in a holder of its own at the end of the heading, never in
// the heading itself (React owns the heading's children: a heading whose
// words change is rewritten, and the holder with it - the next look puts a
// new one back). `display: contents`, so the edge sits on the heading's edge.
const HOLDERS = new WeakMap();
function holderIn(th) {
  let h = HOLDERS.get(th);
  if (!h || h.parentNode !== th) {
    h = document.createElement('span');
    h.className = 'acct-col-edge';
    h.style.display = 'contents';
    th.appendChild(h);
    HOLDERS.set(th, h);
  }
  return h;
}
// The heading's words, without the edge's own label.
function labelOf(th) {
  let text = '';
  th.childNodes.forEach((n) => { if (!(n.nodeType === 1 && n.classList.contains('acct-col-edge'))) text += n.textContent || ''; });
  return text.replace(/\s+/g, ' ').trim();
}

export function useColumnEdges(scope) {
  const tables = useRef(new Map());     // name -> <table>
  const refs = useRef(new Map());       // name -> ref callback (stable)
  const [heads, setHeads] = useState([]);
  const cols = useColumnWidths(`edges:${scope}`, {}, { min: 40 });
  const id = `ce${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const scan = useCallback(() => {
    const next = [];
    for (const [name, t] of tables.current) {
      if (!t.isConnected) continue;
      const tag = `${id}-${name}`;
      if (t.getAttribute('data-edges') !== tag) t.setAttribute('data-edges', tag);
      // The last heading row with one heading per column.
      const rows = t.tHead ? [...t.tHead.rows].filter((r) => ![...r.cells].some((c) => c.colSpan > 1)) : [];
      const row = rows[rows.length - 1];
      if (!row) continue;
      const seen = new Map();
      [...row.cells].forEach((th, i) => {
        const label = labelOf(th);
        if (!label) return;
        const base = `${name}.${label.toLowerCase()}`;
        const n = (seen.get(base) || 0) + 1;
        seen.set(base, n);
        if (typeof window !== 'undefined' && window.getComputedStyle(th).position === 'static') th.style.position = 'relative';
        next.push({ th, holder: holderIn(th), name, tag, i, key: n > 1 ? `${base}#${n}` : base, label });
      });
    }
    setHeads((prev) => (prev.length === next.length && prev.every((h, k) => h.holder === next[k].holder && h.key === next[k].key) ? prev : next));
  }, [id]);

  // After every render of the screen, and when a table's headings change by
  // themselves (a child that renders on its own).
  useLayoutEffect(() => { scan(); });
  useLayoutEffect(() => {
    if (typeof MutationObserver === 'undefined') return undefined;
    let raf = 0;
    const obs = new MutationObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(scan); });
    for (const t of tables.current.values()) if (t.tHead) obs.observe(t.tHead, { childList: true, subtree: true, characterData: true });
    return () => { obs.disconnect(); cancelAnimationFrame(raf); };
  }, [scan, heads]);

  const table = useCallback((name = 'table') => {
    if (!refs.current.has(name)) {
      refs.current.set(name, (el) => {
        if (el) tables.current.set(name, el); else tables.current.delete(name);
      });
    }
    return refs.current.get(name);
  }, []);

  const css = useMemo(() => heads.map((h) => {
    const w = Number(cols.width(h.key)) || 0;
    if (!w) return '';
    const n = h.i + 1;
    const t = `table[data-edges="${h.tag}"]`;
    const size = `width:${w}px !important;min-width:${w}px !important;max-width:${w}px !important;`;
    return `${t}>thead>tr:not(:has(>[colspan]))>th:nth-child(${n}){${size}}`
      + `${t}>tbody>tr:not(:has(>[colspan]))>td:nth-child(${n}),${t}>tfoot>tr:not(:has(>[colspan]))>*:nth-child(${n}){${size}overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}`;
  }).join(''), [heads, cols]);

  const node = typeof document === 'undefined' ? null : (
    <>
      {css && createPortal(<style data-column-edges={id}>{css}</style>, document.head)}
      {heads.map((h) => createPortal(<ColumnResizer {...cols.resizer(h.key, h.label)} />, h.holder, `${h.tag}:${h.key}`))}
    </>
  );
  return { table, node };
}

/** A plain <table> with the column edges on its headings: `edges` names its saved widths. */
export function EdgeTable({ edges, ref, children, ...props }) {
  const e = useColumnEdges(edges);
  const own = e.table('table');
  const set = useCallback((el) => {
    own(el);
    if (typeof ref === 'function') ref(el); else if (ref) ref.current = el;
  }, [own, ref]);
  return (
    <>
      <table ref={set} {...props}>{children}</table>
      {e.node}
    </>
  );
}
