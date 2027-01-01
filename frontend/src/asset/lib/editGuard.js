// Unsaved-changes guard: a small mutable singleton that the currently-mounted asset detail
// form registers itself into (dirty flag + save/cancel/startEdit callbacks), so navigation
// (Back button, tab switches, browser close) can prompt "you have unsaved changes" without
// prop-drilling the whole app. Reset to a no-op state whenever the editing form unmounts.
// `editing` and `subscribe` let the page header show Cancel / Save Changes while the
// form is in edit mode (Oct 21 2026).
const listeners = new Set();
export const editGuard = {
  dirty: false, editing: false, save: null, cancel: null, startEdit: null,
  /** Call after changing `editing` or `dirty` so subscribers re-render. */
  notify() { listeners.forEach((fn) => { try { fn(); } catch { /* a listener must not break the form */ } }); },
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  /** Other unsaved work on the open asset (its photos): `hold` while there is some, call the
   *  returned function once there is none. Leaving asks about it with the form's own. */
  held: new Map(),
  hold(key, { save, cancel }) {
    const mine = { save, cancel };
    this.held.set(key, mine);
    return () => { if (this.held.get(key) === mine) this.held.delete(key); };
  },
  anyDirty() { return this.dirty || this.held.size > 0; },
  saveAll() { if (this.dirty) this.save?.(); [...this.held.values()].forEach((h) => h.save?.()); },
  cancelAll() { this.cancel?.(); [...this.held.values()].forEach((h) => h.cancel?.()); },
};

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (editGuard.anyDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}
