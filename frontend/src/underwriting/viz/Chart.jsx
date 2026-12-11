// A chart on screen: the display list from ./layout.js painted as SVG, at
// whatever width its place gives it, with the hover that names the figures.
// The PDF paints the same list (../package/pdfCharts.js). Colors are the
// module's tokens in uw.css, so dark mode is its own steps, not a flip.
import { useEffect, useMemo, useRef, useState } from 'react';
import { hasChart, layoutChart, roundedPath } from './layout';

const COLOR = {
  s0: 'var(--uw-s0)', s1: 'var(--uw-s1)', s2: 'var(--uw-s2)', s3: 'var(--uw-s3)', s4: 'var(--uw-s4)', s5: 'var(--uw-s5)',
  ink: 'var(--ink)', muted: 'var(--muted)', grid: 'var(--uw-grid)', track: 'var(--uw-track)', onfill: 'var(--uw-onfill)', surface: 'var(--uw-surface)',
};
const c = (token) => COLOR[token] || token;

function useWidth(ref, fallback) {
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => { const v = Math.round(el.getBoundingClientRect().width); if (v > 0) setW(v); };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

function Item({ it }) {
  if (it.t === 'rect') {
    return it.r ? <path d={roundedPath(it.x, it.y, it.w, it.h, it.r)} fill={c(it.fill)} opacity={it.opacity} />
      : <rect x={it.x} y={it.y} width={it.w} height={it.h} fill={c(it.fill)} opacity={it.opacity} />;
  }
  if (it.t === 'line') return <line x1={it.x1} y1={it.y1} x2={it.x2} y2={it.y2} stroke={c(it.stroke)} strokeWidth={it.w} strokeDasharray={it.dash ? it.dash.join(' ') : undefined} opacity={it.opacity} strokeLinecap="round" />;
  if (it.t === 'path') return <polyline points={it.pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')} fill="none" stroke={c(it.stroke)} strokeWidth={it.w} strokeLinejoin="round" strokeLinecap="round" />;
  if (it.t === 'dot') return <circle cx={it.x} cy={it.y} r={it.r} fill={c(it.fill)} stroke={c('surface')} strokeWidth={2} />;
  if (it.t === 'text') return <text x={it.x} y={it.y} fontSize={it.size} fontWeight={it.weight} textAnchor={it.anchor} fill={c(it.color)}>{it.s}</text>;
  return null;
}

/**
 * `spec` from ./specs.js. `maxWidth` keeps a short chart from stretching across a wide page;
 * `empty` is the line shown when there is nothing to draw yet (nothing at all without it).
 */
export default function Chart({ spec, maxWidth = 760, empty = null, testId }) {
  const ref = useRef(null);
  const width = Math.min(useWidth(ref, Math.min(720, maxWidth)), maxWidth);
  const list = useMemo(() => layoutChart(spec, width), [spec, width]);
  const [hit, setHit] = useState(null);       // { i, x, y } - the mark under the pointer

  if (!hasChart(spec)) return empty ? <div style={{ fontSize: 'var(--fs-label)', color: 'var(--muted)', padding: '14px 0' }}>{empty}</div> : null;

  const find = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const k = list.width / (box.width || list.width);
    const x = (e.clientX - box.left) * k; const y = (e.clientY - box.top) * k;
    const i = list.hits.findIndex((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h);
    setHit(i < 0 ? null : { i, x: x / k, y: y / k });
  };
  const on = hit ? list.hits[hit.i] : null;
  const flip = hit && hit.x > width * 0.62;

  return (
    <div ref={ref} className="uw-viz" style={{ maxWidth }} data-testid={testId || `uw-chart-${spec.kind}`}>
      <svg width={list.width} height={list.height} viewBox={`0 0 ${list.width} ${list.height}`} role="img" aria-label={[spec.title, spec.alt].filter(Boolean).join('. ')}
        onPointerMove={find} onPointerLeave={() => setHit(null)} style={{ display: 'block', maxWidth: '100%', height: 'auto', fontFamily: 'inherit', overflow: 'visible' }}>
        {on?.wash && <rect x={on.x} y={on.y} width={on.w} height={on.h} fill={c('muted')} opacity={0.07} />}
        {list.items.map((it, i) => <Item key={i} it={it} />)}
        {on && on.cross !== undefined && <line x1={on.cross} y1={on.y} x2={on.cross} y2={on.y + on.h} stroke={c('muted')} strokeWidth={1} />}
      </svg>
      {on?.tip && (on.tip.rows.length > 0 || on.tip.title) && (
        <div className="uw-tip uw-viz-tip" role="status" style={{ left: flip ? undefined : hit.x + 14, right: flip ? width - hit.x + 14 : undefined, top: Math.max(0, hit.y - 12) }}>
          <div style={{ fontWeight: 600, marginBottom: on.tip.rows.length ? 4 : 0 }}>{on.tip.title}</div>
          {on.tip.rows.filter((r) => r && r[1] !== undefined && r[1] !== '').map(([label, value]) => (
            <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--muted)' }}><span>{label}</span><b style={{ color: 'var(--ink)' }}>{value}</b></div>
          ))}
        </div>
      )}
    </div>
  );
}
