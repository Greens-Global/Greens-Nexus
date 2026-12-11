// What the model comes to, beside whatever is being changed: the verdict in
// words, each rule and whether it clears, then the figures as plain lines.
// It follows the typing. Nothing here is a tile or a pill (the 11/17 look).
import { FS } from '../lib/typeScale';
import { Lines } from './ui';
import { VerdictIcon } from './marks';
import { Check, X, Minus } from 'lucide-react';
import { HINT, TONE, count, fmtBy, money, monthWords, mult, pct, verdictTone, verdictWords } from './lib';

const needWords = (c) => `needs ${fmtBy(c.fmt, c.target, { asRule: true })} or ${c.op === '>=' ? 'more' : 'less'}`;

export default function ResultsRail({ result, model, onGo }) {
  if (!result) return null;
  if (result.failed) return <aside className="uw-rail" aria-label="Results"><div style={{ color: TONE.bad, fontSize: FS.body }}>{result.failed}</div></aside>;
  const k = result.metrics;
  const v = result.verdict;
  const price = model.purchase.price;
  return (
    <aside className="uw-rail" aria-label="Results" data-testid="uw-rail">
      <div className="uw-verdict" style={{ fontSize: FS.section, fontWeight: 700, color: verdictTone(v.verdict), lineHeight: 1.25, letterSpacing: '-0.01em', gap: 8 }} data-testid="uw-verdict">
        <VerdictIcon verdict={v.verdict} size={22} />{verdictWords(v.verdict, v.targetPrice)}
      </div>
      <div style={{ ...HINT, fontSize: FS.body, margin: '4px 0 2px' }}>
        {v.line}
        {v.verdict === 'pursue' && v.targetPrice && price > 0 && v.targetPrice > price * 1.005 ? ` It still passes up to ${money(v.targetPrice)}.` : ''}
        {v.verdict === 'lower' && price > 0 ? ` That is ${pct((price - v.targetPrice) / price)} under the ${money(price)} here.` : ''}
      </div>

      {v.checks.length > 0 && (
        <Lines className="uw-rules" style={{ marginTop: 10 }} rows={v.checks.map((c) => [
          `${c.label}${c.must ? '' : ' (nice to have)'}`,
          // The mark rides beside the figure and what the rule needs sits under it, so the rule's name keeps its line.
          <span key="v" className="uw-check">
            {c.value === null ? <Minus size={13} aria-hidden="true" /> : c.pass ? <Check size={13} strokeWidth={2.5} aria-label="Clears" /> : <X size={13} strokeWidth={2.5} aria-label="Misses" />}
            {c.value === null ? 'No figure yet' : fmtBy(c.fmt, c.value, { asRule: true })}
            {c.value !== null && <span className="uw-need">{needWords(c)}</span>}
          </span>,
          c.value === null ? TONE.muted : c.pass ? TONE.good : (c.must ? TONE.bad : TONE.ink),
        ])} />
      )}

      <Lines style={{ marginTop: 14 }} rows={[
        ['Purchase Price', money(price)],
        k.total_cost !== price && ['Total Cost', money(k.total_cost)],
        ['Equity Needed', money(k.equity)],
        k.debt > 0 && ['Most Borrowed', money(k.debt)],
        k.debt > 0 && ['Loan to Cost', pct(k.ltc, 0)],
        ['Year 1 NOI', money(k.noi_y1)],
        ['Going-In Cap', pct(k.cap_in, 2)],
        ['Stabilized NOI', money(k.stabilized_noi), null, result.stabilizes ? `Reached in ${monthWords(model, result.stabMonth)}` : 'Not reached during the hold'],
        ['Yield on Cost', pct(k.yoc, 2)],
        ['Levered IRR', pct(k.levered_irr)],
        ['Unlevered IRR', pct(k.unlevered_irr)],
        ['Equity Multiple', mult(k.equity_multiple)],
        ['Profit', money(k.profit), k.profit < 0 ? TONE.bad : null],
        k.dscr_min !== null && ['Lowest DSCR', mult(k.dscr_min)],
        ['Breakeven Occupancy', pct(k.breakeven_occ, 0)],
        k.lp_irr !== null && model.equity.lpPct < 100 && ['Investor IRR', pct(k.lp_irr)],
        k.nrsf > 0 && ['Size', `${count(k.nrsf)} sq ft${k.units ? ` - ${count(k.units)} units` : ''}`],
        k.cost_per_sf !== null && ['All-In Cost per Sq Ft', money(k.cost_per_sf, { cents: true })],
        ...result.custom.filter((c) => c.label).map((c) => [c.label, c.error ? 'Formula error' : fmtBy(c.fmt, c.value), c.error ? TONE.bad : null, c.error || undefined]),
      ]} />

      {result.warnings.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: FS.body, fontWeight: 700 }}>To Check</div>
          {result.warnings.map((w) => (
            <div key={w.text} style={{ fontSize: FS.label, lineHeight: 1.45, color: 'var(--ink)', borderTop: '1px solid var(--line)', padding: '7px 0' }}>
              {w.text}{' '}
              {w.where && onGo && <button type="button" className="uw-link" style={{ fontSize: FS.label }} onClick={() => onGo(w.where)}>Open {w.where[0].toUpperCase()}{w.where.slice(1)}</button>}
            </div>
          ))}
        </div>
      )}
      <div style={{ ...HINT, fontSize: FS.meta, marginTop: 14 }}>A screening model, not investment advice. Check every figure against the source before relying on it.</div>
    </aside>
  );
}
