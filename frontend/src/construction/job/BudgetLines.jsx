// The job's budget, line by line, on its Money tab (Neil, 11/28/2026 - the
// development money plan). A job's budget used to be one figure; a
// development is planned against lines - land, hard costs by trade, soft
// costs, financing, contingency.
//
// Each line reads what is kept in Nexus (Original, Budget, Committed) beside
// what is POSTED (Actual to Date, from the books - it opens its ledger lines
// like every posted amount here). Left and "Over by" are worked out, so they
// stay plain. Cost or commitments on a code with no line sit under "Not in
// the Budget" - never hidden. The rules are backend/construction_budget.py.
//
// No card, no tiles: a heading, one quiet line, the table (CLAUDE.md).
import Amount from '../../components/accounting/Amount';
import { ColumnResizer } from '../../components/accounting/reportControls';
import { useColumnWidths } from '../../components/accounting/tableHooks';
import { cellStyle, headStyle } from '../../components/accounting/columnStyles';
import { usd } from '../lib/money';
import { overWhy, overWords } from '../lib/budget';

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const h3 = { fontSize: 15, fontWeight: 700, margin: 0, color: 'var(--text-primary)' };
const RED = 'hsl(var(--color-red))';
const COLS = [
  { key: 'line', label: 'Line', width: 280 },
  { key: 'original', label: 'Original', width: 130, num: true },
  { key: 'amount', label: 'Budget', width: 130, num: true },
  { key: 'committed', label: 'Committed', width: 130, num: true },
  { key: 'actual', label: 'Actual to Date', width: 140, num: true },
  { key: 'left', label: 'Left', width: 170, num: true },
];
const dash = '-';
const name = (r) => (r.code && r.label !== r.code ? <><span className="acct-code">{r.code}</span>{r.label}</> : r.label);
// A line's budget is its own amount with the approved changes carried on it (`budget`, 12/29/2026):
// what Left and Over are measured against. An answer from before that has the amount alone.
const budgetOf = (r) => r.budget ?? r.amount;
const budgetWhy = (r) => (r.changes ? `The line's ${usd(r.amount)} with ${usd(r.changes)} of approved changes`
  : r.amount !== r.originalAmount ? `Changed from ${usd(r.originalAmount)}` : undefined);

function Actual({ row, onDrill }) {
  if (row.actual == null) return dash;
  if (!row.accounts?.length || !onDrill) return <Amount value={row.actual} zero="dash" />;
  return (
    <button type="button" className="acct-drill" aria-label={`Ledger lines behind ${row.label}`} title="See the ledger lines behind this amount"
      onClick={() => onDrill({ key: row.key, label: row.label, code: row.code, amount: row.actual, accounts: row.accounts })}>
      <Amount value={row.actual} zero="dash" />
    </button>
  );
}

/**
 * `budget`: the Money answer's `budgetLines`; `total`: its `budget` (amount,
 * source, linesTotal, approvedChanges). `onOpen(id | 'new' | 'several')`
 * opens the sheet for an editor; `onDrill(row)` opens the ledger lines.
 */
export default function BudgetLines({ budget, total, canEdit, onOpen, onDrill }) {
  const widths = useColumnWidths('construction-money-budget', Object.fromEntries(COLS.map((c) => [c.key, c.width])), { min: 60 });
  const rows = budget?.rows || [];
  const notIn = budget?.notIn || [];
  const t = budget?.totals || {};
  if (!rows.length && !canEdit) return null;
  const cell = (k) => cellStyle(widths.width(k));
  return (
    <section data-money-budget="" aria-label="Budget" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h3 style={h3}>Budget</h3>
        {canEdit && (
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <button type="button" className="secondary-btn" onClick={() => onOpen('several')} style={{ padding: '6px 12px', fontSize: 13 }}>Add Several</button>
            <button type="button" className="secondary-btn" onClick={() => onOpen('new')} style={{ padding: '6px 12px', fontSize: 13 }}>Add Line</button>
          </span>
        )}
      </div>
      {!rows.length ? (
        <div style={quiet}>
          No budget lines yet, so the budget is the job&apos;s contract value. Add the lines - land, hard costs by trade, soft costs, contingency - to see Committed and Actual against each one.
        </div>
      ) : (
        <>
          <div style={quiet}>
            Kept in Nexus by cost code. Committed is the subcontracts and purchase orders coded to the line; Actual to Date is posted, from the books, and opens its ledger lines. Left and Over are worked out.
          </div>
          <div className="acct-report-wrap" style={{ maxHeight: 'none' }}>
            <table className="acct-report" aria-label="Budget lines" style={{ width: '100%' }}>
              <thead>
                <tr>
                  {COLS.map((c) => (
                    <th key={c.key} scope="col" className={c.num ? 'acct-num' : undefined} style={headStyle(widths.width(c.key))}>
                      {c.label}<ColumnResizer {...widths.resizer(c.key, c.label)} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} data-budget-line={r.code || r.label} data-budget-carried={r.carried ? '' : undefined}>
                    <td style={cell('line')} title={r.carried ? 'Approved change orders with no budget line of their own are carried here.' : r.notes || r.label}>
                      {/* The line that carries approved changes is the server's, never opened or edited. */}
                      {canEdit && !r.carried ? <button type="button" className="acct-drill" onClick={() => onOpen(r.id)} aria-label={`Open the budget line ${r.label}`} title="Open this budget line" style={{ textAlign: 'left' }}>{name(r)}</button> : name(r)}
                    </td>
                    <td className="acct-num" style={cell('original')}>{r.carried ? dash : <Amount value={r.originalAmount} />}</td>
                    <td className="acct-num" style={cell('amount')} title={budgetWhy(r)}><Amount value={budgetOf(r)} /></td>
                    <td className="acct-num" style={cell('committed')} title="Kept in Nexus: the subcontracts and purchase orders coded here"><Amount value={r.committed} zero="dash" /></td>
                    <td className="acct-num" style={cell('actual')}><Actual row={r} onDrill={onDrill} /></td>
                    <td className="acct-num" style={cell('left')} title={overWhy(r) || 'Worked out: the line less its actual to date'}>
                      {r.over > 0 ? <span style={{ color: RED, fontWeight: 600 }}>{overWords(r)}</span> : r.left == null ? dash : <Amount value={r.left} zero="dash" />}
                    </td>
                  </tr>
                ))}
                <tr className="acct-grand">
                  <td className="acct-label">Total</td>
                  <td className="acct-num"><Amount value={t.original} /></td>
                  <td className="acct-num"><Amount value={t.budget ?? t.amount} /></td>
                  <td className="acct-num"><Amount value={t.committed} zero="dash" /></td>
                  <td className="acct-num">{t.actual == null ? dash : <Amount value={t.actual} zero="dash" />}</td>
                  <td className="acct-num" title="Worked out">{t.left == null ? dash : <Amount value={t.left} />}</td>
                </tr>
                {notIn.length > 0 && (
                  <tr><td colSpan={COLS.length} className="acct-label" style={{ paddingTop: 14 }}>Not in the Budget</td></tr>
                )}
                {notIn.map((r) => (
                  <tr key={`x:${r.code}`} data-budget-not-in={r.code || '-'}>
                    <td style={cell('line')} title={r.label}>{name(r)}</td>
                    <td className="acct-num" style={cell('original')}>{dash}</td>
                    <td className="acct-num" style={cell('amount')}>{dash}</td>
                    <td className="acct-num" style={cell('committed')}><Amount value={r.committed} zero="dash" /></td>
                    <td className="acct-num" style={cell('actual')}><Actual row={r} onDrill={onDrill} /></td>
                    <td className="acct-num" style={cell('left')}><span style={{ color: RED }}>No budget line</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* The server's own line about how the budget is made up, when it sends one; else the older sentence. */}
          {budget?.note && <div data-budget-note="" style={quiet}>{budget.note}</div>}
          {!budget?.note && total?.source === 'lines' && total.approvedChanges !== 0 && (
            <div data-budget-sum="" style={quiet}>
              {`The budget is ${usd(total.amount)}: the lines' ${usd(total.linesTotal)} plus approved changes of ${usd(total.approvedChanges)}. An approved change is added on top - do not add it to a line as well.`}
            </div>
          )}
          {notIn.length > 0 && (
            <div style={quiet}>
              {`${notIn.length === 1 ? '1 cost code has' : `${notIn.length} cost codes have`} cost or commitments and no budget line${t.notInActual ? ` - ${usd(t.notInActual)} posted` : ''}${t.notInCommitted ? `${t.notInActual ? ',' : ' -'} ${usd(t.notInCommitted)} committed` : ''}.`}
            </div>
          )}
        </>
      )}
    </section>
  );
}
