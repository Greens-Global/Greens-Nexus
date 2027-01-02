import { useMemo, useState } from 'react';
import { useIsMobile as useMedia } from '../../../lib/useIsMobile';
import { CASH_CATS, cashPlan, SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';
import { monthLabel, monthLong, mShort } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { Chip, Dot, EmptyBox, Footnote, LoadingBox, Panel, RTh, SectionTabs, Tile, num, pill, toneColor, useDashCols } from './Bits';
import { AreaTrend } from './Charts';
import { useDash } from './DashContext';
import { Toolbar } from './Filters';
import { useCashPlan, useHoldings, useLoans, useRunway } from './hooks';
import { WidgetPanel } from './registry';
import { ExplainFigure, useExplain } from './CashExplain';
import {
  accuracyForecastExplain, accuracyNetExplain, accuracyVarianceExplain, cashAtExplain, cashOnHandExplain, categoryExplain,
  forecastCellExplain, forecastTotalExplain, investmentsExplain, netDebtExplain, planCellExplain, runwayExplain, sixMonthsExplain,
} from './cashExplanations';
import { EdgeTable } from '../columnEdges';

// Cash tab: consolidated cash position, the monthly cash plan by category
// (twelve actual months, six forecast), scenario chart, forecast accuracy,
// and the cash widgets. One section at a time; the tiles stay on top.

const SECTIONS = [
  { id: 'position', label: 'Position' },
  { id: 'plan', label: 'Cash Plan' },
  { id: 'forecast', label: 'Forecast' },
  { id: 'entities', label: 'Entities & Investments' },
];

export default function CashTab() {
  const { m, cashSplit, scenarioId, setScenario, loading, cashLoading, cashDown, tablesLoading, tablesDown, ledger, period } = useDash();
  const { loans } = useLoans();
  const { mv } = useHoldings();
  const { fixed, months: run } = useRunway();
  const plan = useCashPlan();
  const S = SCENARIOS[scenarioId];
  const debt = loans.reduce((t, l) => t + l.balance, 0);
  const [section, setSection] = useState('position');
  // Every figure here opens how it is worked out (Neil, 12/10/2026), down to the ledger lines.
  const [explain, explainPanel] = useExplain();

  const band = useMemo(() => (ledger ? { down: cashPlan(ledger, loans, period, SCENARIOS.down), up: cashPlan(ledger, loans, period, SCENARIOS.up) } : null), [ledger, loans, period]);
  const chart = useMemo(() => {
    if (!plan || !band) return [];
    const hist = plan.hist.map((h) => ({ label: monthLabel(h.k), actual: h.end, forecast: null, down: null, up: null }));
    if (hist.length) { const last = hist[hist.length - 1]; last.forecast = last.actual; last.down = last.actual; last.up = last.actual; }
    const fc = plan.fc.map((f, i) => ({ label: monthLabel(f.k), actual: null, forecast: f.end, down: band.down.fc[i]?.end ?? null, up: band.up.fc[i]?.end ?? null }));
    return [...hist, ...fc];
  }, [plan, band]);
  const last = plan?.last;
  const six = plan ? plan.fc[5] : null;
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gap: 14 };
  const half = { gridColumn: 'span 12' };
  const wide = useMedia('(min-width: 1000px)');   // follows the viewport, so a phone turned sideways re-lays out
  const halfWide = wide ? { gridColumn: 'span 6' } : half;

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <Toolbar right={
        <div className="scroll-tabs" style={{ display: 'flex', gap: 4 }} aria-label="Scenario">
          {Object.values(SCENARIOS).map((s) => <button key={s.id} type="button" style={{ ...pill(scenarioId === s.id), padding: '4px 10px', fontSize: 12 }} onClick={() => setScenario(s.id)} title={s.note}>{s.name}</button>)}
        </div>
      } />
      {/* Investments, net debt and the runway read the loans and holdings: without them they are not "$0" and "-". */}
      {loading || cashLoading || tablesLoading || tablesDown || !plan ? <LoadingBox height={84} failed={cashDown || tablesDown} /> : (
        <div className="cards-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
          <Tile label="Cash on Hand" value={<ExplainFigure label="Cash on hand" onOpen={() => explain((c) => cashOnHandExplain(c))}>{m(cashSplit.onHand, { compact: true })}</ExplainFigure>} sub={cashSplit.ncOnly ? `non-controllable · ${cashSplit.onHandEntities.length} partner ${cashSplit.onHandEntities.length === 1 ? 'entity' : 'entities'}` : cashSplit.nc ? `+ ${m(cashSplit.nc, { compact: true })} non-controllable` : 'controllable'} />
          <Tile label="Investments" value={<ExplainFigure label="Investments" onOpen={() => explain((c) => investmentsExplain(c))}>{m(mv, { compact: true })}</ExplainFigure>} sub="stocks and bonds" />
          <Tile label="Net Debt" value={<ExplainFigure label="Net debt" onOpen={() => explain((c) => netDebtExplain(c))}>{m(debt - cashSplit.onHand - mv, { compact: true })}</ExplainFigure>} sub="debt less cash and investments" />
          <Tile label="Runway" value={<ExplainFigure label="Runway" onOpen={() => explain((c) => runwayExplain(c))}>{fixed ? `${run.toFixed(1)} mo` : '-'}</ExplainFigure>} sub="vs fixed obligations" />
          <Tile label="Total Cash in 6 Months" value={six ? <ExplainFigure label="Total cash in 6 months" onOpen={() => explain((c) => sixMonthsExplain(c))}>{m(six.end, { compact: true })}</ExplainFigure> : '-'} sub={six && last ? `${S.name} · ${six.end >= last.end ? '+' : ''}${m(six.end - last.end, { compact: true })} vs today` : undefined} subColor={six && last ? toneColor(six.end >= last.end) : undefined} />
        </div>
      )}
      <SectionTabs tabs={SECTIONS} value={section} onChange={setSection} />

      {section === 'position' ? (
        <Panel title="Total Cash - 12 Months Actual, 6 Months Forecast"right={<Chip>{S.name}: {S.note}</Chip>}>
          {loading || tablesLoading || tablesDown || !plan ? <LoadingBox failed={tablesDown} /> : chart.length < 2 ? <EmptyBox title="Not enough history for a forecast" /> : (
            <>
              <AreaTrend fmt={m} data={chart} height={230} zero={false} onPick={(i) => explain((c) => (i < c.plan.hist.length ? cashAtExplain(c, c.plan.hist[i].k) : forecastTotalExplain(c, i - c.plan.hist.length, 'end')))} series={[
                { key: 'up', label: 'Upside', color: '#8a9a9f', dashed: true },
                { key: 'down', label: 'Downside', color: '#8a9a9f', dashed: true },
                { key: 'actual', label: 'Actual month-end cash', color: 'var(--wk-brand-ink, #2b45e1)' },
                { key: 'forecast', label: `${S.name} forecast`, color: '#0998c3', dashed: true },
              ]} />
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 11, color: 'var(--text-muted)' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color="var(--wk-brand, #2b45e1)" />Actual month-end cash (all bank accounts in scope)</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color="#0998c3" />{S.name} forecast</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color="#8a9a9f" />Downside to upside range</span>
                <span>Pick a month to see the cash accounts behind it.</span>
              </div>
            </>
          )}
        </Panel>
      ) : null}

      {section === 'plan' ? (
        <Panel title="Cash Plan by Category"sub={`Six months actual · six months ${S.name.toLowerCase()} forecast (shaded)`} bodyStyle={{ padding: 0, overflowX: 'auto' }}>
          {loading || tablesLoading || tablesDown || !plan ? <LoadingBox failed={tablesDown} /> : <PlanTable hist={plan.hist.slice(-6)} fc={plan.fc} explain={explain} />}
        </Panel>
      ) : null}

      {section === 'forecast' ? (
        <div style={grid}>
          <div style={half}><WidgetPanel id="cashForecast" /></div>
          <Panel title={`Forecast Accuracy - ${last ? monthLong(last.k) : ''}`} style={halfWide}>{loading || tablesLoading || tablesDown || !plan || !last ? <LoadingBox failed={tablesDown} /> : <Accuracy last={last} fcLast={plan.fcLast} explain={explain} />}</Panel>
          <div style={halfWide}><WidgetPanel id="maturity" style={{ height: '100%' }} /></div>
        </div>
      ) : null}

      {section === 'entities' ? (
        <div style={grid}>
          <div style={halfWide}><WidgetPanel id="entityCash" style={{ height: '100%' }} /></div>
          <div style={halfWide}><WidgetPanel id="invest" style={{ height: '100%' }} /></div>
          <div style={half}><WidgetPanel id="debt" /></div>
        </div>
      ) : null}
      {explainPanel}
    </div>
  );
}

function PlanTable({ hist, fc, explain }) {
  const { m } = useDash();
  const cw = useDashCols('cash-plan');
  const cols = [...hist, ...fc];
  if (!cols.length) return <EmptyBox title="No months to plan" style={{ margin: 16 }} />;
  const cell = (v) => (v == null ? '-' : v ? m(v, { compact: true, paren: true }) : '-');
  const total = (dir, c) => CASH_CATS.filter((x) => x.dir === dir).reduce((t, x) => t + c.v[x.id], 0);
  const net = (c) => CASH_CATS.reduce((t, x) => t + c.v[x.id], 0) + c.v.other;
  const head = (label) => <tr style={{ background: 'var(--bg-secondary)' }}><td colSpan={cols.length + 1} style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.07em', textTransform: 'uppercase', color: 'var(--text-muted)', padding: '6px 10px' }}>{label}</td></tr>;
  // Every cell opens how it is worked out: an actual month down to its ledger
  // lines, a forecast month down to the three months it averages.
  const fcIdx = new Map(fc.map((c, i) => [c.k, i]));
  const how = (id, c) => (ctx) => {
    if (c.actual) return planCellExplain(ctx, c.k, id);
    const i = fcIdx.get(c.k);
    return CASH_CATS.some((x) => x.id === id) ? forecastCellExplain(ctx, i, id) : forecastTotalExplain(ctx, i, id);
  };
  const row = (label, f, o = {}) => (
    <tr key={label} style={o.strong ? { fontWeight: 700, borderTop: '1px solid var(--border-color)' } : undefined}>
      <td style={{ position: 'sticky', left: 0, background: 'var(--bg-card)', color: o.muted ? 'var(--text-muted)' : undefined, paddingLeft: !o.strong && !o.muted ? 20 : undefined }}>{label}</td>
      {cols.map((c) => {
        const v = f(c);
        const open = v != null && !(o.id === 'other' && !c.actual);
        return (
          <td key={c.k} style={{ ...num, background: !c.actual ? 'var(--bg-secondary)' : undefined, color: o.signed && v != null ? toneColor(v >= 0) : undefined }}>
            {open ? <ExplainFigure label={`${label}, ${mShort(c.k)}${c.actual ? '' : ' forecast'}`} onOpen={() => explain(how(o.id, c))}>{cell(v)}</ExplainFigure> : cell(v)}
          </td>
        );
      })}
    </tr>
  );
  return (
    <EdgeTable edges="cash-tab-1" className="req-table" style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12 }}>
      {/* position: sticky after headStyle's relative, so the first column still pins. */}
      <thead><tr><RTh cols={cw} id="category" label="Category" style={{ position: 'sticky', left: 0, background: 'var(--bg-card)', zIndex: 1 }} />{cols.map((c) => <RTh key={c.k} cols={cw} id="month" label={mShort(c.k)} style={{ ...num, background: !c.actual ? 'var(--bg-secondary)' : undefined }}>{mShort(c.k)}{!c.actual ? <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-muted)' }}>forecast</div> : null}</RTh>)}</tr></thead>
      <tbody>
        {row('Opening cash', (c) => c.beg, { strong: true, id: 'beg' })}
        {head('Cash in')}
        {CASH_CATS.filter((x) => x.dir === 'in').map((x) => row(x.label, (c) => c.v[x.id], { id: x.id }))}
        {row('Total cash in', (c) => total('in', c), { strong: true, id: 'in' })}
        {head('Cash out')}
        {CASH_CATS.filter((x) => x.dir === 'out').map((x) => row(x.label, (c) => c.v[x.id], { id: x.id }))}
        {row('Total cash out', (c) => total('out', c), { strong: true, id: 'out' })}
        {row('Timing and other', (c) => c.v.other, { muted: true, id: 'other' })}
        {row('Net cash flow', net, { strong: true, signed: true, id: 'net' })}
        {row('Ending cash', (c) => c.end, { strong: true, id: 'end' })}
      </tbody>
      <tfoot><tr><td colSpan={cols.length + 1}><Footnote style={{ padding: '0 10px 10px' }}>Actual months come from the ledger and month-end bank balances for every account in scope, including non-controllable entities; "Timing and other" is the difference between ledger activity and the bank movement (accruals, deposits in transit, working capital). Forecast months apply the scenario to the trailing three-month run rate. Every figure opens how it is worked out.</Footnote></td></tr></tfoot>
    </EdgeTable>
  );
}

function Accuracy({ last, fcLast, explain }) {
  const { m } = useDash();
  const cw = useDashCols('forecast-accuracy');
  const rows = CASH_CATS.map((c) => { const f = fcLast[c.id] ?? 0; const a = last.v[c.id]; return { ...c, f, a, v: a - f }; }).sort((x, y) => Math.abs(y.v) - Math.abs(x.v));
  const sumV = rows.reduce((t, r) => t + r.v, 0);
  const sumA = rows.reduce((t, r) => t + r.a, 0);
  return (
    <div>
      <div className="req-table-wrapper">
        <EdgeTable edges="cash-tab-2" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><RTh cols={cw} id="category" label="Category" /><RTh cols={cw} id="forecast" label="Forecast" style={num} /><RTh cols={cw} id="actual" label="Actual" style={num} /><RTh cols={cw} id="variance" label="Variance" style={num} /></tr></thead>
          <tbody>
            {rows.map((r) => <tr key={r.id}><td>{r.label}</td>
              <td style={{ ...num, color: 'var(--text-muted)' }}><ExplainFigure label={`${r.label}, forecast`} onOpen={() => explain((c) => accuracyForecastExplain(c, r.id))}>{m(r.f, { compact: true, paren: true })}</ExplainFigure></td>
              <td style={num}><ExplainFigure label={`${r.label}, actual`} onOpen={() => explain((c) => categoryExplain(c, last.k, r.id))}>{m(r.a, { compact: true, paren: true })}</ExplainFigure></td>
              <td style={{ ...num, fontWeight: 600, color: toneColor(r.v >= 0) }}><ExplainFigure label={`${r.label}, variance`} onOpen={() => explain((c) => accuracyVarianceExplain(c, r.id))}>{m(r.v, { compact: true, paren: true })}</ExplainFigure></td></tr>)}
            <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border-color)' }}><td>Net</td>
              <td style={num}><ExplainFigure label="Net forecast" onOpen={() => explain((c) => accuracyNetExplain(c, 'forecast'))}>{m(rows.reduce((t, r) => t + r.f, 0), { compact: true, paren: true })}</ExplainFigure></td>
              <td style={num}><ExplainFigure label="Net actual" onOpen={() => explain((c) => accuracyNetExplain(c, 'actual'))}>{m(sumA, { compact: true, paren: true })}</ExplainFigure></td>
              <td style={{ ...num, color: toneColor(sumV >= 0) }}><ExplainFigure label="Net variance" onOpen={() => explain((c) => accuracyNetExplain(c, 'variance'))}>{m(sumV, { compact: true, paren: true })}</ExplainFigure></td></tr>
          </tbody>
        </EdgeTable>
      </div>
      <Footnote>Forecast is what the plan showed for this month one month earlier. Accuracy {pctTxt(1 - Math.abs(sumV) / (Math.abs(sumA) || 1), 0)}.</Footnote>
    </div>
  );
}
