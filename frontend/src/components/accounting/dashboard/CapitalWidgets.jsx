import { covenantState, MATURITY_SOON_MONTHS, maturingSoon, maturitySummary } from '../../../accounting/dashboard/model/capital';
import { fmtLong, MONTH_SHORT } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { WarnMark } from '../warnMark';
import { BAD, Chip, Dot, EmptyBox, Footnote, GroupRow, LoadingBox, Meter, num, Tile, toneColor, WARN } from './Bits';
import { Bars } from './Charts';
import { useDash } from './DashContext';
import { useLoanCoverage, useLoans, usePartners, useValuation } from './hooks';
import { ExplainFigure, useExplain } from './CashExplain';
import { debtExplain, debtServiceExplain } from './cashExplanations';
import {
  equityExplain, impliedValueExplain, classNoiExplain, classValueExplain, ltvExplain, maturingSoonExplain, nextQuarterlyExplain,
  partnerCapitalExplain, scheduledDistExplain, weightedRateExplain, yieldExplain,
} from './capitalExplanations';
import { EdgeTable } from '../columnEdges';

// Debt and capital widgets: loans and covenants, partner capital and
// distributions, portfolio valuation, and maturities.

const matLabel = (iso) => (iso ? `${MONTH_SHORT[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '-');
const tiles = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 };

// Why a loan with a minimum shows no coverage: on its way, not read, or nothing to work it out from.
const coverWords = (l, cover) => (cover.loading ? 'Working it out' : cover.down ? 'Could not load' : `No NOI / ${l.covenant_min.toFixed(2)}x min`);

export function DebtWidget() {
  const { m, ix, period } = useDash();
  const { loans, isLoading, failed } = useLoans();
  const cover = useLoanCoverage();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!loans.length) return <EmptyBox title="No loans for this scope" body="Record mortgages and credit lines under Financing > Loans." setUp={['loans', 'Financing > Loans']} />;
  // A loan's balance opens how it is kept (12/10/2026): its GL account's lines, or Financing > Loans.
  const openLoan = (l) => explain((c) => { const ex = debtExplain(c); const row = ex.sections[0].rows.find((r) => r.key === String(l.id)); return row?.open?.kind === 'lines' ? row.open : ex; });
  return (
    <div className="req-table-wrapper">
      <EdgeTable edges="capital-widgets-1" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <thead><tr><th>Loan</th><th style={num}>Balance</th><th style={num}>Rate</th><th>Matures</th><th>DSCR</th></tr></thead>
        <tbody>
          {loans.map((l) => {
            const cov = covenantState(l);
            return (
              <tr key={l.id} style={ix.isPartner(l.entity_code) ? { color: 'var(--text-muted)' } : undefined}>
                <td><div>{l.lender}</div><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{ix.byCode.get(l.entity_code)?.name || l.entity_code}</div></td>
                <td style={num}><ExplainFigure label={`${l.lender} balance`} onOpen={() => openLoan(l)}>{m(l.balance, { compact: true })}</ExplainFigure></td>
                <td style={num}>{l.rate_pct ? `${l.rate_pct.toFixed(2)}%` : <span style={{ color: 'var(--text-muted)' }}>Not Set</span>}</td>
                <td style={{ fontSize: 13 }}>{matLabel(l.maturity)}{maturingSoon(l, period) ? <Chip tone="wait" style={{ marginLeft: 8 }}>Within {MATURITY_SOON_MONTHS} Mo</Chip> : null}</td>
                <td>{cov === 'n/a' ? <span style={{ color: 'var(--text-muted)' }}>{l.covenant_min ? coverWords(l, cover) : '-'}</span> : <Chip tone={cov === 'Below' ? 'bad' : cov === 'Near' ? 'wait' : 'ok'}>{l.dscr?.toFixed(2)}x / {l.covenant_min?.toFixed(2)}x min</Chip>}</td>
              </tr>
            );
          })}
        </tbody>
      </EdgeTable>
      {explainPanel}
    </div>
  );
}

export function PartnersWidget() {
  const { m, ix } = useDash();
  const { summary: s, isLoading, failed } = usePartners();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!s.rows.length) return <EmptyBox title="No partner capital in this scope" body="Record investor classes and distributions under Tools > Reference Data, Partner Capital." setUp={['data', 'Tools > Reference Data']} />;
  const byEntity = [...new Set(s.rows.map((r) => r.entity_code))];
  // Every figure opens how it is worked out (Neil, 12/10/2026). Distributions are
  // SCHEDULED from the Partner Capital table, never "paid": the explanation sets
  // what posted to the distribution accounts beside them.
  const fig = (label, how, children) => <ExplainFigure label={label} onOpen={() => explain(how)}>{children}</ExplainFigure>;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={tiles}>
        <Tile label="Partner Capital" value={fig('Partner capital', (c) => partnerCapitalExplain(c, s), m(s.capital, { compact: true }))} />
        <Tile label="Scheduled Distributions YTD" value={fig('Scheduled distributions year to date', (c) => scheduledDistExplain(c, s), m(s.ytd, { compact: true }))} />
        <Tile label="Annualized Yield" value={fig('Annualized yield', (c) => yieldExplain(c, s), pctTxt(s.annualizedYield))} />
        <Tile label="Next Quarterly" value={fig('Next quarterly distribution', (c) => nextQuarterlyExplain(c, s), m(s.nextQuarterly, { compact: true }))} sub={fmtLong(s.nextQuarterDate)} />
      </div>
      <div className="req-table-wrapper">
        <EdgeTable edges="capital-widgets-2" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><th>Class</th><th style={num}>Ownership</th><th style={num}>Capital</th><th style={num}>Scheduled YTD</th><th style={num}>Yield</th></tr></thead>
          <tbody>
            {byEntity.map((code) => (
              <GroupBlock key={code} title={`${ix.byCode.get(code)?.name || code}${ix.isPartner(code) ? ' · non-controllable' : ''}`}>
                {s.rows.filter((r) => r.entity_code === code).map((r) => (
                  <tr key={r.id}>
                    <td>{r.class_name}</td>
                    <td style={num}>{pctTxt(r.ownership, 0)}</td>
                    <td style={num}>{fig(`${r.class_name} capital`, (c) => partnerCapitalExplain(c, s), m(r.capital, { report: true }))}</td>
                    <td style={num}>{fig(`${r.class_name} scheduled distributions`, (c) => scheduledDistExplain(c, s, r.id), m(r.ytd, { report: true }))}</td>
                    <td style={{ ...num, color: 'var(--text-muted)' }}>{fig(`${r.class_name} yield`, (c) => yieldExplain(c, s, r.id), pctTxt(r.yield))}</td>
                  </tr>
                ))}
              </GroupBlock>
            ))}
          </tbody>
        </EdgeTable>
      </div>
      <Footnote>Capital and distributions are kept by hand in the Partner Capital table; distributions year to date are what that table schedules, not what was paid. Investor names live in Nexus Investor Relations; this shows classes only. Partner-entity distributions are paid from non-controllable cash.</Footnote>
      {explainPanel}
    </div>
  );
}

function GroupBlock({ title, children }) {
  return (<><GroupRow title={title} cols={5} />{children}</>);
}

export function ValuationWidget() {
  const { m, noiT12Rows } = useDash();
  const { v, isLoading, failed } = useValuation();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!v.rows.length) return <EmptyBox title="No properties in this scope" body="Give each property entity an asset type, and each asset type a cap rate under Tools > Reference Data, Cap Rates." setUp={['data', 'Tools > Reference Data']} />;
  const ents = noiT12Rows || [];
  const fig = (label, how, children) => <ExplainFigure label={label} onOpen={() => explain(how)}>{children}</ExplainFigure>;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={tiles}>
        <Tile label="Implied Value" value={fig('Implied value', (c) => impliedValueExplain(c, v, ents), m(v.value, { compact: true }))} sub={`${pctTxt(v.blendedCap, 2)} blended cap`} />
        <Tile label="Debt" value={fig('Debt', (c) => debtExplain(c), m(v.debt, { compact: true }))} />
        <Tile label="Equity" value={fig('Equity', (c) => equityExplain(c, v, ents), m(v.equity, { compact: true }))} subColor={toneColor(v.equity >= 0)} />
        <Tile label="Loan to Value" value={fig('Loan to value', (c) => ltvExplain(c, v, ents), v.ltv == null ? '-' : pctTxt(v.ltv, 0))} sub={v.ltvTone ? <Chip tone={v.ltvTone === 'High' ? 'bad' : v.ltvTone === 'Moderate' ? 'wait' : 'ok'}>{v.ltvTone}</Chip> : 'no implied value'} />
      </div>
      {v.ltv == null ? null : <Meter segments={[{ share: v.ltv, color: v.ltv > 0.7 ? BAD : v.ltv > 0.6 ? WARN : 'var(--wk-brand-ink, #2b45e1)' }]} />}
      <div className="req-table-wrapper">
        <EdgeTable edges="capital-widgets-3" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><th>Asset Class</th><th style={num}>T12 NOI</th><th style={num}>Cap Rate</th><th style={num}>Value</th></tr></thead>
          <tbody>{v.rows.map((r) => (
            <tr key={r.assetType}>
              <td>{r.assetType}</td>
              <td style={num}>{fig(`${r.assetType} T12 NOI`, (c) => classNoiExplain(c, r.assetType, ents), m(r.noi, { report: true }))}</td>
              <td style={num}>{r.capRate != null ? pctTxt(r.capRate, 2) : <span style={{ color: 'var(--text-muted)' }}>not set</span>}</td>
              <td style={num}>{r.value ? fig(`${r.assetType} value`, (c) => classValueExplain(c, r, ents), m(r.value, { compact: true })) : '-'}</td>
            </tr>
          ))}</tbody>
        </EdgeTable>
      </div>
      <Footnote>Cap rates are placeholder market assumptions by asset class; replace with broker opinions of value or appraisals.</Footnote>
      {explainPanel}
    </div>
  );
}

export function MaturityWidget() {
  const { m, period } = useDash();
  const { loans, isLoading, failed } = useLoans();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!loans.length) return <EmptyBox title="No loans for this scope" setUp={['loans', 'Financing > Loans']} />;
  const s = maturitySummary(loans, period);
  // A loan with no rate is "not set", not 0% (11/12/2026: $3.40M of debt read 0.00%).
  const rated = loans.filter((l) => l.rate_pct > 0);
  const ratedBal = rated.reduce((t, l) => t + l.balance, 0);
  const rate = ratedBal ? rated.reduce((t, l) => t + l.balance * l.rate_pct, 0) / ratedBal : null;
  const unrated = loans.length - rated.length;
  // One horizon everywhere: the model's MATURITY_SOON_MONTHS (18).
  const soon = loans.filter((l) => maturingSoon(l, period)).reduce((t, l) => t + l.balance, 0);
  const compact = (v) => m(v, { compact: true });
  // Only years with debt still owed (11/12/2026: prod's one dated loan was paid
  // down to $0, so the chart drew a single empty 2050 bar), and say how many
  // loans have no maturity date rather than leaving them out silently.
  const years = s.byYear.filter((y) => Math.abs(y.balance) >= 0.005);
  const undated = loans.filter((l) => !l.maturity && Math.abs(l.balance) >= 0.005).length;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={tiles}>
        <Tile label="Total Debt" value={<ExplainFigure label="Total debt" onOpen={() => explain((c) => debtExplain(c))}>{compact(s.total)}</ExplainFigure>} />
        <Tile label="Weighted Rate" value={rate == null ? '-' : <ExplainFigure label="Weighted rate" onOpen={() => explain((c) => weightedRateExplain(c))}>{`${rate.toFixed(2)}%`}</ExplainFigure>} sub={unrated ? `Rate not set on ${unrated} loan${unrated === 1 ? '' : 's'}` : undefined} />
        <Tile label="Annual Debt Service" value={<ExplainFigure label="Annual debt service" onOpen={() => explain((c) => debtServiceExplain(c, { months: 12, every: true, title: 'Annual Debt Service', lead: 'Twelve months of the principal and interest payment kept on each loan under Financing > Loans.' }))}>{compact(s.annualService)}</ExplainFigure>} />
        <Tile label={`Maturing within ${MATURITY_SOON_MONTHS} mo`} value={<ExplainFigure label={`Maturing within ${MATURITY_SOON_MONTHS} months`} onOpen={() => explain((c) => maturingSoonExplain(c, MATURITY_SOON_MONTHS))}>{compact(soon)}</ExplainFigure>} />
      </div>
      {undated ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Maturity date not set on {undated} of {loans.length} loan{loans.length === 1 ? '' : 's'}{years.length ? ' - they are not in the chart.' : ', so there is nothing to chart yet.'} Set it under Financing &gt; Loans.</div> : null}
      {years.length ? <Bars fmt={m} stacked height={150} data={years.map((y) => ({ label: String(y.year), soon: y.soonBalance, later: y.balance - y.soonBalance }))} series={[{ key: 'soon', label: `Maturing within ${MATURITY_SOON_MONTHS} months`, color: WARN }, { key: 'later', label: 'Later maturities', color: '#0998c3' }]} /> : null}
      <div style={{ display: 'flex', gap: 16, fontSize: 11, color: 'var(--text-muted)' }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: WARN }}><WarnMark size={11} />Maturing within {MATURITY_SOON_MONTHS} months</span><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color="#0998c3" />Later maturities</span></div>
      <Footnote>Refinance conversations typically start 12 to 18 months before maturity.</Footnote>
      {explainPanel}
    </div>
  );
}
