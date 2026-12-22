// The one PDF page drawer for Nexus Sign: the send wizard's field editor, the
// signing screen, the envelope panel and the Document Builder's Preview all
// draw pages with it, so a page looks the same wherever it is shown and in
// every browser (it lived inside ESign.jsx until 12/01/2026).
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Spinner } from '../AsyncState';
import { useReducedMotion } from '../../lib/motion';

const BASE_SCALE = 1.6;
const MAX_PX = 3200;   // the widest a page is ever drawn, in pixels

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

async function drawPage(pdf, n, scale) {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = vp.width; canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  // A larger drawing goes as a JPEG: a PNG of a page this size is several
  // megabytes, and a phone holds every page at once.
  const url = scale > BASE_SCALE ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL();
  canvas.width = 0; canvas.height = 0;
  return url;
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
  const [pages, setPages] = useState(null);
  const [error, setError] = useState('');
  // Which pages were actually SCROLLED INTO VIEW. The certificate may only say
  // "all pages viewed before signing" if that really happened, so this watches
  // the rendered elements rather than assuming a signature implies reading.
  const seenRef = useRef(new Set());
  // The loaded document and the scale its pages were last drawn at: a page
  // zoomed past 100% is drawn again with more pixels, so the words stay sharp
  // for someone who pinched in to read them (Neil, 12/10/2026).
  const pdfRef = useRef(null);
  const drawnAt = useRef(BASE_SCALE);
  useEffect(() => {
    let live = true;
    pdfRef.current = null;
    drawnAt.current = BASE_SCALE;
    (async () => {
      try {
        // Legacy build (11/12/2026): the modern one needs browser functions an
        // older phone lacks, and the signer saw an error instead of the page.
        // scripts/check-pdfjs-legacy.mjs keeps every import on it.
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
        const buf = file ? await file.arrayBuffer() : await (await fetch(url)).arrayBuffer();
        const pdf = await pdfjs.getDocument({ data: buf }).promise;
        const out = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          out.push({ dataUrl: await drawPage(pdf, i, BASE_SCALE), links: links ? await pageLinks(await pdf.getPage(i)) : [] });
        }
        if (live) { pdfRef.current = pdf; setPages(out); onPageCount?.(out.length); }
      } catch (e) { if (live) setError(e?.message || 'Could not render the PDF.'); }
    })();
    return () => { live = false; };
  }, [url, file, links]);

  const pageCount = pages ? pages.length : 0;
  useEffect(() => {
    if (!pageCount || zoom <= 1) return undefined;
    let live = true;
    const t = setTimeout(async () => {
      const pdf = pdfRef.current;
      const el = pageEls.current[0];
      if (!pdf || !el?.offsetWidth) return;
      const first = await pdf.getPage(1);
      const wide = first.getViewport({ scale: 1 }).width;
      const want = (el.offsetWidth * (window.devicePixelRatio || 1)) / wide;
      // In half steps, and no wider than MAX_PX: a phone has only so much
      // memory, and past that the eye cannot tell.
      const scale = Math.min(Math.ceil(want * 2) / 2, MAX_PX / wide);
      if (scale <= drawnAt.current * 1.1) return;
      drawnAt.current = scale;
      for (let i = 1; i <= pdf.numPages && live; i++) {
        const dataUrl = await drawPage(pdf, i, scale);
        if (!live || pdfRef.current !== pdf) return;
        setPages(ps => (ps ? ps.map((p, k) => (k === i - 1 ? { ...p, dataUrl } : p)) : ps));
      }
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [zoom, pageCount]);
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
          ref={el => {
            pageEls.current[i] = el;
            if (!el || !onPageSeen || seenRef.current.has(i)) return;
            const io = new IntersectionObserver(entries => {
              if (entries.some(e => e.isIntersecting) && !seenRef.current.has(i)) {
                seenRef.current.add(i);
                onPageSeen(i, pages.length);
                io.disconnect();
              }
            }, { threshold: 0.35 });
            io.observe(el);
          }}
          style={{ position: 'relative', width: `${Math.round(zoom * 100)}%`, maxWidth, boxShadow: '0 2px 12px rgba(0,0,0,0.14)', borderRadius: 4, background: '#fff' }}>
          <img src={p.dataUrl} alt={`Page ${i + 1}`} style={{ width: '100%', display: 'block', borderRadius: 4 }} draggable={false} />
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
