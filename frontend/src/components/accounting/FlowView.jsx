import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatAmount } from './Amount';
import { flowGraph, layoutFlow } from './flowModel';

// Accounting -> Reports -> Flow (Neil, 12/10/2026): the report's own figures
// drawn as money moving (flowModel.js says which reports and how). One column
// of the report at a time. Every node and band opens the lines behind it -
// the same drill the table's figure opens (`onDrill(row, column)`); a node
// that stands for several (12 More Accounts) says to read them in the table.
// The 11/17 look: no box, no tiles - a name and its amount beside each node,
// one quiet line under the picture for what the pointer is on.

const LABEL_W = 190;
const MIN_W = 760;
// Words are about 6.6px a letter at 13px Inter; a label longer than its room ends in "...".
const fit = (text, px) => {
  const max = Math.max(Math.floor(px / 6.6), 6);
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
};

export default function FlowView({ result, at, onDrill }) {
  const box = useRef(null);
  const [width, setWidth] = useState(1000);
  const [hover, setHover] = useState(null);   // { kind: 'node' | 'link', id }
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    const read = () => setWidth(Math.max(el.clientWidth || 1000, MIN_W));
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const graph = useMemo(() => flowGraph(result, at), [result, at]);
  const laid = useMemo(() => (graph.empty ? null : layoutFlow(graph, { width, labelW: LABEL_W })), [graph, width]);
  const column = result.columns?.[at] || {};
  const lastCol = laid ? Math.max(...laid.nodes.map((n) => n.col)) : 0;
  // The share of the whole (revenue, total spend): a bare percent beside a
  // node, said in full in the line under the picture.
  const pct = (v) => (graph.base > 0.005 ? `${((v / graph.base) * 100).toFixed(1)}%` : '');
  const share = (v) => (pct(v) ? `${pct(v)} ${graph.baseWord}` : '');
  const open = (item) => { if (item.drill && onDrill) onDrill(item.row || {}, { ...column, drill: item.drill }); };

  // What the pointer is on lights up with every band it touches.
  const lit = useMemo(() => {
    if (!hover || !laid) return null;
    if (hover.kind === 'link') return { links: new Set([hover.id]), nodes: new Set([laid.links[hover.id].source, laid.links[hover.id].target]) };
    const links = new Set(laid.links.map((l, i) => (l.source === hover.id || l.target === hover.id ? i : -1)).filter((i) => i >= 0));
    return { links, nodes: new Set([hover.id, ...[...links].flatMap((i) => [laid.links[i].source, laid.links[i].target])]) };
  }, [hover, laid]);

  if (graph.empty) {
    return <p className="acct-flow-empty" role="status">{graph.empty}</p>;
  }
  const byId = new Map(laid.nodes.map((n) => [n.id, n]));
  const line = (() => {
    if (!hover) return '';
    if (hover.kind === 'node') {
      const n = byId.get(hover.id);
      if (!n) return '';
      return [`${n.label}: ${formatAmount(n.value)}`, share(n.value), n.drill ? 'Click for the lines behind it.' : n.kind === 'more' ? 'Switch to Table to see each one.' : ''].filter(Boolean).join(' - ');
    }
    const l = laid.links[hover.id];
    if (!l) return '';
    return [`${byId.get(l.source)?.label} to ${byId.get(l.target)?.label}: ${formatAmount(l.value)}`, share(l.value), l.drill ? 'Click for the lines behind it.' : ''].filter(Boolean).join(' - ');
  })();
  const dim = (on) => (lit && !on ? ' is-dim' : '');
  const keyOpen = (item) => (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(item); } };

  return (
    <div className="acct-flow" data-testid="report-flow">
      {graph.notes.map((n) => <p key={n} className="acct-flow-note">{n}</p>)}
      <div ref={box} className="acct-flow-box">
        <svg width={laid.width} height={laid.height + 8} viewBox={`0 -4 ${laid.width} ${laid.height + 8}`} role="img"
          aria-label={`${column.label || 'Flow'}: ${laid.nodes.filter((n) => n.kind === 'section').map((n) => `${n.label} ${formatAmount(n.value)}`).join(', ')}`}
          onMouseLeave={() => setHover(null)}>
          <g>
            {laid.links.map((l, i) => (
              <path key={`${l.source}>${l.target}`} d={l.path} className={`acct-flow-link tone-${l.tone}${l.drill ? ' opens' : ''}${lit?.links.has(i) ? ' is-lit' : dim(false)}`}
                onMouseEnter={() => setHover({ kind: 'link', id: i })} onClick={() => open(l)}>
                <title>{`${byId.get(l.source)?.label} to ${byId.get(l.target)?.label}: ${formatAmount(l.value)}`}</title>
              </path>
            ))}
          </g>
          {laid.nodes.map((n) => {
            const left = n.col === 0 && lastCol > 0;
            const room = left ? LABEL_W - 12 : n.col === lastCol ? LABEL_W - 12 : laid.step - laid.nodeW - 16;
            const lx = left ? n.x - 8 : n.x + laid.nodeW + 8;
            const cy = n.y + n.h / 2;
            const sub = [formatAmount(n.value), pct(n.value)].filter(Boolean).join(' · ');
            const on = !lit || lit.nodes.has(n.id);
            return (
              <g key={n.id} className={`acct-flow-node tone-${n.tone}${n.kind === 'section' ? ' is-total' : ''}${n.drill ? ' opens' : ''}${dim(on)}`}
                role={n.drill ? 'button' : undefined} tabIndex={n.drill ? 0 : undefined}
                aria-label={n.drill ? `${n.label} ${formatAmount(n.value)}. Open the lines behind it.` : undefined}
                onMouseEnter={() => setHover({ kind: 'node', id: n.id })} onFocus={() => setHover({ kind: 'node', id: n.id })} onBlur={() => setHover(null)}
                onClick={() => open(n)} onKeyDown={n.drill ? keyOpen(n) : undefined}>
                <title>{`${n.label}: ${formatAmount(n.value)}`}</title>
                <rect x={n.x} y={n.y} width={laid.nodeW} height={n.h} rx={2} />
                <text x={lx} y={cy - 2} textAnchor={left ? 'end' : 'start'} className="acct-flow-name">{fit(n.label, room)}</text>
                <text x={lx} y={cy + 13} textAnchor={left ? 'end' : 'start'} className="acct-flow-figure">{fit(sub, room)}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="acct-flow-hint" aria-live="polite">{line || 'Point at a band or a name for its amount; click it for the lines behind it.'}</p>
    </div>
  );
}
