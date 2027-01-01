// The one PDF page drawer for Nexus Sign: the send wizard's field editor, the
// signing screen, the envelope panel and the Document Builder's Preview all
// draw pages with it, so a page looks the same wherever it is shown and in
// every browser (it lived inside ESign.jsx until 12/01/2026).
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Spinner } from '../AsyncState';
import { useReducedMotion } from '../../lib/motion';
import { drawPage, inTurn, scaleFor, scrollerOf } from './pageDrawer';

// The web and email links on a page, as fractions of it. pdf.js gives `url` only
// for a safe address; anything else stays plain ink.
async function pageLinks(page) {
  const vp = page.getViewport({ scale: 1 });
  const found = await page.getAnnotations().catch(() => []);
  return found.filter(a => a.subtype === 'Link' && a.url).map(a => {
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
    return { url: a.url, x: Math.min(x1, x2) / vp.width, y: Math.min(y1, y2) / vp.height,
      w: Math.abs(x2 - x1) / vp.width, h: Math.abs(y2 - y1) / vp.height };
  });
}

// ── PDF renderer (pdfjs) - takes a File OR a URL; overlay via render-prop ─────
// Passing the File's bytes directly (not fetch(blobUrl)) sidesteps CSP blocks
// on blob: fetches - the "Failed to fetch" bug in v1.
// `labels={false}` drops the "Page 2 of 5" line over each page for a caller
// that says it in its own toolbar from `onPageInView(index, count)` - over the
// first page that line sat under the field editor's zoom buttons (12/01/2026).
// `links` makes the page's own links open (signing only: in an editor they
// would take the click that places a field). `firstPage` / `totalPages` number
// a packet's documents as one run, the way its contents page does.
export function PdfDoc({ url, file, zoom = 1, renderOverlay, onPageSeen, onPageCount, labels = true, onPageInView, maxWidth = 980, links = false, firstPage = 1, totalPages = 0 }) {
  const reduce = useReducedMotion();
  // The page most in view, for onPageInView: one observer over every page.
  const pageEls = useRef([]);
  const inViewCb = useRef(onPageInView);
  useEffect(() => { inViewCb.current = onPageInView; });
  const [pages, setPages] = useState(null);     // [{ w, h, links }] - every page's place and shape, drawn or not
  const [shown, setShown] = useState({});       // page index -> its picture's address, or 'failed'
  const [error, setError] = useState('');
  // Which pages were actually SCROLLED INTO VIEW, drawn. The certificate may
  // only say "all pages viewed before signing" if that really happened, so this
  // watches the rendered elements rather than assuming a signature implies reading.
  const seenRef = useRef(new Set());
  const inSight = useRef(new Set());
  const seenCb = useRef(onPageSeen);
  useEffect(() => { seenCb.current = onPageSeen; });
  // The loaded document and what is drawn of it (pageDrawer.js): only the pages
  // near the screen, each again with more pixels once it is shown larger, so
  // the words stay sharp for someone who pinched in to read them (Neil, 12/10/2026).
  const pdfRef = useRef(null);
  const drawn = useRef(new Map());              // page index -> { scale, free }
  const near = useRef(new Set());
  const zoomRef = useRef(zoom);
  const noteSeen = useCallback((i, total) => {
    if (!seenCb.current || seenRef.current.has(i) || !inSight.current.has(i) || !drawn.current.has(i)) return;
    seenRef.current.add(i);
    seenCb.current(i, total);
  }, []);
  const pagesRef = useRef(null);
  const draw = useCallback((i) => {
    const pdf = pdfRef.current;
    const page = pagesRef.current?.[i];
    if (!pdf || !page) return;
    const wanted = () => scaleFor(page, pageEls.current[i]?.offsetWidth || 0, window.devicePixelRatio || 1, zoomRef.current);
    const enough = () => (drawn.current.get(i)?.scale || 0) * 1.1 >= wanted();
    if (enough()) return;
    inTurn(async () => {
      // Its turn came late: scrolled past, drawn meanwhile, or another document is on.
      if (pdfRef.current !== pdf || !near.current.has(i) || enough()) return;
      const scale = wanted();
      const made = await drawPage(pdf, i + 1, scale);
      if (pdfRef.current !== pdf || !near.current.has(i)) { made.free(); return; }
      const old = drawn.current.get(i);
      drawn.current.set(i, { scale, free: made.free });
      setShown(s => ({ ...s, [i]: made.url }));
      if (old) setTimeout(old.free, 1000);       // once the sharper picture is up
      noteSeen(i, pagesRef.current.length);
    }).catch(() => { if (pdfRef.current === pdf && !drawn.current.has(i)) setShown(s => ({ ...s, [i]: 'failed' })); });
  }, [noteSeen]);

  useEffect(() => {
    let live = true;
    let task = null;
    const mine = drawn.current, close = near.current, sight = inSight.current, seen = seenRef.current;
    pdfRef.current = null;
    (async () => {
      try {
        // Legacy build (11/12/2026): the modern one needs browser functions an
        // older phone lacks, and the signer saw an error instead of the page.
        // scripts/check-pdfjs-legacy.mjs keeps every import on it.
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
        const buf = file ? await file.arrayBuffer() : await (await fetch(url)).arrayBuffer();
        task = pdfjs.getDocument({ data: buf });
        const pdf = await task.promise;
        const out = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const vp = page.getViewport({ scale: 1 });
          out.push({ w: vp.width, h: vp.height, links: links ? await pageLinks(page) : [] });
        }
        if (live) { pdfRef.current = pdf; pagesRef.current = out; setPages(out); onPageCount?.(out.length); }
      } catch (e) { if (live) setError(e?.message || 'Could not render the PDF.'); }
    })();
    return () => {
      live = false;
      pdfRef.current = null; pagesRef.current = null;
      for (const d of mine.values()) d.free();
      mine.clear(); close.clear(); sight.clear(); seen.clear();
      setPages(null); setShown({}); setError('');
      // After a page still being drawn, so it never draws from a document already gone.
      inTurn(() => task?.destroy?.()).catch(() => {});
    };
  }, [url, file, links]);   // eslint-disable-line react-hooks/exhaustive-deps -- onPageCount is a new function each render

  const pageCount = pages ? pages.length : 0;
  // Near the screen: about a screen above and below what is on it.
  useEffect(() => {
    if (!pageCount) return undefined;
    const els = pageEls.current.slice(0, pageCount);
    if (typeof IntersectionObserver === 'undefined') {
      els.forEach((el, i) => { near.current.add(i); inSight.current.add(i); draw(i); });
      return undefined;
    }
    const at = new Map(els.map((el, i) => [el, i]));
    const io = new IntersectionObserver((entries) => {
      const gone = [];
      for (const e of entries) {
        const i = at.get(e.target);
        if (e.isIntersecting) { near.current.add(i); draw(i); continue; }
        near.current.delete(i);
        if (drawn.current.has(i)) { drawn.current.get(i).free(); drawn.current.delete(i); gone.push(i); }
      }
      if (gone.length) setShown(s => Object.fromEntries(Object.entries(s).filter(([k]) => !gone.includes(Number(k)))));
    }, { root: scrollerOf(els[0]), rootMargin: '100% 0px' });
    // What counts as read: a third of the page in sight, and its words drawn.
    const eyes = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const i = at.get(e.target);
        if (e.isIntersecting) { inSight.current.add(i); noteSeen(i, pageCount); } else inSight.current.delete(i);
      }
    }, { threshold: 0.35 });
    els.forEach((el) => { if (el) { io.observe(el); eyes.observe(el); } });
    return () => { io.disconnect(); eyes.disconnect(); };
  }, [pageCount, draw, noteSeen]);
  // Shown larger: the pages near the screen again, once the pinch has settled.
  useEffect(() => {
    zoomRef.current = zoom;
    if (!pageCount || zoom <= 1) return undefined;
    const t = setTimeout(() => { [...near.current].sort((a, b) => a - b).forEach(draw); }, 250);
    return () => clearTimeout(t);
  }, [zoom, pageCount, draw]);
  useEffect(() => {
    if (!pageCount || !inViewCb.current || typeof IntersectionObserver === 'undefined') return undefined;
    const share = new Map();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) share.set(e.target, e.isIntersecting ? e.intersectionRatio : 0);
      let best = 0, top = -1;
      pageEls.current.forEach((el, i) => { const r = share.get(el) || 0; if (el && r > top) { top = r; best = i; } });
      inViewCb.current?.(best, pageCount);
    }, { threshold: [0, 0.25, 0.5, 0.75, 1] });
    pageEls.current.slice(0, pageCount).forEach((el) => { if (el) io.observe(el); });
    inViewCb.current?.(0, pageCount);
    return () => io.disconnect();
  }, [pageCount]);

  if (error) return <div style={{ fontSize: 13, color: 'hsl(var(--color-red))', padding: 16, display: 'flex', gap: 8, alignItems: 'center' }}><AlertTriangle size={15} /> {error}</div>;
  if (!pages) return (
    <div style={{ padding: 40, textAlign: 'center', color: 'var(--muted)' }}>
      <Spinner size="section" />
      <div style={{ fontSize: 12, marginTop: 10 }}>Rendering document…</div>
      {/* An indeterminate bar, not a bare spinner: "everything has a loading
          bar on it, so you're not just looking at an empty screen." */}
      <div style={{ margin: '12px auto 0', width: 220, height: 3, borderRadius: 2, background: 'var(--line)', overflow: 'hidden' }}>
        <div style={{ width: '38%', height: '100%', borderRadius: 2, background: 'var(--pine, #166534)',
          ...(reduce ? { transform: 'translateX(82%)', animation: 'nxl-breathe 2s ease-in-out infinite' } : { animation: 'nexus-sign-slide 1.15s cubic-bezier(.65,0,.35,1) infinite' }) }} />
      </div>
      <style>{'@keyframes nexus-sign-slide{0%{transform:translateX(-100%)}100%{transform:translateX(320%)}}'}</style>
    </div>
  );
  return (
    <div style={{ display: 'grid', gap: 26, justifyItems: 'center' }}>
      {pages.map((p, i) => (
        <div key={i}
          ref={el => { pageEls.current[i] = el; }}
          style={{ position: 'relative', width: `${Math.round(zoom * 100)}%`, maxWidth, boxShadow: '0 2px 12px rgba(0,0,0,0.14)', borderRadius: 4, background: '#fff' }}>
          {/* The page keeps its exact shape before it is drawn and after it is let go, so nothing on it ever moves. */}
          <div style={{ width: '100%', aspectRatio: `${p.w} / ${p.h}`, position: 'relative' }} aria-busy={!shown[i] || undefined}>
            {shown[i] === 'failed' ? (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, fontSize: 13, color: '#374151' }}>
                This page could not be drawn.
                <button type="button" className="secondary-btn" onClick={() => { setShown(s => { const n = { ...s }; delete n[i]; return n; }); draw(i); }}>Try Again</button>
              </div>
            ) : shown[i] ? <img src={shown[i]} alt={`Page ${i + 1}`} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', borderRadius: 4 }} draggable={false} /> : null}
          </div>
          {(p.links || []).map((l, k) => (
            <a key={k} href={l.url} target="_blank" rel="noopener noreferrer" title={l.url} aria-label={`Open ${l.url}`}
              style={{ position: 'absolute', left: `${l.x * 100}%`, top: `${l.y * 100}%`, width: `${l.w * 100}%`, height: `${l.h * 100}%` }} />
          ))}
          {renderOverlay?.(i)}
          {labels && <span style={{ position: 'absolute', top: -19, right: 2, fontSize: 11, color: 'var(--muted)', fontWeight: 600 }}>Page {firstPage + i} of {totalPages || pages.length}</span>}
        </div>
      ))}
    </div>
  );
}

export default PdfDoc;
