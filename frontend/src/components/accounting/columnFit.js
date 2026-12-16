// How wide an Accounting column needs to be (Neil, 12/16/2026: "feel very
// much like excel ... if you double click it intelligently resizes to the
// minimum it can. Make it smarter than excel"). ONE set of rules, read by the
// drag handle on every Accounting table (reportControls' ColumnResizer), the
// heading menu's Fit to Contents and Fit Every Column, and the keyboard.
//
// What it measures: the NATURAL width of the heading and of every cell in the
// column - each cell's contents laid out on one line, in the cell's own font
// and styles, plus the cell's padding and border. The width the column has
// now plays no part, so fitting twice lands on the same width (the old fit
// read scrollWidth, which grows with the column: every double-click added
// about 10px, and it could never make a column narrower).
//
// The rules (`fitOf`):
//   Figures    fit = the widest figure or the heading, whichever is wider,
//              and a drag stops there: a figure is never cut ("(113.1..." in
//              a ledger is a misread figure). Excel shows ####; we never get
//              that far.
//   Words      fit = the longest value, up to READ px - or up to what half the
//              lines need, when that is more. Longer lines end in "..." with
//              the full text on hover. Fit again on a column already there =
//              every line in full (Excel's own fit).
//   Heading    a fit never cuts the heading's name. A drag may go narrower,
//              down to the heading's controls and its first letters.

export const READ = 360;        // px: the width a column of words is fitted to at most, unless most lines need more
export const SNAP = 6;          // px: a drag this close to the fit width lands on it
export const MAX = 1200;        // the widest a column is kept (tableView model's MAX_WIDTH, useColumnWidths' max)
const TEXT_FLOOR = 72;          // px: a column of words dragged narrower keeps its controls and a few letters
const SAMPLE = 2000;            // cells read at most per column (a page is at most 500 rows)

const px = (v) => parseFloat(v) || 0;
const FIGURE = /^[\s$€£₹(+\-−]*[\d,]+(\.\d+)?\s*%?\)?[\s]*$/;

/** The table, the cells of one column (heading row first, rows whose cell
 *  spans several columns left out) and the heading cell. */
export function columnCells(th) {
  const table = th?.closest('table');
  if (!table) return { table: null, head: th, cells: [] };
  const idx = th.cellIndex;
  const headRow = th.parentElement;
  const width = headRow.cells.length;
  const cells = [];
  for (const row of table.rows) {
    if (row === headRow) continue;
    if (row.cells.length !== width) continue;               // an empty state, a total line spanning columns
    const c = row.cells[idx];
    if (!c || c.colSpan !== 1) continue;
    if (c.querySelector('input, select, textarea')) continue;  // the filter row under the headings
    cells.push(c);
    if (cells.length >= SAMPLE) break;
  }
  return { table, head: th, cells };
}

// The cell's contents on one line, in place (inside the cell, so the table's
// own styles still apply), measured all at once: one layout for the column.
function natural(cells) {
  const probes = cells.map((cell) => {
    const m = document.createElement('div');
    m.setAttribute('aria-hidden', 'true');
    m.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;white-space:nowrap;width:max-content;max-width:none;min-width:0;';
    cell.childNodes.forEach((n) => {
      if (n.nodeType === 1 && (n.classList.contains('acct-col-resizer') || n.classList.contains('acct-col-edge') || n.classList.contains('acct-fit-tip') || n.getAttribute('role') === 'dialog' || n.getAttribute('role') === 'menu')) return;
      m.appendChild(n.cloneNode(true));
    });
    cell.appendChild(m);
    return m;
  });
  const out = probes.map((m, i) => {
    const cs = getComputedStyle(cells[i]);
    const w = m.getBoundingClientRect().width;
    return w ? Math.ceil(w + px(cs.paddingLeft) + px(cs.paddingRight) + px(cs.borderLeftWidth) + px(cs.borderRightWidth)) : 0;
  });
  probes.forEach((m) => m.remove());
  return out;
}

const textOf = (c) => (c.textContent || '').trim();

/**
 * Measure one column from its heading cell.
 * { header, values (one per non-empty cell), longest, figures, floor, fit, full, longer }
 *   header   the heading in full (name, sort arrow, filter button, padding)
 *   figures  true when the column holds amounts / numbers
 *   floor    the narrowest a drag may make it
 *   fit      what a double-click sets (see the rules above)
 *   full     every line in full (the second double-click)
 *   longer   how many lines `fit` leaves ending in "..."
 */
export function measureColumn(th) {
  const { head, cells } = columnCells(th);
  if (!head) return null;
  const [header] = natural([head]);
  const filled = cells.filter((c) => textOf(c) && textOf(c) !== '-' && textOf(c) !== '—');
  const values = natural(filled);
  const longest = values.reduce((a, b) => Math.max(a, b), 0);
  const texts = filled.map(textOf);
  const figures = head.classList.contains('acct-num')
    || (texts.length > 0 && texts.filter((t) => FIGURE.test(t)).length >= texts.length * 0.8);
  return { header, values, longest, figures, ...fitOf({ header, values, longest, figures }) };
}

/** The rules on measured widths (kept apart from the DOM so they are tested on their own). */
export function fitOf({ header, values, longest, figures }) {
  const clamp = (w) => Math.min(MAX, Math.max(1, Math.round(w)));
  const full = clamp(Math.max(header, longest));
  if (figures) {
    // Every figure in full, always; the heading may give way to a figure only.
    return { fit: full, full, floor: clamp(Math.max(longest, Math.min(header, TEXT_FLOOR))), longer: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
  const reading = Math.max(READ, median);
  const fit = clamp(Math.max(header, Math.min(longest, reading)));
  return { fit, full, floor: clamp(Math.min(header, TEXT_FLOOR)), longer: values.filter((v) => v > fit).length };
}

/** The width a drag lands on: never under the floor, and onto the fit (or
 *  the full width) when it comes within SNAP px of it. */
export function dragWidth(w, m) {
  if (!m) return w;
  let out = Math.max(m.floor, Math.round(w));
  if (Math.abs(out - m.fit) <= SNAP) out = m.fit;
  else if (Math.abs(out - m.full) <= SNAP) out = m.full;
  return Math.min(MAX, out);
}

/** What the double-click sets: the fit, or every line in full when the
 *  column already sits at the fit and some lines are longer. */
export function nextFit(current, m) {
  if (!m) return 0;
  if (m.full > m.fit && Math.abs(current - m.fit) <= 2) return m.full;
  return m.fit;
}

/** The words the tip beside the edge shows. */
export function tipFor(w, m, { fitted = false } = {}) {
  if (!m) return `${Math.round(w)} px`;
  if (w === m.full && m.full !== m.fit) return 'Every line in full';
  if (w === m.fit) {
    if (m.longer > 0) return fitted ? `Fits most lines - ${m.longer} longer ${m.longer === 1 ? 'one ends' : 'ones end'} in "...". Double-click again to show ${m.longer === 1 ? 'it' : 'them'} in full.` : 'Fits most lines';
    return 'Fits the contents';
  }
  if (m.figures && w <= m.floor) return 'Narrowest with every figure in full';
  return `${Math.round(w)} px`;
}
