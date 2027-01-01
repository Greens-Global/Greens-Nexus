import { Suspense, lazy, useMemo, useState } from 'react';
import { SkeletonBlocks } from '../AsyncState';
import { DateField, localTodayISO } from '../../tasks/components';
import { formatDate } from '../../lib/datetime';
import { icAccounts, icState } from '../../accounting/dashboard/model/capital';
import Amount, { formatAmount } from './Amount';
import { EdgeTable } from './columnEdges';
import { BarSearchSlot, EntityPicker, MenuPicker, TableNote } from './reportControls';
import { lineQuery } from './reportModel';
import { BAD, EmptyBox, OK, card, input } from './dashboard/Bits';
import { useIntercompanyLedger } from './dashboard/hooks';

const LinesPanel = lazy(() => import('./LinesPanel'));

// Financing > Intercompany (Neil, 12/31/2026: "bring the correct intercompany
// data in"): what every entity owes another, both sides read from the ledger
// through a day (backend/accounting_intercompany.py). Nothing is typed here; a
// difference is settled by an entry in the books. The biggest difference is first.
// The lines are the accrual book's, as the balances are: with no book named the
// search also lists a bill payment's cash-book copy. Some accounts pass 500 lines,
// so the panel reads every page (`keep`).

const everyLine = () => true;

const SHOW = [{ value: 'all', label: 'All Balances' }, { value: 'off', label: 'Differences Only' }, { value: 'ok', label: 'Matched Only' }];
const HOW = 'Each entity has a receivable (AR) and a payable (AP) account on the other entities\' books. The two are netted, so each side reads as one amount, and the two sides are then compared. A difference means an entry is missing or wrong on one of the two books. Every amount opens its ledger lines.';
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
const head = { margin: 0, fontSize: 15, fontWeight: 700 };

export default function IntercompanyTab() {
  const [asof, setAsof] = useState(localTodayISO);
  const [entity, setEntity] = useState('');
  const [show, setShow] = useState('all');
  const [lines, setLines] = useState(null);
  const { data, isLoading, isError, refetch } = useIntercompanyLedger(asof);
  const entities = useMemo(() => {
    const seen = new Map();
    for (const p of data?.pairs ?? []) { seen.set(p.from_code, p.from_name); seen.set(p.to_code, p.to_name); }
    for (const o of data?.other ?? []) seen.set(o.entity_code, o.entity_name);
    return [...seen].map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
  }, [data]);
  const mine = (data?.pairs ?? []).filter((p) => !entity || p.from_code === entity || p.to_code === entity);
  const pairs = mine.filter((p) => show === 'all' || (show === 'ok') === !p.difference);
  const other = (data?.other ?? []).filter((o) => !entity || o.entity_code === entity);
  const off = mine.filter((p) => p.difference).length;

  const open = (title, code, accounts, figure) => setLines({
    title, figure, caption: `Balance through ${formatDate(asof)}`,
    queries: accounts.map((a) => lineQuery({ account: a.account_no, drill: { from: '', to: asof, book: 'accrual' }, entities: [code] })),
  });
  // `figure` is the ledger's debit less credit; `value` is how the column reads it.
  const figure = (title, code, accounts, value, debit) => (accounts.length
    ? <button type="button" className="acct-drill" title={`See the ledger lines: ${icAccounts(accounts)}`} aria-label={`${title}: ${formatAmount(value)}. See the ledger lines`} onClick={() => open(title, code, accounts, debit)}><Amount value={value} /></button>
    : <span style={{ color: 'var(--text-muted)' }}>Nothing posted</span>);

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="acct-tabs-row">
        <TableNote className="acct-tabs-lead" how={HOW}>
          {data ? `${mine.length} balances between entities through ${formatDate(asof)}: ${mine.length - off} match, ${off} do not.` : 'What the entities owe each other, read from the ledger.'}
        </TableNote>
        <div className="acct-tabs-actions">
          <EntityPicker entities={entities} value={entity} onChange={setEntity} noneLabel="All Entities" ariaLabel="Entity" showHistorical align="right" style={{ maxWidth: 260 }} />
          <MenuPicker options={SHOW} value={show} onChange={setShow} ariaLabel="Show" active={show !== 'all'} align="right" />
          <div style={{ width: 140 }}><DateField value={asof} onChange={(v) => v && setAsof(v)} placeholder="Through" title="Balances through" style={{ ...input, width: '100%', height: 30, boxSizing: 'border-box' }} /></div>
          <BarSearchSlot />
        </div>
      </div>
      {isLoading ? <div style={{ ...card, padding: 12 }}><SkeletonBlocks count={6} /></div> : isError ? (
        <div role="alert" style={{ display: 'grid', gap: 8, justifyItems: 'center' }}>
          <EmptyBox title="Could not load" body="The ledger could not be read." style={{ width: '100%', boxSizing: 'border-box' }} />
          <button type="button" className="secondary-btn" onClick={() => refetch()}>Try Again</button>
        </div>
      ) : (
        <>
          <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
            <div className="req-table-wrapper" style={{ overflowX: 'auto' }}>
              <EdgeTable edges="intercompany" className="req-table" aria-label="Balances between entities">
                <thead><tr><th>Owed To</th><th>Owed By</th><th style={num}>Owed To Books Say</th><th style={num}>Owed By Books Say</th><th style={num}>Difference</th><th>Where It Stands</th></tr></thead>
                <tbody>
                  {pairs.map((p) => (
                    <tr key={p.id}>
                      <td>{p.from_name}</td>
                      <td>{p.to_name}</td>
                      <td style={num}>{figure(`${p.to_name}, on ${p.from_name}'s books`, p.from_code, p.from_lines, p.due_from, p.due_from)}</td>
                      <td style={num}>{figure(`${p.from_name}, on ${p.to_name}'s books`, p.to_code, p.to_lines, p.due_to, -p.due_to)}</td>
                      <td style={{ ...num, fontWeight: p.difference ? 600 : 400 }}><Amount value={p.difference} zero="dash" /></td>
                      <td style={{ color: p.difference ? BAD : OK }}>{icState(p)}</td>
                    </tr>
                  ))}
                  {!pairs.length ? <tr><td colSpan={6} style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>{mine.length ? 'Nothing matches this filter.' : 'No balances between entities through this day.'}</td></tr> : null}
                </tbody>
              </EdgeTable>
            </div>
          </div>
          {other.length && show !== 'ok' ? (
            <section aria-label="Nothing to Compare With" style={{ display: 'grid', gap: 8 }}>
              <div>
                <h3 style={head}>Nothing to Compare With</h3>
                <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Intercompany balances with no second set of books: an entity posted to its own account, or someone who is not an entity in Intacct.</div>
              </div>
              <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
                <div className="req-table-wrapper" style={{ overflowX: 'auto' }}>
                  <EdgeTable edges="intercompany-other" className="req-table" aria-label="Nothing to compare with">
                    <thead><tr><th>On the Books Of</th><th>Account</th><th style={num}>Balance</th><th>Why</th></tr></thead>
                    <tbody>
                      {other.map((o) => (
                        <tr key={`${o.entity_code}-${o.account_no}`}>
                          <td>{o.entity_name}</td>
                          <td>{o.account_no} {o.title}</td>
                          <td style={num}>{figure(`${o.title}, on ${o.entity_name}'s books`, o.entity_code, [o], o.balance, o.balance)}</td>
                          <td style={{ color: o.own ? BAD : 'var(--text-secondary)' }}>{o.own ? 'Posted to its own account' : 'Not an entity in Intacct'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </EdgeTable>
                </div>
              </div>
            </section>
          ) : null}
        </>
      )}
      {lines ? <Suspense fallback={null}><LinesPanel {...lines} keep={everyLine} widthsKey="intercompany" onClose={() => setLines(null)} /></Suspense> : null}
    </div>
  );
}
