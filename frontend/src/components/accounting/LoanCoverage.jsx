import Amount from './Amount';
import { coverage, coverageNotes } from './loansView';

// Debt coverage (DSCR) on a loan (Neil, 12/31/2026: "DSCR is not really clear
// here ... more clear what the index is vs where it lands"). One ruler: the
// mark is the minimum the lender asks for, the dot is where the loan is now.
// Then the same thing in words, and the two figures it is worked out from.
// Nothing here is posted, so nothing drills; the rule is loansView.coverage.

const x = (v) => `${Number(v).toFixed(2)}x`;
const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 12, lineHeight: 1.5 };

/** The list's cell: where it lands, and under it what it is judged against. */
export function CoverageCell({ loan }) {
  const c = coverage(loan);
  if (!c) return <span title={loan.wiring === 'unread' ? 'The ledger was not read this time' : 'Nothing was paid on the debt in the last twelve months'} style={muted}>-</span>;
  const under = !c.ok && !loan.closed && loan.kind !== 'given';
  return (
    <>
      <span style={under ? { color: 'var(--bad-fg, #dc2626)', fontWeight: 600 } : undefined}>{x(c.now)}</span>
      <span className={`loan-sub${under ? ' bad' : ''}`} title={c.typed ? 'The minimum in the loan documents' : 'No minimum is typed on this loan, so Nexus assumes one'}>
        {under ? 'below ' : ''}{x(c.min)} {c.typed ? 'minimum' : 'assumed'}
      </span>
    </>
  );
}

/** The minimum is read here and changed under Edit Loan (Neil, 12/31/2026). */
export default function LoanCoverage({ loan, canEdit }) {
  const c = coverage(loan);
  const notes = coverageNotes(loan).map((t) => <span key={t} style={{ display: 'block' }}>{t}</span>);
  if (!c) return <div style={{ fontSize: 13, ...muted }}>{loan.wiring === 'unread' ? 'Not worked out: the ledger was not read this time.' : 'Not worked out: nothing was paid on the debt in the last 12 months.'}{notes}</div>;
  const top = Math.max(2, c.min * 1.5, Math.min(c.now, c.min * 3) * 1.1);
  const at = (v) => `${Math.max(0, Math.min(100, (v / top) * 100))}%`;
  const tone = c.ok ? 'var(--ok-fg, #15803d)' : 'var(--bad-fg, #dc2626)';
  const label = { position: 'absolute', whiteSpace: 'nowrap', fontSize: 12, fontVariantNumeric: 'tabular-nums' };
  // A label near an end is held inside the ruler.
  const hold = (v) => { const p = parseFloat(at(v)); return { left: `${p}%`, transform: p < 12 ? 'none' : p > 88 ? 'translateX(-100%)' : 'translateX(-50%)' }; };
  return (
    <div style={{ display: 'grid', gap: 10, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
      <div><strong style={{ color: tone, fontWeight: 600 }}>{x(c.now)} now, {c.gap === 0 ? (c.ok ? 'right at' : 'just under') : `${x(c.gap)} ${c.ok ? 'above' : 'below'}`} the {c.typed ? '' : 'assumed '}minimum of {x(c.min)}</strong></div>
      <div role="img" aria-label={`Debt coverage is ${x(c.now)}. The minimum is ${x(c.min)}.`} style={{ position: 'relative', height: 50, margin: '0 2px' }}>
        <span style={{ ...label, ...hold(c.now), top: 0, color: tone, fontWeight: 600 }}>Now {x(c.now)}</span>
        <span style={{ position: 'absolute', left: 0, right: 0, top: 24, height: 2, background: 'var(--border-color)' }} />
        <span style={{ position: 'absolute', left: at(c.min), top: 18, width: 2, height: 14, marginLeft: -1, background: 'var(--text-primary)' }} />
        <span style={{ position: 'absolute', left: at(c.now), top: 20, width: 10, height: 10, marginLeft: -5, borderRadius: '50%', background: tone }} />
        <span style={{ ...label, ...hold(c.min), top: 34, color: 'var(--text-secondary)' }}>Minimum {x(c.min)}</span>
      </div>
      <div style={{ ...small, color: 'var(--text-secondary)' }}>
        {c.noi != null && <>Income after operating costs (NOI) <Amount value={c.noi} /> &divide; interest and regular principal on the entity&apos;s loans <Amount value={c.service} />, last 12 months.</>}
        {c.room != null && <span style={{ display: 'block' }}>{c.room >= 0 ? <>NOI can fall by <Amount value={c.room} /> a year before it is below the minimum.</> : <>NOI has to rise by <Amount value={-c.room} /> a year to reach the minimum.</>}</span>}
        {notes}
      </div>
      <div style={{ ...small, ...muted }}>
        {loan.covenantTyped ? <>Minimum from the loan documents: {x(loan.covenantMin)}</> : <>No minimum typed for this loan, so Nexus assumes {x(c.min)}{canEdit && ' - add it under Edit Loan'}.</>}
      </div>
    </div>
  );
}
