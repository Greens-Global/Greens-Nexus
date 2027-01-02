// App-wide guard against losing work in a popup (Neil, Sep 22): a click on
// the backdrop, Escape, an in-app navigation, or closing the tab must never
// silently throw away what someone has typed into a dialog. Nexus has
// dozens of hand-rolled popups across its modules; rather than wiring each
// one, this watches the whole document once:
//
//   - Dirty tracking: every `input` / `change` inside a dialog is kept against
//     what the field held before, until a save takes it (lib/dialogEdits.js).
//     Search boxes and anything under [data-nx-noguard] are ignored -
//     filtering a list is not work. A dialog that works its own answer out
//     says so with data-nx-dirty on its backdrop.
//   - Done, Close and the X (Neil, 12/22/2026: Done on a goal threw a progress
//     note away without a word) are intercepted the same way a click outside
//     is - see leaveButton(). Cancel is not: it says what it does.
//   - Backdrop clicks and Escape are intercepted in the capture phase,
//     before any dialog's own handler, when the topmost dialog is dirty.
//     The shared prompt (components/DialogGuard.jsx) asks; on Discard the
//     original event is replayed with `bypass` set so the dialog's own
//     close logic runs exactly as it would have.
//   - Shells that already carry their own unsaved-changes prompt
//     (useUnsavedGuard and the module Modal wrappers) check isBypassing()
//     so a Discard here does not ask a second time there.
//   - App.jsx's navigate() and a beforeunload handler consult
//     hasDirtyDialog() so leaving the page asks too.
//
// A "backdrop" is any element with the .modal-overlay / .nx-tasks-portal
// class or [data-nx-backdrop], or any fixed-position element the size of
// the viewport - which is how every inline-styled overlay in the app is
// built, so no popup has to opt in.
//
// What a popup may say about itself:
//   data-nx-dirty   it has unsaved work the fields cannot show (a picked KPI)
//   data-nx-asks    it asks about that work itself, and can offer to save it:
//                   the backdrop, Escape and X are left to it. On a button:
//                   its own handler asks (guard.requestClose). "all": every
//                   way out of it does (the task and the ticket sheet)
//   data-nx-keeps   on a Done or Close that loses nothing (a picker's Done, a
//                   section folded away): never asked about
//
// Two things a backdrop is NOT (11/17/2026):
//   - a popup that is closed but still in the page (the bell's panel on a
//     phone: full screen, `inert`, slid off the side). It is not open, and
//     what was typed in it went with the close - see isShut().
//   - a layer that takes Escape for itself, above the popup: the shared
//     confirm dialog, a picker menu, the calendar, the attachment viewer, a
//     sheet's own "Save your changes?" card. Each carries
//     [data-nx-esc-layer]; while one is open the Escape is its own and this
//     guard stands down (it used to ask about the popup UNDER the layer, and
//     left the layer open).

import { noteReach, noteInput, notePick, noteSavePress, noteCancel, savesUnderWay, hasEdits, dropEdits, editedPopups } from './dialogEdits';

const BACKDROP_SEL = '.modal-overlay, .nx-tasks-portal, [data-nx-backdrop]';
const NOGUARD_SEL = '[data-nx-noguard], input[type="search"], [role="searchbox"], input[type="checkbox"][data-nx-filter]';
// A menu open over the dialog (components/AnchoredMenu.jsx) or any other layer
// that owns its Escape.
const ESC_LAYER_SEL = '.nx-anchored:not(.is-closing), [data-nx-esc-layer]';

let bypass = false;
let pending = null; // { resolve(boolean) }
const subs = new Set();

// A fresh object each time, so a subscriber re-renders when what is unsaved changes.
function emit() { const p = pending && { ...pending }; subs.forEach(fn => fn(p)); }

export function subscribe(fn) { subs.add(fn); fn(pending); return () => subs.delete(fn); }
export function isBypassing() { return bypass; }

function isViewportFixed(el) {
  const cs = getComputedStyle(el);
  if (cs.position !== 'fixed') return false;
  const r = el.getBoundingClientRect();
  return r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2;
}
function isBackdrop(el) {
  return el instanceof Element && (el.matches(BACKDROP_SEL) || isViewportFixed(el));
}
function backdropOf(el) {
  let n = el instanceof Element ? el : null;
  // A drawer whose dimmed page is a sibling, not its parent: the panel is the popup.
  let panel = null;
  while (n && n !== document.body) {
    if (isBackdrop(n)) return n;
    if (!panel && n.matches('[role="dialog"][aria-modal="true"]')) panel = n;
    n = n.parentElement;
  }
  return panel;
}
function isSearchLike(el) {
  if (!(el instanceof Element)) return false;
  if (el.closest(NOGUARD_SEL)) return true;
  const ph = (el.getAttribute('placeholder') || '').trim().toLowerCase();
  return ph.startsWith('search') || ph.startsWith('filter') || ph.startsWith('find');
}

// Closed or hidden, though still in the page. `inert` put there by the sheet
// stack (lib/sheetStack.js, [data-nx-under]) is a sheet waiting under another
// one - still open, its work still unsaved.
function isShut(el) {
  if (el.closest('[inert]:not([data-nx-under]):not([data-nxlk]), [hidden]')) return true;
  const cs = getComputedStyle(el);
  return cs.display === 'none' || cs.visibility === 'hidden';
}
// Still in the page and open. A shut one drops its mark: reopened, it starts clean.
function isOpen(el) {
  if (!el.isConnected) return false;
  if (!isShut(el)) return true;
  el.removeAttribute('data-nx-dirty');
  dropEdits(el);
  return false;
}

// The topmost backdrop on screen: last in document order among the known
// ones still attached and open (portals append to body, so document order is
// stack order for every shell in the app).
function topmost() {
  const all = [...document.querySelectorAll(BACKDROP_SEL), ...editedPopups()].filter(isOpen);
  if (!all.length) return null;
  all.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  // The prompt itself sits on top while it is open; look under it.
  return all.reverse().find(el => !el.hasAttribute('data-nx-prompt')) || null;
}
// Does this popup (its backdrop element) hold work that closing would lose?
export function dialogIsDirty(el) {
  return !!el && (el.hasAttribute('data-nx-dirty') || hasEdits(el));
}
// The person chose to lose what is typed but the popup stays (a 1:1 moving to
// another meeting): nothing is owed any more.
export function dropWork() { dropEdits(topmost()); }
export function hasDirtyDialog() { return dialogIsDirty(topmost()); }

// A shared picker that is not a form field (DateField, PersonSelect) tells the
// popup it sits in what was picked.
export function noteEdit(el, before, after) {
  if (!(el instanceof Element) || isSearchLike(el)) return;
  const bd = backdropOf(el);
  if (bd && !ownsItself(bd)) notePick(bd, el, before, after);
}

// Inline forms with unsaved work - the Settings groups (lib/groupDirty.js):
// no backdrop to watch, so the shell says so itself. Leaving the page or
// the module asks for them too; a backdrop click or Escape is not theirs.
// `meta` says what is unsaved, for the prompt: `labels` (the group titles)
// and `save` (resolves true once it all saved - lib/groupDirty.js), so the
// prompt can name the forms and offer Save and Leave.
const inlineDirty = new Map();
export function setInlineDirty(key, dirty, meta = null) {
  if (dirty) inlineDirty.set(key, meta || {}); else inlineDirty.delete(key);
  if (pending) emit();
}
export function hasUnsavedWork() { return hasDirtyDialog() || inlineDirty.size > 0 || !!leaveAsk; }

// What the plain prompt can say about the unsaved work: the names of the
// inline forms, and one save for them all - only when nothing else (a dirty
// popup, a screen's own guard) is unsaved and every form can save itself.
// A dirty popup is what the prompt is about when one is open: then it names
// nothing and offers no save, and its Discard leaves the forms alone.
// `discard` lets a form drop its draft for real (the Settings groups remount)
// when the person discards on the way out.
export function unsavedSummary() {
  if (hasDirtyDialog() || leaveAsk) return { labels: [], save: null, discard: null };
  const entries = [...inlineDirty.values()];
  const labels = [...new Set(entries.flatMap(m => m.labels || []))];
  const saves = entries.map(m => m.save);
  const save = entries.length && saves.every(s => typeof s === 'function')
    ? async () => {
      try { return (await Promise.all(saves.map(s => s()))).every(r => r === true); } catch { return false; }
    }
    : null;
  const discard = entries.some(m => typeof m.discard === 'function') ? () => entries.forEach(m => m.discard?.()) : null;
  return { labels, save, discard };
}

// The browser's Back / Forward with unsaved work (App.jsx's popstate): the
// address has already moved, so step back to the entry we were on, ask, and
// on Discard (or a save that landed) step again to where the person was
// going - that second popstate goes through. The way back is `history.go`
// by the entries' `depth` (App.jsx stamps it), so the other direction's
// history and the entry's own address (a later replaceState) survive; an
// entry without a depth is pushed back instead. `rememberEntry` notes the
// entry on screen after every move.
let lastEntry = null;
let leavingPop = false;   // the step after Discard: goes through
let returning = false;    // the step back to the entry on screen: swallowed
let guarding = false;     // a question from Back is open
let stayHere = null;      // does the new address keep every form mounted?
export function rememberEntry() {
  if (typeof window === 'undefined') return;
  lastEntry = { state: window.history.state, url: window.location.href };
}
// A screen whose forms survive some moves (Settings: another group of the
// same subject and scope only scrolls) says so, and those moves never ask.
export function setPopStay(fn) { stayHere = fn || null; }
const depthOf = (st) => (st && Number.isFinite(st.depth) ? st.depth : null);
export function guardPopstate(e, apply) {
  if (returning) { returning = false; return false; }
  // A pop that keeps the path (a popup's own entry, lib/useBackToClose.js)
  // never asks here - the same rule as a screen's own guard (usePopGuard).
  const samePath = !!lastEntry && new URL(lastEntry.url).pathname === window.location.pathname;
  if (leavingPop || !lastEntry || !hasUnsavedWork() || samePath || stayHere?.()) {
    leavingPop = false;
    apply(e);
    rememberEntry();
    return true;
  }
  const from = depthOf(lastEntry.state), to = depthOf(e?.state);
  const steps = from != null && to != null && from !== to ? to - from : 0;
  if (steps) { returning = true; window.history.go(-steps); }
  else window.history.pushState(lastEntry.state, '', lastEntry.url);
  // One question at a time: a second Back while one is open (this one, or a
  // screen's own prompt) only puts the entry back.
  if (guarding || (typeof document !== 'undefined' && document.querySelector('[data-nx-prompt]'))) return false;
  guarding = true;
  askToLeave().then(ok => {
    guarding = false;
    if (!ok) return;
    leavingPop = true;
    window.history.go(steps || -1);
  });
  return false;
}

// A screen with its own Save / Keep Editing / Discard prompt (the shift
// schedule's unshared drafts, Neil Oct 28 2026) registers how to ask; leaving
// asks it instead of the plain prompt. `fn` resolves true to leave.
let leaveAsk = null;
export function setLeaveGuard(fn) { leaveAsk = fn || null; }

// Browser Back and Forward with work to lose: App's popstate listener asks here
// before it moves the screen. It cannot be a second listener: Chrome runs a
// window's popstate listeners in the order they were added, capture or not, so
// App's would go first and unmount the screen trying to stop it. `fn` gets the
// event and returns true when it dealt with the pop.
let popGuard = null;
export function setPopGuard(fn) { popGuard = fn || null; }
export function runPopGuard(e) { return !!popGuard?.(e); }
export function askToLeave() {
  return hasDirtyDialog() || inlineDirty.size > 0 || !leaveAsk ? confirmDiscard() : leaveAsk();
}

// Ask the person. Resolves true to discard (proceed), false to keep editing.
export function confirmDiscard() {
  if (pending) return pending.promise;
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  pending = { promise, summary: unsavedSummary, resolve: (v) => { pending = null; emit(); resolve(v); } };
  emit();
  return promise;
}

// An Escape layer answers for itself (the shared prompt asks about its own
// typed text): it is never this guard's to ask about.
const ownsItself = (bd) => bd.hasAttribute('data-nx-prompt') || bd.hasAttribute('data-nx-esc-layer');

function markDirty(e) {
  if (isSearchLike(e.target)) return;
  const bd = backdropOf(e.target);
  if (bd && !ownsItself(bd)) noteInput(bd, e.target);
}

// The button under a press that closes its popup without saving: Done, Close or
// the X (which is named Close - scripts/check-close-buttons.mjs). A Done inside
// a menu or a picker closes that, not the popup; one that sends the form saves.
const LEAVES = /^(done|close)$/i;
function nameOf(b) {
  return (b.getAttribute('aria-label') || b.textContent || b.getAttribute('title') || '').trim();
}
function leaveButton(target) {
  const b = target instanceof Element ? target.closest('button, [role="button"]') : null;
  if (!b || b.disabled || !LEAVES.test(nameOf(b)) || b.closest('[data-nx-keeps]')) return null;
  if (b.type === 'submit' && b.form) return null;
  return b.closest(`${ESC_LAYER_SEL}, [role="menu"], [role="listbox"]`) ? null : b;
}
const SAVES = /^(save|update|submit)/i;   // no \b: a LoadingButton holds all its labels at once
const CANCELS = /^(cancel|discard)/i;
function noteSave(target) {
  const b = target instanceof Element ? target.closest('button, [role="button"]') : null;
  const name = b ? nameOf(b) : '';
  const bd = SAVES.test(name) || CANCELS.test(name) ? backdropOf(b) : null;
  if (bd) (CANCELS.test(name) ? noteCancel : noteSavePress)(bd);
}
function onSubmitCapture(e) { const bd = backdropOf(e.target); if (bd) noteSavePress(bd); }

// Where the press behind a click began. A text selection dragged out of the
// popup and let go on the backdrop arrives as a click ON the backdrop (the
// browser sends it to the common ancestor); nobody meant to close anything.
let pressOn = null;
function onPressCapture(e) {
  pressOn = e.target;
  noteReach(e.target);
  if (bypass || e.button !== 0) return;
  // A popup that closes on the press itself (onMouseDown on its backdrop) would
  // be gone before the click could ask: the press stops here, the click asks.
  const bd = scrimOf(e.target);
  if (bd && dialogIsDirty(bd) && !leftToItself(bd) && bd === topmost()) e.stopPropagation();
}
// The backdrop a press landed on: the backdrop itself, or the empty layer some
// shells draw inside it as the dimmed page ([data-nx-scrim]).
function scrimOf(el) {
  if (!(el instanceof Element)) return null;
  if (el.hasAttribute('data-nx-scrim')) return backdropOf(el.parentElement);
  return isBackdrop(el) ? el : null;
}
// It asks about its own unsaved work, and has some.
const leftToItself = (bd) => bd.hasAttribute('data-nx-asks');

function onClickCapture(e) {
  const from = pressOn;
  pressOn = null;
  if (bypass || e.button !== 0) return;
  noteSave(e.target);
  const leave = leaveButton(e.target);
  const bd = leave ? backdropOf(leave) : scrimOf(e.target);
  if (!bd || bd.hasAttribute('data-nx-prompt') || !dialogIsDirty(bd) || bd !== topmost()) return;
  if (leave ? leave.hasAttribute('data-nx-asks') || bd.getAttribute('data-nx-asks') === 'all' : leftToItself(bd)) return;
  e.stopPropagation();
  e.preventDefault();
  // A drag that began inside the popup: dropped, with nothing to ask.
  if (!leave && from instanceof Node && from !== e.target && bd.contains(from)) return;
  const on = leave || e.target;
  confirmDiscard().then(ok => {
    if (!ok || !on.isConnected) return;
    bypass = true;
    try {
      if (leave) { leave.click(); return; }
      on.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      if (on.isConnected) on.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    } finally { bypass = false; }
  });
}

function onKeyCapture(e) {
  if (bypass || e.key !== 'Escape') return;
  // A menu open over the dialog (components/AnchoredMenu.jsx - the phone New
  // Task's Add menu, a row's ... menu) takes this Escape for itself: it closes
  // the menu, not the dialog, so there is nothing to ask about (11/15/2026).
  // The same for every other layer above the popup (ESC_LAYER_SEL).
  if (document.querySelector(ESC_LAYER_SEL)) return;
  const top = topmost();
  if (!top || !dialogIsDirty(top) || leftToItself(top)) return;
  e.stopImmediatePropagation();
  e.preventDefault();
  confirmDiscard().then(ok => {
    if (!ok || !top.isConnected) return;
    bypass = true;
    try {
      // Replayed from inside the dialog so React's own handlers see it
      // (they listen on the portal / root container), then it bubbles on to
      // the document and window listeners the shells use.
      const from = top.querySelector('input, textarea, select, button, [tabindex]') || top;
      from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    } finally { bypass = false; }
  });
}

function onBeforeUnload(e) {
  if (!hasUnsavedWork() && !savesUnderWay()) return;
  e.preventDefault();
  e.returnValue = '';
}

let installed = false;
export function installDialogGuard() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('input', markDirty, true);
  document.addEventListener('change', markDirty, true);
  document.addEventListener('focusin', (e) => noteReach(e.target), true);
  document.addEventListener('submit', onSubmitCapture, true);
  document.addEventListener('mousedown', onPressCapture, true);
  document.addEventListener('click', onClickCapture, true);
  window.addEventListener('keydown', onKeyCapture, true);
  window.addEventListener('beforeunload', onBeforeUnload);
}
