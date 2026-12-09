// The drawing itself (What's New > Map, Neil 12/09/2026): every node is a
// real button laid over one SVG of lines, so the map is reached by Tab and
// read by a screen reader like any list, and a phone gets the same picture in
// two columns. Where a node sits is worked out by layout.js from the width -
// nothing is stored.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { layoutMap, curve, strokeOf } from './layout';
import { backbone, builtOf, builtWords, linesFor, metaLine, recentOf, recentWords } from './model';

const FALLBACK_WIDTH = 960;

// The width the drawing has, kept in step with its box.
function useWidth(ref) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => setWidth(Math.floor(el.getBoundingClientRect().width) || FALLBACK_WIDTH);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function Glyph({ node, size }) {
  const Icon = node.icon;
  if (node.svgPath) {
    return <svg viewBox="0 -960 960 960" width={size} height={size} fill="currentColor" aria-hidden="true"><path d={node.svgPath} /></svg>;
  }
  return Icon ? <Icon size={size} strokeWidth={1.8} aria-hidden="true" /> : null;
}

export function NodeDot({ node, r, style }) {
  return (
    <span className="nxmap-dot" style={{ width: r * 2, height: r * 2, ...style }}>
      <Glyph node={node} size={Math.max(12, Math.round(r * 0.95))} />
    </span>
  );
}

const KIND_WORD = { module: 'module', foundation: 'part of every module', system: 'outside system' };

export default function MapCanvas({ model, picked, onPick, lens = 'links', days = 30, hits = null, now }) {
  const boxRef = useRef(null);
  const width = useWidth(boxRef);
  const [hover, setHover] = useState(null);
  const layout = useMemo(() => (width ? layoutMap(model, width) : null), [model, width]);
  // A node that left the map (a new build) is not hovered any more.
  const hovered = hover && model.nodes.has(hover) ? hover : null;

  const focus = hovered || picked || null;
  const lines = useMemo(() => (focus ? linesFor(model, focus) : backbone(model)), [model, focus]);
  const lit = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const l of lines) { s.add(l.a); s.add(l.b); }
    return s;
  }, [focus, lines]);
  // Changed Lately counts updates; Being Built counts open pull requests.
  const counts = useMemo(() => {
    if (lens !== 'changed' && lens !== 'building') return null;
    const m = new Map();
    for (const key of model.nodes.keys()) m.set(key, lens === 'building' ? builtOf(model, key).length : recentOf(model, key, days, now).length);
    return m;
  }, [model, lens, days, now]);

  const maxW = Math.max(1, ...lines.filter((l) => l.kind === 'module').map((l) => l.w));

  return (
    <div ref={boxRef} className="nxmap-canvas" role="group" aria-label="Map of Nexus" data-nxmap-canvas
      style={{ height: layout ? layout.height : 420 }}>
      {layout && (
        <>
          <svg className="nxmap-lines" width={layout.width} height={layout.height} aria-hidden="true">
            {lines.map((l) => {
              const d = curve(layout.cells.get(l.a), layout.cells.get(l.b));
              if (!d) return null;
              const id = `${l.a}|${l.b}`;
              if (!focus) return <path key={id} className="nxmap-line is-rest" d={d} strokeWidth={1} />;
              if (l.kind === 'system') return <path key={`${focus}:${id}`} className="nxmap-line is-out" d={d} strokeWidth={1.2} />;
              return <path key={`${focus}:${id}`} className="nxmap-line is-tie" d={d} pathLength={1} strokeWidth={strokeOf(l.w, maxW)} />;
            })}
          </svg>
          {layout.titles.map((t) => (
            <div key={`${t.label}:${t.x}:${t.y}`} className="nxmap-title" style={{ left: t.x, top: t.y, width: t.w, height: 24 }}>{t.label}</div>
          ))}
          {[...layout.cells.values()].map((c) => {
            const node = model.nodes.get(c.key);
            const n = counts ? counts.get(c.key) || 0 : 0;
            const via = hits ? hits.get(c.key) : undefined;
            const dim = hits ? !hits.has(c.key) : lit ? !lit.has(c.key) : counts ? n === 0 : false;
            const meta = via ? `Has ${via}` : counts && n ? (lens === 'building' ? builtWords(n) : recentWords(n, days)) : metaLine(node);
            const cls = [
              'nxmap-node', `is-${node.kind}`,
              node.off ? 'is-off' : '',
              dim ? 'is-dim' : '',
              picked === c.key ? 'is-picked' : '',
              lit && lit.has(c.key) && picked !== c.key ? 'is-lit' : '',
              counts && n ? (lens === 'building' ? 'is-building' : 'is-changed') : '',
            ].filter(Boolean).join(' ');
            return (
              <button key={c.key} type="button" className={cls} data-node={c.key}
                aria-pressed={picked === c.key}
                aria-label={`${node.label}, ${KIND_WORD[node.kind]}${meta ? `. ${meta}` : ''}`}
                title={node.label}
                style={{ left: c.x, top: c.y, width: c.w, height: c.h }}
                onClick={() => onPick(picked === c.key ? null : c.key)}
                onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHover(c.key); }}
                onPointerLeave={() => setHover((h) => (h === c.key ? null : h))}
                onFocus={() => setHover(c.key)}
                onBlur={() => setHover((h) => (h === c.key ? null : h))}>
                <NodeDot node={node} r={c.r} style={{ left: 24 - c.r, top: c.h / 2 - c.r }} />
                <span className="nxmap-name">{node.label}</span>
                {meta && <span className={`nxmap-meta${via ? ' is-hit' : ''}`}>{meta}</span>}
              </button>
            );
          })}
        </>
      )}
    </div>
  );
}
