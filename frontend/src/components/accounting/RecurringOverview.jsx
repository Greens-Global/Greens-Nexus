import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import { SkeletonBlocks } from '../AsyncState';
import Amount, { formatAmount } from './Amount';
import { BarSearchSlot, ColumnResizer } from './reportControls';
import { useColumnWidths } from './tableHooks';
import { attention, byEntity } from './recurringOverviewModel';
import { ExplainFigure, useExplainPanel } from './ExplainPanel';
import { expenseExplain, incomeExplain, netExplain } from './recurringOverviewExplain';

// Accounting > Trackers > Recurring Overview (12/01/2026, Neil: "give it a
// full pass" - MRI and MRE read as one picture). What should have come in,
// what should have gone out, what did, by entity, and ONE list of what needs
// a person across both screens: missed months, a price that moved, a lease
// behind, ended or about to end. Every figure is added up from the two
// screens' own answers (recurringOverviewModel.js) - nothing is worked out a
// second way. 12/10/2026 (Neil: "It's critical we can drill down everything
// and see how these numbers are calculated"): every figure opens how it is
// made (recurringOverviewExplain.js) - received and posted ones source by
// source and month by month down to their ledger lines, expected and net
// ones from the lease terms and the lines' schedules - with a way to the
// screen itself.

const SHOWN = 30;
const TONE = { bad: 'var(--bad-fg, #dc2626)', warn: 'var(--warn-fg)' };
const WIDTHS = { entity: 260, a: 130, b: 130, c: 130, d: 130, e: 130, f: 130 };
const go = (sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'accounting', sub } }));
const textButton = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 700, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer' };
const heading = { margin: '22px 0 6px', fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' };

export default function RecurringOverview() {
  const year = new Date().getFullYear();
  const [state, setState] = useState({ loading: true, mre: null, mri: null, names: {}, failed: [] });
  const [all, setAll] = useState(false);
  const cw = useColumnWidths('recurring-overview', WIDTHS, { min: 70 });
  const [explain, explainPanel] = useExplainPanel({ widthsKey: 'recurring-overview' });

  useEffect(() => {
    let live = true;
    Promise.allSettled([api.getMreGrid(year), api.getLeasingRentRoll(year), api.getAccountingLocations()]).then(([mre, mri, loc]) => {
      if (!live) return;
      const names = {};
      ((loc.status === 'fulfilled' && loc.value?.entities) || []).forEach((e) => { if (e?.code) names[e.code] = e.name || e.code; });
      setState({ loading: false, mre: mre.status === 'fulfilled' ? mre.value : null, mri: mri.status === 'fulfilled' ? mri.value : null, names,
        failed: [mri.status !== 'fulfilled' && 'Monthly Recurring Income', mre.status !== 'fulfilled' && 'Monthly Recurring Expenses'].filter(Boolean) });
    });
    return () => { live = false; };
  }, [year]);

  const { mre, mri, names, loading, failed } = state;
  const table = useMemo(() => byEntity(mre, mri, names), [mre, mri, names]);
  const asOf = mre?.asOf || mri?.asOf || '';
  const items = useMemo(() => attention(mre, mri, asOf || new Date().toISOString().slice(0, 10), { money: formatAmount, day: formatDate }), [mre, mri, asOf]);
  if (loading) return <SkeletonBlocks count={5} />;
  if (!mre && !mri) return <p role="alert" style={{ fontSize: 14, color: TONE.bad }}>Recurring income and expenses could not be read. Try again in a moment.</p>;

  const t = table.totals;
  const shown = all ? items : items.slice(0, SHOWN);
  const th = (key, label, right = true) => (
    <th aria-label={label} style={{ position: 'relative', width: cw.width(key), textAlign: right ? 'right' : 'left', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', padding: '8px 10px', borderBottom: '1px solid var(--border-color)', whiteSpace: 'nowrap' }}>
      {label}<ColumnResizer {...cw.resizer(key, label)} />
    </th>
  );
  const td = { padding: '7px 10px', borderBottom: '1px solid var(--border-color)', fontSize: 13 };
  const num = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  const net = (v) => ({ ...num, fontWeight: 600, color: v < 0 ? TONE.bad : 'var(--text-primary)' });
  // A figure that opens how it is made (code null = every entity).
  const open = (kind, code, name) => () => explain(
    kind === 'incomeExpected' ? incomeExplain(mri, code, 'expected', year, name)
      : kind === 'incomeReceived' ? incomeExplain(mri, code, 'received', year, name)
        : kind === 'expenseExpected' ? expenseExplain(mre, code, 'expected', year, name)
          : kind === 'expensePosted' ? expenseExplain(mre, code, 'posted', year, name)
            : netExplain(mre, mri, code, kind === 'netExpected' ? 'expected' : 'actual', year, name),
  );
  const fig = (kind, value, code, name, label, zero = '0.00') => (
    <ExplainFigure label={label} lines={kind === 'incomeReceived' || kind === 'expensePosted'} onOpen={open(kind, code, name)} style={{ color: 'inherit' }}>
      <Amount value={value} zero={zero} />
    </ExplainFigure>
  );
  const said = (kind, value, label) => <ExplainFigure label={label} lines={kind === 'incomeReceived' || kind === 'expensePosted'} onOpen={open(kind, null, '')} style={{ color: 'inherit', fontWeight: 'inherit' }}>{formatAmount(value)}</ExplainFigure>;

  return (
    <div data-testid="recurring-overview" style={{ display: 'grid', gap: 0 }}>
      {/* The ledger search docks at the right end of the summary line (12/09/2026), not on a row of its own. */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
      <p style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--text-primary)' }}>
        {year} to date{asOf ? `, as of ${formatDate(asOf)}` : ''}: recurring income <strong>{said('incomeReceived', t.incomeReceived, 'Recurring income received')}</strong> received of {said('incomeExpected', t.incomeExpected, 'Recurring income expected')} expected
        {' '}- recurring expenses <strong>{said('expensePosted', t.expensePosted, 'Recurring expenses posted')}</strong> posted of {said('expenseExpected', t.expenseExpected, 'Recurring expenses expected')} expected
        {' '}- net <strong style={{ color: t.netActual < 0 ? TONE.bad : 'inherit' }}>{said('netActual', t.netActual, 'Net actual')}</strong> against {said('netExpected', t.netExpected, 'Net expected')} expected.
      </p>
      <BarSearchSlot />
      </div>
      {failed.length > 0 && <p role="status" style={{ margin: '6px 0 0', fontSize: 13, color: TONE.warn }}>{failed.join(' and ')} could not be read just now; the figures leave it out.</p>}

      <h3 style={heading}>Needs Attention</h3>
      {!items.length ? <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>Nothing is missed, behind, ended or about to end.</p> : (
        <>
          <p style={{ margin: '0 0 4px', fontSize: 13, color: 'var(--text-secondary)' }}>
            {items.filter((i) => i.kind === 'mri').length} income {items.filter((i) => i.kind === 'mri').length === 1 ? 'source' : 'sources'} and {items.filter((i) => i.kind === 'mre').length} expense {items.filter((i) => i.kind === 'mre').length === 1 ? 'line' : 'lines'}, the most money first.
          </p>
          <div role="list">
            {shown.map((i) => (
              <div role="listitem" key={i.key} data-testid="attention-item" style={{ display: 'flex', alignItems: 'baseline', gap: 12, padding: '7px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13 }}>
                <span style={{ flex: '0 1 300px', minWidth: 0 }}><strong style={{ fontWeight: 600 }}>{i.who}</strong> <span style={{ color: 'var(--text-muted)' }}>{i.where}</span></span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  {i.parts.map((p, k) => <span key={p.text} style={{ color: TONE[p.tone] }}>{k ? ' - ' : ''}{p.text}</span>)}
                </span>
                <button type="button" style={{ ...textButton, flexShrink: 0 }} onClick={() => go(i.kind)} aria-label={`Open ${i.kind === 'mri' ? 'Monthly Recurring Income' : 'Monthly Recurring Expenses'} for ${i.who}`}>{i.kind === 'mri' ? 'Open Income' : 'Open Expenses'}</button>
              </div>
            ))}
          </div>
          {items.length > SHOWN && <p style={{ margin: '8px 0 0' }}><button type="button" style={textButton} onClick={() => setAll((v) => !v)}>{all ? 'Show Fewer' : `Show All ${items.length}`}</button></p>}
        </>
      )}

      <h3 style={heading}>By Entity</h3>
      <div style={{ overflow: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed', minWidth: 900 }}>
          <thead>
            <tr>{th('entity', 'Entity', false)}{th('a', 'Income Expected')}{th('b', 'Income Received')}{th('c', 'Expenses Expected')}{th('d', 'Expenses Posted')}{th('e', 'Net Expected')}{th('f', 'Net Actual')}</tr>
          </thead>
          <tbody>
            {table.rows.map((e) => (
              <tr key={e.code} data-testid="entity-row">
                <td style={td}>{e.name}{e.name !== e.code && <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{e.code}</span>}</td>
                <td style={num}>{e.incomeExpected ? fig('incomeExpected', e.incomeExpected, e.code, e.name, `Income expected at ${e.name}`) : <Amount value={0} zero="dash" />}</td>
                <td style={num}>{e.incomeReceived ? fig('incomeReceived', e.incomeReceived, e.code, e.name, `Income received at ${e.name}`) : <Amount value={0} zero="dash" />}</td>
                <td style={num}>{e.expenseExpected ? fig('expenseExpected', e.expenseExpected, e.code, e.name, `Expenses expected at ${e.name}`) : <Amount value={0} zero="dash" />}</td>
                <td style={num}>{e.expensePosted ? fig('expensePosted', e.expensePosted, e.code, e.name, `Expenses posted at ${e.name}`) : <Amount value={0} zero="dash" />}</td>
                <td style={net(e.netExpected)}>{fig('netExpected', e.netExpected, e.code, e.name, `Net expected at ${e.name}`)}</td>
                <td style={net(e.netActual)}>{fig('netActual', e.netActual, e.code, e.name, `Net actual at ${e.name}`)}</td>
              </tr>
            ))}
            <tr data-testid="entity-total">
              <td style={{ ...td, fontWeight: 700 }}>Total</td>
              <td style={{ ...num, fontWeight: 700 }}>{fig('incomeExpected', t.incomeExpected, null, '', 'Total income expected')}</td><td style={{ ...num, fontWeight: 700 }}>{fig('incomeReceived', t.incomeReceived, null, '', 'Total income received')}</td>
              <td style={{ ...num, fontWeight: 700 }}>{fig('expenseExpected', t.expenseExpected, null, '', 'Total expenses expected')}</td><td style={{ ...num, fontWeight: 700 }}>{fig('expensePosted', t.expensePosted, null, '', 'Total expenses posted')}</td>
              <td style={{ ...net(t.netExpected), fontWeight: 700 }}>{fig('netExpected', t.netExpected, null, '', 'Total net expected')}</td><td style={{ ...net(t.netActual), fontWeight: 700 }}>{fig('netActual', t.netActual, null, '', 'Total net actual')}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {explainPanel}
    </div>
  );
}
