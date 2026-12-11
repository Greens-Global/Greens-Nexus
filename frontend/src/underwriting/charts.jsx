// Underwriting graphics on a tab. Every one is a spec (./viz/specs.js) drawn
// by the one chart kit (./viz/Chart.jsx) - the same spec the package prints
// (./package/pdfCharts.js), so the screen and the PDF never disagree. A new
// graphic is a spec builder and, only when no kind fits, a kind in
// ./viz/layout.js; never a second chart library here.
import { useMemo } from 'react';
import { FS } from '../lib/typeScale';
import { HINT, fmtBy } from './lib';
import Chart from './viz/Chart';
import {
  cashSpec, fundingSpec, occupancySpec, phasesSpec, rateHistorySpec, tornadoSpec,
} from './viz/specs';

const TITLE = { fontSize: FS.body, fontWeight: 600, color: 'var(--ink)', margin: '0 0 8px' };

/**
 * A graphic in its place: an optional small title, the chart, one quiet line under it.
 * Nothing at all when there is nothing to draw and no `empty` line to say why.
 */
export function Figure({ title, spec, note, empty = null, maxWidth = 760, style }) {
  if (!spec && !empty) return null;
  return (
    <figure style={{ margin: '14px 0 6px', minWidth: 0, ...style }}>
      {title && <figcaption style={TITLE}>{title}</figcaption>}
      <Chart spec={spec} maxWidth={maxWidth} empty={empty} />
      {note && spec && <div style={{ ...HINT, marginTop: 8, maxWidth }}>{note}</div>}
    </figure>
  );
}

/** Two or three figures side by side where the window has room, one under the other where it does not. */
export const FigureRow = ({ children, min = 340 }) => (
  <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${min}px), 1fr))`, gap: '10px 48px', alignItems: 'start' }}>{children}</div>
);

/** Occupancy month by month, with each phase's build shaded. */
export function OccupancyChart({ result, model }) {
  const spec = useMemo(() => occupancySpec(result, model), [result, model]);
  return <Figure spec={spec} maxWidth={900} empty="Add a unit mix to see how it fills." />;
}

/** NOI and cash flow after debt, year by year. */
export function CashChart({ result, height }) {
  const spec = useMemo(() => cashSpec(result, { height }), [result, height]);
  return <Figure spec={spec} maxWidth={900} style={{ margin: '4px 0' }} />;
}

/** What has been spent on the build so far and how much of it the loans carry, month by month. */
export function FundingChart({ result, model }) {
  const spec = useMemo(() => fundingSpec(result, model), [result, model]);
  return (
    <Figure title="Spent So Far and the Loan Balance" spec={spec} maxWidth={900}
      empty="Nothing is being built yet. Add a phase to see the spending and the loan."
      note="The gap between the two lines is the equity in the deal." />
  );
}

/** The phases laid along the hold: when each is built, and when the property stabilizes. */
export function PhaseTimeline({ result, model }) {
  const spec = useMemo(() => phasesSpec(result, model), [result, model]);
  return <Figure spec={spec} maxWidth={900} style={{ margin: '10px 0 4px' }} />;
}

/** What moves the answer most: each driver one notch down and up, widest first. */
export function Tornado({ data }) {
  const spec = useMemo(() => tornadoSpec(data), [data]);
  return (
    <Figure spec={spec} maxWidth={860} empty="Nothing moves this figure yet."
      note={`The line in the middle is today's answer, ${fmtBy(data.fmt, data.base, { asRule: true })}. Each row moves one thing a notch each way and leaves the rest alone.`} />
  );
}

/** One size's competitor average on each survey day, and our rate as the line to clear. */
export function RateHistoryChart({ rows, ours, label }) {
  const spec = useMemo(() => rateHistorySpec(rows, ours, label), [rows, ours, label]);
  return <Figure spec={spec} maxWidth={860} empty="Two surveys on different days are needed to see how it moved." />;
}
