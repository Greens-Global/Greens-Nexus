// Record link refs (Neil, 11/06-07/2026): `<kind>:<id>` as a [[ chip stores it
// in data-ref. Kept apart from notes/recordLink.jsx (the editor node) so
// plain renderers (tasks/lib.js sanitizeRichHtml) can check a ref without
// pulling the editor into their bundle.
// The kinds are the ONE list in lib/recordKinds.js (12/05/2026) - the pattern
// is built there, never spelled here.
import { safeRef, recordHref } from './recordKinds';
export { safeRef, recordHref };

// A chip outside an editor (a task comment, a ticket note - sanitized HTML) is
// a plain <a data-type="recordLink" data-ref> with no href; one listener on
// the document opens it. Installed the first time such HTML is rendered.
let clicksOn = false;
export function listenForRecordLinkClicks() {
  if (clicksOn || typeof document === 'undefined') return;
  clicksOn = true;
  const open = (e) => {
    if (e.type === 'keydown' && e.key !== 'Enter') return;
    const a = e.target?.closest?.('a[data-type="recordLink"][data-ref]');
    if (!a || a.closest('.ProseMirror')) return;   // an editor's chip opens itself
    const ref = safeRef(a.getAttribute('data-ref'));
    if (!ref) return;
    e.preventDefault();
    import('../notes/recordLink').then((m) => m.openRecord(ref));
  };
  // Capture: a sheet's panel stops its clicks from bubbling (so they never
  // read as a click outside it), and a chip sits inside those panels.
  document.addEventListener('click', open, true);
  document.addEventListener('keydown', open, true);
}

/** `html` with every record chip turned back into its plain words. */
export const unlinkRecords = (html) => String(html || '').replace(/<a\b[^>]*data-type="recordLink"[^>]*>([\s\S]*?)<\/a>/g, '$1');
