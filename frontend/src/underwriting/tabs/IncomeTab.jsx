// Income: every piece of the property that earns - a unit mix that fills up
// (storage, parking) or a rent roll of named leases (a house, an office, a
// tower) - and the other income that rides on it.
import { useMemo, useState } from 'react';
import { Coins, Plus, Warehouse } from 'lucide-react';
import { COMPONENT_TYPES, INCOME_BASES, LEASEUP_CURVES, component, componentType, incomeLine, leaseRow, uid, unitRow } from '../engine/defaults';
import { EditTable, Field, Fields, MenuButton, Num, Pick, Section, Txt } from '../ui';
import { H3, HINT, TONE, count, money, pct } from '../lib';
import { Figure, FigureRow, OccupancyChart } from '../charts';
import { incomeMixSpec, occupancyBySizeSpec, rentBridgeSpec, unitMixSpec } from '../viz/specs';
import LibraryMenu from '../LibraryMenu';

const basisOf = (key) => INCOME_BASES.find((b) => b.key === key) || INCOME_BASES[0];

function UnitMix({ c, set, phaseOptions, hasPhases }) {
  const rows = c.units;
  const units = rows.reduce((s, u) => s + u.count, 0);
  const sf = rows.reduce((s, u) => s + u.count * u.sf, 0);
  const street = rows.reduce((s, u) => s + u.count * u.streetRate, 0);
  const word = componentType(c.type).unitWord || 'Unit';
  return (
    <EditTable rows={rows} onChange={(next) => set((x) => { x.units = next; })}
      columns={[
        { key: 'label', label: `${word} Type`, type: 'text', placeholder: c.type === 'rv_boat' ? '12 x 40 Covered' : '10 x 10 Drive-Up' },
        { key: 'count', label: `${word}s`, type: 'int', width: 64, min: 0 },
        { key: 'sf', label: 'Sq Ft Each', type: 'int', width: 80, min: 0 },
        { key: 'occupied', label: 'Occupied', type: 'int', width: 78, allowNull: true, placeholder: 'Auto', disabled: (r) => !!r.phaseId, title: 'Blank uses the occupancy on Summary.' },
        { key: 'inPlaceRate', label: 'In-Place Rent', type: 'money', kind: 'money2', width: 102, allowNull: true, placeholder: 'Street', disabled: (r) => !!r.phaseId, title: 'What tenants pay today. Blank uses the street rate.' },
        { key: 'streetRate', label: 'Street Rate', type: 'money', kind: 'money2', width: 96 },
        { key: 'psf', label: 'A Sq Ft', type: 'calc', width: 66, render: (r) => (r.sf > 0 && r.streetRate > 0 ? money(r.streetRate / r.sf, { cents: true }) : '-') },
        hasPhases && { key: 'phaseId', label: 'Opens With', type: 'select', width: 132, options: phaseOptions },
      ]}
      makeRow={() => unitRow({})} copyRow={(r) => unitRow({ ...r, id: '' })} addLabel={`Add a ${word} Type`}
      empty={`No ${word.toLowerCase()} types yet.`}
      foot={[{ text: `${count(units)} ${word.toLowerCase()}s - ${count(sf)} sq ft`, span: 5 }, units ? money(street / units, { cents: true }) : '', sf ? money(street / sf, { cents: true }) : '', hasPhases ? '' : null].filter((x) => x !== null)} />
  );
}

function RentRoll({ c, set, phaseOptions, hasPhases }) {
  const rent = c.leases.reduce((s, l) => s + l.monthlyRent, 0);
  return (
    <EditTable rows={c.leases} onChange={(next) => set((x) => { x.leases = next; })} minWidth={900}
      columns={[
        { key: 'label', label: 'Tenant or Space', type: 'text', placeholder: c.type === 'cell_tower' ? 'Carrier name' : 'Suite A' },
        { key: 'sf', label: 'Sq Ft', type: 'int', width: 84, min: 0 },
        { key: 'monthlyRent', label: 'Rent a Month', type: 'money', width: 118 },
        { key: 'recoveriesMonthly', label: 'Recoveries a Month', type: 'money', width: 140, title: 'Expenses the tenant pays back (NNN, CAM).' },
        { key: 'startMonth', label: 'Starts Month', type: 'int', width: 98, min: 0, title: '0 = already in place at closing.' },
        { key: 'termMonths', label: 'Term Left', type: 'int', kind: 'months', width: 92, min: 0, title: '0 = runs through the hold.' },
        { key: 'escalatorPct', label: 'Bump', type: 'pct', width: 76 },
        { key: 'escalatorEveryMonths', label: 'Every', type: 'int', kind: 'months', width: 82, min: 1 },
        { key: 'afterTerm', label: 'After the Term', type: 'select', width: 128, options: [{ key: 'renew', label: 'Renews' }, { key: 'vacate', label: 'Leaves' }] },
        hasPhases && { key: 'phaseId', label: 'Opens With', type: 'select', width: 150, options: phaseOptions },
      ]}
      makeRow={() => leaseRow({})} copyRow={(r) => leaseRow({ ...r, id: '' })} addLabel="Add a Lease" empty="No leases yet."
      foot={[{ text: 'Rent a Month', span: 2 }, money(rent), { text: '', span: hasPhases ? 7 : 6 }]} />
  );
}

function GrowthByYear({ c, set, holdYears }) {
  const years = Math.min(holdYears, 10);
  const on = c.rentGrowthByYear.length > 0;
  if (!on) {
    return <button type="button" className="uw-link" onClick={() => set((x) => { x.rentGrowthByYear = Array.from({ length: years }, () => null); })}>Set rent growth year by year</button>;
  }
  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ ...HINT, color: 'var(--ink)', fontWeight: 600 }}>Rent Growth by Year</span>
        <span style={HINT}>A blank year uses {c.rentGrowthPct}%.</span>
        <button type="button" className="uw-link" onClick={() => set((x) => { x.rentGrowthByYear = []; })}>Use one rate</button>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        {Array.from({ length: years }, (_, i) => (
          <label key={i} style={{ ...HINT, display: 'grid', gap: 2 }}>
            Year {i + 1}
            <Num kind="pct" allowNull value={c.rentGrowthByYear[i] ?? null} placeholder={String(c.rentGrowthPct)} style={{ width: 86 }} ariaLabel={`Rent growth, year ${i + 1}`}
              onChange={(v) => set((x) => { const a = x.rentGrowthByYear.slice(); while (a.length < years) a.push(null); a[i] = v; x.rentGrowthByYear = a; })} />
          </label>
        ))}
      </div>
    </div>
  );
}

function Component({ c, i, n, model, result, update, canEdit, replace, dealKind, toastOk }) {
  const set = (fn) => update((m) => { fn(m.components[i]); });
  const f = (key) => (v) => set((x) => { x[key] = v; });
  const lu = (key) => (v) => set((x) => { x.leaseUp[key] = v; });
  const phaseOptions = [{ key: '', label: 'Existing' }, ...model.phases.map((p) => ({ key: p.id, label: p.name }))];
  const hasPhases = model.phases.length > 0;
  const units = c.mode === 'units';
  const out = result.lines.components.find((x) => x.id === c.id);
  const y1 = result.years[0]?.comp?.[c.id];
  const last = result.holdYears[result.holdYears.length - 1]?.comp?.[c.id];
  const hasNew = c.units.some((u) => u.phaseId) || c.leases.some((l) => l.phaseId);
  const hasOld = c.units.some((u) => !u.phaseId);
  const setType = (type) => update((m) => {
    const old = m.components[i]; const was = componentType(old.type);
    m.components[i] = component({ id: old.id, name: old.name === was.label ? '' : old.name, type, units: old.units, leases: old.leases, rentGrowthPct: old.rentGrowthPct });
  });
  return (
    <div style={{ borderTop: i ? '1px solid var(--line)' : 'none', paddingTop: i ? 6 : 0, marginTop: i ? 22 : 0 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
        <input className="form-input" value={c.name} aria-label="Name of this income" onChange={(e) => f('name')(e.target.value)} style={{ ...H3, margin: 0, flex: '1 1 220px', maxWidth: 360 }} />
        <Pick field value={c.type} options={COMPONENT_TYPES} ariaLabel="Kind of income" onChange={setType} style={{ width: 210 }} />
        <span style={{ flex: 1 }} />
        {units && <LibraryMenu kind="unit_mix" model={model} pick={{ componentId: c.id }} dealKind={dealKind} canEdit={canEdit} onApply={replace} toastOk={toastOk} label="Unit Mix" />}
        <MenuButton iconOnly ariaLabel={`Actions for ${c.name}`} items={[
          { key: 'dup', label: 'Duplicate', onPick: () => update((m) => { m.components.splice(i + 1, 0, component({ ...c, id: '', name: `${c.name} (Copy)`, units: c.units.map((u) => ({ ...u, id: '' })), leases: c.leases.map((l) => ({ ...l, id: '' })) })); }) },
          i > 0 && { key: 'up', label: 'Move Up', onPick: () => update((m) => { const [x] = m.components.splice(i, 1); m.components.splice(i - 1, 0, x); }) },
          i < n - 1 && { key: 'down', label: 'Move Down', onPick: () => update((m) => { const [x] = m.components.splice(i, 1); m.components.splice(i + 1, 0, x); }) },
          { key: 'rm', label: 'Remove', sep: true, onPick: () => update((m) => { m.components.splice(i, 1); }) },
        ]} />
      </div>
      <div style={{ ...HINT, margin: '4px 0 8px' }}>
        {y1 !== undefined ? `${money(y1)} of rent in Year 1` : ''}{last !== undefined && result.holdYears.length > 1 ? `, ${money(last)} in Year ${result.holdYears.length}.` : y1 !== undefined ? '.' : ''}
        {out && units && out.availUnits[result.H] > 0 ? ` ${pct(out.occUnits[result.H] / out.availUnits[result.H], 0)} occupied at the sale.` : ''}
      </div>

      {units ? <UnitMix c={c} set={set} phaseOptions={phaseOptions} hasPhases={hasPhases} /> : <RentRoll c={c} set={set} phaseOptions={phaseOptions} hasPhases={hasPhases} />}

      <Fields>
        {units && <Field label="Stabilized Occupancy" hint="Where it settles once full.">{(id) => <Num id={id} kind="pct" value={c.stabilizedOccPct} min={0} max={100} onChange={f('stabilizedOccPct')} />}</Field>}
        {units && hasOld && <Field label="Existing Units Reach It In" hint="From today's occupancy.">{(id) => <Num id={id} kind="months" value={c.existingRampMonths} min={0} onChange={f('existingRampMonths')} />}</Field>}
        {units && hasOld && <Field label="In-Place Rents Reach Street In" hint="0 = right away.">{(id) => <Num id={id} kind="months" value={c.markToMarketMonths} min={0} onChange={f('markToMarketMonths')} />}</Field>}
        {units && <Field label="Achieved vs. Street" hint="What new tenants really pay, as a share of the street rate.">{(id) => <Num id={id} kind="pct" value={c.achievedVsStreetPct} onChange={f('achievedVsStreetPct')} />}</Field>}
        <Field label="Rent Growth" hint={units ? 'A year, on street rates.' : 'A year, once a lease has renewed.'}>{(id) => <Num id={id} kind="pct" value={c.rentGrowthPct} onChange={f('rentGrowthPct')} />}</Field>
        {units && <Field label="Concessions" hint="Share of rent given away.">{(id) => <Num id={id} kind="pct" value={c.concessionPct} onChange={f('concessionPct')} />}</Field>}
        {!units && <Field label="Vacancy Allowance" hint="Share of rent held back for empty time.">{(id) => <Num id={id} kind="pct" value={c.vacancyPct} onChange={f('vacancyPct')} />}</Field>}
        <Field label="Bad Debt">{(id) => <Num id={id} kind="pct" value={c.badDebtPct} onChange={f('badDebtPct')} />}</Field>
      </Fields>

      {units && hasNew && (
        <Fields>
          <Field label="New Units Fill By" hint="How the lease-up of anything built is set.">
            {(id) => <Pick id={id} field value={c.leaseUp.method} options={[{ key: 'months', label: 'A Number of Months' }, { key: 'units_per_month', label: 'Units Rented a Month' }]} onChange={lu('method')} />}
          </Field>
          {c.leaseUp.method === 'months'
            ? <Field label="Months to Stabilize" hint="From the day a phase opens.">{(id) => <Num id={id} kind="months" value={c.leaseUp.months} min={1} onChange={(v) => lu('months')(Math.max(1, Math.round(v)))} />}</Field>
            : <Field label="Net Units Rented a Month">{(id) => <Num id={id} kind="num" value={c.leaseUp.unitsPerMonth} min={0} onChange={lu('unitsPerMonth')} />}</Field>}
          {c.leaseUp.method === 'months' && <Field label="Shape of the Lease-Up">{(id) => <Pick id={id} field value={c.leaseUp.curve} options={LEASEUP_CURVES} onChange={lu('curve')} />}</Field>}
        </Fields>
      )}
      {units && <GrowthByYear c={c} set={set} holdYears={model.general.holdYears} />}
    </div>
  );
}

export default function IncomeTab({ deal, model, result, update, replace, canEdit, toastOk }) {
  const y1 = result.years[0];
  const compOptions = [{ key: '', label: 'The Whole Property' }, ...model.components.map((c) => ({ key: c.id, label: c.name }))];
  // The year the pictures read: the first with rent in it unless one is picked.
  const [pickedYear, setPickedYear] = useState(null);
  const firstYear = (result.holdYears.find((y) => y.gpr > 0) || result.holdYears[0])?.y || 1;
  const year = result.holdYears.some((y) => y.y === pickedYear) ? pickedYear : firstYear;
  const bridge = useMemo(() => rentBridgeSpec(result, year), [result, year]);
  const mix = useMemo(() => incomeMixSpec(result, year), [result, year]);
  const unitMix = useMemo(() => unitMixSpec(model), [model]);
  const bySize = useMemo(() => occupancyBySizeSpec(model), [model]);
  const add = (type) => update((m) => { m.components.push(component({ type })); });
  return (
    <div>
      <Section first icon={Warehouse} title="What Earns Rent"
        hint="One block for each kind of income on the property. Storage and parking are a unit mix that fills up; everything else is a list of leases."
        actions={<MenuButton label="Add Income" Icon={Plus} items={COMPONENT_TYPES.map((t) => ({ key: t.key, label: t.label, hint: t.mode === 'units' ? 'A unit mix that fills up' : 'Named leases', onPick: () => add(t.key) }))} />}>
        {model.components.length === 0 && <div style={{ ...HINT, padding: '12px 0' }}>Nothing earns rent yet. Add self storage, RV and boat storage, a house, an office, a cell tower or any other income.</div>}
        {model.components.map((c, i) => (
          <Component key={c.id} c={c} i={i} n={model.components.length} model={model} result={result} update={update} replace={replace} canEdit={canEdit} dealKind={deal.kind} toastOk={toastOk} />
        ))}
      </Section>

      <Section icon={Coins} title="Other Income" hint="Tenant insurance, fees, truck rental, retail sales - anything that is not rent."
        actions={<LibraryMenu kind="income" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} />}>
        <EditTable rows={model.otherIncome} onChange={(rows) => update((m) => { m.otherIncome = rows; })} minWidth={720}
          columns={[
            { key: 'label', label: 'Line', type: 'text', placeholder: 'Tenant insurance' },
            { key: 'basis', label: 'Figured As', type: 'select', width: 220, options: INCOME_BASES },
            { key: 'amount', label: 'Amount', type: 'num', width: 110, kind: (r) => (r.basis === 'formula' ? 'none' : basisOf(r.basis).unit === '%' ? 'pct' : 'money2'), noneText: () => 'See below' },
            { key: 'growthPct', label: 'Growth a Year', type: 'pct', width: 110, kind: (r) => (r.basis === 'pct_rent' ? 'none' : 'pct'), noneText: () => 'With rent' },
            model.components.length > 1 && { key: 'componentId', label: 'Rides On', type: 'select', width: 170, options: compOptions },
            { key: 'y1', label: 'Year 1', type: 'calc', width: 110, render: (r) => money(y1?.income?.[r.id] ?? 0), tone: (r) => (result.lineErrors?.[r.id] ? TONE.bad : undefined) },
          ]}
          makeRow={() => incomeLine({ id: uid('i') })} copyRow={(r) => incomeLine({ ...r, id: '' })} addLabel="Add Other Income" empty="No other income."
          sub={(r, _i, set) => (r.basis === 'formula' ? (
            <div>
              <Txt formula value={r.formula} placeholder="occupied_units * 12 * 0.35" ariaLabel={`Formula for ${r.label || 'this line'}`} onChange={(v) => set('formula', v)} />
              <div style={{ ...HINT, color: result.lineErrors?.[r.id] ? TONE.bad : undefined }}>
                {result.lineErrors?.[r.id] || 'Dollars for the month. Names you can use are listed on the Logic tab.'}
              </div>
            </div>
          ) : null)} />
      </Section>

      <Section title="How It Fills" hint="Occupancy across everything that fills up, and the rent it brings in.">
        <OccupancyChart result={result} model={model} />
      </Section>

      {(bridge || mix) && (
        <Section title="From Rent to Net Operating Income" hint="What the spaces could earn, what comes out on the way, and what is left."
          actions={result.holdYears.length > 1 && <Pick field value={year} ariaLabel="Year to show" style={{ width: 130 }} onChange={(v) => setPickedYear(Number(v))}
            options={result.holdYears.map((y) => ({ key: y.y, label: `Year ${y.y}` }))} />}>
          <Figure spec={bridge} maxWidth={820} />
          <Figure spec={mix} maxWidth={820} style={{ marginTop: 26 }} />
        </Section>
      )}

      {(unitMix || bySize) && (
        <Section title="The Unit Mix at a Glance" hint="Which sizes carry the rent, and how full each one is.">
          <FigureRow>
            <Figure title="What Each Size Can Earn a Month" spec={unitMix} note="At street rate, with every unit rented." />
            <Figure title="How Full Each Size Is Today" spec={bySize} note="Units occupied of the units there are." />
          </FigureRow>
        </Section>
      )}
    </div>
  );
}
