// Open one request in Approvals from another screen (the Shift Planner's
// requests strip, 11/04/2026; an email's Approve / Reject link, 12/09/2026 -
// lib/mailLink.js): the row's key waits here for one visit, and Approvals
// reviews that row once its list has loaded. Memory only - never storage -
// so a stale key cannot follow anyone around.
//
// `rowKey` may be a list: the first one the loaded list holds is opened (a
// time off request is `time_off:<id>` for its manager and `time_off_hr:<id>`
// for HR's second approval).
let pending = null;   // { keys, at }
const TTL_MS = 60_000;
const listeners = new Set();

export function openApproval(rowKey, group = '') {
  const keys = (Array.isArray(rowKey) ? rowKey : [rowKey]).filter(Boolean);
  pending = keys.length ? { keys, at: Date.now() } : null;
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'dashboard', sub: group ? `approvals:${group}` : 'approvals' } }));
  // Approvals may already be on screen with its list loaded (the email link
  // lands there): tell it to look again.
  listeners.forEach((fn) => { try { fn(); } catch { /* one listener never stops the rest */ } });
}

/** Called after openApproval; returns the unsubscribe. */
export function onApprovalFocus(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// The waiting key when `has(key)` - the loaded list holds it - then gone.
// A key the list does not hold (decided meanwhile) is dropped once stale.
export function takeApprovalFocus(has) {
  if (!pending) return '';
  if (Date.now() - pending.at > TTL_MS) { pending = null; return ''; }
  const key = pending.keys.find((k) => has(k));
  if (!key) return '';
  pending = null;
  return key;
}
