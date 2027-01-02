// Figures (Neil, 11/07/2026: "graphics and visual elements in the courses").
// A figure is a diagram drawn from DATA in the page's blocks - never an
// image file, but for `shot` - so it is crisp at any width, follows light and dark mode,
// needs no storage and carries no license. Eight kinds, each a small shape
// (backend/kb_blocks.py FIGURE_KINDS keeps the same list):
//
//   steps     { title, caption, items: [{ label, note }] }            a flow, left to right
//   timeline  { title, caption, items: [{ at, label, note, tone }] }  what happens when
//   compare   { title, caption, columns: [{ name, note, facts: [] }] } side by side
//   sizes     { title, caption, unit, items: [{ name, w, h, note }] } floors to scale, one row each
//   bars      { title, caption, unit, max, items: [{ label, value, low, text, tone }] }
//   stats     { title, caption, items: [{ value, label, note }] }     the numbers that matter
//   layout    { title, caption, cols, rows, regions: [{ label, note, x, y, w, h, tone }] }
//   cycle     { title, caption, items: [{ label, note }] }            a loop
//   drawing   { title, caption, draw, label, note, callouts: [{ label, note }] }  one line drawing (drawings.jsx), large; callouts number its parts
//   drawings  { title, caption, items: [{ draw, label, note }] }      a gallery of drawings
//   icons     { title, caption, items: [{ icon, label, note, tone }] }  things side by side, each with its icon (figIcons.js)
//   asks      { title, caption, items: [{ icon, label, note }] }   words to use as they are, each with Copy
//   screen    { title, caption, device, module, tabs, tab, actions, parts, callouts }  a realistic Nexus screen (Screen.jsx)
//   shot      { title, caption, src, alt, w, h, callouts: [{ x, y, w, h, text }] }  a REAL screenshot of another product (AI Fundamentals);
//             w and h are the picture's pixels, each callout a box in those pixels, numbered in order;
//             the number stands left of the box, or `at`: top | right | bottom | in (inside, at the right end)
//
// `icon` (figIcons.js) also goes on a steps item, in place of its number, and on a compare column.
//
// tone: '' | 'ok' (green) | 'live' (the live accent) | 'warn' (amber) | 'bad' (red)
import { useState } from 'react';
import { Check, ChevronRight, Copy, X } from 'lucide-react';
import Drawing, { marksFor } from './drawings';
import Screen from './Screen';
import { FIG_ICONS } from './figIcons';
import { copyText } from '../lib';

const TONE = { ok: 'var(--kb-green)', live: 'var(--wk-live, #ed631a)', warn: '#d97706', bad: '#dc2626' };
const tone = (t) => TONE[t] || '';

function Frame({ kind, title, caption, children, wide = false }) {
  return (
    <figure className={`kb-fig kb-fig--${kind}${wide ? ' wide' : ''}`} role="group" aria-label={title || kind}>
      {title && <figcaption className="kb-fig-title">{title}</figcaption>}
      <div className="kb-fig-body">{children}</div>
      {caption && <figcaption className="kb-fig-caption">{caption}</figcaption>}
    </figure>
  );
}

function FigIcon({ name, size = 22 }) {
  const Icon = FIG_ICONS[name];
  return Icon ? <Icon size={size} strokeWidth={1.75} aria-hidden="true" /> : null;
}

function Steps({ d }) {
  const items = d.items || [];
  const drawn = items.length > 0 && items.every((it) => FIG_ICONS[it.icon]);   // all or none: a row never mixes icons and numbers
  return (
    <ol className={`kb-fig-steps${drawn ? ' drawn' : ''}`} style={drawn ? { '--n': Math.min(items.length, 5) } : undefined}>
      {items.map((it, i) => (
        <li key={i}>
          {drawn ? <span className="kb-fig-ico"><FigIcon name={it.icon} /></span> : <span className="kb-fig-n">{i + 1}</span>}
          <span className="kb-fig-text"><b>{it.label}</b>{it.note && <span>{it.note}</span>}</span>
          {i < items.length - 1 && <span className="kb-fig-arrow" aria-hidden="true"><ChevronRight size={16} /></span>}
        </li>
      ))}
    </ol>
  );
}

function Timeline({ d }) {
  return (
    <ol className="kb-fig-timeline">
      {(d.items || []).map((it, i) => (
        <li key={i} style={tone(it.tone) ? { '--tone': tone(it.tone) } : undefined}>
          <span className="kb-fig-at">{it.at}</span>
          <span className="kb-fig-dot" aria-hidden="true" />
          <span className="kb-fig-text"><b>{it.label}</b>{it.note && <span>{it.note}</span>}</span>
        </li>
      ))}
    </ol>
  );
}

function Compare({ d }) {
  const cols = d.columns || [];
  return (
    <div className="kb-fig-compare" style={{ '--n': Math.max(1, Math.min(cols.length, 4)) }}>
      {cols.map((c, i) => (
        <div key={i} className={`kb-fig-col${c.tone === 'ok' || c.tone === 'bad' ? ` ${c.tone}` : ''}`}>
          <div className="kb-fig-colname"><FigIcon name={c.icon} size={20} />{c.name}</div>
          {c.note && <div className="kb-fig-colnote">{c.note}</div>}
          <ul>{(c.facts || []).map((f, j) => <li key={j}>{c.tone === 'ok' ? <Check size={15} aria-hidden="true" /> : c.tone === 'bad' ? <X size={15} aria-hidden="true" /> : null}{f}</li>)}</ul>
        </div>
      ))}
    </div>
  );
}

// One row a size (12/16/2026): the floor drawn to scale on the left, lying on
// its long side so every row starts on the same edge, and its name and what
// fits on the right. Side by side the big ones wrapped to a row of their own
// and the labels of the small ones ran out of their boxes.
// a size named for its own measurements ("10x20") shows its area beside the name, not the name twice
const sameSize = (it) => !it.name || String(it.name).replace(/[^0-9x]/gi, '').toLowerCase() === `${it.w}x${it.h}`;
function Sizes({ d }) {
  const items = (d.items || []).filter((it) => Number(it.w) > 0 && Number(it.h) > 0);
  const maxDim = Math.max(1, ...items.map((it) => Math.max(Number(it.w), Number(it.h))));
  const unit = d.unit || 'ft';
  return (
    <ul className="kb-fig-sizes">
      {items.map((it, i) => {
        const long = Math.max(Number(it.w), Number(it.h)); const short = Math.min(Number(it.w), Number(it.h));
        return (
          <li key={i} className="kb-fig-size">
            <span className="kb-fig-plan" aria-hidden="true">
              <i className={`kb-fig-box${it.tone ? ` ${it.tone}` : ''}`} style={{ width: `${(long / maxDim) * 100}%`, aspectRatio: `${long} / ${short}` }} />
            </span>
            <span className="kb-fig-sizemeta"><b>{it.name || `${it.w} x ${it.h}`}<em>{sameSize(it) ? `${Number(it.w) * Number(it.h)} sq ${unit}` : `${it.w} x ${it.h} ${unit}`}</em></b>{it.note && <span>{it.note}</span>}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Bars({ d }) {
  const items = d.items || [];
  const max = Number(d.max) > 0 ? Number(d.max) : Math.max(1, ...items.map((it) => Number(it.value) || 0));
  return (
    <div className="kb-fig-bars">
      {items.map((it, i) => {
        const v = Math.max(0, Math.min(max, Number(it.value) || 0));
        const low = it.low != null ? Math.max(0, Math.min(v, Number(it.low) || 0)) : 0;
        return (
          <div key={i} className="kb-fig-bar" style={tone(it.tone) ? { '--tone': tone(it.tone) } : undefined}>
            <span className="kb-fig-barlabel">{it.label}</span>
            <span className="kb-fig-track" aria-hidden="true"><i style={{ left: `${(low / max) * 100}%`, width: `${((v - low) / max) * 100}%` }} /></span>
            <span className="kb-fig-barval">{it.text || `${it.low != null ? `${it.low} to ` : ''}${it.value}${d.unit ? ` ${d.unit}` : ''}`}</span>
          </div>
        );
      })}
    </div>
  );
}

function Stats({ d }) {
  return (
    <dl className="kb-fig-stats">
      {(d.items || []).map((it, i) => (
        <div key={i}><dd>{it.value}</dd><dt>{it.label}{it.note && <span>{it.note}</span>}</dt></div>
      ))}
    </dl>
  );
}

function Layout({ d }) {
  const cols = Math.max(1, Math.min(24, Number(d.cols) || 12));
  const rows = Math.max(1, Math.min(24, Number(d.rows) || 8));
  return (
    <div className="kb-fig-layout" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, 34px)` }} role="img" aria-label={(d.regions || []).map((r) => r.label).join(', ')}>
      {(d.regions || []).map((r, i) => {
        const x = Math.max(1, Math.min(cols, Number(r.x) || 1));
        const y = Math.max(1, Math.min(rows, Number(r.y) || 1));
        const w = Math.max(1, Math.min(cols - x + 1, Number(r.w) || 1));
        const h = Math.max(1, Math.min(rows - y + 1, Number(r.h) || 1));
        return (
          <div key={i} className={`kb-fig-region${r.tone ? ` ${r.tone}` : ''}${h === 1 ? ' one' : ''}`} style={{ gridColumn: `${x} / span ${w}`, gridRow: `${y} / span ${h}` }}>
            <b>{r.label}</b>{r.note && <span>{r.note}</span>}
          </div>
        );
      })}
    </div>
  );
}

function Cycle({ d }) {
  const items = (d.items || []).slice(0, 8);
  const n = items.length;
  const R = 34;   // percent of the box: a node half its width wide still sits inside the box
  const pos = (i) => { const a = (-Math.PI / 2) + (2 * Math.PI * i) / n; return { x: 50 + R * Math.cos(a), y: 50 + R * Math.sin(a) }; };
  return (
    <div className="kb-fig-cycle" style={{ width: `min(100%, ${300 + 30 * n}px)` }}>   {/* more stops, a wider ring: nodes never touch */}
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <defs><marker id="kb-fig-head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="currentColor" /></marker></defs>
        {items.map((_, i) => {
          const a = pos(i); const b = pos((i + 1) % n);
          // a short arc from one node to the next, leaving room for the labels
          const sweep = n > 1 ? 1 : 0;
          return <path key={i} d={`M ${a.x} ${a.y} A ${R} ${R} 0 0 ${sweep} ${b.x} ${b.y}`} fill="none" stroke="currentColor" strokeWidth="1.2" markerEnd="url(#kb-fig-head)" strokeDasharray="0" />;
        })}
      </svg>
      {items.map((it, i) => { const p = pos(i); return <div key={i} className="kb-fig-node" style={{ left: `${p.x}%`, top: `${p.y}%` }}><b>{it.label}</b>{it.note && <span>{it.note}</span>}</div>; })}
    </div>
  );
}

// One drawing. With `callouts` its parts carry numbers (drawings.jsx
// DRAWING_MARKS) and the key beside it names each one - a caption that lists
// five parts in a row tells nobody which is which.
function OneDrawing({ d }) {
  const keys = (Array.isArray(d.callouts) ? d.callouts : []).slice(0, marksFor(d.draw));
  if (keys.length) {
    return (
      <div className={`kb-fig-drawing keyed${keys.length > 5 ? ' tall' : ''}`}>
        <Drawing name={d.draw} title={d.label || d.title} marks={keys.length} />
        <ol className="kb-fig-key">
          {keys.map((k, i) => <li key={i}><i aria-hidden="true">{i + 1}</i><span className="kb-fig-text"><b>{k.label}</b>{k.note && <span>{k.note}</span>}</span></li>)}
        </ol>
      </div>
    );
  }
  return (
    <div className="kb-fig-drawing">
      <Drawing name={d.draw} title={d.label || d.title} />
      {(d.label || d.note) && <div className="kb-fig-text">{d.label && <b>{d.label}</b>}{d.note && <span>{d.note}</span>}</div>}
    </div>
  );
}

function Drawings({ d }) {
  return (
    <div className="kb-fig-drawings">
      {(d.items || []).map((it, i) => (
        <div key={i} className="kb-fig-draw">
          <Drawing name={it.draw} title={it.label} />
          <div className="kb-fig-text">{it.label && <b>{it.label}</b>}{it.note && <span>{it.note}</span>}</div>
        </div>
      ))}
    </div>
  );
}

// Side by side, an icon each: a list a person scans instead of reads.
function Icons({ d }) {
  return (
    <ul className="kb-fig-icons">
      {(d.items || []).map((it, i) => (
        <li key={i} style={tone(it.tone) ? { '--tone': tone(it.tone) } : undefined}>
          <FigIcon name={it.icon} size={26} />
          <span className="kb-fig-text"><b>{it.label}</b>{it.note && <span>{it.note}</span>}</span>
        </li>
      ))}
    </ul>
  );
}

// Words meant to be used as they are (an ask for Claude): one press copies them.
function Asks({ d }) {
  const [done, setDone] = useState(-1);
  const copy = (it, i) => { copyText(it.label); setDone(i); setTimeout(() => setDone((x) => (x === i ? -1 : x)), 1600); };
  return (
    <ul className="kb-fig-asks">
      {(d.items || []).map((it, i) => (
        <li key={i}>
          <FigIcon name={it.icon} />
          <span className="kb-fig-text"><b>{it.label}</b>{it.note && <span>{it.note}</span>}</span>
          <button type="button" className={`kb-fig-copy${done === i ? ' done' : ''}`} onClick={() => copy(it, i)} aria-label={`Copy: ${it.label}`}>{done === i ? <><Check size={14} />Copied</> : <><Copy size={14} />Copy</>}</button>
        </li>
      ))}
    </ul>
  );
}

// The outlines are drawn over the picture, not into it: they stay crisp, and a
// new screenshot or a moved button is a change of numbers, not of artwork.
function Shot({ d }) {
  if (!d.src || !(d.w > 0) || !(d.h > 0)) return null;
  const marks = d.callouts || [];
  const pct = (v, of) => `${((Number(v) || 0) / of) * 100}%`;
  return (
    <div className="kb-shot">
      <a className="kb-shot-pic" href={d.src} target="_blank" rel="noopener noreferrer" title="Open the full-size picture" style={{ maxWidth: d.w }}>
        <img src={d.src} alt={d.alt || d.title || ''} width={d.w} height={d.h} loading="lazy" />
        {marks.map((m, i) => (
          <span key={i} className={`kb-shot-mark${m.at ? ` ${m.at}` : ''}`} aria-hidden="true" style={{ left: pct(m.x, d.w), top: pct(m.y, d.h), width: pct(m.w, d.w), height: pct(m.h, d.h) }}><i>{i + 1}</i></span>
        ))}
      </a>
      {marks.length > 0 && (
        <ol className="kb-fig-key">
          {marks.map((m, i) => <li key={i}><i aria-hidden="true">{i + 1}</i><span className="kb-fig-text">{m.text}</span></li>)}
        </ol>
      )}
    </div>
  );
}

const KINDS = { steps: Steps, timeline: Timeline, compare: Compare, sizes: Sizes, bars: Bars, stats: Stats, layout: Layout, cycle: Cycle, drawing: OneDrawing, drawings: Drawings, icons: Icons, asks: Asks, screen: Screen, shot: Shot };

export default function Figure({ kind, data }) {
  const Body = KINDS[kind];
  const d = data && typeof data === 'object' ? data : {};
  if (!Body) return null;
  return <Frame kind={kind} title={d.title} caption={d.caption} wide={kind === 'layout' || kind === 'compare' || kind === 'drawings' || kind === 'screen'}><Body d={d} /></Frame>;
}

// Starting shapes for the editor's Add Block > Figure.
export const FIGURE_TEMPLATES = {
  steps: { title: 'How it goes', items: [{ label: 'First', note: 'what happens' }, { label: 'Then', note: '' }, { label: 'Finally', note: '' }] },
  timeline: { title: 'Day by day', items: [{ at: 'Day 1', label: 'Rent is due', tone: '' }, { at: 'Day 11', label: 'Late fee posts', tone: 'warn' }] },
  compare: { title: 'Side by side', columns: [{ name: 'Option A', facts: ['One fact', 'Another'] }, { name: 'Option B', facts: ['One fact', 'Another'] }] },
  sizes: { title: 'To scale', unit: 'ft', items: [{ name: '5x5', w: 5, h: 5, note: 'a closet' }, { name: '10x10', w: 10, h: 10, note: 'a one-bedroom apartment' }] },
  bars: { title: 'How they compare', unit: '%', max: 100, items: [{ label: 'One', value: 60 }, { label: 'Two', value: 35 }] },
  stats: { title: 'The numbers', items: [{ value: '1 in 8', label: 'households rent storage' }, { value: '85%', label: 'national occupancy' }] },
  layout: { title: 'Where things are', cols: 12, rows: 6, regions: [{ label: 'Left menu', x: 1, y: 1, w: 3, h: 6 }, { label: 'Header', x: 4, y: 1, w: 9, h: 1 }, { label: 'The page', x: 4, y: 2, w: 9, h: 5, tone: 'ok' }] },
  cycle: { title: 'Round and round', items: [{ label: 'Rent due' }, { label: 'Autopay runs' }, { label: 'Paid through' }] },
  drawing: { title: 'Measure hitch to bumper', draw: 'measure-length', label: 'The storage length', note: 'from the coupler to the rearmost thing on the back' },
  drawings: { title: 'What they look like', items: [{ draw: 'rv-class-a', label: 'Class A', note: '25 to 45 ft' }, { draw: 'rv-travel-trailer', label: 'Travel trailer', note: '12 to 35 ft, plus the tongue' }] },
  icons: { title: 'Bring These', items: [{ icon: 'id-card', label: 'Your ID', note: 'a license or a passport' }, { icon: 'key', label: 'Your keys' }, { icon: 'smartphone', label: 'Your phone', note: 'signed in to Nexus' }] },
  asks: { title: 'Say This', items: [{ icon: 'message', label: 'Thank you for calling Greens Storage. How can I help?', note: 'when you pick up' }] },
  screen: { title: 'The Time Clock', device: 'computer', module: 'Workday', tabs: ['Overview', 'Time Sheet', 'Time Off', 'Performance'], tab: 'Overview', badge: 2,
    parts: [{ kind: 'clock', state: 'in', value: '3h 12m', label: 'Punched in at 8:02 AM', tabs: ['Today', 'This Week', 'Pay Period'], tab: 'Today', buttons: [{ label: 'Start Break', n: 1 }, { label: 'Punch Out', primary: true, n: 2 }] }],
    callouts: [{ n: 1, text: 'Start Break pauses your paid time.' }, { n: 2, text: 'Punch Out ends your day.' }] },
  shot: { title: 'Claude\'s Menu', src: '/course-shots/ai-fundamentals/menu.webp', alt: 'The left menu in Claude', w: 352, h: 440, callouts: [{ x: 10, y: 60, w: 332, h: 40, text: 'New starts a fresh conversation.' }] },
};
export const FIGURE_KINDS = Object.keys(KINDS);
