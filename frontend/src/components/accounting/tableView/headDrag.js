// Drag a heading across the table to move its column (Neil, 12/02/2026: "add
// drag on the headers too ... Excel style or better"). The Columns list's drag
// (panels.jsx) and the heading menu's Move Left / Right stay; this writes the
// same view order through view.drop, so the move is Unsaved until the view is
// updated, exactly like the others.
//
//   - A press on the heading's name that moves 5px sideways starts the drag;
//     a press that does not move is still the click that opens the menu.
//   - The column lifts: its cells dim, and a card with its name and first
//     values follows the pointer.
//   - One line spans the table at the gap it will land in; no line = it
//     would land where it is.
//   - Near the scroll box's left or right edge the table scrolls by itself,
//     faster the closer the pointer is.
//   - Escape puts it back. Mouse and pen only: on a touch screen a drag on a
//     heading scrolls the table, and the menu's Move Left / Right move it.
//   - The column glows once where it lands.

const THRESHOLD = 5;
const EDGE = 56;
const MAX_SPEED = 22;
const PREVIEW_ROWS = 4;

function scrollerOf(el) {
  for (let p = el?.parentElement; p && p !== document.body; p = p.parentElement) {
    const { overflowX } = getComputedStyle(p);
    if ((overflowX === 'auto' || overflowX === 'scroll') && p.scrollWidth > p.clientWidth) return p;
  }
  return null;
}

/** The cells of one column, the heading's own row included (rows with a
 *  cell spanning columns - an empty state, a total line - are skipped). */
function columnCells(table, row, index) {
  if (!table) return [];
  const width = row.cells.length;
  return Array.from(table.rows).filter((r) => r.cells.length === width).map((r) => r.cells[index]).filter(Boolean);
}

function ghostFor(th, label, cells) {
  const g = document.createElement('div');
  g.className = 'nx-col-ghost';
  g.setAttribute('aria-hidden', 'true');
  g.style.width = `${Math.max(120, Math.min(260, Math.round(th.getBoundingClientRect().width || 0)))}px`;
  const head = document.createElement('div');
  head.className = 'nx-col-ghost-head';
  head.textContent = label;
  g.appendChild(head);
  cells.filter((c) => c !== th && c.closest('tbody')).slice(0, PREVIEW_ROWS).forEach((c) => {
    const line = document.createElement('div');
    line.className = 'nx-col-ghost-cell';
    line.textContent = (c.textContent || '').trim() || '-';
    g.appendChild(line);
  });
  document.body.appendChild(g);
  return g;
}

/**
 * Call from the heading name's onPointerDown. `view` is the table view
 * (useTableView), `key` / `label` the column's.
 */
export function startHeadDrag(e, { view, key, label }) {
  if (typeof view?.drop !== 'function') return;
  if (e.button !== 0 || e.pointerType === 'touch' || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const th = e.currentTarget.closest('[data-col]');
  const row = th?.parentElement;
  if (!th || !row) return;
  const movable = new Set((view.columns || []).filter((c) => !c.fixed).map((c) => c.key));
  if (!movable.has(key) || movable.size < 2) return;

  const startX = e.clientX;
  const startY = e.clientY;
  let x = startX;
  let y = startY;
  let started = false;
  let cancelled = false;
  let target = null;          // { anchor, side }
  let ghost = null;
  let line = null;
  let lifted = [];
  let frame = 0;
  const table = th.closest('table');
  const scroller = scrollerOf(th);

  const heads = () => Array.from(row.children).filter((el) => movable.has(el.dataset?.col));
  const shownOrder = () => heads().map((el) => el.dataset.col);

  const place = () => {
    const list = heads();
    if (!list.length) return;
    let anchor = list[list.length - 1];
    let side = 'after';
    for (const el of list) {
      const r = el.getBoundingClientRect();
      if (x < r.left + r.width / 2) { anchor = el; side = 'before'; break; }
    }
    // Would it land where it is? Then no line and no move.
    const order = shownOrder();
    const next = order.filter((k) => k !== key);
    const at = next.indexOf(anchor.dataset.col);
    if (anchor.dataset.col === key) { target = null; line.style.display = 'none'; return; }
    next.splice(at + (side === 'after' ? 1 : 0), 0, key);
    if (next.join('|') === order.join('|')) { target = null; line.style.display = 'none'; return; }
    target = { anchor: anchor.dataset.col, side };
    const r = anchor.getBoundingClientRect();
    const box = (scroller || table || row).getBoundingClientRect();
    const tb = (table || row).getBoundingClientRect();
    const gap = Math.min(Math.max(side === 'before' ? r.left : r.right, box.left + 1), box.right - 1);
    const top = Math.max(row.getBoundingClientRect().top, box.top);
    const bottom = Math.min(tb.bottom, box.bottom, window.innerHeight);
    line.style.display = 'block';
    line.style.transform = `translate(${Math.round(gap - 1)}px, ${Math.round(top)}px)`;
    line.style.height = `${Math.max(0, Math.round(bottom - top))}px`;
  };

  const follow = () => {
    if (ghost) ghost.style.transform = `translate(${Math.round(x + 12)}px, ${Math.round(y + 14)}px)`;
  };

  // The table scrolls by itself while the pointer is near its left or right edge.
  const tick = () => {
    frame = 0;
    if (!started || cancelled || !scroller) return;
    const r = scroller.getBoundingClientRect();
    let dx = 0;
    if (x < r.left + EDGE) dx = -Math.ceil(MAX_SPEED * Math.min(1, (r.left + EDGE - x) / EDGE));
    else if (x > r.right - EDGE) dx = Math.ceil(MAX_SPEED * Math.min(1, (x - (r.right - EDGE)) / EDGE));
    if (dx) {
      const before = scroller.scrollLeft;
      scroller.scrollLeft = before + dx;
      if (scroller.scrollLeft !== before) place();
      frame = requestAnimationFrame(tick);
    }
  };
  const kick = () => { if (!frame && scroller) frame = requestAnimationFrame(tick); };

  const begin = () => {
    started = true;
    lifted = columnCells(table, row, th.cellIndex);
    if (!lifted.includes(th)) lifted.push(th);
    lifted.forEach((c) => c.classList.add('nx-col-lifted'));
    ghost = ghostFor(th, label, lifted);
    line = document.createElement('div');
    line.className = 'nx-col-drop';
    line.setAttribute('aria-hidden', 'true');
    line.style.display = 'none';
    document.body.appendChild(line);
    document.documentElement.classList.add('nx-col-dragging');
  };

  const tidy = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    lifted.forEach((c) => c.classList.remove('nx-col-lifted'));
    lifted = [];
    ghost?.remove();
    line?.remove();
    ghost = null;
    line = null;
    document.documentElement.classList.remove('nx-col-dragging');
  };

  const onMove = (ev) => {
    x = ev.clientX;
    y = ev.clientY;
    if (cancelled) return;
    if (!started) {
      if (Math.abs(x - startX) < THRESHOLD && Math.abs(y - startY) < THRESHOLD) return;
      begin();
    }
    follow();
    place();
    kick();
  };

  const swallowClick = () => {
    // The click that ends a drag is not a click on the heading (it would open the menu).
    const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
  };

  const finish = (drop) => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', onCancel);
    const landed = drop && started && !cancelled ? target : null;
    if (started) swallowClick();
    tidy();
    if (!landed) return;
    view.drop(key, landed.anchor, landed.side);
    // Where it landed glows once.
    requestAnimationFrame(() => {
      const el = Array.from(row.children).find((c) => c.dataset?.col === key);
      if (!el) return;
      const cells = columnCells(el.closest('table'), row, el.cellIndex);
      if (!cells.includes(el)) cells.push(el);
      cells.forEach((c) => c.classList.add('nx-col-landed'));
      setTimeout(() => cells.forEach((c) => c.classList.remove('nx-col-landed')), 900);
    });
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  const onKey = (ev) => {
    if (ev.key !== 'Escape' || !started || cancelled) return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelled = true;
    tidy();
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', onCancel);
}
