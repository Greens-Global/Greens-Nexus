// Build: what gets built and when. Each phase has its own budget, its own
// clock (a set month, or "when what is open is 85% full") and its own spend
// curve; the units it adds are on Income, marked "Opens With" the phase.
import { useMemo, useState } from 'react';
import { HardHat, Plus, Shuffle } from 'lucide-react';
import { BUDGET_BASES, BUDGET_CATEGORIES, BUDGET_TIMINGS, SPEND_CURVES, budgetLine, phase, uid } from '../engine/defaults';
import { applyStrategy, strategiesFor } from '../engine/strategies';
import { EditTable, Field, Fields, Lines, MenuButton, Notes, Num, Pick, Section } from '../ui';
import { H3, HINT, TONE, count, money, monthWords, problemOf } from '../lib';
import { Figure, FundingChart, PhaseTimeline } from '../charts';
import { budgetSpec } from '../viz/specs';
import LibraryMenu from '../LibraryMenu';

const basisOf = (key) => BUDGET_BASES.find((b) => b.key === key) || BUDGET_BASES[0];

const STARTER_BUDGET = () => [
  budgetLine({ label: 'Site Work', category: 'site', basis: 'per_sf', amount: 12 }),
  budgetLine({ label: 'Buildings', category: 'hard', basis: 'per_sf', amount: 55 }),
  budgetLine({ label: 'Design, Permits and Fees', category: 'soft', basis: 'pct_hard', amount: 10 }),
  budgetLine({ label: 'Contingency', category: 'contingency', basis: 'pct_subtotal', amount: 5 }),
];

/** One click that makes a scenario from the one on screen (or, for a viewer, shows it here only). */
export function StrategyMenu({ model, canEdit, addScenario, replace, toastOk, toastErr, groups, label = 'Try a Strategy' }) {
  const [busy, setBusy] = useState(false);
  const list = strategiesFor(model).filter((s) => !groups || groups.includes(s.group));
  const run = async (key) => {
    const out = applyStrategy(key, model);
    if (!out) return;
    if (!canEdit) { replace(out.model); toastOk?.(`${out.name}, shown here only. Nothing is saved.`); return; }
    setBusy(true);
    try { await addScenario(out.name, out.model); toastOk?.(`Scenario added: ${out.name}. The one you were on is unchanged.`); }
    catch (e) { toastErr?.(problemOf(e)); }
    finally { setBusy(false); }
  };
  return <MenuButton label={label} Icon={Shuffle} disabled={busy} items={list.map((s) => ({ key: s.key, label: s.label, hint: s.hint, onPick: () => run(s.key) }))} />;
}

function Phase({ p, i, n, model, result, update, replace, canEdit, dealKind, toastOk }) {
  const out = result.phases.find((x) => x.id === p.id);
  const set = (fn) => update((m) => { fn(m.phases[i]); });
  const st = (key) => (v) => set((x) => { x.start[key] = v; });
  const unitComps = model.components.filter((c) => c.mode === 'units');
  const amounts = new Map((out?.lines || []).map((l) => [l.id, l.amount]));
  const remove = () => update((m) => {
    const id = m.phases[i].id;
    m.phases.splice(i, 1);
    // What the phase would have added goes with it; the loan that paid for only this phase too.
    m.components.forEach((c) => { c.units = c.units.filter((u) => u.phaseId !== id); c.leases = c.leases.filter((l) => l.phaseId !== id); });
    m.expenses.forEach((e) => { if (e.phaseId === id) e.phaseId = ''; });
    m.loans.forEach((l) => { l.phaseIds = l.phaseIds.filter((x) => x !== id); });
    m.phases.forEach((x) => { if (x.start.type === 'trigger' && !m.components.some((c) => c.id === x.start.componentId)) x.start.componentId = ''; });
  });
  return (
    <div style={{ borderTop: i ? '1px solid var(--line)' : 'none', paddingTop: i ? 6 : 0, marginTop: i ? 22 : 0 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
        <input className="form-input" value={p.name} aria-label="Phase name" onChange={(e) => set((x) => { x.name = e.target.value; })} style={{ ...H3, margin: 0, flex: '1 1 220px', maxWidth: 360 }} />
        <span style={{ flex: 1 }} />
        <LibraryMenu kind="build" model={model} pick={{ phaseId: p.id }} dealKind={dealKind} canEdit={canEdit} onApply={replace} toastOk={toastOk} label="Budget" />
        <MenuButton iconOnly ariaLabel={`Actions for ${p.name}`} items={[
          { key: 'dup', label: 'Duplicate', hint: 'The budget and timing, not the units', onPick: () => update((m) => { m.phases.splice(i + 1, 0, phase({ ...p, id: '', name: `${p.name} (Copy)`, budget: p.budget.map((b) => ({ ...b, id: '' })) })); }) },
          i > 0 && { key: 'up', label: 'Move Up', onPick: () => update((m) => { const [x] = m.phases.splice(i, 1); m.phases.splice(i - 1, 0, x); }) },
          i < n - 1 && { key: 'down', label: 'Move Down', onPick: () => update((m) => { const [x] = m.phases.splice(i, 1); m.phases.splice(i + 1, 0, x); }) },
          { key: 'rm', label: 'Remove', hint: 'The units it adds are removed with it', sep: true, onPick: remove },
        ]} />
      </div>
      <div style={{ ...HINT, margin: '4px 0 2px', color: out && !out.resolved ? TONE.bad : undefined }}>
        {!out ? '' : !out.resolved ? 'This phase never starts during the hold: its trigger is not met.'
          : `${money(out.total)}, built ${monthWords(model, out.start)} to ${monthWords(model, out.end)}.`
            + (out.newSf ? ` Adds ${count(out.newSf)} sq ft${out.newUnits ? ` in ${count(out.newUnits)} units` : ''}${out.newSf ? `, ${money(out.total / out.newSf, { cents: true })} a sq ft` : ''}.` : ' Nothing on Income opens with it yet.')}
      </div>

      <Fields>
        <Field label="Starts">
          {(id) => <Pick id={id} field value={p.start.type} options={[{ key: 'month', label: 'On a Set Month' }, { key: 'trigger', label: 'When Occupancy Reaches a Level' }]} onChange={st('type')} />}
        </Field>
        {p.start.type === 'month' ? (
          <Field label="Start Month" hint={`${monthWords(model, p.start.month)}. 0 = at closing.`}>{(id) => <Num id={id} kind="int" value={p.start.month} min={0} onChange={(v) => st('month')(Math.max(0, Math.round(v)))} />}</Field>
        ) : (
          <>
            <Field label="Watching">
              {(id) => <Pick id={id} field value={p.start.componentId} options={[{ key: '', label: 'Everything That Fills Up' }, ...unitComps.map((c) => ({ key: c.id, label: c.name }))]} onChange={st('componentId')} />}
            </Field>
            <Field label="Occupancy to Reach" hint="Of what is open at the time.">{(id) => <Num id={id} kind="pct" value={p.start.thresholdPct} min={0} max={100} onChange={st('thresholdPct')} />}</Field>
            <Field label="Then Wait" hint="Permits and mobilizing.">{(id) => <Num id={id} kind="months" value={p.start.lagMonths} min={0} onChange={(v) => st('lagMonths')(Math.max(0, Math.round(v)))} />}</Field>
            <Field label="Not Before Month">{(id) => <Num id={id} kind="int" value={p.start.notBeforeMonth} min={0} onChange={(v) => st('notBeforeMonth')(Math.max(0, Math.round(v)))} />}</Field>
          </>
        )}
        <Field label="Time to Build" hint="It opens the month after.">{(id) => <Num id={id} kind="months" value={p.durationMonths} min={1} onChange={(v) => set((x) => { x.durationMonths = Math.max(1, Math.round(v)); })} />}</Field>
        <Field label="How the Money Goes Out">{(id) => <Pick id={id} field value={p.curve} options={SPEND_CURVES} onChange={(v) => set((x) => { x.curve = v; })} />}</Field>
      </Fields>

      <EditTable rows={p.budget} onChange={(rows) => set((x) => { x.budget = rows; })}
        columns={[
          { key: 'label', label: 'Budget Line', type: 'text', placeholder: 'Buildings' },
          { key: 'category', label: 'Category', type: 'select', width: 168, options: BUDGET_CATEGORIES },
          { key: 'basis', label: 'Figured As', type: 'select', width: 172, options: BUDGET_BASES },
          { key: 'amount', label: 'Amount', type: 'num', width: 96, kind: (r) => (basisOf(r.basis).unit === '%' ? 'pct' : (r.basis === 'fixed' ? 'money' : 'money2')) },
          { key: 'timing', label: 'Paid', type: 'select', width: 128, options: BUDGET_TIMINGS },
          { key: 'total', label: 'Comes To', type: 'calc', width: 104, render: (r) => money(amounts.get(r.id) ?? 0) },
        ]}
        makeRow={() => budgetLine({ id: uid('b') })} copyRow={(r) => budgetLine({ ...r, id: '' })} addLabel="Add a Budget Line"
        empty="No budget yet."
        extraAdd={p.budget.length === 0 ? <button type="button" className="uw-add" onClick={() => set((x) => { x.budget = STARTER_BUDGET(); })}>Start From a Typical Budget</button> : null}
        foot={[{ text: 'Phase Total', span: 5 }, money(out?.total ?? 0)]} />
      <div style={HINT}>
        Percent lines read the lines above them, so put contingency last. Costs are in today's dollars and grow {model.general.costInflationPct}% a year until the phase starts (set on Summary); land is left alone.
      </div>
      <div style={{ marginTop: 10 }}>
        <Notes rows={2} value={p.notes} ariaLabel={`Notes for ${p.name}`} placeholder="Scope, entitlements, who is building it..." onChange={(v) => set((x) => { x.notes = v; })} />
      </div>
    </div>
  );
}

export default function BuildTab({ deal, model, result, update, replace, canEdit, addScenario, toastOk, toastErr }) {
  const add = () => update((m) => {
    const prev = m.phases[m.phases.length - 1];
    const startMonth = prev ? (prev.start.type === 'month' ? prev.start.month + prev.durationMonths : prev.start.notBeforeMonth) : 3;
    m.phases.push(phase({ name: `Phase ${m.phases.length + 1}`, start: { type: 'month', month: startMonth }, budget: STARTER_BUDGET() }));
  });
  const k = result.metrics;
  const budget = useMemo(() => budgetSpec(result), [result]);
  return (
    <div>
      <Section first icon={HardHat} title="Phases"
        hint="Anything we build, expand or convert. A phase with no units on Income adds cost and no rent, so mark what it opens on the Income tab."
        actions={<>
          {model.phases.length > 0 && <StrategyMenu model={model} canEdit={canEdit} addScenario={addScenario} replace={replace} toastOk={toastOk} toastErr={toastErr} groups={['phasing']} label="Try a Phasing Strategy" />}
          <button type="button" className="secondary-btn" onClick={add}><Plus size={15} aria-hidden="true" />Add a Phase</button>
        </>}>
        {model.phases.length === 0 && (
          <div style={{ ...HINT, padding: '12px 0' }}>
            Nothing is being built. For an acquisition that is fine - small repairs go under Scheduled Capital below, and day-one repairs on Summary.
          </div>
        )}
        {model.phases.map((p, i) => (
          <Phase key={p.id} p={p} i={i} n={model.phases.length} model={model} result={result} update={update} replace={replace} canEdit={canEdit} dealKind={deal.kind} toastOk={toastOk} />
        ))}
      </Section>

      {model.phases.length > 0 && (
        <Section title="When It Happens">
          <PhaseTimeline result={result} model={model} />
          <FundingChart result={result} model={model} />
          <Figure title="The Budget by Kind of Cost" spec={budget} maxWidth={820} style={{ margin: '26px 0 18px' }} />
          <Lines rows={[
            ['Construction, All Phases', money(result.acq.consTotal)],
            ['Total Cost, Purchase and Construction', money(k.total_cost)],
            k.cost_per_sf ? ['All-In Cost a Sq Ft', money(k.cost_per_sf, { cents: true })] : null,
            ['Yield on Cost', k.yoc === null ? '-' : `${(k.yoc * 100).toFixed(2)}%`],
            k.dev_spread !== null ? ['Spread Over the Exit Cap', `${(k.dev_spread * 100).toFixed(2)} points`, k.dev_spread < 0 ? TONE.bad : undefined] : null,
          ]} />
        </Section>
      )}

      <Section title="Scheduled Capital" hint="One-time items with a date: a new roof, paving, a gate system. Paid from equity unless a loan covers them.">
        <EditTable rows={model.capex} onChange={(rows) => update((m) => { m.capex = rows; })}
          columns={[
            { key: 'label', label: 'Item', type: 'text', placeholder: 'Roof replacement' },
            { key: 'amount', label: 'Amount', type: 'money', width: 150 },
            { key: 'month', label: 'Month', type: 'int', width: 100, min: 0 },
            { key: 'when', label: 'When', type: 'calc', width: 120, render: (r) => monthWords(model, r.month) },
          ]}
          makeRow={() => ({ id: uid('x'), label: '', amount: 0, month: 12 })} addLabel="Add a Capital Item" empty="Nothing scheduled."
          foot={model.capex.length ? ['Total', money(result.acq.capexTotal), '', ''] : undefined} />
      </Section>
    </div>
  );
}
