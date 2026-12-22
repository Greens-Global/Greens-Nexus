import { formatAmount } from '../Amount';

// Net income month by month for a year still running (Neil, 12/22/2026): solid
// = posted, hatched = expected, the short line = the same month last year.
// One series on one axis, so no palette; the table under it carries the
// figures. Depreciation and amortization, booked once a year, are left out so
// December does not flatten the other eleven (project.js YEARLY).
const NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const nice = (n) => { const p = 10 ** Math.floor(Math.log10(n || 1)); return [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= n) || n; };
const short = (n) => { const a = Math.abs(n); const t = a >= 1e6 ? `${(a / 1e6).toFixed(1).replace(/\.0$/, '')}M` : a >= 1000 ? `${Math.round(a / 1000)}K` : String(Math.round(a)); return n < 0 ? `(${t})` : t; };

export default function MonthsChart({ months, year }) {
  const W = 760; const H = 178; const L = 44; const T = 8; const B = 22;
  const all = months.flatMap((m) => [m.net, m.last]);
  const top = nice(Math.max(1, ...all)); const low = Math.min(0, ...all) < 0 ? -nice(-Math.min(...all)) : 0;
  const y = (v) => T + ((top - v) / (top - low)) * (H - T - B);
  const step = (W - L) / months.length; const bar = Math.min(30, step * 0.52);
  const ticks = [...new Set([top, 0, low])];
  return (
    <figure className="txr-chart">
      <figcaption><b>Net income by month</b> <span>before depreciation and amortization</span>
        <span className="txr-key"><i />Posted</span>{months.some((m) => !m.actual) && <span className="txr-key"><i className="is-est" />Expected</span>}<span className="txr-key"><i className="is-was" />{year - 1}</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Net income by month: ${months.map((m) => `${NAMES[Number(m.month.slice(5)) - 1]} ${formatAmount(m.net)}`).join(', ')}`}>
        <defs><pattern id="txr-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.6" height="5" fill="var(--txr-now)" /></pattern></defs>
        {ticks.map((t) => <g key={t}><line x1={L} x2={W} y1={y(t)} y2={y(t)} stroke="var(--border-color)" strokeWidth={t === 0 ? 1.4 : 1} /><text x={L - 8} y={y(t) + 4} textAnchor="end">{short(t)}</text></g>)}
        {months.map((m, i) => {
          const x = L + i * step + (step - bar) / 2; const a = y(Math.max(0, m.net)); const h = Math.max(1.5, Math.abs(y(m.net) - y(0)));
          const name = `${NAMES[Number(m.month.slice(5)) - 1]} ${m.month.slice(0, 4)}`;
          return (
            <g key={m.month} className="txr-mo">
              <rect className="txr-hit" x={L + i * step} y={T} width={step} height={H - T - B} fill="transparent" />
              <rect x={x} y={a} width={bar} height={h} rx="3" fill={m.actual ? 'var(--txr-now)' : 'url(#txr-hatch)'} stroke={m.actual ? 'none' : 'var(--txr-now)'} />
              <line x1={x - 5} x2={x + bar + 5} y1={y(m.last)} y2={y(m.last)} stroke="var(--txr-was)" strokeWidth="2" />
              <text x={L + i * step + step / 2} y={H - 5} textAnchor="middle">{NAMES[Number(m.month.slice(5)) - 1]}</text>
              <title>{`${name}: ${formatAmount(m.net)} ${m.actual ? 'posted' : 'expected'}\n${year - 1}: ${formatAmount(m.last)}`}</title>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
