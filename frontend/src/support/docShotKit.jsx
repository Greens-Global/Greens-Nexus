// The drawing kit for Help > Documentation's pictures (DocShots.jsx).
//
// Neil, 12/22/2026 ("make sure all of them are annotated and simple to
// understand"): a picture draws THE PART OF THE SCREEN THE TEXT IS ABOUT, at
// the app's own text size - never a whole window shrunk until its words are a
// grey blur. The rules every picture keeps:
//   - Real words everywhere: no grey placeholder bars.
//   - The type scale (lib/typeScale.js): 12 label, 13 body, 15 title.
//   - At most five numbered marks, each on the one control it names.
//   - The 11/17 look: hairlines between rows, a state as colored words,
//     no pills, no tiles, no colored bars.
//   - Light and dark mode come free: only the app's CSS tokens.
import { Fragment } from 'react';
import { Search as SearchIcon } from 'lucide-react';

export const BRAND = 'var(--wk-brand, #2b45e1)';
// Brand as TEXT: the brand in light mode, lifted to read on the dark card.
export const BRAND_INK = 'var(--wk-brand-ink)';
export const solid = (c) => `hsl(var(--color-${c}))`;
const FONT = 'Inter, sans-serif';

// A numbered mark on the corner of what it names. `at` picks the corner.
const CORNER = {
  tr: { top: -11, right: -11 }, tl: { top: -11, left: -11 },
  br: { bottom: -11, right: -11 }, bl: { bottom: -11, left: -11 },
  r: { top: '50%', right: -30, marginTop: -11 }, l: { top: '50%', left: -30, marginTop: -11 },
};
export function Mark({ n, at = 'tr', block, style, children }) {
  return (
    <span style={{ position: 'relative', display: block ? 'block' : 'inline-flex', width: block ? undefined : 'fit-content', ...style }}>
      {children}
      <span style={{
        position: 'absolute', ...CORNER[at], width: 22, height: 22, borderRadius: '50%',
        background: BRAND, color: '#fff', fontSize: 12, fontWeight: 800, fontFamily: FONT,
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2,
        boxShadow: '0 0 0 3px var(--card), 0 2px 6px rgba(0,0,0,.25)',
      }}>{n}</span>
    </span>
  );
}

export const Row = ({ children, gap = 8, style }) => <div style={{ display: 'flex', gap, alignItems: 'center', minWidth: 0, ...style }}>{children}</div>;
export const Col = ({ children, gap = 8, style }) => <div style={{ display: 'flex', flexDirection: 'column', gap, minWidth: 0, ...style }}>{children}</div>;

// Words in a line. tone: 'muted' (default) | 'ink' | a color name ('red', 'green').
export const Words = ({ children, tone = 'muted', size = 12, strong, style }) => (
  <span style={{
    fontSize: size, fontWeight: strong ? 700 : 500, whiteSpace: 'nowrap',
    color: tone === 'ink' ? 'var(--ink)' : tone === 'muted' ? 'var(--muted)' : tone === 'brand' ? BRAND_INK : solid(tone),
    ...style,
  }}>{children}</span>
);

export const Title = ({ children, size = 15, style }) => (
  <div style={{ fontSize: size, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap', ...style }}>{children}</div>
);

export function Btn({ children, primary, danger, quiet, icon: Icon }) {
  const filled = primary || danger;
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 6, padding: children ? '6px 12px' : '6px 8px', borderRadius: 8,
      fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', fontFamily: FONT,
      background: danger ? '#b91c1c' : primary ? BRAND : quiet ? 'transparent' : 'var(--card)',
      color: filled ? '#fff' : quiet ? BRAND_INK : 'var(--ink)',
      border: filled || quiet ? '1px solid transparent' : '1px solid var(--line)',
    }}>{Icon && <Icon size={14} />}{children}</span>
  );
}

// A header tab, drawn as .hdr-tab / .hdr-tab.active draw it.
export const Tab = ({ children, active }) => (
  <span style={{
    fontSize: 13, fontWeight: 600, padding: '5px 10px', borderRadius: 7, whiteSpace: 'nowrap',
    background: active ? 'var(--card)' : 'transparent', color: active ? BRAND_INK : 'var(--muted)',
    border: `1px solid ${active ? 'var(--line)' : 'transparent'}`, boxShadow: active ? '0 1px 3px rgba(29,33,57,.08)' : 'none',
  }}>{children}</span>
);

// An underlined tab strip inside a page or card.
export const Seg = ({ items, active }) => (
  <Row gap={16}>
    {items.map((t) => (
      <span key={t} style={{
        fontSize: 13, fontWeight: 600, paddingBottom: 4, whiteSpace: 'nowrap',
        color: t === active ? BRAND_INK : 'var(--muted)', borderBottom: `2px solid ${t === active ? BRAND : 'transparent'}`,
      }}>{t}</span>
    ))}
  </Row>
);

export const SearchBox = ({ children, style }) => (
  <span style={{
    display: 'inline-flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, padding: '7px 10px',
    border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', ...style,
  }}><SearchIcon size={14} />{children}</span>
);

// A labeled box of a form. `value` is drawn as typed; `hint` as the box's placeholder.
// A labelled box. `n` puts the step's mark right after the label, so it can
// never be read as the next field's.
export const Field = ({ label, value, hint, n, style }) => (
  <Col gap={5} style={{ flex: 1, ...style }}>
    <Row gap={6}><Words tone="ink" strong>{label}</Words>{n != null && <Num n={n} />}</Row>
    <span style={{
      padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)',
      fontSize: 13, color: value ? 'var(--ink)' : 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    }}>{value || hint}</span>
  </Col>
);

// A mark that sits in the line, beside the words it numbers.
export const Num = ({ n }) => (
  <span style={{
    width: 20, height: 20, borderRadius: '50%', background: BRAND, color: '#fff', fontSize: 11, fontWeight: 800,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
  }}>{n}</span>
);

export const Avatar = ({ initials, size = 28 }) => (
  <span style={{
    width: size, height: size, borderRadius: 8, flexShrink: 0, background: 'var(--mist)', border: '1px solid var(--line)',
    color: 'var(--muted)', fontSize: 11, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  }}>{initials}</span>
);

export const Circle = ({ done }) => (
  <span style={{ width: 16, height: 16, borderRadius: '50%', flexShrink: 0, border: `1.5px solid ${done ? solid('green') : 'var(--muted)'}`, background: done ? solid('green') : 'transparent' }} />
);

// One row of a list: what leads it, its title and line under it, what ends it.
// Rows are parted by hairlines.
export function Item({ lead, title, meta, end, last }) {
  return (
    <Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
      {lead}
      <Col gap={2} style={{ flex: 1 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
        {meta && <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{meta}</span>}
      </Col>
      {end}
    </Row>
  );
}

// A small heading over a group of rows.
export const Group = ({ children }) => <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', padding: '10px 0 2px' }}>{children}</div>;

// The frame every picture sits in: the module's own header (its name, its tabs,
// its buttons) at the app's size, then the part of the page the text is about.
// `module` may be left out for a picture of one sheet, card or menu.
export function Screen({ module, back, tabs = [], active, actions, children, pad = 16 }) {
  return (
    <div aria-hidden="true" style={{
      border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden', background: 'var(--paper)',
      boxShadow: '0 8px 24px rgba(15,23,42,.07)', fontFamily: FONT, userSelect: 'none', color: 'var(--ink)',
    }}>
      {module && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', background: 'var(--card)', borderBottom: '1px solid var(--line)', flexWrap: 'wrap', rowGap: 8 }}>
          <Col gap={1} style={{ marginRight: 4 }}>
            {back && <Words size={11}>&larr; {back}</Words>}
            <Title>{module}</Title>
          </Col>
          {tabs.length > 0 && <Row gap={2} style={{ flexWrap: 'wrap', rowGap: 4 }}>{tabs.map((t, i) => (typeof t === 'string' ? <Tab key={t} active={t === active}>{t}</Tab> : <Fragment key={i}>{t}</Fragment>))}</Row>}
          {actions && <Row gap={8} style={{ marginLeft: 'auto' }}>{actions}</Row>}
        </div>
      )}
      <div style={{ padding: pad }}>{children}</div>
    </div>
  );
}

// A card on the page (a widget, a panel). Hairline edge, no colored bar.
export const Card = ({ children, style }) => (
  <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, padding: 14, ...style }}>{children}</div>
);

// A sheet from the right: the page shows as a strip to its left, the sheet's
// shadow falling on it - never a grey bar.
export function Sheet({ title, children, foot }) {
  return (
    <div style={{ paddingLeft: 28, background: 'var(--paper)' }}>
      <Col gap={12} style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, padding: 16, boxShadow: '-10px 0 24px rgba(15,23,42,.10)' }}>
        {title && <Title size={15}>{title}</Title>}
        {children}
        {foot && <Row gap={8} style={{ justifyContent: 'flex-end', paddingTop: 4 }}>{foot}</Row>}
      </Col>
    </div>
  );
}
