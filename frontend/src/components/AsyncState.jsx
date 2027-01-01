import { useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';

// Shared "couldn't load this" presentation - never surfaces raw exception text
// (e.g. "Failed to fetch", "API error 500") to end users. The technical reason
// stays in the console for whoever's debugging; the user just sees a friendly,
// retry-able message.
export function ErrorBanner({ message, onRetry, retryLabel = 'Retry' }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '14px 16px', borderRadius: 10, background: 'hsla(var(--color-red),0.08)', color: 'hsl(var(--color-red))', fontSize: 13 }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <AlertCircle size={16} /> {message}
      </span>
      {onRetry && (
        <button className="secondary-btn" style={{ flexShrink: 0 }} onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}

// The same thing said as a plain line, for inside a card or a list: no box of
// its own (the no-rectangle rule).
export function LoadFailed({ text, onRetry, retryLabel = 'Try Again', style }) {
  return (
    <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', ...style }}>
      {text}{' '}
      <button type="button" className="link-btn" style={{ display: 'inline', margin: 0 }} onClick={onRetry}>{retryLabel}</button>
    </div>
  );
}

// The one Nexus loader (Neil, Sep 29): a green sweep ring, styled by `.nxl` in
// style.css. It is for something being DONE (a button working, signing in, a
// popup's code arriving); content that is on its way is the skeleton below.
// Four named sizes cover every screen; a number is for the ring
// standing in for an icon inside a button, so the button keeps its shape.
// It is green by default and white inside .primary-btn; pass
// `color="currentColor"` (or className "nxl-inherit") on any other dark surface.
export const LOADER_SIZES = { page: 88, view: 64, section: 40, inline: 20 };

export function Spinner({ size = 'inline', color, label = 'Loading', className, style }) {
  const px = typeof size === 'number' ? size : (LOADER_SIZES[size] || LOADER_SIZES.inline);
  const cls = ['nxl', 'nxl-in', px <= 20 ? 'nxl-sm' : '', className].filter(Boolean).join(' ');
  return (
    <span className={cls} role="img" aria-label={label} style={{ '--s': `${px}px`, ...(color ? { color } : null), ...style }}>
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <circle className="nxl-track" cx="24" cy="24" r="20" />
        <circle className="nxl-arc" cx="24" cy="24" r="20" />
      </svg>
    </span>
  );
}

// ── The skeleton: content-shaped rows that sheen while a screen loads ────────
// A title, then rows of a rounded square and a few lines with a hairline
// between them, every bar carrying the one sheen (`.nx-skel`) in step.
const ROW_HEIGHT = 72;    // a list row: the square and three lines
const ROW_GAP = 14;       // the space between rows, with the hairline in it
const LINE = 10;          // a line of text
const SQUARE_FROM = 40;   // a row shorter than this has no room for the square
const BAR_BELOW = 24;     // a block shorter than this IS a line of text
const TALL_FROM = 130;    // a block taller than this reads as several rows
const FADE_IN = { animation: 'nx-fade-in .24s ease-out both' };
const LINE_WIDTHS = { 1: ['70%'], 2: ['40%', '75%'] };
const TEXT_WIDTHS = ['62%', '72%', '100%', '100%'];

function Bar({ width, height = LINE, radius = 999, ...rest }) {
  return <div className="nx-skel" style={{ width, height, borderRadius: radius, flex: 'none' }} {...rest} />;
}

function SkeletonRow({ height }) {
  if (height < BAR_BELOW) return <Bar width="100%" height={height} />;
  const lines = Math.min(TEXT_WIDTHS.length, Math.floor((height + LINE) / (LINE * 2)));
  const widths = LINE_WIDTHS[lines] || TEXT_WIDTHS.slice(0, lines);
  const side = Math.min(44, height - 12);
  return (
    <div data-skel-row style={{ height, display: 'flex', alignItems: 'center' }}>
      <div style={{ display: 'flex', gap: 14, width: '100%', alignItems: lines > 2 ? 'flex-start' : 'center' }}>
        {height >= SQUARE_FROM && <Bar width={side} height={side} radius={10} />}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: LINE }}>
          {widths.map((w, i) => <Bar key={i} width={w} />)}
        </div>
      </div>
    </div>
  );
}

// Rows with a hairline between them. A rule takes exactly ROW_GAP of height.
function SkeletonRows({ count, height }) {
  const ruled = height >= BAR_BELOW;
  return [...Array(count)].map((_, i) => (
    <div key={i} {...(i > 0 && ruled ? { 'data-skel-rule': '' } : null)}
      style={i === 0 ? null : ruled
        ? { marginTop: ROW_GAP / 2 - 1, paddingTop: ROW_GAP / 2, borderTop: '1px solid var(--line)' }
        : { marginTop: ROW_GAP }}>
      <SkeletonRow height={height} />
    </div>
  ));
}

const SLOW_NOTE = 'Still working. This is taking longer than usual.';

// What stands in for a screen, panel or modal body while it loads: the
// skeleton, filling the space the caller gives it and fading out at the foot,
// so it never changes the height of the page. Shows nothing for the first
// 150 ms so a fast answer never flashes, and after 8 s adds a plain note (and
// Try Again when there is a retry) so a long wait never looks frozen. The
// label is what a screen reader hears.
// `compact` is the two-line form for a widget body, dropdown or drawer section.
export function LoadingState({ label, onRetry, minHeight = 160, delay = 150, slowAfter = 8000, compact = false, style }) {
  const [shown, setShown] = useState(delay <= 0);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const a = setTimeout(() => setShown(true), Math.max(0, delay));
    const b = setTimeout(() => setSlow(true), slowAfter);
    return () => { clearTimeout(a); clearTimeout(b); };
  }, [delay, slowAfter]);
  const status = { role: 'status', 'aria-busy': 'true', 'aria-live': 'polite', 'aria-label': label || 'Loading' };
  // A label that says what is being done ("Reading the books", a live count)
  // is drawn as one quiet line; one that only says "Loading ..." adds nothing
  // to a skeleton and is kept for screen readers alone.
  const caption = label && !/^loading\b/i.test(label) && (
    <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>{label}</div>
  );
  const note = slow && (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, ...FADE_IN }}>
      <span>{SLOW_NOTE}</span>
      {onRetry && <button type="button" className="secondary-btn" onClick={onRetry}>Try Again</button>}
    </div>
  );
  if (compact) {
    return (
      <div {...status} style={{ padding: '12px 4px', minHeight: 44, width: '100%', boxSizing: 'border-box', ...style }}>
        {shown && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: LINE, ...FADE_IN }}>
            {caption}
            {note}
            <Bar width="55%" />
            <Bar width="80%" />
          </div>
        )}
      </div>
    );
  }
  // A title only where there is room for one under it (a page, a tall panel).
  const titled = typeof minHeight !== 'number' || minHeight >= 240;
  // No fade once the long-wait note is up: in a short box it would dim Try Again.
  const fade = slow ? 'none' : 'linear-gradient(#000 55%, transparent)';
  return (
    <div {...status} style={{ position: 'relative', overflow: 'hidden', width: '100%', alignSelf: 'stretch', boxSizing: 'border-box', minHeight, ...style }}>
      {shown && (
        <div style={{ position: 'absolute', inset: 0, padding: '8px 0', display: 'flex', flexDirection: 'column', gap: ROW_GAP, textAlign: 'left', maskImage: fade, WebkitMaskImage: fade, ...FADE_IN }}>
          {caption}
          {note}
          {titled && (
            <div data-skel-title style={{ display: 'flex', flexDirection: 'column', gap: LINE, marginBottom: 6 }}>
              <Bar width="34%" height={22} />
              <Bar width="52%" height={12} />
            </div>
          )}
          <div><SkeletonRows count={12} height={ROW_HEIGHT} /></div>
        </div>
      )}
    </div>
  );
}

// Full-height version for lazy-loaded screens (Suspense fallbacks): the
// skeleton sits where the screen's content will be.
export function ViewLoading({ label, minHeight = '60vh' }) {
  return <LoadingState label={label} minHeight={minHeight} />;
}

// Fallback for a lazy-loaded modal or drawer: dims the screen at once (so the
// click is seen to do something) and shows a white ring only if the code takes
// more than a moment to arrive.
export function ModalLoading({ zIndex = 1200 }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShown(true), 150); return () => clearTimeout(t); }, []);
  return (
    <div role="status" aria-busy="true" style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.32)', zIndex, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      {shown && <Spinner size="section" color="#fff" />}
    </div>
  );
}

// Placeholder rows while content loads - keeps layout stable and avoids a
// jarring blank-then-pop transition. `count` blocks of `height` take exactly
// the space they always did (count x height, ROW_GAP between), drawn as the
// skeleton's rows: a short block is a line, a tall one a short list. With
// `gridTemplateColumns` each cell is a block. `borderRadius` is still accepted
// from older callers and no longer used - the skeleton has one shape.
export function SkeletonBlocks({ count = 3, height = 120, gridTemplateColumns }) {
  const split = height > TALL_FROM ? Math.round(height / (ROW_HEIGHT + ROW_GAP)) : 1;
  const rowHeight = (height - (split - 1) * ROW_GAP) / split;
  if (gridTemplateColumns) {
    return (
      <div aria-hidden="true" style={{ display: 'grid', gridTemplateColumns, gap: ROW_GAP }}>
        {[...Array(count)].map((_, i) => <div key={i}><SkeletonRows count={split} height={rowHeight} /></div>)}
      </div>
    );
  }
  return <div aria-hidden="true"><SkeletonRows count={count * split} height={rowHeight} /></div>;
}

// A count that has not loaded yet: a short sheen bar where the number goes,
// never a 0 (a zero is a believable answer). Sized in em so it fits any tile.
export function CountSkeleton({ width = '1.6em' }) {
  return <span className="nx-skel" role="status" aria-label="Loading" data-count-skeleton
    style={{ display: 'inline-block', width, height: '0.8em', verticalAlign: 'middle', borderRadius: 6 }} />;
}

// Wraps the load → error → empty → content lifecycle for a section so every
// view handles it the same friendly way instead of rolling its own.
export default function AsyncSection({
  loading, error, isEmpty,
  errorMessage = "This couldn't be loaded right now - please try again.",
  emptyContent = null,
  onRetry,
  retryLabel,
  skeleton = <SkeletonBlocks />,
  children,
}) {
  if (error) return <ErrorBanner message={errorMessage} onRetry={onRetry} retryLabel={retryLabel} />;
  if (loading) return skeleton;
  if (isEmpty) return emptyContent;
  return children;
}
