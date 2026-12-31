import Amount from './Amount';
import { formatDate } from '../../lib/datetime';
import { assetNames, coverage, maturityWords, plainEntity, ratePctText } from './loansView';

// The loans on a phone (review, 12/31/2026): the table's first two columns
// filled a 390px screen and the balance was off it. One row a loan - the
// borrower and what is owed, then the lender, the rate and when it matures -
// and a tap opens the loan. The same rows, filters and order as the table.

const tone = { soon: 'var(--warn-fg)', past: 'var(--bad-fg, #dc2626)' };

export default function LoanPhoneList({ rows, asOf, total, busy = false, onOpen }) {
  return (
    <div style={{ opacity: busy ? 0.6 : 1 }}>
      <ul aria-label="Loans" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {rows.map((r) => {
          const when = r.maturity && !r.closed ? maturityWords(r.maturity, asOf) : null;
          const c = coverage(r);
          const unread = r.wiring === 'missing' || r.wiring === 'unread';
          return (
            <li key={r.id} style={{ borderBottom: '1px solid var(--border-color)' }}>
              <button type="button" onClick={() => onOpen(r.id)} aria-haspopup="dialog" aria-label={`Open ${plainEntity(r.entityName)} - ${r.lender || r.loanNo}`}
                style={{ display: 'grid', gap: 3, width: '100%', minHeight: 44, padding: '11px 0', border: 'none', background: 'none', font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
                <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, fontSize: 14 }}>
                  <span style={{ fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>{plainEntity(r.entityName)}</span>
                  <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{unread ? '-' : <Amount value={r.balance} />}</span>
                </span>
                {assetNames(r) && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{assetNames(r)}</span>}
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {[r.lender || '(no lender)', r.kind === 'given' && 'Loan Given', r.closed && 'Closed', ratePctText(r.ratePct) || 'no rate'].filter(Boolean).join(' · ')}
                </span>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  {r.maturity ? <>Matures {formatDate(r.maturity)}{when && <span style={{ color: tone[when.tone] }}> - {when.text}</span>}</> : 'No maturity typed'}
                </span>
                {c && !c.ok && !r.closed && r.kind !== 'given' && <span style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>DSCR {c.now.toFixed(2)}x, below {c.min.toFixed(2)}x {c.typed ? 'minimum' : 'assumed'}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '11px 0', fontSize: 14, fontWeight: 700 }}>
        <span>Total Owed</span><span style={{ fontVariantNumeric: 'tabular-nums' }}><Amount value={total} /></span>
      </div>
    </div>
  );
}
