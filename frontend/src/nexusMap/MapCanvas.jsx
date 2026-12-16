// The drawing itself (What's New > Map, Neil 12/09/2026): every node is a
// real button laid over one SVG of lines, so the map is reached by Tab and
// read by a screen reader like any list, and a phone gets the same picture in
// two columns. Where a node sits is worked out by layout.js from the width -
// nothing is stored.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { layoutMap, layoutWheel, wheelCurve, WHEEL_MIN, curve, strokeOf } from './layout';
import { changesOf, changesWords, linesFor, metaLine } from './model';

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

// `ripple` (See on the Map): { touched: Set, near: Set } - an update's
// modules lit, and the modules that get something from them outlined.
export default function MapCanvas({ model, picked, onPick, lens = 'links', days = 30, hits = null, now, ripple = null, wheel = false }) {
  const boxRef = useRef(null);
  const width = useWidth(boxRef);
  const [hover, setHover] = useState(null);
  const layout = useMemo(() => {
    if (!width) return null;
    return wheel && width >= WHEEL_MIN ? layoutWheel(model, width) : layoutMap(model, width);
  }, [model, width, wheel]);
  const path = (from, to) => (layout?.wheel ? wheelCurve(from, to, layout) : curve(from, to));
  // The wheel shows every tie between two modules, faintly, before anything
  // is picked: which modules are tied to which is the picture.
  const rest = useMemo(() => {
    if (!layout?.wheel) return [];
    const max = Math.max(1, ...model.links.filter((l) => l.kind === 'module').map((l) => l.w));
    return model.links.filter((l) => l.kind === 'module').map((l) => {
      const d = wheelCurve(layout.cells.get(l.a), layout.cells.get(l.b), layout);
      return d ? { id: `${l.a}|${l.b}`, d, w: Math.round((0.6 + 1.9 * Math.sqrt(l.w / max)) * 10) / 10 } : null;
    }).filter(Boolean);
  }, [layout, model]);
  // A node that left the map (a new build) is not hovered any more.
  const hovered = hover && model.nodes.has(hover) ? hover : null;

  // The strong lines, with their arrowheads, are drawn only once a module is
  // picked or hovered; at rest the wheel shows every tie faint (`rest`).
  const focus = hovered || picked || null;
  const lines = useMemo(() => (focus ? linesFor(model, focus) : []), [model, focus]);
  const lit = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const l of lines) { s.add(l.a); s.add(l.b); }
    return s;
  }, [focus, lines]);
  // Changes: being built, testing and live, under each module.
  const counts = useMemo(() => {
    if (lens !== 'changes') return null;
    const m = new Map();
    for (const key of model.nodes.keys()) m.set(key, changesOf(model, key, days, now));
    return m;
  }, [model, lens, days, now]);

  const maxW = Math.max(1, ...lines.filter((l) => l.kind === 'module').map((l) => l.w));

  return (
    <div ref={boxRef} className="nxmap-canvas" role="group" aria-label="Map of Nexus" data-nxmap-canvas data-tour="nxmap-canvas"
      style={{ height: layout ? layout.height : 420 }}>
      {layout && (
        <>
          <svg className="nxmap-lines" width={layout.width} height={layout.height} aria-hidden="true">
            <defs>
              <marker id="nxmap-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M0 0L10 5L0 10z" className="nxmap-arrowhead" />
              </marker>
            </defs>
            {layout.rings && layout.rings.map((d) => <path key={d} className="nxmap-rim" d={d} />)}
            {rest.length > 0 && (
              <g className={`nxmap-rest${focus || hits || ripple || counts ? ' is-back' : ''}`}>
                {rest.map((l) => <path key={l.id} className="nxmap-line is-rest" d={l.d} strokeWidth={l.w} />)}
              </g>
            )}
            {lines.map((l) => {
              const from = layout.cells.get(l.a);
              const to = layout.cells.get(l.b);
              const d = path(from, to);
              if (!d) return null;
              const id = `${l.a}|${l.b}`;
              if (l.kind === 'system') return <path key={`${focus}:${id}`} className="nxmap-line is-out" d={d} strokeWidth={1.2} />;
              // curve() draws from the left end; "into" points at a, "out" at b.
              // The wheel's curve always runs a to b.
              const flipped = !layout.wheel && from.cx > to.cx;
              const atA = l.into ? 'url(#nxmap-arrow)' : undefined;
              const atB = l.out ? 'url(#nxmap-arrow)' : undefined;
              return (
                <path key={`${focus}:${id}`} className="nxmap-line is-tie" d={d} pathLength={1} strokeWidth={strokeOf(l.w, maxW)}
                  markerStart={flipped ? atB : atA} markerEnd={flipped ? atA : atB} />
              );
            })}
          </svg>
          {layout.titles.map((t) => (
            <div key={`${t.label}:${t.x}:${t.y}`} className={`nxmap-title${t.plain ? ` is-plain is-${t.side < 0 ? 'left' : t.side > 0 ? 'right' : 'mid'}` : ''}`}
              style={{ left: t.x, top: t.y, width: t.w, height: 24 }}>{t.label}</div>
          ))}
          {[...layout.cells.values()].map((c) => {
            const node = model.nodes.get(c.key);
            const n = counts ? counts.get(c.key) || { built: 0, testing: 0, live: 0 } : null;
            const any = n ? n.built + n.testing + n.live > 0 : false;
            const via = hits ? hits.get(c.key) : undefined;
            const inRipple = ripple ? ripple.touched.has(c.key) || ripple.near.has(c.key) : false;
            const dim = hits ? !hits.has(c.key) : lit ? !lit.has(c.key) : ripple ? !inRipple : counts ? !any : false;
            const meta = via ? `Has ${via}`
              : ripple && ripple.touched.has(c.key) ? 'Changed by this update'
                : ripple && ripple.near.has(c.key) ? 'May notice it'
                  : n && any ? changesWords(n) : (c.at === 'arc' || c.at === 'hub' ? '' : metaLine(node));
            const cls = [
              'nxmap-node', `is-${node.kind}`,
              c.at ? `is-${c.at}` : '', c.at === 'arc' ? (c.side < 0 ? 'is-left' : 'is-right') : '',
              node.off ? 'is-off' : '',
              dim ? 'is-dim' : '',
              picked === c.key ? 'is-picked' : '',
              lit && lit.has(c.key) && picked !== c.key ? 'is-lit' : '',
              ripple && ripple.touched.has(c.key) ? 'is-changed' : '',
              ripple && ripple.near.has(c.key) ? 'is-near' : '',
              n && n.built ? 'is-building' : n && n.testing ? 'is-testing' : n && n.live ? 'is-changed' : '',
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
                <NodeDot node={node} r={c.r} style={{ left: c.dotX != null ? c.dotX : 24 - c.r, top: c.h / 2 - c.r }} />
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
