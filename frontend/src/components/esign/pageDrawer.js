// Which pages of a PDF are drawn, and how large (phone review, 01/01/2027).
// A page used to be drawn once for the whole document and again, every page
// of every document in the packet at the same time, at each pinch - tens of
// megabytes a page on a phone, which could lose the tab in the middle of
// signing. Now only the pages near the screen are drawn, ONE at a time across
// every document on it, and a page far behind is let go until it is near again.

export const BASE_SCALE = 1.6;
const MAX_PX = 3200;          // the widest a page is ever drawn, in pixels
const MAX_AREA = 16000000;    // an iPhone refuses a canvas past about 16.7 million pixels

/** The scale to draw a page `page` ({ w, h } at scale 1) at, shown `wide` CSS
 *  pixels wide on a screen of `dpr`. At 100% it is the base; past it, in half
 *  steps, sharp enough for the words someone pinched in to read. */
export function scaleFor(page, wide, dpr = 1, zoom = 1) {
  const most = Math.min(MAX_PX / page.w, Math.sqrt(MAX_AREA / (page.w * page.h)));
  const want = zoom > 1 && wide ? Math.ceil((wide * dpr / page.w) * 2) / 2 : 0;
  return Math.min(Math.max(want, BASE_SCALE), most);
}

// One canvas at a time, whoever asks.
let last = Promise.resolve();
export function inTurn(job) {
  const run = last.then(job);
  last = run.catch(() => {});
  return run;
}

/** Page `n` (from 1) as an address an <img> takes. `free` lets go of it. */
export async function drawPage(pdf, n, scale) {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = vp.width; canvas.height = vp.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This device is out of room for pictures.');
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    // A larger drawing goes as a JPEG: a PNG of a page this size is several megabytes.
    const jpeg = scale > BASE_SCALE;
    const blob = canvas.toBlob ? await new Promise((r) => canvas.toBlob(r, jpeg ? 'image/jpeg' : 'image/png', jpeg ? 0.92 : undefined)) : null;
    if (blob) { const url = URL.createObjectURL(blob); return { url, free: () => URL.revokeObjectURL(url) }; }
    return { url: jpeg ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL(), free() {} };
  } finally {
    canvas.width = 0; canvas.height = 0;   // the iPhone counts a canvas until its pixels are gone
    page.cleanup?.();
  }
}

/** What scrolls `el`, or null for the window: only inside it does "near the screen" reach past its edge. */
export function scrollerOf(el) {
  for (let n = el?.parentElement; n && n !== document.body; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return null;
}
