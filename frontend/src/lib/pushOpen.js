// A tapped notification, opened inside the Nexus that is already running
// (01/01/2027). public/sw.js used to load the page again at the new address,
// which threw away whatever was being written; now it asks the open window
// first (`nexus:open`, answered over the message's own port) and loads the
// page only when nobody answers.
//
// Every move here goes through the app's own unsaved-work question
// (lib/dialogGuard.js). A task or a ticket opens the way the bell opens it (App
// asks before it leaves), a plain screen as one step of browser history. With
// something unsaved it is asked about here first, and Discard loads the address
// - there is nothing left to lose. An address with its own query (a Time Sheet
// to submit) is read by its screen only as the page loads, so that one is left
// to the worker.
import { askToLeave, hasUnsavedWork } from './dialogGuard';
import { setPendingOpen } from './pendingOpen';

const fire = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

/** Open a Nexus address in this window. False when it is not ours to open
 *  (signed out, another site): the worker then loads the page. */
export function openHere(address, load = (href) => window.location.assign(href)) {
  let url;
  try { url = new URL(address, window.location.origin); } catch { return false; }
  // #nx-main is the signed-in app; a sign-in screen has nobody listening.
  if (url.origin !== window.location.origin || !document.getElementById('nx-main')) return false;
  const first = url.pathname.split('/')[1] || '';
  const task = url.searchParams.get('task');
  if (task && first === 'tasks') {
    setPendingOpen('task', task);
    fire('nexus:navigate', { view: 'tasks', sub: 'mine' });
    setTimeout(() => fire('nexus:open-task', { taskId: task }), 0);
    return true;
  }
  const ticket = url.searchParams.get('ticket');
  if (ticket && (first === 'tickets' || first === 'help-center')) {
    setPendingOpen('ticket', ticket);
    fire('nexus:navigate', { view: first === 'tickets' ? 'tickets' : 'support' });
    setTimeout(() => fire('nexus:open-ticket', { ticketId: ticket }), 0);
    return true;
  }
  const to = `${url.pathname}${url.hash}`;
  if (!url.search && to === `${window.location.pathname}${window.location.hash}`) return true;
  if (hasUnsavedWork()) {
    askToLeave().then((ok) => { if (ok) load(url.href); });
    return true;
  }
  if (url.search) return false;
  const state = { depth: (window.history.state?.depth || 0) + 1, fromLabel: null };
  window.history.pushState(state, '', to);
  window.dispatchEvent(new PopStateEvent('popstate', { state }));
  return true;
}

let listening = false;
/** Once per page (lib/pwa.js, with the worker's registration). */
export function listenForOpens() {
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : null;
  if (listening || !sw?.addEventListener) return;
  listening = true;
  sw.addEventListener('message', (e) => {
    if (e.data?.type !== 'nexus:open') return;
    let ok = false;
    try { ok = openHere(e.data.url); } catch { /* the worker loads the page instead */ }
    e.ports?.[0]?.postMessage({ ok });
  });
  sw.startMessages?.();
}
