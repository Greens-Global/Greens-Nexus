// The words of a sortable column header as a real button, for Tab and Enter.
// The header cell around it keeps the click (a press here bubbles to it) and
// the drag: pointerEvents none leaves the mouse to the cell, since a button
// inside a draggable cell would swallow the drag in Firefox.
// The cell carries role="columnheader" and aria-sort={ariaSort(active, dir)}.
export const ariaSort = (active, dir) => (!active ? 'none' : dir === 'asc' ? 'ascending' : 'descending');

export default function SortButton({ children, style }) {
  return (
    <button type="button" style={{
      display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0, padding: 0, border: 0, background: 'none',
      font: 'inherit', letterSpacing: 'inherit', color: 'inherit', textAlign: 'left', pointerEvents: 'none', ...style,
    }}>{children}</button>
  );
}
