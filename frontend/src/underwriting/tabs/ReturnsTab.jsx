// Returns: the answer, the cash flow year by year behind it, and how far the
// answer moves when the things we are least sure of move.
import { useEffect, useMemo, useState } from 'react';
import { METRICS, metricDef } from '../engine/defaults';
import { driverDef, priceFor, sensitivityGrid, tornado, usefulDrivers } from '../engine/analyze';
import { whenToSell, whenToSellRead } from '../engine/whenToSell';
import { DataTable, Field, Fields, Lines, Num, Pick, Section } from '../ui';
import { HINT, TONE, count, fmtBy, money, monthWords, mult, pct } from '../lib';
import { CashChart, Figure, FigureRow, Tornado } from '../charts';
import { equityFlowSpec, profitBridgeSpec, whenToSellSpec } from '../viz/specs';
import { useMarketRates } from '../../lib/marketRates';
import { cashFlowRows, cellText } from '../package/cashflow';

/** Run something heavy a beat after the model settles, so typing never waits on it. */
function useSettled(make, deps, wait = 220) {
  const [out, setOut] = useState(null);
  useEffect(() => {
    let live = true;
    const attempt = () => { try { return make(); } catch { return null; } };
    const t = setTimeout(() => { const v = attempt(); if (live) setOut(v); }, wait);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return out;
}

const stepWords = (d, s) => (s === 0 ? 'As Is' : `${s > 0 ? '+' : ''}${s}${d.unit === '%' ? '%' : d.unit === 'pts' ? ' pts' : d.unit === 'mo' ? ' mo' : ' yr'}`);

export function CashFlowGrid({ result }) {
  const { cols, rows } = cashFlowRows(result);
  return (
    <div className="uw-scroll">
      <table className="uw-grid">
        <thead>
          <tr><th />{cols.map((c) => <th key={c.label}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (r.gap ? <tr key={i} className="is-gap"><td colSpan={cols.length + 1} /></tr> : (
            <tr key={i} className={r.total ? 'is-total' : r.quiet ? 'is-quiet' : ''}>
              <td style={r.indent ? { paddingLeft: 14 } : undefined}>{r.label}</td>
              {r.cells.map((v, j) => <td key={j} className={r.neg && typeof v === 'number' && v < -0.5 ? 'is-neg' : ''}>{cellText(r.kind, v)}</td>)}
            </tr>
          )))}
        </tbody>
      </table>
    </div>
  );
}

function Sensitivity({ model, result, market }) {
  const drivers = useMemo(() => usefulDrivers(model), [model]);
  // Our Rents vs. Competitors and Our Price vs. Comparable Sales are the market figures a driver here
  // moves (Rental Rates, Purchase Price), so they are the ones offered - each only once the study has
  // something to compare ours with.
  const vsMarket = result.metrics.rent_vs_market !== null && result.metrics.rent_vs_market !== undefined;
  const vsSales = result.metrics.price_vs_comps !== null && result.metrics.price_vs_comps !== undefined;
  const metrics = [...METRICS.filter((d) => ['levered_irr', 'unlevered_irr', 'equity_multiple', 'yoc', 'dscr_min', 'profit', 'equity', 'lp_irr', 'coc_stab'].includes(d.key)),
    ...(vsMarket ? [metricDef('rent_vs_market')] : []),
    ...(vsSales ? [metricDef('price_vs_comps')] : []),
    ...result.custom.filter((c) => c.label).map((c) => ({ key: `m:${c.id}`, label: c.label }))];
  const [xKey, setX] = useState('exit_cap');
  const [yKey, setY] = useState('rent');
  const [metric, setMetric] = useState('levered_irr');
  const has = (k) => drivers.some((d) => d.key === k);
  const x = has(xKey) ? xKey : drivers[0]?.key;
  const y = has(yKey) && yKey !== x ? yKey : drivers.find((d) => d.key !== x)?.key;
  const mKey = metrics.some((d) => d.key === metric) ? metric : 'levered_irr';
  const rates = useMarketRates();
  const grid = useSettled(() => (x && y ? sensitivityGrid(model, { x: { key: x }, y: { key: y }, metric: mKey }, { market, rates }) : null), [model, market, rates, x, y, mKey]);
  const rule = model.criteria.find((c) => c.metric === mKey);
  const fails = (v) => (rule && v !== null ? (rule.op === '>=' ? v < rule.value - 1e-9 : v > rule.value + 1e-9) : false);
  if (!x || !y) return <div style={{ ...HINT, padding: '10px 0' }}>Add a price, income or a loan to see how the answer moves.</div>;
  const dx = driverDef(x); const dy = driverDef(y);
  const options = drivers.map((d) => ({ key: d.key, label: d.label }));
  return (
    <div>
      <Fields>
        <Field label="Show">{(id) => <Pick id={id} field value={mKey} options={metrics} onChange={setMetric} />}</Field>
        <Field label="Across">{(id) => <Pick id={id} field value={x} options={options.filter((o) => o.key !== y)} onChange={setX} />}</Field>
        <Field label="Down">{(id) => <Pick id={id} field value={y} options={options.filter((o) => o.key !== x)} onChange={setY} />}</Field>
      </Fields>
      {!grid ? <div style={{ ...HINT, padding: '14px 0' }}>Working it out...</div> : (
        <div className="uw-scroll">
          <table className="uw-grid" style={{ minWidth: 0, width: 'auto' }}>
            <thead>
              <tr><th>{dy.label} \ {dx.label}</th>{grid.xs.map((s) => <th key={s}>{stepWords(dx, s)}</th>)}</tr>
            </thead>
            <tbody>
              {grid.ys.map((s, i) => (
                <tr key={s}>
                  <td style={{ fontWeight: 600, paddingRight: 18 }}>{stepWords(dy, s)}</td>
                  {grid.rows[i].map((v, j) => (
                    <td key={j} className={`${s === 0 && grid.xs[j] === 0 ? 'is-base' : ''}${fails(v) ? ' is-neg' : ''}`}>{fmtBy(grid.fmt, v, { asRule: true })}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={HINT}>
        The underlined cell is the deal as it stands.{rule ? ` Red misses the rule (${metricDef(mKey)?.label || 'this figure'} ${rule.op === '>=' ? 'at least' : 'at most'} ${fmtBy(grid?.fmt || 'num', rule.value, { asRule: true })}).` : ''}
      </div>
    </div>
  );
}

function PriceGoal({ model, update }) {
  const [metric, setMetric] = useState('levered_irr');
  const options = METRICS.filter((d) => ['levered_irr', 'unlevered_irr', 'yoc', 'cap_in', 'equity_multiple', 'dscr_min', 'lp_irr'].includes(d.key));
  const rule = model.criteria.find((c) => c.metric === metric);
  const [target, setTarget] = useState(null);
  const goal = target ?? rule?.value ?? (metricDef(metric).fmt === 'pct' ? 15 : 1.5);
  const price = useSettled(() => priceFor(model, metric, goal), [model, metric, goal]);
  const def = metricDef(metric);
  const now = model.purchase.price;
  if (!(now > 0)) return <div style={{ ...HINT, padding: '10px 0' }}>Enter a purchase price on Summary first.</div>;
  return (
    <div>
      <Fields>
        <Field label="To Reach">{(id) => <Pick id={id} field value={metric} options={options} onChange={(v) => { setMetric(v); setTarget(null); }} />}</Field>
        <Field label="Of">{(id) => <Num id={id} kind={def.fmt === 'pct' ? 'pct' : 'x'} value={goal} onChange={setTarget} />}</Field>
      </Fields>
      <div style={{ fontSize: 'var(--fs-read)', margin: '12px 0 4px' }}>
        {price === null
          ? <span style={{ color: TONE.muted }}>No price between {money(now * 0.2)} and {money(now * 3)} gets there. Something other than the price has to change.</span>
          : <>The price would be <b>{money(price)}</b> - {price < now ? `${money(now - price)} (${pct((now - price) / now, 1)}) below` : `${money(price - now)} (${pct((price - now) / now, 1)}) above`} today's {money(now)}.{' '}
            <button type="button" className="uw-link" onClick={() => update((m) => { m.purchase.price = price; })}>Use This Price</button></>}
      </div>
      <div style={HINT}>Everything else is left as it is, so costs set as a share of the price move with it.</div>
    </div>
  );
}

/** Every year we could sell in: the model run again with the hold set to it. The plan is the bold row. */
function WhenToSell({ model, market, update }) {
  const rates = useMarketRates();
  const out = useSettled(() => whenToSell(model, { market, rates }), [model, market, rates]);
  if (!out) return <div style={{ ...HINT, padding: '14px 0' }}>Working it out...</div>;
  if (!out.best) return <div style={{ ...HINT, padding: '10px 0' }}>Add a price and income to see what each year of holding earns.</div>;
  const read = whenToSellRead(out);
  const judged = out.rows.some((r) => r.passes !== null);
  const move = !out.shortest && out.best.y !== out.plan && out.best.irr - (out.rows.find((r) => r.plan)?.irr ?? -Infinity) >= 0.0005;
  return (
    <div data-testid="uw-when-to-sell">
      <p style={{ fontSize: 'var(--fs-read)', margin: '10px 0 8px', color: 'var(--ink)' }}>
        {read.join(' ')}{' '}
        {move && <button type="button" className="uw-link" onClick={() => update((m) => { m.general.holdYears = out.best.y; })}>Plan on Year {out.best.y}</button>}
      </p>
      <DataTable minWidth={620}
        head={['Sell at the End Of', 'Sale Price', 'Levered IRR', 'Equity Multiple', 'Profit', 'Investor IRR', judged ? 'Must-Have Rules' : null].filter((h) => h !== null)}
        rows={out.rows.map((r) => ({
          total: r.plan,
          cells: [`Year ${r.y}${r.plan ? ' - the plan' : ''}${r.y === out.best.y && !r.plan && !out.shortest ? ' - the most a year' : ''}`, money(r.value), pct(r.irr), mult(r.multiple), money(r.profit), pct(r.lpIrr),
            ...(judged ? [r.passes ? 'Pass' : 'Miss'] : [])],
          tones: [undefined, undefined, undefined, undefined, r.profit < 0 ? TONE.bad : undefined, undefined, ...(judged ? [r.passes ? undefined : TONE.bad] : [])],
        }))} />
      <div style={HINT}>Each row is the whole model run again with the sale moved to that year; nothing else changes.</div>
      <Figure title="What the Equity Earns a Year, by the Year We Sell" spec={whenToSellSpec(out)} style={{ marginTop: 22 }} />
    </div>
  );
}

export default function ReturnsTab({ model, result, update, market }) {
  const k = result.metrics; const wf = result.waterfall;
  const [tMetric, setTMetric] = useState('levered_irr');
  const tor = useSettled(() => tornado(model, tMetric), [model, tMetric]);
  const tOptions = METRICS.filter((d) => ['levered_irr', 'unlevered_irr', 'equity_multiple', 'yoc', 'dscr_min', 'profit'].includes(d.key));
  const flows = useMemo(() => equityFlowSpec(result), [result]);
  const back = useMemo(() => profitBridgeSpec(result), [result]);
  return (
    <div>
      <Section first title="The Answer">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '0 40px' }}>
          <Lines rows={[
            ['Levered IRR', pct(k.levered_irr)],
            ['Equity Multiple', mult(k.equity_multiple)],
            ['Profit', money(k.profit), k.profit < 0 ? TONE.bad : undefined],
            ['Equity Needed', money(k.equity)],
            ['Net Present Value', money(k.npv), k.npv < 0 ? TONE.bad : undefined, `At a ${model.general.discountRatePct}% discount rate.`],
            ['Stabilized Cash on Cash', pct(k.coc_stab)],
          ]} />
          <Lines rows={[
            ['Unlevered IRR', pct(k.unlevered_irr)],
            ['Going-In Cap Rate', pct(k.cap_in, 2)],
            ['Yield on Cost', pct(k.yoc, 2)],
            ['Stabilized NOI', money(k.stabilized_noi)],
            ['Stabilized', result.stabilizes ? `${monthWords(model, result.stabMonth)}${model.general.startDate ? '' : ` (${count(result.stabMonth)} months)`}` : 'Not during the hold', result.stabilizes ? undefined : TONE.bad],
            ['Value Once Stabilized', money(k.stabilized_value), undefined, 'Stabilized NOI at the exit cap rate.'],
          ]} />
          <Lines rows={[
            ['Investor IRR', pct(wf.lpIrr)],
            ['Investor Multiple', mult(wf.lpMultiple)],
            ['Sponsor IRR', pct(wf.gpIrr)],
            ['Sponsor Promote', money(wf.promote)],
            ['Sale Price', money(result.exit.value)],
            ['Lowest DSCR', mult(k.dscr_min)],
          ]} />
        </div>
        {result.custom.filter((c) => c.label).length > 0 && (
          <Lines style={{ maxWidth: 420, marginTop: 10 }} rows={result.custom.filter((c) => c.label).map((c) => [c.label, c.error ? 'Check the formula' : fmtBy(c.fmt, c.value), c.error ? TONE.bad : undefined, c.error || undefined])} />
        )}
        <FigureRow min={380}>
          <Figure title="What Goes In and What Comes Back" spec={back} style={{ marginTop: 26 }} />
          <Figure title="The Equity's Cash, Year by Year" spec={flows} style={{ marginTop: 26 }} note="The sale is in the last year." />
        </FigureRow>
      </Section>

      <Section title="Cash Flow by Year" hint="The first column is the day we close; the sale is in the last year we own it. The last column is the year after - the income the buyer is paying for.">
        <CashFlowGrid result={result} />
        <div style={{ marginTop: 16 }}><CashChart result={result} /></div>
      </Section>

      <Section title="When to Sell" hint="What the equity earns for every year we could sell in. The plan is the hold on Summary.">
        <WhenToSell model={model} market={market} update={update} />
      </Section>

      <Section title="If the Price Changed" hint="The price that lands a figure exactly where you want it.">
        <PriceGoal model={model} update={update} />
      </Section>

      <Section title="If Two Things Moved" hint="Pick any two inputs; every cell is the whole model run again.">
        <Sensitivity model={model} result={result} market={market} />
      </Section>

      <Section title="What Matters Most" hint="Where to spend diligence: the inputs that swing the answer furthest."
        actions={<Pick field value={tMetric} options={tOptions} ariaLabel="Figure to test" onChange={setTMetric} style={{ width: 200 }} />}>
        {tor ? <Tornado data={tor} /> : <div style={{ ...HINT, padding: '14px 0' }}>Working it out...</div>}
      </Section>
    </div>
  );
}
