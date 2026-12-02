// Print a PDF that is already in hand (Neil, 12/01/2026: the Document
// Builder's Preview draws its own pages now, so Print can no longer lean on
// the browser's PDF viewer in the page). The bytes go to a hidden frame and
// the browser's own print dialog opens on them - what prints is the file,
// not a picture of the screen. A touch browser, or one that will not print a
// framed PDF, opens it in a new tab instead, where its own Print is.
export function printPdf(blobOrBytes) {
  const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  // The frame and the address have to outlive the print dialog; ten minutes is longer than anyone leaves one open.
  const KEEP = 600000;
  const later = () => setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* already gone */ } }, KEEP);
  const tab = () => { try { window.open(url, '_blank', 'noopener'); } catch { /* the person can still download it */ } later(); };
  const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  if (touch) { tab(); return 'tab'; }
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('title', 'Print');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.onload = () => {
    try { frame.contentWindow.focus(); frame.contentWindow.print(); }
    catch { tab(); }
    setTimeout(() => { frame.remove(); }, KEEP);
    later();
  };
  frame.src = url;
  document.body.appendChild(frame);
  return 'frame';
}
