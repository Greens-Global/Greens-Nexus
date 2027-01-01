import { fmtMDY, monthLabel, mShort } from '../../../accounting/dashboard/model/months';
import { holdingClass } from '../../../accounting/dashboard/model/capital';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { BAD, Chip, Delta, Dot, EmptyBox, Eyebrow, Footnote, LoadingBox, Meter, mono, num, seriesColor, toneColor } from './Bits';
import { AreaTrend, Lines } from './Charts';
import { FORECAST_MONTHS, useDash } from './DashContext';
import { useFeed, useForecastMonthly, useHoldings, useTrend } from './hooks';
import { ExplainFigure, useExplain } from './CashExplain';
import { budgetCellExplain, budgetSpanExplain, cashOnHandExplain, investmentsExplain, liquidExplain, minCashExplain, unrealizedExplain } from './cashExplanations';
import { trendMonthExplain } from './capitalExplanations';
import { EdgeTable } from '../columnEdges';

// Cash and banking widgets: investment portfolio, cash trend, cash by
// entity, bank lines to code, and the monthly cash forecast.

export function InvestWidget() {
  const { m, cashSplit, cashLoading, cashDown } = useDash();
  const { holdings, mv, cost, prior, isLoading, failed } = useHoldings();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!holdings.length) return <EmptyBox title="No investment accounts in this scope" body="Add brokerage and money-market holdings under Financing > Investments." setUp={['investments', 'Financing > Investments']} />;
  const groups = ['Stocks', 'Bonds'].map((g, i) => {
    const hs = holdings.filter((h) => holdingClass(h.asset_class) === g);
    const gmv = hs.reduce((t, h) => t + h.market_value, 0);
    return { g, color: seriesColor(i), mv: gmv, cost: hs.reduce((t, h) => t + h.cost, 0), prior: hs.reduce((t, h) => t + h.prior_value, 0), share: mv ? gmv / mv : 0 };
  }).filter((x) => x.mv > 0);
  const stat = (label, value, color) => (<div><Eyebrow>{label}</Eyebrow><div style={{ marginTop: 4, fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color }}>{value}</div></div>);
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12 }}>
        {stat('Total Market Value', <ExplainFigure label="Total market value" onOpen={() => explain((c) => investmentsExplain(c))}>{m(mv)}</ExplainFigure>)}
        {stat('Month', <Delta v={prior ? (mv - prior) / prior : null} style={{ fontSize: 15 }} />)}
        {stat('Unrealized Gain', <ExplainFigure label="Unrealized gain" onOpen={() => explain((c) => unrealizedExplain(c))}>{m(mv - cost, { paren: true })}</ExplainFigure>, toneColor(mv - cost >= 0))}
        {stat(cashSplit.ncOnly ? 'Non-controllable cash + investments' : 'Controllable cash + investments', cashLoading ? (cashDown ? 'Could not load' : '...') : <ExplainFigure label="Cash and investments" onOpen={() => explain((c) => liquidExplain(c))}>{m(cashSplit.onHand + mv, { compact: true })}</ExplainFigure>)}
      </div>
      <Meter segments={groups.map((g) => ({ share: g.share, color: g.color, title: `${g.g}: ${m(g.mv)}` }))} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        {groups.map((g) => (
          <div key={g.g} style={{ border: '1px solid var(--border-color)', borderRadius: 10, padding: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 600 }}><Dot color={g.color} />{g.g}</span><span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{pctTxt(g.share, 0)} of total</span></div>
            <div style={{ marginTop: 4, fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}><ExplainFigure label={`${g.g} market value`} onOpen={() => explain((c) => investmentsExplain(c, g.g))}>{m(g.mv)}</ExplainFigure></div>
            <div style={{ marginTop: 4, display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-muted)' }}>
              <span>Unrealized <span style={{ color: toneColor(g.mv - g.cost >= 0) }}><ExplainFigure label={`${g.g} unrealized gain`} onOpen={() => explain((c) => unrealizedExplain(c, g.g))}>{m(g.mv - g.cost, { paren: true })}</ExplainFigure></span></span>
              <Delta v={g.prior ? (g.mv - g.prior) / g.prior : null} />
            </div>
          </div>
        ))}
      </div>
      <Footnote>Bonds include Treasury funds and money market funds. Market values come from the brokerage; the ledger carries book value until the month-end adjustment.</Footnote>
      {explainPanel}
    </div>
  );
}

export function CashTrendWidget() {
  const { loading, scope, ledgerNc, entities, m, ncPending, ncDown } = useDash();
  const trend = useTrend();
  const [explain, explainPanel] = useExplain();
  if (loading || ncPending) return <LoadingBox failed={ncDown} />;
  const last12 = trend.slice(-12);
  if (last12.length < 2) return <EmptyBox title="Not enough history for this period." />;
  const hasNc = last12.some((t) => t.ncCash > 0);
  const hasCtl = last12.some((t) => t.ctlCash > 0);
  const data = last12.map((t) => ({ label: monthLabel(t.month), ctl: Math.round(t.ctlCash), total: Math.round(t.cash), nc: Math.round(t.ncCash) }));
  const series = hasCtl
    ? [{ key: 'ctl', label: 'Controllable', color: 'var(--wk-brand-ink, #2b45e1)' }, ...(hasNc && scope === 'ALL' ? [{ key: 'total', label: 'Total incl. non-controllable (FYI)', color: '#8a9a9f', dashed: true }] : [])]
    : [{ key: 'nc', label: 'Non-controllable only (FYI)', color: '#8a9a9f' }];
  // A month on the chart opens how the line's figure is worked out (Neil,
  // 12/10/2026): the series the chart leads with - controllable cash is every
  // entity's cash less the partner entities' (their own ledger read, useTrend).
  const ncCodes = (entities || []).filter((e) => e.is_partner).map((e) => e.code);
  const pick = (i) => explain((c) => trendMonthExplain(c, last12[i].month, { series: hasCtl ? 'ctl' : 'nc', Lnc: ledgerNc, ncCodes }));
  return (
    <div>
      <AreaTrend fmt={m} data={data} series={series} height={170} onPick={pick} />
      <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 11, color: 'var(--text-muted)' }}>
        {series.map((s) => <span key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Dot color={s.color} />{s.label}</span>)}
        <span>Pick a month to see how it is worked out.</span>
      </div>
      {explainPanel}
    </div>
  );
}

export function EntityCashWidget() {
  const { cashSplit, m, loading, cashLoading, cashDown, ix } = useDash();
  const [explain, explainPanel] = useExplain();
  if (loading || cashLoading) return <LoadingBox failed={cashDown} />;
  const { ctl, nc, ctlEntities, ncEntities } = cashSplit;
  if (!ctlEntities.length && !ncEntities.length) return <EmptyBox title="No cash accounts in this scope" />;
  const row = (e, i, base, muted) => (
    <div key={e.code} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '6px 0', fontSize: 13, color: muted ? 'var(--text-muted)' : 'inherit', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
      <span style={{ display: 'flex', minWidth: 0, alignItems: 'center', gap: 8 }}>
        {!muted ? <Dot color={seriesColor(i)} /> : <span style={{ width: 10, height: 10, borderRadius: 3, border: '1px dashed var(--text-muted)' }} />}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.name || ix.byCode.get(e.code)?.name || e.code || 'No entity'}</span>
        {e.partners ? <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>· {e.partners}</span> : null}
      </span>
      <span style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 12, fontVariantNumeric: 'tabular-nums' }}>
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{base ? pctTxt(e.balance / base, 0) : '-'}</span>
        <span style={{ fontWeight: 600 }}><ExplainFigure label={`${e.name || e.code} cash`} onOpen={() => explain((c) => cashOnHandExplain(c, e.code))}>{m(e.balance, { compact: true })}</ExplainFigure></span>
      </span>
    </div>
  );
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {ctlEntities.length ? (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><Eyebrow>Controllable</Eyebrow><span style={{ fontSize: 15, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}><ExplainFigure label="Controllable cash" onOpen={() => explain((c) => cashOnHandExplain(c, null, 'ctl'))}>{m(ctl)}</ExplainFigure></span></div>
          <Meter style={{ margin: '8px 0' }} segments={ctlEntities.map((e, i) => ({ share: ctl ? e.balance / ctl : 0, color: seriesColor(i), title: `${e.name || e.code}: ${m(e.balance)}` }))} />
          <div>{ctlEntities.map((e, i) => row(e, i, ctl))}</div>
        </div>
      ) : null}
      {ncEntities.length ? (
        <div style={{ borderTop: ctlEntities.length ? '1px dashed var(--border-color)' : 'none', paddingTop: ctlEntities.length ? 12 : 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Eyebrow>Non-Controllable</Eyebrow><Chip tone="fyi">FYI</Chip></span><span style={{ fontSize: 15, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--text-muted)' }}><ExplainFigure label="Non-controllable cash" onOpen={() => explain((c) => cashOnHandExplain(c, null, 'nc'))}>{m(nc)}</ExplainFigure></span></div>
          <div>{ncEntities.map((e, i) => row(e, i, nc, true))}</div>
        </div>
      ) : null}
      {ctlEntities.length && ncEntities.length ? <Footnote>Non-controllable cash sits in entities with outside investors or partners and is not available for general use.</Footnote> : null}
      {explainPanel}
    </div>
  );
}

export function UncatWidget({ onOpenBanks }) {
  const { m } = useDash();
  const { feed, isLoading, failed } = useFeed();
  if (isLoading) return <LoadingBox failed={failed} />;
  // No feed is "not known", never "all coded" (11/12/2026).
  if (!feed) return <EmptyBox title="Bank lines to code are not available" body="The accounting app did not send the bank feed. Refresh to try again." />;
  if (!feed.lines?.length) return <EmptyBox title="Every imported bank line has a GL account" body="New feed lines that need coding show up here with the matcher's suggestion." />;
  return (
    <div>
      <div className="req-table-wrapper">
        <EdgeTable edges="cash-widgets-1" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead><tr><th>Date</th><th>Description</th><th style={num}>Amount</th><th>Suggested Account</th></tr></thead>
          <tbody>
            {feed.lines.map((l) => (
              <tr key={l.id}>
                <td style={{ color: 'var(--text-muted)', fontSize: 13 }}>{fmtMDY(l.txn_date)}</td>
                <td style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={l.description}>{l.description}</td>
                {/* Not posted yet: the line has no GL account, so there is nothing in the ledger to open. */}
                <td style={{ ...num, color: l.amount > 0 ? toneColor(true) : undefined }} title="Not posted yet - code it in Bank Activity">{m(l.amount, { report: true })}</td>
                <td>{l.suggested ? <Chip><span style={{ fontFamily: 'monospace' }}>{l.suggested.gl_code}</span>&nbsp;{l.suggested.account_name}</Chip> : <Chip tone="bad">Needs review</Chip>}</td>
              </tr>
            ))}
          </tbody>
        </EdgeTable>
      </div>
      <div style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-muted)' }}>
        {onOpenBanks ? (
          <button type="button" onClick={onOpenBanks} title="Open Bank Activity" style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit' }}>{feed.total} line{feed.total === 1 ? '' : 's'} waiting, not posted yet</button>
        ) : <span>{feed.total} line{feed.total === 1 ? '' : 's'} waiting, not posted yet</span>}
        {onOpenBanks ? <button type="button" onClick={onOpenBanks} style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>Open Bank Activity →</button> : null}
      </div>
    </div>
  );
}

// Monthly, from the posted budget (Charmi, Sep 23: "should do it monthly";
// Neil: the numbers come from budgets - until a budget is uploaded there is
// nothing to show). A month without budget lines is marked; with no budget at
// all the panel says so instead of inventing numbers.
export function CashForecastWidget() {
  const { m, cashSplit, loading, cashLoading, cashDown, tablesLoading, tablesDown, budgetAheadDown } = useDash();
  const f = useForecastMonthly();
  const [explain, explainPanel] = useExplain();
  // The budget, the loans' payments and the distributions all go into it: short of one, it is not the forecast.
  const gone = cashDown || tablesDown || budgetAheadDown;
  if (loading || cashLoading || tablesLoading || !f || gone) return <LoadingBox failed={gone} />;
  if (!cashSplit.onHandEntities.length) return <EmptyBox title="No cash accounts in this scope" body="Choose All Entities, Controllable Entities Only, or one of your companies." />;
  if (!f.hasBudget) {
    return <EmptyBox title={`No budget for the next ${FORECAST_MONTHS} months`} body={`The forecast takes each month's receipts and costs from the budget, debt service from the loan schedule and distributions from partner capital. Enter a budget for ${mShort(f.months[0])} onward and it fills in.`} setUp={['budget', 'Trackers > Budgets']} />;
  }
  const last = f.months.length - 1;
  const low = Math.min(...f.end);
  const lowIdx = f.end.indexOf(low);
  // Every figure opens how it is worked out (Neil, 12/10/2026): `how` builds its explanation.
  const stat = (label, value, color, sub, how) => (<div><Eyebrow>{label}</Eyebrow><div style={{ marginTop: 4, fontSize: 15, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color }}>{how ? <ExplainFigure label={label} onOpen={() => explain(how)}>{value}</ExplainFigure> : value}</div>{sub ? <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{sub}</div> : null}</div>);
  const data = f.months.map((k, i) => ({ label: mShort(k), end: Math.round(f.end[i]) }));
  const rowsDef = [
    ['Rent and operating receipts', f.rent, 'in', 'rent'], ['Construction billings', f.con, 'in', 'con'],
    ['Payroll', f.pay, 'out', 'pay'], ['Vendors and operating', f.vend, 'out', 'vend'], ['Debt service', f.debt, 'out', 'debt'], ['Taxes and insurance', f.tax, 'out', 'tax'], ['Owner distributions', f.dist, 'out', 'dist'],
    ['Net cash flow', f.receipts.map((r, i) => r + f.disbursements[i]), 'net', 'net'], ['Ending cash', f.end, 'end', 'end'],
  ];
  const missing = f.months.filter((_k, i) => !f.budgeted[i]);
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12 }}>
        {stat('Opening Cash', m(f.opening, { compact: true }), undefined, `${cashSplit.ncOnly ? 'non-controllable' : 'controllable'}, at the month end`, (c) => cashOnHandExplain(c))}
        {stat(`${mShort(f.months[last])} ending`, m(f.end[last], { compact: true }), undefined, undefined, (c) => budgetCellExplain(c, f, last, 'end'))}
        {stat('Low Point', m(low, { compact: true }), low < f.minCash ? BAD : undefined, mShort(f.months[lowIdx]), (c) => budgetCellExplain(c, f, lowIdx, 'end'))}
        {stat('Minimum Cash Target', m(f.minCash, { compact: true }), undefined, 'one month of payroll and debt', (c) => minCashExplain(c, f))}
        {stat(`${FORECAST_MONTHS}-month net`, m(f.end[last] - f.opening, { compact: true, paren: true }), toneColor(f.end[last] - f.opening >= 0), undefined, (c) => budgetSpanExplain(c, f))}
      </div>
      <Lines fmt={m} data={data} series={[{ key: 'end', label: 'Ending cash', color: 'var(--wk-brand-ink, #2b45e1)' }]} height={150} hline={{ v: f.minCash, label: 'minimum' }} />
      <div className="req-table-wrapper" style={{ overflowX: 'auto' }}>
        <EdgeTable edges="cash-widgets-2" className="req-table" style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12 }}>
          <thead><tr><th style={{ position: 'sticky', left: 0, background: 'var(--bg-card)' }}>Month</th>{f.months.map((k, i) => <th key={k} style={num}>{mShort(k)}{f.budgeted[i] ? '' : ' *'}</th>)}</tr></thead>
          <tbody>
            {rowsDef.map(([label, vals, kind, id]) => (
              <tr key={label} style={kind === 'net' || kind === 'end' ? { fontWeight: 700, borderTop: '1px solid var(--border-color)' } : undefined}>
                <td style={{ position: 'sticky', left: 0, background: 'var(--bg-card)', paddingLeft: kind === 'in' || kind === 'out' ? 18 : undefined, color: kind === 'in' || kind === 'out' ? 'var(--text-secondary)' : undefined }}>{label}</td>
                {vals.map((v, i) => <td key={i} style={{ ...num, color: kind === 'net' ? toneColor(v >= 0) : kind === 'end' && v < f.minCash ? BAD : undefined }}><ExplainFigure label={`${label}, ${mShort(f.months[i])}`} onOpen={() => explain((c) => budgetCellExplain(c, f, i, id))}>{v ? m(v, { compact: true, paren: true }) : '-'}</ExplainFigure></td>)}
              </tr>
            ))}
          </tbody>
        </EdgeTable>
      </div>
      <Footnote>
        Receipts and costs come from the posted budget for each month; debt service from the loan schedule; distributions from partner capital. {cashSplit.ncOnly ? 'Opening cash is the partner entities\' own (non-controllable) cash.' : 'Non-controllable cash in partner entities is excluded.'}
        {missing.length ? ` * ${missing.map(mShort).join(', ')}: no budget lines posted, only debt service and distributions counted.` : ''}
      </Footnote>
      {explainPanel}
    </div>
  );
}

export { mono };
