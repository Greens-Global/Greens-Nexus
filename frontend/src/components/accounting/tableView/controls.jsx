import { Suspense, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, Columns3, Funnel, Save, X } from 'lucide-react';
import { Panels, preloadPanels } from './load';
import { BarMore, ColumnResizer, PickText } from '../reportControls';
import SaveNotice from './saveNotice';
import { startHeadDrag } from './headDrag';

// The standard table view's bar and headings (10/23 meeting, item 01). These
// are the parts that draw with the table; the panels and menus they open
// (rules, value lists, the column menu, the views) are ./panels, loaded the
// first time one opens so the Accounting screens do not carry them.
//
//   <ControlBar> ... <TableViewBar view={view} /> ... </ControlBar>
//   <thead><tr>{view.columns.map((c) => <ViewHead key={c.key} view={view} col={c} style={headStyle(c.width)} />)}</tr></thead>

const btn = (active) => ({
  height: 30, padding: '0 9px', borderRadius: 8, fontSize: 13, fontFamily: 'inherit', background: 'var(--bg-card)', boxSizing: 'border-box',
  display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', maxWidth: 260, whiteSpace: 'nowrap',
  border: `1px solid ${active ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`,
  color: active ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-primary)', fontWeight: active ? 600 : 400,
});
const count = { fontSize: 11, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'var(--wk-brand, #2b45e1)', color: '#fff' };
// Deeper than any screen's own More levels (they go to 6).
const LAST_LEVEL = 9;

/**
 * View, Unsaved + Update + Clear (only after a change), Filters (with how many
 * are on) and Columns - the same controls in the same order on every
 * Accounting table. `columns={false}` leaves out the column chooser.
 * The button and every panel it opens are "Filters" on every table (round 3:
 * Manual JE and the drill-down said "Row Filters" on the button and "Filters"
 * on the panel); a screen's report picker beside it has a name of its own.
 */
export function TableViewBar({ view, columns = true }) {
  const filtersLabel = 'Filters';
  const [open, setOpen] = useState('');
  const viewRef = useRef(null);
  const filtersRef = useRef(null);
  const columnsRef = useRef(null);
  const toggle = (k) => { preloadPanels(); view.onOpen?.(k); setOpen((o) => (o === k ? '' : k)); };
  const anchor = open === 'filters' ? filtersRef : open === 'columns' ? columnsRef : viewRef;
  const n = view.count;
  return (
    <>
      <div ref={viewRef} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} onPointerEnter={preloadPanels}>
        <span className="acct-bar-label" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>View</span>
        <button type="button" style={btn(!!view.activeId)} onClick={() => toggle('views')} aria-haspopup="menu" aria-expanded={open === 'views'}
          aria-label={`View: ${view.activeName}`} title={`View: ${view.activeName}. Your own saved filters, sort and columns for this table.`}>
          {/* As wide as "Built-in Default" whatever view is picked; a longer name is cut, in full in the tooltip (10/27 call, item 09). */}
          <PickText text={view.activeName} base="Built-in Default" fold={false} />
          <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        </button>
      </div>
      {/* Round 3 (UI test 10/24: a bare disk icon and X read as nothing):
          Update and Clear keep their words. On a row too short even with
          every other control in More (1100 wide), they are the last to move
          there, words and all; Unsaved stays on the row. */}
      {view.dirty && (
        <>
          <span className="acct-vh-unsaved" title="The filters, sort or columns differ from the view picked.">Unsaved</span>
          <BarMore level={LAST_LEVEL} active={1}>
          <button type="button" style={btn(true)} onClick={() => { if (!view.update()) toggle('save'); }}
            title={view.activeId ? `Save these filters, sort and columns into "${view.activeName}"` : 'Save these filters, sort and columns as a view of your own'}>
            <Save size={14} style={{ flexShrink: 0 }} /> <span>Update</span>
          </button>
          <button type="button" style={btn(false)} onClick={view.clear} aria-label="Clear" title={`Back to the saved filters, sort and columns of "${view.activeName}"`}>
            <X size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} /> <span>Clear</span>
          </button>
          </BarMore>
        </>
      )}
      <button ref={filtersRef} type="button" style={btn(n > 0)} onClick={() => toggle('filters')} onPointerEnter={preloadPanels} onFocus={preloadPanels}
        aria-haspopup="dialog" aria-expanded={open === 'filters'} aria-label={n ? `${filtersLabel} (${n} on)` : filtersLabel} title="Filter the rows: field, condition and value">
        <Funnel size={14} style={{ flexShrink: 0, color: n ? 'inherit' : 'var(--text-muted)' }} />
        <span className="acct-bar-label-2">{filtersLabel}</span>
        {n > 0 && <span style={count}>{n}</span>}
      </button>
      {/* On a row that runs out of room (item 02) Columns moves into the bar's
          More menu first - each heading's menu also hides and shows columns. */}
      {columns && (
        <BarMore level={1}>
          <button ref={columnsRef} type="button" style={btn(false)} onClick={() => toggle('columns')} onPointerEnter={preloadPanels}
            aria-haspopup="dialog" aria-expanded={open === 'columns'} aria-label="Show or Hide Columns" title="Show, hide and order the columns">
            <Columns3 size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} /> <span className="acct-bar-label">Columns</span>
          </button>
        </BarMore>
      )}
      {open && (
        <Suspense fallback={null}>
          <Panels kind={open} view={view} anchor={anchor} onClose={() => setOpen('')} onKind={setOpen} />
        </Suspense>
      )}
      <SaveNotice />
    </>
  );
}

/**
 * A heading with the standard menu (10/23, 07:34): a click on the name opens
 * Sort Ascending / Descending, Filter This Column, Manual Width, Move Left /
 * Right, Hide and Show Hidden Column; the funnel opens the column's value list
 * (Excel style, with a search). The drag handle on its right edge resizes it,
 * and the name dragged sideways moves the column (./headDrag, 12/02/2026).
 * Other props (className, style, title...) go on the <th> - give it
 * `position: relative` or sticky (headStyle does) for the drag handle.
 * `as="td"` draws a <td> (a header row of <td>s).
 */
export function ViewHead({ view, col, children = null, as: Tag = 'th', resize = true, ...rest }) {
  const ref = useRef(null);
  const [open, setOpen] = useState('');
  const dir = view.sortOf(col.key);
  const on = view.filtered(col.key);
  const toggle = (k) => { preloadPanels(); view.onOpen?.(k); setOpen((o) => (o === k ? '' : k)); };
  const movable = !col.fixed && typeof view.drop === 'function';
  return (
    <Tag ref={ref} data-col={col.key} scope={Tag === 'th' ? 'col' : undefined} aria-sort={dir ? (dir === 'asc' ? 'ascending' : 'descending') : undefined} {...rest}>
      <span className="acct-vh" onPointerEnter={preloadPanels}>
        <button type="button" className="acct-vh-label" onClick={() => toggle('excel')} aria-haspopup="dialog" aria-expanded={open === 'excel'}
          aria-label={`${col.label}${dir ? (dir === 'asc' ? ', sorted ascending' : ', sorted descending') : ''}${on ? ', filtered' : ''} - column menu`}
          title={movable ? `${col.label}: click to sort and filter - drag to move` : `${col.label}: sort and filter`}
          onPointerDown={movable ? (e) => startHeadDrag(e, { view, key: col.key, label: col.label }) : undefined}>
          <span className="acct-vh-text">{children ?? col.label}</span>
        </button>
        {/* The arrow of a sorted column turns it the other way in one click
            (Urmi, 10/22: "again for the other way"). */}
        {dir && (
          <button type="button" className="acct-vh-sort" onClick={() => view.sortBy(col.key, dir === 'asc' ? 'desc' : 'asc')}
            aria-label={`Sort ${col.label} ${dir === 'asc' ? 'descending' : 'ascending'}`} title={dir === 'asc' ? 'Sorted ascending - click for descending' : 'Sorted descending - click for ascending'}>
            {dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
          </button>
        )}
        {/* The filter button (Neil, 12/14/2026: "The old filter icon looked
            better ... make sure you put it on the right of the cell"): the
            funnel, at the heading's right edge, opening the column's menu.
            Plain until hovered; a filtered column's is a solid blue square
            with a white funnel, so a filter is seen from across the table. */}
        <button type="button" className={`acct-vh-drop${on ? ' on' : ''}`} onClick={() => toggle('excel')} aria-haspopup="dialog" aria-expanded={open === 'excel'}
          aria-label={`${col.label} sort and filter${on ? ' (filtered)' : ''}`} title={on ? `${col.label} is filtered - click to change or clear it` : `Sort and filter ${col.label}`}>
          <Funnel size={12} strokeWidth={on ? 2.25 : 1.75} fill={on ? 'currentColor' : 'none'} />
        </button>
      </span>
      {resize && <ColumnResizer {...view.resizer(col.key, col.label)} />}
      {open && (
        <Suspense fallback={null}>
          <Panels kind={open} view={view} col={col} anchor={ref} onClose={() => setOpen('')} onKind={setOpen} />
        </Suspense>
      )}
    </Tag>
  );
}
