import { change, pctTxt } from '../../../accounting/dashboard/model/money';
import { mEnd, monthLong } from '../../../accounting/dashboard/model/months';
import { incomeStatement, sumLines } from '../../../accounting/dashboard/model/ledger';
import { formatDate } from '../../../lib/datetime';
import { Chip, Delta, LoadingBox } from './Bits';
import { Sparkline } from './Charts';
import { ExplainFigure } from './CashExplain';
import { cashOnHandExplain, liquidExplain, runwayExplain, unrealizedExplain, investmentsExplain } from './cashExplanations';
import { RUNWAY_TARGET_MONTHS, useDash } from './DashContext';
import { useHoldings, usePerf, useRecon, useRunway, useTrend } from './hooks';
import { useStatementOpen } from './LineDrill';
import { useDashNav } from './nav';
import { useLazyExplain } from './PerfExplain';
import {
  cashDeltaExplain, investDeltaExplain, lastYearLinesOf, marginDeltaExplain, marginExplain, netIncomeExplain, plCompareExplain,
  priorLinesOf, reconCountExplain,
} from './perfExplanations';
import { requestReconFocus } from './reconFocus';
import { signedFixed } from '../../../lib/numberText';

const signed = (n, digits = 1) => signedFixed(n, digits);

// Headline-number widgets: one figure, a note, a change pill and, where a
// history exists, a sparkline. Every figure opens how it is worked out (Neil,
// 12/10/2026: "It's critical we can drill down everything and see how these
// numbers are calculated") - perfExplanations.js / cashExplanations.js, in the
// Cash tab's side panel; a change opens this figure, the one before and the
// difference.

function Kpi({ value, note, delta, spark, sparkColor, onOpen, label, panel }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 8, height: '100%' }}>
      {panel}
      <div>
        <div style={{ fontSize: 24, fontWeight: 700, lineHeight: 1, letterSpacing: '-0.01em', fontVariantNumeric: 'tabular-nums' }}>{onOpen ? <ExplainFigure onOpen={onOpen} label={label}>{value}</ExplainFigure> : value}</div>
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px', fontSize: 12, color: 'var(--text-muted)' }}>
          <span>{note}</span>
          {delta}
        </div>
      </div>
      {spark && spark.length > 1 ? <Sparkline values={spark} color={sparkColor} /> : null}
    </div>
  );
}

/** A change (or a figure in the note) that opens its explanation; reads as the words until hovered. */
const Opens = ({ onOpen, label, children }) => (onOpen ? <ExplainFigure onOpen={onOpen} label={label}>{children}</ExplainFigure> : children);
const spanOfDash = (fromKey, period) => ({ from: fromKey, to: period });

export function KpiCashWidget() {
  const { cashSplit, m, loading, cashLoading, cashDown, ledgerNc } = useDash();
  const trend = useTrend();
  const [explain, panel] = useLazyExplain();
  // A failed cash read is "Could not load", never "$0 · 0 entities" (11/12/2026).
  if (loading || cashLoading) return <LoadingBox height={80} failed={cashDown} />;
  // Oct 7 (Neil, comment 7): under Partner Entities Only (or one partner
  // entity) the controllable figure is zero by definition - show the partner
  // entities' own cash instead.
  const { ncOnly, onHand, onHandEntities } = cashSplit;
  const series = trend.map((t) => (ncOnly ? t.ncCash : t.ctlCash)).filter((v) => v != null);
  const prev = series.length > 1 ? series[series.length - 2] : null;
  const k = onHandEntities.length;
  const note = ncOnly ? `${k} partner ${k === 1 ? 'entity' : 'entities'} · non-controllable`
    : cashSplit.nc ? <Opens onOpen={() => explain((c) => cashOnHandExplain(c, null, 'nc'))} label="Non-controllable cash">{`+ ${m(cashSplit.nc, { compact: true })} non-controllable`}</Opens> : `${k} ${k === 1 ? 'entity' : 'entities'}`;
  const ncCodes = cashSplit.ncEntities.map((e) => e.code);
  const delta = prev ? (
    <Opens onOpen={() => explain((c) => cashDeltaExplain(c, { prev, ledgerNc, ncCodes }))} label="Change in cash on hand vs last month">
      <Delta v={change(onHand, prev)} suffix="vs last month" />
    </Opens>
  ) : null;
  return <Kpi value={m(onHand, { compact: true })} note={note} delta={delta} spark={series} panel={panel} label="Cash on hand" onOpen={() => explain((c) => cashOnHandExplain(c))} />;
}

export function KpiCashNcWidget() {
  const { cashSplit, m, loading, cashLoading, cashDown } = useDash();
  const [explain, panel] = useLazyExplain();
  if (loading || cashLoading) return <LoadingBox height={80} failed={cashDown} />;
  const k = cashSplit.ncEntities.length;
  return <Kpi value={m(cashSplit.nc, { compact: true })} note={k ? `${k} partner ${k > 1 ? 'entities' : 'entity'}` : 'None in this scope'} delta={<Chip tone="fyi">Not available</Chip>}
    panel={panel} label="Non-controllable cash" onOpen={k ? () => explain((c) => cashOnHandExplain(c, null, 'nc')) : undefined} />;
}

// Month to date is the last month of the range (11/12/2026: with Year to Date
// picked it showed the whole range, the same figure as the YTD card).
// The prior month is the whole month before (12/10/2026): it was the month before
// on this month's accounts only, so an account with nothing this month dropped out.
export function KpiNiWidget() {
  const { lines, ledger, period, m, loading, isRange } = useDash();
  const trend = useTrend();
  const statement = useStatementOpen();
  const [explain, panel] = useLazyExplain();
  if (loading || !ledger) return <LoadingBox height={80} />;
  const span = { from: period, to: period };
  const month = isRange ? incomeStatement(ledger, period) : lines;
  const prior = priorLinesOf(ledger, span);
  const a = sumLines(month);
  const p = prior ? sumLines(prior.lines) : 0;
  const delta = p ? (
    <Opens label="Net income vs prior month" onOpen={() => explain((c) => plCompareExplain(c, { key: 'ni-mtd', title: 'Net income', lines: month, span, statement, other: prior, otherLabel: 'prior month' }))}>
      <Delta v={(a - p) / Math.abs(p)} />
    </Opens>
  ) : null;
  return <Kpi value={m(a, { compact: true })} note={isRange ? `${monthLong(period)} · vs prior month` : 'vs prior month'} delta={delta} spark={trend.map((t) => t.net)} sparkColor="#0998c3"
    panel={panel} label="Net income this month" onOpen={() => explain((c) => netIncomeExplain(c, { lines: month, span, statement, title: 'Net Income - Month to Date' }))} />;
}

export function KpiMarginWidget() {
  const { lines, ledger, fromKey, period, loading, isRange } = useDash();
  const statement = useStatementOpen();
  const [explain, panel] = useLazyExplain();
  if (loading) return <LoadingBox height={80} />;
  const span = spanOfDash(fromKey, period);
  const rev = sumLines(lines, (l) => l.group === 'Revenue');
  const op = sumLines(lines, (l) => l.group !== 'Other');
  const margin = rev ? op / rev : 0;
  // Same margin over the preceding run of months (Priyanka, Sep 23: every card carries a comparison) -
  // the whole income statement of those months (12/10/2026), not just this period's accounts.
  const prior = ledger ? priorLinesOf(ledger, span) : null;
  const prevRev = prior ? sumLines(prior.lines, (l) => l.group === 'Revenue') : 0;
  const prevOp = prior ? sumLines(prior.lines, (l) => l.group !== 'Other') : 0;
  const prevMargin = prevRev ? prevOp / prevRev : null;
  const pts = prevMargin == null ? null : (margin - prevMargin) * 100;
  const delta = pts == null ? null : (
    <Opens label="Operating margin change" onOpen={() => explain((c) => marginDeltaExplain(c, { lines, span, prior, statement }))}>
      <Delta v={pts} text={`${signed(pts)} pts`} suffix={isRange ? 'vs prior period' : 'vs prior month'} />
    </Opens>
  );
  return <Kpi value={pctTxt(margin)} note="before interest and depreciation" delta={delta}
    panel={panel} label="Operating margin" onOpen={() => explain((c) => marginExplain(c, { lines, span, statement }))} />;
}

export function KpiInvestWidget() {
  const { m } = useDash();
  const { holdings, mv, cost, prior, isLoading, failed } = useHoldings();
  const [explain, panel] = useLazyExplain();
  if (isLoading) return <LoadingBox height={80} failed={failed} />;
  if (!holdings.length) return <Kpi value="-" note="No investment accounts in this scope" />;
  const note = <Opens label="Unrealized gain" onOpen={() => explain((c) => unrealizedExplain(c))}>{`Unrealized ${mv >= cost ? '+' : '-'}${m(Math.abs(mv - cost), { compact: true })}`}</Opens>;
  const delta = prior ? <Opens label="Change in market value this month" onOpen={() => explain((c) => investDeltaExplain(c))}><Delta v={(mv - prior) / prior} suffix="this month" /></Opens> : null;
  return <Kpi value={m(mv, { compact: true })} note={note} delta={delta} panel={panel} label="Investment portfolio" onOpen={() => explain((c) => investmentsExplain(c))} />;
}

export function KpiReconWidget() {
  const { period } = useDash();
  const nav = useDashNav();
  const { rows, reconciled, remaining, behind, isLoading, incomplete, failed } = useRecon();
  const [explain, panel] = useLazyExplain();
  // Part of the list is not a count of it.
  if (isLoading || incomplete) return <LoadingBox height={80} failed={failed || incomplete} />;
  // "Reconciliations: 3/5 completed | 2 remaining" (Priyanka, Sep 24).
  const thru = formatDate(mEnd(period));
  // The accounts behind open Close > Reconciliations showing just those (reconFocus.js).
  const openList = () => { requestReconFocus('behind'); nav('close'); };
  const openAll = () => { requestReconFocus('all'); nav('close'); };
  const behindChip = behind ? <button type="button" className="acct-drill" onClick={openList} title="Open the accounts behind in Close > Reconciliations"><Chip tone="bad">{behind} behind</Chip></button> : null;
  return <Kpi value={`${reconciled}/${rows.length} completed`} note={rows.length ? `| ${remaining} remaining · through ${thru}` : `through ${thru}`} delta={behind ? behindChip : rows.length ? <Chip tone="ok">On track</Chip> : null}
    panel={panel} label="Reconciliations completed" onOpen={rows.length ? () => explain((c) => reconCountExplain(c, rows, { openList, openAll })) : undefined} />;
}

export function KpiRunwayWidget() {
  const { m, loading, cashLoading, cashDown, tablesLoading, tablesDown } = useDash();
  const { fixed, liquid, months } = useRunway();
  const [explain, panel] = useLazyExplain();
  if (loading || cashLoading || tablesLoading || tablesDown) return <LoadingBox height={80} failed={cashDown || tablesDown} />;
  const gap = months - RUNWAY_TARGET_MONTHS;
  const runway = () => explain((c) => runwayExplain(c));
  const note = <>{`target ${RUNWAY_TARGET_MONTHS} months · `}<Opens label="Liquid" onOpen={() => explain((c) => liquidExplain(c))}>{`${m(liquid, { compact: true })} liquid`}</Opens>{' vs '}<Opens label="Fixed a month" onOpen={runway}>{`${m(fixed, { compact: true })}/mo fixed`}</Opens></>;
  return (
    <Kpi value={fixed ? `${months.toFixed(1)} mo` : '-'} note={note} panel={panel} label="Liquidity runway" onOpen={runway}
      delta={fixed ? (<>
        <Opens label="Runway against the target" onOpen={runway}><Delta v={gap} text={`${signed(gap)} mo`} suffix="vs target" /></Opens>
        <Chip tone={months < RUNWAY_TARGET_MONTHS ? 'bad' : months < 12 ? 'wait' : 'ok'}>{months < RUNWAY_TARGET_MONTHS ? 'Tight' : months < 12 ? 'Adequate' : 'Strong'}</Chip>
      </>) : null} />
  );
}

export function KpiYtdWidget() {
  const { m, loading, ledger, period } = useDash();
  const perf = usePerf();
  const statement = useStatementOpen();
  const [explain, panel] = useLazyExplain();
  if (loading || !perf) return <LoadingBox height={80} />;
  const { a, b } = perf.ytd.net;
  const py = perf.ytd.prior?.net ?? null;
  const span = { from: `${period.slice(0, 4)}-01`, to: period };
  const lines = perf.ytd.lines;
  const pyLines = ledger ? lastYearLinesOf(ledger, span) : null;
  const ni = (title, ls, sp, field) => () => explain((c) => netIncomeExplain(c, { lines: ls, span: sp, statement, title, field }));
  const vsBudget = () => explain((c) => plCompareExplain(c, { key: 'ni-ytd', title: 'Net income', lines, span, statement, budget: true }));
  const vsPy = () => explain((c) => plCompareExplain(c, { key: 'ni-ytd', title: 'Net income', lines, span, statement, other: pyLines, otherLabel: 'prior year' }));
  // Against the budget and against the same months last year (Priyanka, Sep 23).
  const note = (<>
    <Opens label="Net income budget, year to date" onOpen={ni('Net Income Budget - Year to Date', lines, span, 'budget')}>{`budget ${m(b, { compact: true })}`}</Opens>
    {py != null && pyLines ? <>{' · '}<Opens label="Net income, prior year to date" onOpen={ni('Net Income - Prior Year to Date', pyLines.lines, pyLines.span)}>{`prior year ${m(py, { compact: true })}`}</Opens></> : null}
  </>);
  return (
    <Kpi value={m(a, { compact: true })} note={note} panel={panel} label="Net income year to date" onOpen={ni('Net Income - Year to Date', lines, span)}
      delta={<>
        {b ? <Opens label="Net income vs budget" onOpen={vsBudget}><Delta v={(a - b) / Math.abs(b)} suffix="vs budget" /></Opens> : null}
        {py && pyLines ? <Opens label="Net income vs prior year" onOpen={vsPy}><Delta v={(a - py) / Math.abs(py)} suffix="vs prior year" /></Opens> : null}
      </>} />
  );
}
