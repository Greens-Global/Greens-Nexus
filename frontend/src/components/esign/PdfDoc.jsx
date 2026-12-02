// The one PDF page drawer for Nexus Sign: the send wizard's field editor, the
// signing screen, the envelope panel and the Document Builder's Preview all
// draw pages with it, so a page looks the same wherever it is shown and in
// every browser (it lived inside ESign.jsx until 12/01/2026).
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Spinner } from '../AsyncState';
import { useReducedMotion } from '../../lib/motion';

// ── PDF renderer (pdfjs) - takes a File OR a URL; overlay via render-prop ─────
// Passing the File's bytes directly (not fetch(blobUrl)) sidesteps CSP blocks
// on blob: fetches - the "Failed to fetch" bug in v1.
// `labels={false}` drops the "Page 2 of 5" line over each page for a caller
// that says it in its own toolbar from `onPageInView(index, count)` - over the
// first page that line sat under the field editor's zoom buttons (12/01/2026).
export function PdfDoc({ url, file, zoom = 1, renderOverlay, onPageSeen, onPageCount, labels = true, onPageInView, maxWidth = 980 }) {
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
  useEffect(() => {
    let live = true;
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
          const page = await pdf.getPage(i);
          const vp = page.getViewport({ scale: 1.6 });
          const canvas = document.createElement('canvas');
          canvas.width = vp.width; canvas.height = vp.height;
          await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
          out.push({ dataUrl: canvas.toDataURL() });
        }
        if (live) { setPages(out); onPageCount?.(out.length); }
      } catch (e) { if (live) setError(e?.message || 'Could not render the PDF.'); }
    })();
    return () => { live = false; };
  }, [url, file]);

  const pageCount = pages ? pages.length : 0;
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
          {renderOverlay?.(i)}
          {labels && <span style={{ position: 'absolute', top: -19, right: 2, fontSize: 11, color: 'var(--muted)', fontWeight: 600 }}>Page {i + 1} of {pages.length}</span>}
        </div>
      ))}
    </div>
  );
}

export default PdfDoc;
