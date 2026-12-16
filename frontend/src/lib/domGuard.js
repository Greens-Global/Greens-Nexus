// The browser's own page translation (and some extensions) swaps the page's
// text nodes for elements of its own. React still holds the originals, so its
// next insertBefore / removeChild beside one throws NotFoundError and the
// whole screen falls to "This section hit a snag" - Workday did right after a
// punch out (production, 12/14/2026). People may need the translation, so it
// is not switched off: an insert or a removal whose node was moved lands in
// the nearest right place instead. Every ordinary call goes straight through.

// The child of `parent` that holds `node`, when something wrapped it.
function holder(parent, node) {
  let n = node;
  while (n && n.parentNode !== parent) n = n.parentNode;
  return n;
}

export function installDomGuard(proto = typeof Node === 'undefined' ? null : Node.prototype) {
  if (!proto || proto.__nxDomGuard) return;
  const { insertBefore, removeChild } = proto;
  Object.defineProperty(proto, '__nxDomGuard', { value: true, configurable: true });
  proto.insertBefore = function guardedInsertBefore(node, ref) {
    if (!ref || ref.parentNode === this) return insertBefore.call(this, node, ref);
    return insertBefore.call(this, node, holder(this, ref));   // null = at the end
  };
  proto.removeChild = function guardedRemoveChild(child) {
    if (!child || child.parentNode === this) return removeChild.call(this, child);
    // Wrapped: take it out of the wrapper. Already gone: nothing to remove.
    if (holder(this, child)) removeChild.call(child.parentNode, child);
    return child;
  };
}
