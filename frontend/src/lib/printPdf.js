// Print a PDF that is already in hand (Neil, 12/01/2026: the Document
// Builder's Preview draws its own pages now, so Print can no longer lean on
// the browser's PDF viewer in the page). The bytes go to a hidden frame and
// the browser's own print dialog opens on them - what prints is the file,
// not a picture of the screen. A touch browser, or one that will not print a
// framed PDF, opens it in a new tab instead, where its own Print is.
import { openTabNow } from './openFile';
import { isTouchScreen } from './touch';

// The frame and the address have to outlive the print dialog; ten minutes is longer than anyone leaves one open.
const KEEP = 600000;

/** `source`: a Blob, the bytes, or a FUNCTION that makes either. A PDF that
 *  still has to be made is passed as the function, straight from the tap:
 *  Safari opens the tab only while the tap is being handled (phone review,
 *  01/01/2027). With a function the answer is a promise, and what the
 *  function threw is thrown. */
export function printPdf(source) {
  const tab = isTouchScreen() ? openTabNow() : null;
  if (typeof source !== 'function') return send(source, tab);
  return (async () => {
    try { return send(await source(), tab); } catch (e) { tab?.close(); throw e; }
  })();
}

function send(blobOrBytes, tab) {
  const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const later = () => setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* already gone */ } }, KEEP);
  const inTab = () => { (tab || openTabNow()).go(url); later(); };
  if (tab) { inTab(); return 'tab'; }
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('title', 'Print');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.onload = () => {
    try { frame.contentWindow.focus(); frame.contentWindow.print(); }
    catch { inTab(); }
    setTimeout(() => { frame.remove(); }, KEEP);
    later();
  };
  frame.src = url;
  document.body.appendChild(frame);
  return 'frame';
}
