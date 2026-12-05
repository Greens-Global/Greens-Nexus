// "The papers of this record" (Neil, 12/05/2026 - filing that follows the
// record). A job, a property or a person opens the Documents library showing
// only what is about it: its envelopes, its documents and its form entries.
// The same two-part handoff a document uses (lib/pendingOpen.js): the note
// serves a library still loading, the event one already on screen.
import { setPendingOpen } from './pendingOpen';
import { safeRef } from './recordKinds';

export const PAPERS_KIND = 'papers-about';
export const PAPERS_EVENT = 'nexus:papers-about';

export function openPapers(ref) {
  const r = safeRef(ref);
  if (!r) return;
  setPendingOpen(PAPERS_KIND, r);
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'documents', sub: 'documents-browse' } }));
  setTimeout(() => window.dispatchEvent(new CustomEvent(PAPERS_EVENT, { detail: { ref: r } })), 0);
}
