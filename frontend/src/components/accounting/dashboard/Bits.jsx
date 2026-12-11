import { AlertTriangle, ArrowDownRight, ArrowRight, ArrowUpRight, Info } from 'lucide-react';
import { SkeletonBlocks } from '../../AsyncState';
import { pct } from '../../../accounting/dashboard/model/money';
import { ColumnResizer } from '../reportControls';
import { useColumnWidths } from '../tableHooks';
import { headStyle } from '../columnStyles';
import { useBooksDown } from './DashContext';
import { useDashNav } from './nav';

// Small pieces every dashboard tab shares, in the Nexus idiom: inline styles
// on the app's CSS variables, Inter, the same card and pill shapes the rest
// of the Accounting screen uses.

export const OK = 'var(--ok-fg, #15803d)';
export const BAD = 'var(--bad-fg, #dc2626)';
export const WARN = 'var(--warn-fg)';
export const BRAND = 'var(--wk-brand, #2b45e1)';
// Brand as TEXT: the brand in light mode, lifted to read on the dark card (style.css --wk-brand-ink).
export const BRAND_INK = 'var(--wk-brand-ink)';
export const toneColor = (good) => (good ? OK : BAD);

export const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
export const input = { padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border-color)', fontSize: 13, fontFamily: 'inherit', background: 'var(--bg-card)', color: 'var(--text-primary)' };
export const pill = (active) => ({
  padding: '6px 12px', borderRadius: 999, fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
  border: `1px solid ${active ? BRAND : 'var(--border-color)'}`,
  background: active ? 'var(--wk-brand-tint, #e8ecfd)' : 'var(--bg-card)',
  color: active ? BRAND_INK : 'var(--text-secondary)',
});

// A state is colored WORDS, never a pill (Neil, 11/17/2026: no pill or tag box
// around a count or a state; step 4 of the 12/06/2026 Accounting plan). The
// name stays so every widget keeps its one way to say a state; a warning
// still carries its icon (DESIGN.md "Live accent": never color alone).
const CHIP = { ok: OK, bad: BAD, wait: WARN, fyi: 'var(--text-muted)', neutral: 'var(--text-secondary)' };

export function Chip({ tone = 'neutral', children, title, style, icon = true }) {
  return (
    <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', color: CHIP[tone], ...style }}>
      {tone === 'wait' && icon ? <AlertTriangle size={12} aria-hidden="true" style={{ flexShrink: 0 }} /> : null}
      {children}
    </span>
  );
}

/** Signed % change pill. `goodUp=false` for costs: a rise is bad. */
// `text` replaces the percent when the change is not a ratio ("+2.1 pts", "-3.1 mo").
export function Delta({ v, goodUp = true, suffix, style, text }) {
  if (v == null || !Number.isFinite(v)) return null;
  const up = v >= 0;
  const good = goodUp ? up : !up;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: 12, fontWeight: 700, color: toneColor(good), fontVariantNumeric: 'tabular-nums', ...style }}>
      {up ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}
      {text ?? pct(v)}
      {suffix ? <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>&nbsp;{suffix}</span> : null}
    </span>
  );
}

// A tile's or a figure's label: Title Case words at the label size - it was
// 11px spaced capitals (an "uppercase eyebrow", retired 11/17/2026).
export function Eyebrow({ children, style }) {
  return <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', ...style }}>{children}</div>;
}

/** The framed card every widget and page panel renders inside. */
// Oct 6: its paddings follow the person's Dashboard density (--dash-* on the
// .acct-dash wrapper Accounting.jsx draws; the fallbacks are Comfortable).
export function Panel({ title, sub, right, children, style, bodyStyle, flash, onOpenReport, reportLabel = 'Open Report' }) {
  return (
    <div style={{ ...card, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden', outline: flash ? `2px solid ${BRAND}` : 'none', ...style }}>
      {/* In a narrow panel the controls drop under the title before the title is
          squeezed to a letter a line (the Close checklist at 1,024 px). */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px 12px', padding: 'var(--dash-head-pad, 12px 16px)', borderBottom: '1px solid var(--border-color)' }}>
        <div style={{ minWidth: 0, flex: `1 1 ${sub ? 220 : 84}px` }}>
          {/* A title is read whole: it takes a second line before it is cut ("Net
              Income · MTD" and "Net Income · YTD" both read "Net Income..."). */}
          <h3 title={typeof title === 'string' ? title : undefined} style={{ margin: 0, fontSize: 14, fontWeight: 700, lineHeight: 1.3, overflow: 'hidden', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflowWrap: 'break-word' }}>{title}</h3>
          {sub ? <div style={{ marginTop: 2, fontSize: 12, color: 'var(--text-muted)' }}>{sub}</div> : null}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginLeft: 'auto', maxWidth: '100%' }}>
          {right}
          {onOpenReport ? (
            <button type="button" onClick={onOpenReport} style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 600, color: BRAND_INK, fontFamily: 'inherit' }}>
              {reportLabel} <ArrowRight size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div style={{ flex: 1, padding: 'var(--dash-pad, 16px)', ...bodyStyle }}>{children}</div>
    </div>
  );
}

/** `setUp`: [sub key, where] - a "Set Up in <where>" link to the screen that holds the missing data. */
export function EmptyBox({ title, body, style, setUp }) {
  const nav = useDashNav();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 96, height: '100%', padding: '24px 16px', textAlign: 'center', border: '1px dashed var(--border-color)', borderRadius: 10, ...style }}>
      <Info size={16} style={{ color: 'var(--text-muted)' }} />
      <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>
      {body ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{body}</div> : null}
      {setUp && (nav.can?.(setUp[0]) ?? true) ? <button type="button" onClick={() => nav(setUp[0])} style={{ marginTop: 4, border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 600, color: BRAND_INK }}>Set Up in {setUp[1]}</button> : null}
    </div>
  );
}

/** `failed`: this widget's own read failed - "Could not load" instead of a skeleton that never ends. */
export function LoadingBox({ height = 120, failed = false }) {
  // The books could not be read: say so rather than wait forever (11/11/2026).
  const down = useBooksDown();
  if (failed || down) return <EmptyBox title="Could not load" body={failed && !down ? 'Retry above to read it again.' : undefined} style={{ minHeight: Math.min(height, 96) }} />;
  return <SkeletonBlocks count={1} height={height} borderRadius={10} />;
}

/** Stacked horizontal meter. Segments are shares 0..1 with a color. */
export function Meter({ segments, height = 8, style }) {
  return (
    <div aria-hidden style={{ display: 'flex', height, width: '100%', overflow: 'hidden', borderRadius: 999, background: 'var(--bg-secondary)', ...style }}>
      {segments.map((s, i) => (
        <div key={i} title={s.title} style={{ height: '100%', width: `${Math.max(0, Math.min(100, s.share * 100))}%`, background: s.color ?? seriesColor(i) }} />
      ))}
    </div>
  );
}

/** Big-number tile for the tab headers (Cash, Performance, Close). */
export function Tile({ label, value, sub, subColor, style }) {
  return (
    <div style={{ ...card, padding: 'var(--dash-head-pad, 12px 14px)', ...style }}>
      <Eyebrow>{label}</Eyebrow>
      <div style={{ marginTop: 4, fontSize: 18, fontWeight: 700, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
      {sub ? <div style={{ marginTop: 4, fontSize: 12, color: subColor ?? 'var(--text-muted)' }}>{sub}</div> : null}
    </div>
  );
}

export function Footnote({ children, style }) {
  return <p style={{ margin: '12px 0 0', fontSize: 11, lineHeight: 1.4, color: 'var(--text-muted)', ...style }}>{children}</p>;
}

export function Dot({ color }) {
  return <span aria-hidden style={{ display: 'inline-block', width: 10, height: 10, flexShrink: 0, borderRadius: 3, background: color }} />;
}

/** In-page section switcher: one section at a time, no scrolling between them. */
// Plain words with the open one underlined, like every other Accounting
// sub-tab (.acct-tabs; Neil, 12/02/2026: "no filled pills"). A count beside a
// name is a plain number.
export function SectionTabs({ tabs, value, onChange, style }) {
  return (
    <div role="tablist" aria-label="Section" className="scroll-tabs acct-tabs" style={{ borderBottom: '1px solid var(--border-color)', ...style }}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={t.id === value} onClick={() => onChange(t.id)}>
          {t.label}{t.badge != null ? <span style={{ marginLeft: 6, fontWeight: 400, color: 'var(--text-muted)' }}>{t.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** Row group heading inside a req-table. */
export function GroupRow({ title, cols }) {
  return (
    <tr style={{ background: 'var(--bg-secondary)' }}>
      <td colSpan={cols} style={{ padding: '6px 10px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{title}</td>
    </tr>
  );
}

// No orange: orange means "in progress / now" only (DESIGN.md "Live accent").
export const SERIES = [BRAND, '#0998c3', '#7b4ea0', '#dc2626', '#15803d', '#6b8fd6', '#8a9a9f'];
/** The second series color of a two-series chart (expense, net income). */
export const SERIES_2 = '#7b4ea0';
export const seriesColor = (i) => SERIES[i % SERIES.length];
export const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
export const mono = { fontFamily: 'monospace', fontSize: 12, color: 'var(--text-muted)', marginRight: 6 };

/** Column widths for one dashboard table, kept per person (Charmi, 10/27 item 17: every report column resizes). */
export const useDashCols = (key) => useColumnWidths(`dash-${key}`, {}, { min: 50 });

/** A header cell the person can resize: <RTh cols={cols} id="actual" label="Actual" style={num} />. */
export function RTh({ cols, id, label, style, children }) {
  return <th style={headStyle(cols.width(id), style)}>{children ?? label}<ColumnResizer {...cols.resizer(id, label)} /></th>;
}
