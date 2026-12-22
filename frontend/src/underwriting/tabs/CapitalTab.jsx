// Capital: the loans, the sale, and how the equity and its profit are split.
import { useMemo } from 'react';
import { ArrowLeftRight, Landmark, Plus } from 'lucide-react';
import { LOAN_FUNDINGS, LOAN_SIZINGS, loan, uid } from '../engine/defaults';
import { DataTable, EditTable, Field, Fields, Lines, MenuButton, Num, Pick, Section } from '../ui';
import { H3, HINT, TONE, money, monthWords, mult, pct } from '../lib';
import LibraryMenu from '../LibraryMenu';
import { Figure, FigureRow } from '../charts';
import { capitalStackSpec, coverageSpec, usesSpec } from '../viz/specs';
import { StrategyMenu } from './BuildTab';
import { useMarketRates, spreadWords } from '../../lib/marketRates';

const fundingOf = (key) => LOAN_FUNDINGS.find((f) => f.key === key) || LOAN_FUNDINGS[0];

// The typed rate against today's market (12/21/2026): words only, nothing moves.
const rateHint = (pct, r) => [spreadWords(pct, r?.t10, '10-Year'), r?.sofr && `SOFR ${r.sofr.pct.toFixed(2)}%`].filter(Boolean).join(' · ');

function Loan({ l, i, n, model, result, update, rates }) {
  const out = result.loans.find((x) => x.id === l.id);
  const set = (fn) => update((m) => { fn(m.loans[i]); });
  const f = (key) => (v) => set((x) => { x[key] = v; });
  const z = (key) => (v) => set((x) => { x.sizing[key] = v; });
  const draws = l.funding === 'draws'; const refi = l.funding === 'refi';
  const sizings = LOAN_SIZINGS.filter((s) => (draws ? s.key !== 'ltv' : refi ? s.key !== 'ltc' : true))
    .map((s) => (s.key === 'ltv' ? { ...s, label: refi ? '% of Value Then' : '% of the Purchase Price' } : s.key === 'ltc' ? { ...s, label: draws ? '% of the Construction Budget' : '% of Total Cost at Closing' } : s));
  const setFunding = (v) => set((x) => {
    x.funding = v;
    if (v === 'draws' && x.sizing.type === 'ltv') x.sizing.type = 'ltc';
    if (v === 'refi' && x.sizing.type === 'ltc') x.sizing.type = 'ltv';
    if (v === 'refi' && !x.startMonth) x.startMonth = 36;
  });
  const togglePhase = (id) => set((x) => { x.phaseIds = x.phaseIds.includes(id) ? x.phaseIds.filter((p) => p !== id) : [...x.phaseIds, id]; });
  const words = !out ? '' : out.firstMonth === null ? 'This loan never funds during the hold.'
    : `${money(out.amount + out.capInt)} ${draws ? 'drawn' : 'funded'} ${out.firstMonth === 0 ? 'at closing' : `starting ${monthWords(model, out.firstMonth)}`}`
      + `${out.value ? `, against a value of ${money(out.value)}` : ''}`
      + `${out.payoffMonth !== null && out.payoffMonth < result.H ? `, paid off ${monthWords(model, out.payoffMonth)}` : ', paid off at the sale'}.`
      + ` Interest paid: ${money(out.interestPaid)}.`;
  return (
    <div style={{ borderTop: i ? '1px solid var(--line)' : 'none', paddingTop: i ? 6 : 0, marginTop: i ? 22 : 0 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
        <input className="form-input" value={l.name} aria-label="Loan name" onChange={(e) => f('name')(e.target.value)} style={{ ...H3, margin: 0, flex: '1 1 220px', maxWidth: 360 }} />
        <Pick field value={l.funding} options={LOAN_FUNDINGS} ariaLabel="How it funds" onChange={setFunding} style={{ width: 210 }} />
        <span style={{ flex: 1 }} />
        <MenuButton iconOnly ariaLabel={`Actions for ${l.name}`} items={[
          { key: 'dup', label: 'Duplicate', onPick: () => update((m) => { m.loans.splice(i + 1, 0, loan({ ...l, id: '', name: `${l.name} (Copy)` })); }) },
          i > 0 && { key: 'up', label: 'Move Up', onPick: () => update((m) => { const [x] = m.loans.splice(i, 1); m.loans.splice(i - 1, 0, x); }) },
          i < n - 1 && { key: 'down', label: 'Move Down', onPick: () => update((m) => { const [x] = m.loans.splice(i, 1); m.loans.splice(i + 1, 0, x); }) },
          { key: 'rm', label: 'Remove', sep: true, onPick: () => update((m) => { m.loans.splice(i, 1); }) },
        ]} />
      </div>
      <div style={{ ...HINT, margin: '4px 0 2px', color: out && out.firstMonth === null ? TONE.bad : undefined }}>{fundingOf(l.funding).hint}. {words}</div>

      <Fields>
        <Field label="Sized As">{(id) => <Pick id={id} field value={l.sizing.type} options={sizings} onChange={z('type')} />}</Field>
        {l.sizing.type === 'fixed'
          ? <Field label="Loan Amount">{(id) => <Num id={id} kind="money" value={l.sizing.amount} onChange={z('amount')} />}</Field>
          : <Field label={l.sizing.type === 'ltv' ? 'Loan to Value' : 'Loan to Cost'}>{(id) => <Num id={id} kind="pct" value={l.sizing.pct} min={0} max={100} onChange={z('pct')} />}</Field>}
        {refi && <Field label="Funds in Month" hint={monthWords(model, l.startMonth)}>{(id) => <Num id={id} kind="int" value={l.startMonth} min={1} onChange={(v) => f('startMonth')(Math.max(1, Math.round(v)))} />}</Field>}
        {refi && <Field label="Valued at a Cap Rate Of" hint="Blank uses the exit cap rate.">{(id) => <Num id={id} kind="pct" allowNull value={l.capRatePct} onChange={f('capRatePct')} />}</Field>}
        <Field label="Interest Rate" hint={rateHint(l.ratePct, rates)}>{(id) => <Num id={id} kind="pct" value={l.ratePct} min={0} onChange={f('ratePct')} />}</Field>
        <Field label="Interest Only For" hint={draws ? 'After the build is finished.' : 'From funding.'}>{(id) => <Num id={id} kind="months" value={l.ioMonths} min={0} onChange={(v) => f('ioMonths')(Math.max(0, Math.round(v)))} />}</Field>
        <Field label="Amortization" hint="0 = interest only for the whole term.">{(id) => <Num id={id} kind="years" value={l.amortYears} min={0} onChange={f('amortYears')} />}</Field>
        <Field label="Term" hint="Due then unless refinanced or sold first.">{(id) => <Num id={id} kind="months" value={l.termMonths} min={0} onChange={(v) => f('termMonths')(Math.max(0, Math.round(v)))} />}</Field>
        <Field label="Lender Fee" hint="Of the loan, when it funds.">{(id) => <Num id={id} kind="pct" value={l.feePct} onChange={f('feePct')} />}</Field>
        <Field label="Prepayment Charge" hint="Of the balance, if paid off early.">{(id) => <Num id={id} kind="pct" value={l.prepayPct} onChange={f('prepayPct')} />}</Field>
        {!draws && <Field label="Lowest DSCR Allowed" hint="Blank = no test. The loan shrinks to pass it.">{(id) => <Num id={id} kind="x" allowNull value={l.sizing.dscrMin} onChange={z('dscrMin')} />}</Field>}
        {!draws && <Field label="Lowest Debt Yield Allowed" hint="Blank = no test.">{(id) => <Num id={id} kind="pct" allowNull value={l.sizing.debtYieldMinPct} onChange={z('debtYieldMinPct')} />}</Field>}
      </Fields>

      {draws && (
        <div style={{ marginTop: 8 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 'var(--fs-body)' }}>
            <input type="checkbox" checked={l.interestReserve} onChange={(e) => f('interestReserve')(e.target.checked)} />
            Interest during the build is added to the loan (an interest reserve), not paid in cash
          </label>
          {model.phases.length > 1 && (
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
              <span style={{ ...HINT, color: 'var(--ink)', fontWeight: 600 }}>Pays For</span>
              {model.phases.map((p) => (
                <label key={p.id} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 'var(--fs-body)' }}>
                  <input type="checkbox" checked={l.phaseIds.length === 0 || l.phaseIds.includes(p.id)}
                    onChange={() => (l.phaseIds.length === 0 ? set((x) => { x.phaseIds = model.phases.filter((q) => q.id !== p.id).map((q) => q.id); }) : togglePhase(p.id))} />
                  {p.name}
                </label>
              ))}
            </div>
          )}
          <div style={{ ...HINT, marginTop: 6 }}>Our share of the budget goes in first; the loan pays the rest as it is spent.</div>
        </div>
      )}
    </div>
  );
}

export default function CapitalTab({ deal, model, result, update, replace, canEdit, addScenario, toastOk, toastErr }) {
  const E = model.equity; const X = model.exit; const k = result.metrics; const wf = result.waterfall;
  const rates = useMarketRates();
  const add = (funding) => update((m) => {
    const name = funding === 'draws' ? 'Construction Loan' : funding === 'refi' ? 'Refinance' : 'Acquisition Loan';
    m.loans.push(loan({ id: uid('n'), name, funding, sizing: { type: funding === 'draws' ? 'ltc' : 'ltv', pct: funding === 'draws' ? 60 : 65 }, startMonth: funding === 'refi' ? 36 : 0, amortYears: funding === 'draws' ? 0 : 25, termMonths: funding === 'draws' ? 36 : 120 }));
  });
  const su = result.su;
  const n = Math.max(su.sources.length, su.uses.length);
  const sum = (rows) => rows.reduce((s, r) => s + r.amount, 0);
  const stack = useMemo(() => capitalStackSpec(result), [result]);
  const uses = useMemo(() => usesSpec(result), [result]);
  const coverage = useMemo(() => (model.loans.length ? coverageSpec(result, model) : null), [result, model]);
  const sorted = [...E.tiers].sort((a, b) => (a.hurdlePct === null ? 1 : b.hurdlePct === null ? -1 : a.hurdlePct - b.hurdlePct));
  const tierWords = (t, idx) => {
    const prev = idx > 0 ? sorted[idx - 1].hurdlePct : null;
    if (t.hurdlePct === null) return prev === null ? 'Everything' : `Above ${prev}%`;
    return prev === null ? `Until investors earn ${t.hurdlePct}%` : `From ${prev}% to ${t.hurdlePct}%`;
  };

  return (
    <div>
      <Section first icon={Landmark} title="Loans"
        hint="An acquisition loan at closing, construction draws for a build, a refinance later - as many as the deal needs. No loans means all equity."
        actions={<>
          <StrategyMenu model={model} canEdit={canEdit} addScenario={addScenario} replace={replace} toastOk={toastOk} toastErr={toastErr} groups={['capital']} label="Try It Another Way" />
          <LibraryMenu kind="capital" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} />
          <MenuButton label="Add a Loan" Icon={Plus} items={LOAN_FUNDINGS.map((f) => ({ key: f.key, label: f.label, hint: f.hint, onPick: () => add(f.key) }))} />
        </>}>
        {model.loans.length === 0 && <div style={{ ...HINT, padding: '12px 0' }}>No debt: the whole deal is paid for with equity.</div>}
        {model.loans.map((l, i) => <Loan key={l.id} l={l} i={i} n={model.loans.length} model={model} result={result} update={update} rates={rates} />)}
        {model.loans.length > 0 && (
          <Lines style={{ marginTop: 14 }} rows={[
            ['Most Debt at One Time', money(k.debt)],
            ['Loan to Cost', pct(k.ltc)],
            ['Lowest DSCR', mult(k.dscr_min), k.dscr_min !== null && k.dscr_min < 1.2 ? TONE.bad : undefined, 'Net operating income over debt service, in the weakest year after stabilizing.'],
            ['Stabilized DSCR', mult(k.dscr_stab)],
            ['Stabilized Debt Yield', pct(k.debt_yield)],
            ['Breakeven Occupancy', pct(k.breakeven_occ), k.breakeven_occ !== null && k.breakeven_occ > 0.85 ? TONE.bad : undefined, 'The share of potential income needed to cover expenses and debt service.'],
          ]} />
        )}
        <Figure title="Debt Coverage by Year" spec={coverage} maxWidth={820} style={{ marginTop: 26 }}
          note="Net operating income over that year's debt service. Under 1.00x the property does not cover its loan." />
      </Section>

      <Section icon={ArrowLeftRight} title="Sources and Uses" hint="Everything the deal costs, and who pays for it.">
        <FigureRow min={380}>
          <Figure spec={stack} />
          <Figure title="Where the Money Goes" spec={uses} />
        </FigureRow>
        <div style={{ height: 14 }} />
        <DataTable head={['Sources', '', 'Uses', '']} align={['left', 'right', 'left', 'right']} rows={[
          ...Array.from({ length: n }, (_, i) => [su.sources[i]?.label || '', su.sources[i] ? money(su.sources[i].amount) : '', su.uses[i]?.label || '', su.uses[i] ? money(su.uses[i].amount) : '']),
          { cells: ['Total', money(sum(su.sources)), 'Total', money(sum(su.uses))], total: true },
        ]} />
      </Section>

      <Section title="The Sale" hint={`At the end of year ${model.general.holdYears} (the hold is set on Summary).`}>
        <Fields>
          <Field label="Exit Cap Rate" hint={spreadWords(X.capRatePct, rates?.t10, '10-Year')}>{(id) => <Num id={id} kind="pct" value={X.capRatePct} min={0} onChange={(v) => update((m) => { m.exit.capRatePct = v; })} />}</Field>
          <Field label="Applied To">
            {(id) => <Pick id={id} field value={X.noiBasis} options={[{ key: 'forward', label: "The Buyer's Next 12 Months" }, { key: 'trailing', label: 'Our Last 12 Months' }]} onChange={(v) => update((m) => { m.exit.noiBasis = v; })} />}
          </Field>
          <Field label="Selling Costs" hint="Brokerage, legal, transfer tax.">{(id) => <Num id={id} kind="pct" value={X.sellingCostPct} onChange={(v) => update((m) => { m.exit.sellingCostPct = v; })} />}</Field>
        </Fields>
        <Lines rows={[
          ['NOI the Price Is Set On', money(result.exit.noi)],
          ['Sale Price', money(result.exit.value)],
          ['Selling Costs', money(-result.exit.sellingCosts)],
          result.exit.payoff ? ['Loans Paid Off', money(-result.exit.payoff)] : null,
          ['Cash to Equity at the Sale', money(result.exit.net)],
        ]} />
      </Section>

      <Section title="Equity and the Split" hint="Who puts the equity in, and how the profit is shared once the investors have earned each hurdle.">
        <Fields>
          <Field label="Investors Put In" hint={`The sponsor puts in the other ${(100 - E.lpPct).toFixed(0)}%.`}>{(id) => <Num id={id} kind="pct" value={E.lpPct} min={0} max={100} onChange={(v) => update((m) => { m.equity.lpPct = v; })} />}</Field>
          <Field label="Asset Management Fee" hint="Of income, paid to the sponsor before the split.">{(id) => <Num id={id} kind="pct" value={E.assetMgmtPctEgi} onChange={(v) => update((m) => { m.equity.assetMgmtPctEgi = v; })} />}</Field>
        </Fields>
        <EditTable rows={E.tiers} onChange={(rows) => update((m) => { m.equity.tiers = rows; })}
          columns={[
            { key: 'hurdlePct', label: 'Until Investors Earn (IRR)', type: 'pct', width: 210, allowNull: true, placeholder: 'Everything after', title: 'Blank = the last tier, everything left.' },
            { key: 'promotePct', label: 'Sponsor Promote', type: 'pct', width: 150, min: 0, max: 100, title: 'Taken off the top of this tier. The rest is shared by ownership.' },
            { key: 'words', label: 'Reads As', type: 'calc', align: 'left', render: (r) => { const idx = sorted.findIndex((t) => t.id === r.id); return `${tierWords(r, idx)}: ${r.promotePct}% to the sponsor, the rest by ownership`; } },
            { key: 'paid', label: 'Paid Through It', type: 'calc', width: 140, render: (r) => { const idx = sorted.findIndex((t) => t.id === r.id); return money(wf.tiers[idx]?.paid ?? 0); } },
          ]}
          makeRow={() => ({ id: uid('t'), hurdlePct: null, promotePct: 0 })} addLabel="Add a Tier" empty="No tiers: everything is shared by ownership." />
        <DataTable head={['', 'Put In', 'Gets Back', 'Multiple', 'IRR']} rows={[
          ['Investors', money(wf.lpIn), money(wf.lpOut), mult(wf.lpMultiple), pct(wf.lpIrr)],
          ['Sponsor', money(wf.gpIn), money(wf.gpOut), mult(wf.gpMultiple), pct(wf.gpIrr)],
          { cells: ['Whole Deal', money(k.equity), money(k.distributed), mult(k.equity_multiple), pct(k.levered_irr)], total: true },
        ]} />
        <div style={HINT}>The sponsor's figures include {money(wf.promote)} of promote{result.years.some((y) => y.amFee) ? ', not the asset management fee' : ''}.</div>
      </Section>
    </div>
  );
}
