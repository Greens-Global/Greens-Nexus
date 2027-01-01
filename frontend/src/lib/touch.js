// A finger, not a mouse: the browsers that block what a tap did not do itself
// (a tab or a copy after an await) and that draw a framed PDF as one page or
// as nothing. Asked when it is needed, so a test or a rotated tablet is never stale.
export function isTouchScreen() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !!window.matchMedia('(pointer: coarse)')?.matches;
}
