import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { api } from '../../../api';
import { incomeStatement, isPl, isRevenue, plGroup } from '../../../accounting/dashboard/model/ledger';
import { mEnd, monthLabel, monthLong, monthsBetween, mShort, mStart, shiftKey } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { Dot, EmptyBox, Eyebrow, Footnote, LoadingBox, Meter, RTh, SERIES_2, mono, num, seriesColor, toneColor, useDashCols } from './Bits';
import { Bars, Donut } from './Charts';
import { useDash } from './DashContext';
import { usePerf, useTrend } from './hooks';
import { FOLD_COLORS, FOLD_MIN_SHARE, breakdownRows, foldSmall, isAmaRow } from './foldSmall';
import { useDashNav } from './nav';
import { DrillFigure, useLineDrill, useStatementOpen, useWindow } from './LineDrill';
import { ExplainFigure } from './CashExplain';
import { useLazyExplain } from './PerfExplain';
import { accountBudgetExplain, accountVarianceExplain, monthExplain, noiMarginExplain, noiTotalExplain } from './perfExplanations';
import { requestStatement } from '../drill';
import { EdgeTable } from '../columnEdges';

// Performance widgets: revenue vs expense bars, NOI by entity, budget
// variances (month and year to date), and the income / expense breakdowns.
// Every figure opens its ledger lines, its Income Statement or how it is worked
// out (Neil, 12/10/2026: "It's critical we can drill down everything and see
// how these numbers are calculated") - perfExplanations.js.

/** open(code): one entity's Income Statement on Reports for the dashboard's month. */
function useEntityStatement() {
  const { period, book } = useDash();
  return (code) => requestStatement({ entities: [code], from: mStart(period), to: mEnd(period), book: book === 'all' ? '' : book });
}

export function RevExpWidget() {
  const { m, loading } = useDash();
  const trend = useTrend();
  const statement = useStatementOpen();
  const [explain, panel] = useLazyExplain();
  if (loading) return <LoadingBox />;
  const data = trend.slice(-6).map((t) => ({ month: t.month, label: monthLabel(t.month), revenue: Math.round(t.revenue), expense: Math.round(t.expense) }));
  if (!data.length) return <EmptyBox title="No activity in this period" />;
  return (
    <div>
      {panel}
      {/* A month opens its revenue and expenses. */}
      <Bars fmt={m} onPick={(i) => explain((c) => monthExplain(c, data[i].month, statement))} data={data} series={[{ key: 'revenue', label: 'Revenue', color: 'var(--wk-brand-ink, #2b45e1)' }, { key: 'expense', label: 'Expense', color: SERIES_2 }]} height={170} />
      <div style={{ marginTop: 8, display: 'flex', gap: 16, fontSize: 11, color: 'var(--text-muted)' }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color="var(--wk-brand, #2b45e1)" />Revenue</span><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color={SERIES_2} />Expense</span></div>
    </div>
  );
}

export function NoiPropWidget() {
  const { noiRows, m, period, loading, noiLoading, noiDown } = useDash();
  const statementFor = useEntityStatement();
  const [explain, panel] = useLazyExplain();
  // A failed NOI read is "Could not load", never "No operating entities" (11/12/2026).
  if (loading || noiLoading) return <LoadingBox failed={noiDown} />;
  const rows = noiRows.filter((r) => r.revenue > 0);
  if (!rows.length) return <EmptyBox title="No operating entities in this scope" body="Entities with revenue this month appear here with their NOI." />;
  const mx = Math.max(...rows.map((r) => Math.abs(r.noi)), 1);
  const total = rows.reduce((t, r) => t + r.noi, 0);
  return (
    <div>
      {panel}
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><Eyebrow>Total NOI</Eyebrow><span style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: toneColor(total >= 0) }}><ExplainFigure label="Total NOI" onOpen={() => explain((c) => noiTotalExplain(c, { rows, month: period, statementFor }))}>{m(total)}</ExplainFigure></span></div>
      <div style={{ display: 'grid', gap: 8 }}>
        {rows.slice(0, 10).map((r) => (
          <div key={r.code} style={{ fontSize: 13, color: r.isPartner ? 'var(--text-muted)' : 'inherit' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}{r.assetType ? <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--text-muted)' }}>{r.assetType}</span> : null}</span>
              <span style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 8, fontVariantNumeric: 'tabular-nums' }}><span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.revenue ? <ExplainFigure label={`${r.name} NOI margin`} onOpen={() => explain((c) => noiMarginExplain(c, { row: r, month: period, statementFor }))}>{pctTxt(r.noi / r.revenue, 0)}</ExplainFigure> : '-'} margin</span><span style={{ fontWeight: 600, color: toneColor(r.noi >= 0) }}>{r.code ? <DrillFigure onOpen={() => statementFor(r.code)} title={`Open the Income Statement for ${r.name}, ${monthLong(period)}`}>{m(r.noi, { compact: true })}</DrillFigure> : m(r.noi, { compact: true })}</span></span>
            </div>
            <Meter height={6} style={{ marginTop: 4 }} segments={[{ share: Math.abs(r.noi) / mx, color: r.noi >= 0 ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--dk-red-ink, #dc2626)' }]} />
          </div>
        ))}
      </div>
      {rows.length > 10 ? <Footnote>Top 10 of {rows.length} entities by NOI.</Footnote> : null}
    </div>
  );
}

export function VarianceWidget() {
  const { m, loading, fromKey, period, budgetDown } = useDash();
  const perf = usePerf();
  const [drill, lines] = useLineDrill();
  const [explain, panel] = useLazyExplain();
  const span = { from: fromKey, to: period };
  const cols = useDashCols('variance');
  if (loading || !perf || budgetDown) return <LoadingBox failed={budgetDown} />;
  const rows = perf.variances.filter((v) => v.budget).slice(0, 6);
  if (!rows.length) return <EmptyBox title="No budget for this month" body="Enter this month's budget to see what is over and under it." setUp={['budget', 'Trackers > Budgets']} />;
  return (
    <div className="req-table-wrapper">
      {lines}
      {panel}
      <EdgeTable edges="perf-widgets-1" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <thead><tr><RTh cols={cols} id="account" label="Account" /><RTh cols={cols} id="actual" label="Actual" style={num} /><RTh cols={cols} id="budget" label="Budget" style={num} /><RTh cols={cols} id="variance" label="Variance" style={num} /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><span style={mono}>{r.gl}</span>{r.name}</td>
              <td style={num}><DrillFigure onOpen={() => drill(r)}>{m(r.actual, { report: true })}</DrillFigure></td>
              <td style={{ ...num, color: 'var(--text-muted)' }}><ExplainFigure label={`${r.name} budget`} onOpen={() => explain((c) => accountBudgetExplain(c, r, span))}>{m(r.budget, { report: true })}</ExplainFigure></td>
              <td style={{ ...num, fontWeight: 600, color: toneColor(r.good) }}><ExplainFigure label={`${r.name} variance`} onOpen={() => explain((c) => accountVarianceExplain(c, r, span))}>{m(r.v, { report: true })}</ExplainFigure></td>
            </tr>
          ))}
        </tbody>
      </EdgeTable>
    </div>
  );
}

export function YtdVarianceWidget() {
  const { m, loading, period, budgetDown } = useDash();
  const perf = usePerf();
  const openStatement = useStatementOpen();
  const [explain, panel] = useLazyExplain();
  if (loading || !perf) return <LoadingBox />;
  const span = { from: `${period.slice(0, 4)}-01`, to: period };
  const y = perf.ytd;
  if (!y.lines.length) return <EmptyBox title="No activity this year" />;
  const hasBudget = y.lines.some((l) => l.budget);
  const row = (label, a, b, up = true) => {
    const v = a - b;
    const good = up ? v >= 0 : v <= 0;
    return (
      <tr key={label} style={label === 'Net Income' ? { fontWeight: 700, borderTop: '2px solid var(--border-color)' } : undefined}>
        <td>{label}</td>
        {/* A total of many accounts opens the Income Statement for the same months; each line there opens its ledger lines (11/11/2026). */}
        <td style={num}><DrillFigure onOpen={openStatement} title="Open the Income Statement for these months">{m(a, { report: true })}</DrillFigure></td>
        <td style={{ ...num, color: 'var(--text-muted)' }}>{hasBudget ? m(b, { report: true }) : '-'}</td>
        <td style={{ ...num, color: hasBudget ? toneColor(good) : undefined }}>{hasBudget ? m(v, { report: true }) : '-'}</td>
        <td style={{ ...num, fontSize: 12, color: hasBudget ? toneColor(good) : undefined }}>{hasBudget && b ? pctTxt(v / Math.abs(b)) : '-'}</td>
      </tr>
    );
  };
  return (
    <div>
      {panel}
      <div className="req-table-wrapper">
        <EdgeTable edges="perf-widgets-2" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><th /><th style={num}>Actual</th><th style={num}>Budget</th><th style={num}>Variance</th><th style={num}>%</th></tr></thead>
          <tbody>{row('Revenue', y.revenue.a, y.revenue.b)}{row('Expenses', -y.expense.a, -y.expense.b, false)}{row('Net Income', y.net.a, y.net.b)}</tbody>
        </EdgeTable>
      </div>
      {hasBudget ? (
        <div style={{ marginTop: 12 }}>
          <Eyebrow>Largest Variances</Eyebrow>
          <div style={{ marginTop: 4 }}>
            {y.largest.map((l, i) => (
              <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 13, borderTop: i ? '1px solid var(--border-color)' : 'none' }}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><span style={mono}>{l.gl}</span>{l.name}</span><span style={{ flexShrink: 0, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: toneColor(l.v >= 0) }}><ExplainFigure label={`${l.name} variance, year to date`} onOpen={() => explain((c) => accountVarianceExplain(c, l, span))}>{m(l.v, { paren: true })}</ExplainFigure></span></div>
            ))}
          </div>
        </div>
      ) : <Footnote>{budgetDown ? 'The budget could not be read, so only actuals are shown.' : 'No budget covers this year yet, so only actuals are shown.'}</Footnote>}
    </div>
  );
}

// The AMA accounts as the AMA tab reads them (picked in its settings, else found
// by title); while they load, or if they cannot, the same title rule.
function useAmaCodes() {
  const q = useQuery({ queryKey: ['acct-ama-settings'], queryFn: () => api.getAskSettings(), staleTime: 10 * 60_000, retry: false });
  return useMemo(() => new Set((q.data?.accounts || []).map((a) => String(a.code))), [q.data]);
}

// Gray for the folded accounts, amber for Ask My Accountant (a line waiting on the accountant).
const OTHER_COLOR = '#d3dadc';
const TAIL_COLOR = '#8a9a9f';
const AMA_COLOR = '#b7791f';

function useBreakdown(kind) {
  const { ledger, period, fromKey } = useDash();
  const amaCodes = useAmaCodes();
  return useMemo(() => {
    if (!ledger) return null;
    // Over the selected range, placed by account type (foldSmall.js); `prev` is the preceding run of the same length.
    const { rows, hasPrev } = breakdownRows(ledger, fromKey, period, kind);
    const pk = shiftKey(period, 1);
    const sign = kind === 'income' ? 1 : -1;
    const tot = rows.reduce((t, r) => t + r.amt, 0);
    const ptot = rows.reduce((t, r) => t + r.prev, 0);
    // The accounts that stand on their own, each with its one color; the rest is Other.
    const fold = foldSmall(rows, { isPinned: (r) => isAmaRow(r, amaCodes) });
    const lead = [...fold.shown.map((r, i) => ({ ...r, color: i < FOLD_COLORS ? seriesColor(i) : TAIL_COLOR })), ...fold.pinned.map((r) => ({ ...r, color: AMA_COLOR, ama: true }))];
    const keys = monthsBetween(shiftKey(period, 5), period).filter((k) => ledger.months.includes(k));
    const trend = keys.map((k) => {
      const ls = new Map(incomeStatement(ledger, k).map((l) => [l.id, sign * l.actual]));
      const o = { label: monthLabel(k) };
      let other = 0;
      for (const [id, v] of ls.entries()) { const a = ledger.accounts.get(id); if (!a || !isPl(a)) continue; if ((kind === 'income') !== isRevenue(a)) continue; if (!lead.some((t) => t.id === id)) other += v; }
      for (const t of lead) o[t.id] = ls.get(t.id) ?? 0;
      o.other = other;
      return o;
    });
    return { rows, lead, other: fold.other, tot, ptot, ch: ptot > 0 ? (tot - ptot) / ptot : null, trend, pk: fromKey === period && ledger.months.includes(pk) ? pk : null, hasPrev };
  }, [ledger, period, fromKey, kind, amaCodes]);
}

// A quiet label over a chart or strip - weight, never an uppercase eyebrow (11/17 rule).
const Label = ({ children }) => <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>{children}</div>;

function Breakdown({ kind }) {
  const { m, noiRows, periodLabel, fromKey, period, isRange } = useDash();
  const statementFor = useEntityStatement();
  const nav = useDashNav();
  const d = useBreakdown(kind);
  const [drill, lines] = useLineDrill();
  const openStatement = useStatementOpen();
  const win = useWindow();
  const cols = useDashCols(`breakdown-${kind}`);
  const [open, setOpen] = useState(false);
  if (!d) return <LoadingBox />;
  // The prior figures are the run of months just before the range, as long as it.
  const back = monthsBetween(fromKey, period).length;
  if (!d.rows.length) return <EmptyBox title={kind === 'income' ? 'No income for this scope and month.' : 'No expenses for this scope and month.'} />;
  const inc = kind === 'income';
  const chGood = d.ch == null ? true : inc ? d.ch >= 0 : d.ch <= 0;
  const mx = Math.max(...d.rows.map((r) => Math.abs(r.amt))) || 1;
  // % of the side's total; a side that nets to nothing or less has no meaningful share.
  const share = (v) => (d.tot > 0 ? pctTxt(v / d.tot, 0) : '-');
  const groups = ['Cost of Revenue', 'Operating Expenses', 'Other'].map((g) => {
    const rs = d.rows.filter((r) => plGroup(r.account) === g);
    return { g: g === 'Other' ? 'Interest & Depreciation' : g, v: rs.reduce((t, r) => t + r.amt, 0), gls: rs.map((r) => r.gl) };
  }).filter((x) => Math.abs(x.v) >= 0.005);
  const otherName = inc ? 'Other Income' : 'Other Expenses';
  const entityRev = noiRows.filter((r) => r.revenue > 0);
  const entityTot = entityRev.reduce((t, r) => t + r.revenue, 0);
  const entityShare = (v) => (entityTot > 0 ? v / entityTot : 0);
  const diffCell = (cur, prev) => {
    if (!prev) return <td style={{ ...num, color: 'var(--text-muted)' }}>-</td>;
    const diff = cur - prev;
    return <td style={{ ...num, color: toneColor(inc ? diff >= 0 : diff <= 0) }}>{m(diff, { report: true })}</td>;
  };
  const row = (r, { color, inner = false } = {}) => (
    <tr key={r.id}>
      <td style={inner ? { paddingLeft: 32 } : undefined}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginRight: 6 }}>{inner ? null : <Dot color={color} />}<span style={{ ...mono, marginRight: 0 }}>{r.gl}</span></span>
        <span style={inner ? { color: 'var(--text-secondary)' } : undefined}>{r.name}</span>
        {r.ama ? (
          <button type="button" onClick={() => nav('ama')} style={{ marginLeft: 8, border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12, color: 'var(--wk-brand-ink, #2b45e1)' }}>Waiting on the accountant - Open AMA</button>
        ) : null}
      </td>
      <td><Meter height={6} segments={[{ share: Math.abs(r.amt) / mx, color: inner ? OTHER_COLOR : color }]} /></td>
      <td style={num}>{r.amt ? <DrillFigure onOpen={() => drill(r)}>{m(r.amt, { report: true })}</DrillFigure> : <span style={{ color: 'var(--text-muted)' }}>-</span>}</td>
      <td style={{ ...num, fontSize: 12, color: 'var(--text-muted)' }}>{share(r.amt)}</td>
      <td style={{ ...num, color: 'var(--text-muted)' }}>{r.prev ? <DrillFigure onOpen={() => drill(r, { monthsAgo: back })}>{m(r.prev, { report: true })}</DrillFigure> : '-'}</td>
      {diffCell(r.amt, r.prev)}
    </tr>
  );
  const o = d.other;
  const otherLine = o ? { gl: '', name: `${otherName} (${o.rows.length} accounts)`, gls: o.rows.map((r) => r.gl) } : null;
  // A ring draws parts of a whole: a credit (negative) row is in the table and the total, not a slice.
  const slices = [...d.lead.map((r) => ({ name: r.name, value: r.amt, color: r.color })), ...(o ? [{ name: otherName, value: o.amt, color: OTHER_COLOR }] : [])].filter((x) => x.value > 0);
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 24 }}>
        <Donut fmt={m} rows={slices} total={d.tot} label={inc ? 'Total income' : 'Total expenses'}
          sub={d.ch == null ? undefined : `${d.ch >= 0 ? '▲' : '▼'} ${pctTxt(Math.abs(d.ch))} vs ${d.pk ? monthLabel(d.pk) : 'prior'}`} subColor={toneColor(chGood)} />
        <div style={{ minWidth: 0, flex: 1 }}>
          {inc ? (
            <>
              <Label>Six-Month Trend</Label>
              <Bars fmt={m} data={d.trend} series={[...d.lead.map((t) => ({ key: t.id, label: t.name, color: t.color })), { key: 'other', label: otherName, color: OTHER_COLOR }]} stacked height={150} />
            </>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {groups.map((g) => <div key={g.g} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}><span>{g.g}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}><span style={{ fontWeight: 600 }}><DrillFigure onOpen={() => drill({ name: g.g, gls: g.gls })} title={`See the ledger lines of the ${g.gls.length} ${g.g} accounts`}>{m(g.v)}</DrillFigure></span><span style={{ marginLeft: 8, fontSize: 11, color: 'var(--text-muted)' }}>{share(g.v)}</span></span></div>)}
            </div>
          )}
        </div>
      </div>
      <div className="req-table-wrapper">
        {lines}
        <EdgeTable edges="perf-widgets-3" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><RTh cols={cols} id="name" label={inc ? 'Income Source' : 'Expense'} /><RTh cols={cols} id="bar" label="Share" style={{ width: 110 }}>{''}</RTh><RTh cols={cols} id="cur" label={periodLabel} style={num} /><RTh cols={cols} id="pct" label="% of Total" style={num} /><RTh cols={cols} id="prev" label={d.pk ? mShort(d.pk) : 'Prior Period'} style={num} /><RTh cols={cols} id="change" label="Change" style={num} /></tr></thead>
          <tbody>
            {d.lead.map((r) => row(r, { color: r.color }))}
            {o ? (
              <tr>
                <td>
                  <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the ${o.rows.length} accounts in ${otherName}`} onClick={() => setOpen((v) => !v)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 8, border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit', textAlign: 'left' }}>
                    <Dot color={OTHER_COLOR} />
                    <span>{otherName}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{o.rows.length} smaller accounts, each under {pctTxt(FOLD_MIN_SHARE, 0)}</span>
                    {open ? <ChevronUp size={14} style={{ color: 'var(--text-muted)' }} /> : <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />}
                  </button>
                </td>
                <td><Meter height={6} segments={[{ share: Math.abs(o.amt) / mx, color: OTHER_COLOR }]} /></td>
                <td style={num}><DrillFigure onOpen={() => drill(otherLine)} title={`See the ledger lines of the ${o.rows.length} accounts`}>{m(o.amt, { report: true })}</DrillFigure></td>
                <td style={{ ...num, fontSize: 12, color: 'var(--text-muted)' }}>{share(o.amt)}</td>
                <td style={{ ...num, color: 'var(--text-muted)' }}>{o.prev ? <DrillFigure onOpen={() => drill(otherLine, { monthsAgo: back })} title={`See the ledger lines of the ${o.rows.length} accounts`}>{m(o.prev, { report: true })}</DrillFigure> : '-'}</td>
                {diffCell(o.amt, o.prev)}
              </tr>
            ) : null}
            {o && open ? o.rows.map((r) => row(r, { inner: true })) : null}
            <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border-color)' }}><td>{inc ? 'Total Income' : 'Total Expenses'}</td><td /><td style={num}><DrillFigure onOpen={() => openStatement(win())} title="Open the Income Statement for these months">{m(d.tot, { report: true })}</DrillFigure></td><td /><td style={num}>{d.ptot ? <DrillFigure onOpen={() => openStatement(win(back))} title="Open the Income Statement for the prior months">{m(d.ptot, { report: true })}</DrillFigure> : '-'}</td>{diffCell(d.tot, d.ptot)}</tr>
          </tbody>
        </EdgeTable>
      </div>
      {inc && entityRev.length ? (
        <div>
          {/* The entity revenue is the NOI read's, for the dashboard's month only: each share is of the
              entities' own total for that month (12/10/2026: it was over the whole picked range's income). */}
          <Label>Income by Entity{isRange ? ` - ${monthLong(period)}` : ''}</Label>
          <Meter height={10} style={{ marginTop: 6 }} segments={entityRev.map((r, i) => ({ share: entityShare(r.revenue), color: seriesColor(i), title: `${r.name}: ${m(r.revenue)}` }))} />
          <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 11, color: 'var(--text-muted)' }}>
            {entityRev.slice(0, 8).map((r, i) => <span key={r.code} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color={seriesColor(i)} />{r.name} <span style={{ fontVariantNumeric: 'tabular-nums' }}>{r.code ? <DrillFigure onOpen={() => statementFor(r.code)} title={`Open the Income Statement for ${r.name}, ${monthLong(period)}`}>{m(r.revenue, { compact: true })}</DrillFigure> : m(r.revenue, { compact: true })}</span></span>)}
          </div>
        </div>
      ) : null}
      <Footnote>{inc
        ? 'Revenue and other income accounts, as on the Income Statement: a return or concession shows in parentheses and lowers income. Entity figures are revenue posted against each Intacct location; income with no location is corporate.'
        : 'Cost of revenue, operating expenses, interest and depreciation, as on the Income Statement: a refund or credit shows in parentheses and lowers expenses. Increases show in red.'}</Footnote>
    </div>
  );
}

export const IncomeWidget = () => <Breakdown kind="income" />;
export const ExpensesWidget = () => <Breakdown kind="expenses" />;
