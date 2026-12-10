import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatAmount } from './Amount';
import { flowGraph, layoutFlow, shortAmount } from './flowModel';

// Accounting -> Reports -> Flow (Neil, 12/10/2026): the report's own figures
// drawn as money moving (flowModel.js says which reports and how). One column
// of the report at a time. Every node and band opens the lines behind it -
// the same drill the table's figure opens (`onDrill(row, column)`); a node
// that stands for several (12 More Accounts) says to read them in the table.
// The 11/17 look: no box, no tiles. The picture carries a name and a short
// amount beside each node and nothing else; the account number, the exact
// figure and its share come up on hover or focus (Neil, 12/10/2026: "show the
// account numbers and details only on hover").

const LABEL_W = 280;
const MIN_W = 760;
const CARD_W = 260;
// Inter at 13px runs about 6.9px a letter, 12px about 6.4px.
const NAME_PX = 6.9;
const FIG_PX = 6.4;
const fit = (text, px) => {
  const max = Math.max(Math.floor(px / NAME_PX + 0.05), 4);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

// The width a node's label takes: a total's name over its amount, anything
// else its name and then its amount on one line.
const labelWidth = (n) => {
  const fig = shortAmount(n.value).length * FIG_PX;
  const name = (n.label || '').length * NAME_PX;
  return n.kind === 'section' ? Math.max(name * 1.06, fig) : name + 8 + fig;
};

export default function FlowView({ result, at, onDrill }) {
  const wrap = useRef(null);
  const box = useRef(null);
  const [width, setWidth] = useState(1000);
  const [hover, setHover] = useState(null);   // { kind: 'node' | 'link', id, x, y }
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
  const laid = useMemo(() => (graph.empty ? null : layoutFlow(graph, { width, labelW: LABEL_W, labelWidth })), [graph, width]);
  const column = result.columns?.[at] || {};
  const lastCol = laid ? Math.max(...laid.nodes.map((n) => n.col)) : 0;
  const share = (v) => (graph.base > 0.005 ? `${((v / graph.base) * 100).toFixed(1)}% ${graph.baseWord}` : '');
  const open = (item) => { if (item.drill && onDrill) onDrill(item.row || {}, { ...column, drill: item.drill }); };

  // What the pointer is on lights up with every band it touches.
  const lit = useMemo(() => {
    if (!hover || !laid) return null;
    if (hover.kind === 'link') {
      const l = laid.links[hover.id];
      return l ? { links: new Set([hover.id]), nodes: new Set([l.source, l.target]) } : null;
    }
    const links = new Set(laid.links.map((l, i) => (l.source === hover.id || l.target === hover.id ? i : -1)).filter((i) => i >= 0));
    return { links, nodes: new Set([hover.id, ...[...links].flatMap((i) => [laid.links[i].source, laid.links[i].target])]) };
  }, [hover, laid]);

  if (graph.empty) {
    return <p className="acct-flow-empty" role="status">{graph.empty}</p>;
  }
  const byId = new Map(laid.nodes.map((n) => [n.id, n]));

  // Where the card goes: beside the pointer, or beside a node reached by the keyboard.
  const at2 = (e) => {
    const outer = wrap.current?.getBoundingClientRect();
    if (!outer) return { x: 0, y: 0, w: 0, h: 0 };
    const size = { w: outer.width, h: outer.height };
    if (e && typeof e.clientX === 'number' && (e.clientX || e.clientY)) return { x: e.clientX - outer.left, y: e.clientY - outer.top, ...size };
    const r = e?.currentTarget?.getBoundingClientRect?.();
    return r ? { x: r.right - outer.left, y: r.top + r.height / 2 - outer.top, ...size } : { x: 0, y: 0, ...size };
  };
  const point = (kind, id) => (e) => setHover({ kind, id, ...at2(e) });
  const follow = (e) => { if (hover && e.clientX) setHover((h) => (h ? { ...h, ...at2(e) } : h)); };

  const card = (() => {
    if (!hover) return null;
    if (hover.kind === 'node') {
      const n = byId.get(hover.id);
      if (!n) return null;
      const meta = n.code ? `${n.codeWord || 'Account'} ${n.code}` : n.kind === 'more' ? 'Several lines, grouped to keep the picture readable' : '';
      return { title: n.label, meta, amount: n.value, share: share(n.value), action: n.drill ? 'Click to open the lines behind it' : n.kind === 'more' ? 'Switch to Table to see each one' : '' };
    }
    const l = laid.links[hover.id];
    if (!l) return null;
    const s = byId.get(l.source);
    const t = byId.get(l.target);
    const code = [s, t].find((n) => n?.code && n.row === l.row)?.code || l.row?.code || '';
    return { title: `${s?.label} to ${t?.label}`, meta: code ? `Account ${code}` : '', amount: l.value, share: share(l.value), action: l.drill ? 'Click to open the lines behind it' : '' };
  })();
  const outerW = hover?.w || width;
  const outerH = hover?.h || laid.height;
  const cardStyle = hover && card ? {
    left: hover.x + 16 + CARD_W > outerW ? Math.max(hover.x - 16 - CARD_W, 0) : hover.x + 16,
    top: Math.max(Math.min(hover.y - 12, outerH - 110), 0),
    width: CARD_W,
  } : null;

  const dim = (on) => (lit && !on ? ' is-dim' : '');
  const keyOpen = (item) => (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(item); } };
  const spoken = (n) => `${[n.code, n.label].filter(Boolean).join(' ')} ${formatAmount(n.value)}`;

  return (
    <div ref={wrap} className="acct-flow" data-testid="report-flow" onMouseLeave={() => setHover(null)}>
      {graph.notes.map((n) => <p key={n} className="acct-flow-note">{n}</p>)}
      <div ref={box} className="acct-flow-box">
        <svg width={laid.width} height={laid.height + 8} viewBox={`0 -4 ${laid.width} ${laid.height + 8}`} role="img"
          aria-label={`${column.label || 'Flow'}: ${laid.nodes.filter((n) => n.kind === 'section').map((n) => `${n.label} ${formatAmount(n.value)}`).join(', ')}`}
          onMouseMove={follow}>
          <g>
            {laid.links.map((l, i) => (
              <path key={`${l.source}>${l.target}`} d={l.path} className={`acct-flow-link tone-${l.tone}${l.drill ? ' opens' : ''}${lit?.links.has(i) ? ' is-lit' : dim(false)}`}
                onMouseEnter={point('link', i)} onClick={() => open(l)} />
            ))}
          </g>
          {laid.nodes.map((n) => {
            const left = n.col === 0 && lastCol > 0;
            const room = n.room;
            const lx = left ? n.x - 8 : n.x + laid.nodeW + 8;
            const cy = n.y + n.h / 2;
            const anchor = left ? 'end' : 'start';
            const fig = shortAmount(n.value);
            const on = !lit || lit.nodes.has(n.id);
            const total = n.kind === 'section';
            // A total reads as two lines, its name over its amount; anything
            // else is one line, the name and then its amount.
            const name = fit(n.label, total ? room : room - fig.length * FIG_PX - 8);
            return (
              <g key={n.id} className={`acct-flow-node tone-${n.tone}${total ? ' is-total' : ''}${n.kind === 'more' ? ' is-more' : ''}${n.drill ? ' opens' : ''}${dim(on)}`}
                role={n.drill ? 'button' : undefined} tabIndex={n.drill ? 0 : undefined}
                aria-label={n.drill ? `${spoken(n)}. Open the lines behind it.` : undefined}
                onMouseEnter={point('node', n.id)} onFocus={point('node', n.id)} onBlur={() => setHover(null)}
                onClick={() => open(n)} onKeyDown={n.drill ? keyOpen(n) : undefined}>
                <rect x={n.x - 4} y={n.y - 2} width={laid.nodeW + 8} height={n.h + 4} className="acct-flow-hit" />
                <rect x={n.x} y={n.y} width={laid.nodeW} height={n.h} rx={2} className="acct-flow-bar" />
                {total ? (
                  <>
                    <text x={lx} y={cy - 3} textAnchor={anchor} className="acct-flow-name">{name}</text>
                    <text x={lx} y={cy + 13} textAnchor={anchor} className="acct-flow-figure">{fig}</text>
                  </>
                ) : (
                  <text x={lx} y={cy + 4} textAnchor={anchor} className="acct-flow-name">
                    {name}<tspan dx={8} className="acct-flow-figure">{fig}</tspan>
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {card ? (
        <div className="acct-flow-card" style={cardStyle} aria-hidden="true">
          <div className="acct-flow-card-title">{card.title}</div>
          {card.meta ? <div className="acct-flow-card-meta">{card.meta}</div> : null}
          <div className="acct-flow-card-amount">{formatAmount(card.amount)}</div>
          {card.share ? <div className="acct-flow-card-meta">{card.share}</div> : null}
          {card.action ? <div className="acct-flow-card-action">{card.action}</div> : null}
        </div>
      ) : null}
      <p className="acct-flow-hint">Point at a name or a band for its account number and exact amount; click it for the lines behind it.</p>
    </div>
  );
}
