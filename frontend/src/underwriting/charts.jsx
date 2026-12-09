// Underwriting charts. One job each, one y-axis each, a hover that names
// the figures, and a table beside it that carries the same numbers. Colors
// are the four series tokens in uw.css - never on text.
import {
  ResponsiveContainer, ComposedChart, LineChart, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine, ReferenceArea,
} from 'recharts';
import { FS } from '../lib/typeScale';
import { HINT, day, money, monthWords, pct, fmtBy } from './lib';

const dayOf = (ms) => day(new Date(ms).toISOString());

const AXIS = { fontSize: FS.label, fill: 'var(--muted)' };
const GRID = 'var(--uw-grid)';
export const SERIES = ['var(--uw-s1)', 'var(--uw-s2)', 'var(--uw-s3)', 'var(--uw-s4)'];

export function Legend({ items }) {
  return <div className="uw-legend">{items.map(([label, color]) => <span key={label}><i style={{ background: color }} />{label}</span>)}</div>;
}

function Tip({ active, payload, title, rows }) {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;
  return (
    <div className="uw-tip">
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{title(d)}</div>
      {rows(d).filter(Boolean).map(([label, value]) => (
        <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, color: 'var(--muted)' }}><span>{label}</span><b style={{ color: 'var(--ink)' }}>{value}</b></div>
      ))}
    </div>
  );
}

function Frame({ height = 240, empty, children }) {
  if (empty) return <div style={{ ...HINT, padding: '18px 0' }}>{empty}</div>;
  return <div style={{ width: '100%', height }}><ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer></div>;
}

/** Occupancy month by month, with each phase's build shaded and the sale marked. */
export function OccupancyChart({ result, model }) {
  const comps = result.lines.components.filter((c) => c.mode === 'units' && c.availUnits.some((v) => v > 0));
  const H = result.H;
  const data = [];
  for (let mo = 1; mo <= H; mo += 1) {
    const row = { mo, label: monthWords(model, mo), all: result.months.availUnits[mo] ? result.months.occUnits[mo] / result.months.availUnits[mo] : null, units: result.months.occUnits[mo], avail: result.months.availUnits[mo] };
    comps.forEach((c, i) => { row[`c${i}`] = c.availUnits[mo] ? c.occUnits[mo] / c.availUnits[mo] : null; });
    data.push(row);
  }
  const many = comps.length > 1;
  return (
    <>
      <Legend items={[...(many ? comps.map((c, i) => [c.name, SERIES[(i + 1) % 4]]) : []), [many ? 'Everything' : 'Occupancy', SERIES[0]]]} />
      <Frame empty={comps.length ? null : 'Add a unit mix to see how it fills.'}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="mo" type="number" domain={[1, H]} tick={AXIS} axisLine={false} tickLine={false} ticks={Array.from({ length: Math.floor(H / 12) }, (_, i) => (i + 1) * 12)} tickFormatter={(v) => `Yr ${v / 12}`} />
          <YAxis tick={AXIS} axisLine={false} tickLine={false} width={44} domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} />
          {result.phases.filter((p) => p.resolved).map((p) => <ReferenceArea key={p.id} x1={Math.max(1, p.start)} x2={Math.min(H, p.end)} fill="var(--muted)" fillOpacity={0.08} strokeOpacity={0} />)}
          <Tooltip cursor={{ stroke: 'var(--muted)', strokeDasharray: '3 3' }} content={<Tip title={(d) => d.label} rows={(d) => [
            ['Occupied', pct(d.all)], ['Units', `${Math.round(d.units).toLocaleString('en-US')} of ${Math.round(d.avail).toLocaleString('en-US')}`],
            ...(many ? comps.map((c, i) => [c.name, pct(d[`c${i}`])]) : []),
          ]} />} />
          {many && comps.map((c, i) => <Line key={c.id} type="monotone" dataKey={`c${i}`} stroke={SERIES[(i + 1) % 4]} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />)}
          <Line type="monotone" dataKey="all" stroke={SERIES[0]} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
        </LineChart>
      </Frame>
      {result.phases.some((p) => p.resolved) && <div style={HINT}>The shaded months are construction.</div>}
    </>
  );
}

/** NOI and cash flow after debt, year by year. */
export function CashChart({ result, height }) {
  const data = result.holdYears.map((y) => ({ label: `Year ${y.y}`, noi: y.noi, cf: y.cfOps, ds: y.debtService }));
  return (
    <>
      <Legend items={[['Net Operating Income', SERIES[0]], ['Cash Flow After Debt', SERIES[1]]]} />
      <Frame height={height}>
        <ComposedChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="label" tick={AXIS} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={12} />
          <YAxis tick={AXIS} axisLine={false} tickLine={false} width={64} tickFormatter={(v) => money(v, { compact: true })} />
          <ReferenceLine y={0} stroke="var(--muted)" strokeOpacity={0.5} />
          <Tooltip cursor={{ fill: 'var(--muted)', fillOpacity: 0.06 }} content={<Tip title={(d) => d.label} rows={(d) => [
            ['Net Operating Income', money(d.noi)], ['Debt Service', money(d.ds)], ['Cash Flow After Debt', money(d.cf)],
          ]} />} />
          <Bar dataKey="cf" fill={SERIES[1]} radius={[3, 3, 0, 0]} maxBarSize={34} isAnimationActive={false} />
          <Line type="monotone" dataKey="noi" stroke={SERIES[0]} strokeWidth={2} dot={false} isAnimationActive={false} />
        </ComposedChart>
      </Frame>
    </>
  );
}

/** What has been spent on the build so far and how much of it the loans carry, month by month. */
export function FundingChart({ result, model }) {
  const H = result.H;
  const last = Math.min(H, Math.max(12, ...result.phases.filter((p) => p.resolved).map((p) => p.end + 6), ...result.loans.filter((l) => l.funding === 'refi' && l.firstMonth).map((l) => l.firstMonth + 3)));
  const data = [];
  let spent = result.acq.acqUses;
  for (let t = 0; t <= last; t += 1) {
    spent += result.months.cons[t] + result.months.capex[t];
    data.push({ t, label: t === 0 ? 'Closing' : monthWords(model, t), spent, debt: result.months.debtBal[t], month: result.months.cons[t] + result.months.capex[t] });
  }
  const any = data.some((d) => d.month > 0);
  return (
    <>
      <Legend items={[['Spent So Far', SERIES[2]], ['Loan Balance', SERIES[1]]]} />
      <Frame empty={any ? null : 'Nothing is being built yet. Add a phase to see the spending and the loan.'}>
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="t" type="number" domain={[0, last]} tick={AXIS} axisLine={false} tickLine={false} tickFormatter={(v) => (v === 0 ? 'Close' : `Mo ${v}`)} />
          <YAxis tick={AXIS} axisLine={false} tickLine={false} width={64} tickFormatter={(v) => money(v, { compact: true })} />
          <Tooltip cursor={{ stroke: 'var(--muted)', strokeDasharray: '3 3' }} content={<Tip title={(d) => d.label} rows={(d) => [
            ['Spent That Month', money(d.month)], ['Spent So Far', money(d.spent)], ['Loan Balance', money(d.debt)], ['Equity In', money(Math.max(0, d.spent - d.debt))],
          ]} />} />
          <Line type="monotone" dataKey="spent" stroke={SERIES[2]} strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line type="stepAfter" dataKey="debt" stroke={SERIES[1]} strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart>
      </Frame>
      {any && <div style={HINT}>The gap between the two lines is the equity in the deal.</div>}
    </>
  );
}

/** The phases laid along the hold: when each is built, and when the property stabilizes. */
export function PhaseTimeline({ result, model }) {
  const H = result.H;
  const rows = result.phases;
  if (!rows.length) return null;
  const x = (mo) => `${Math.min(100, Math.max(0, (mo / H) * 100))}%`;
  const years = Array.from({ length: Math.floor(H / 12) + 1 }, (_, i) => i);
  return (
    <div style={{ margin: '10px 0 4px' }} role="img" aria-label="Phase timeline">
      <div style={{ position: 'relative', height: 16, marginLeft: 150 }}>
        {years.map((y) => <span key={y} style={{ position: 'absolute', left: x(y * 12), transform: y * 12 >= H ? 'translateX(-100%)' : 'translateX(-50%)', whiteSpace: 'nowrap', ...HINT, fontSize: FS.meta }}>{y === 0 ? 'Close' : `Yr ${y}`}</span>)}
      </div>
      {rows.map((p) => (
        <div key={p.id} style={{ display: 'flex', alignItems: 'center', borderTop: '1px solid var(--line)', height: 34 }}>
          <div style={{ width: 150, fontSize: FS.body, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingRight: 8 }}>{p.name}</div>
          <div style={{ position: 'relative', flex: 1, height: '100%' }}>
            {years.map((y) => <i key={y} style={{ position: 'absolute', left: x(y * 12), top: 0, bottom: 0, width: 1, background: 'var(--uw-grid)' }} />)}
            {p.resolved ? (
              <span title={`${monthWords(model, p.start)} to ${monthWords(model, p.end)} - ${money(p.total)}`}
                style={{ position: 'absolute', top: 10, height: 14, left: x(p.start), width: `calc(${x(Math.min(H, p.end))} - ${x(p.start)})`, minWidth: 4, background: 'var(--uw-s3)', borderRadius: 4 }} />
            ) : <span style={{ position: 'absolute', left: 8, top: 8, ...HINT }}>Never starts during the hold</span>}
          </div>
        </div>
      ))}
      {result.stabilizes && (
        <div style={{ ...HINT, marginTop: 6 }}>Stabilized in {monthWords(model, result.stabMonth)}{model.general.startDate ? '' : ` (year ${Math.ceil(result.stabMonth / 12)})`}.</div>
      )}
    </div>
  );
}

/** What moves the answer most: each driver one notch down and up, widest first. */
export function Tornado({ data }) {
  const { base, fmt, rows } = data;
  const shownRows = rows.filter((r) => r.swing > 1e-9).slice(0, 9);
  if (!shownRows.length || base === null) return <div style={{ ...HINT, padding: '10px 0' }}>Nothing moves this figure yet.</div>;
  const span = Math.max(...shownRows.map((r) => r.swing));
  const w = (v) => (v === null ? 0 : (Math.abs(v - base) / span) * 50);
  const unit = (r, s) => (s === null ? '' : `${s > 0 ? '+' : ''}${s}${r.unit === '%' ? '%' : r.unit === 'pts' ? ' pts' : r.unit === 'mo' ? ' mo' : ' yr'}`);
  const f = (v) => fmtBy(fmt, v, { asRule: true });
  return (
    <div role="table" aria-label="What matters most">
      {shownRows.map((r) => {
        const ends = [[r.low, r.lo], [r.high, r.hi]].filter(([v]) => v !== null);
        const down = ends.filter(([v]) => v < base).sort((p, q) => p[0] - q[0])[0] || null;
        const up = ends.filter(([v]) => v > base).sort((p, q) => q[0] - p[0])[0] || null;
        return (
          <div key={r.key} role="row" style={{ display: 'grid', gridTemplateColumns: '170px 96px minmax(120px, 1fr) 96px', gap: 10, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '7px 0', fontSize: FS.body }}>
            <span role="cell" style={{ fontWeight: 600 }}>{r.label}</span>
            <span role="cell" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{down ? f(down[0]) : ''}<span style={{ ...HINT, display: 'block', fontSize: FS.meta }}>{down ? unit(r, down[1]) : ''}</span></span>
            <span role="cell" aria-hidden="true" style={{ position: 'relative', height: 14 }}>
              <i style={{ position: 'absolute', left: '50%', top: -4, bottom: -4, width: 1, background: 'var(--muted)', opacity: 0.5 }} />
              {down && <i style={{ position: 'absolute', right: '50%', top: 0, height: 14, width: `${w(down[0])}%`, background: 'var(--uw-s4)', borderRadius: '3px 0 0 3px' }} />}
              {up && <i style={{ position: 'absolute', left: '50%', top: 0, height: 14, width: `${w(up[0])}%`, background: 'var(--uw-s1)', borderRadius: '0 3px 3px 0' }} />}
            </span>
            <span role="cell" style={{ fontVariantNumeric: 'tabular-nums' }}>{up ? f(up[0]) : ''}<span style={{ ...HINT, display: 'block', fontSize: FS.meta }}>{up ? unit(r, up[1]) : ''}</span></span>
          </div>
        );
      })}
      <div style={{ ...HINT, marginTop: 6 }}>The line in the middle is today's answer, {f(base)}. Each row moves one thing a notch each way and leaves the rest alone.</div>
    </div>
  );
}

/** One size's competitor average on each survey day, and our rate as a line across. */
export function RateHistoryChart({ rows, ours, label }) {
  const data = rows.map((r) => ({ ...r, t: Date.parse(`${r.date}T12:00:00Z`) }));
  const values = [...data.flatMap((d) => [d.low, d.high]), ours].filter((v) => v > 0);
  const lo = Math.min(...values); const hi = Math.max(...values);
  const pad = Math.max(5, (hi - lo) * 0.15);
  return (
    <>
      <Legend items={[["Competitors' average", SERIES[0]], ours > 0 && ['Ours', SERIES[2]]].filter(Boolean)} />
      <Frame height={220} empty={data.length > 1 ? null : 'Two surveys on different days are needed to see how it moved.'}>
        <ComposedChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tick={AXIS} axisLine={false} tickLine={false} ticks={data.map((d) => d.t)} tickFormatter={(v) => dayOf(v)} minTickGap={36} />
          <YAxis tick={AXIS} axisLine={false} tickLine={false} width={52} domain={[Math.max(0, Math.floor((lo - pad) / 5) * 5), Math.ceil((hi + pad) / 5) * 5]} tickFormatter={(v) => `$${Math.round(v)}`} />
          <Tooltip cursor={{ stroke: 'var(--muted)', strokeDasharray: '3 3' }} content={<Tip title={(d) => `${label} - ${dayOf(d.t)}`} rows={(d) => [
            ['Average', money(d.avg, { cents: true })], d.n > 1 && ['Low to high', `${money(d.low)} - ${money(d.high)}`], ['Competitors', String(d.n)],
            ours > 0 && ['Ours today', money(ours, { cents: true })],
          ]} />} />
          {ours > 0 && <ReferenceLine y={ours} stroke={SERIES[2]} strokeDasharray="5 4" strokeWidth={1.5} />}
          <Line type="monotone" dataKey="avg" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 3, fill: SERIES[0], strokeWidth: 0 }} isAnimationActive={false} />
        </ComposedChart>
      </Frame>
    </>
  );
}
