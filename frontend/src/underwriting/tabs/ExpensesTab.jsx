// Expenses: the operating lines, and the property tax rule - the one line
// most broker packages get wrong, because the tax follows the price we pay.
import { Receipt } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EXPENSE_BASES, EXPENSE_CATEGORIES, expenseLine, stateTax, uid } from '../engine/defaults';
import { DataTable, EditTable, Field, Fields, Lines, Num, Pick, Section, Txt } from '../ui';
import { HINT, TONE, money, monthWords, pct } from '../lib';
import LibraryMenu from '../LibraryMenu';
import { Figure } from '../charts';
import { expensesSpec } from '../viz/specs';

const basisOf = (key) => EXPENSE_BASES.find((b) => b.key === key) || EXPENSE_BASES[0];

/** A line's category and when it starts, in a few words: "Marketing - from month 6". */
function whenWords(r, phases) {
  const cat = r.category || 'No Category';
  const phase = r.phaseId ? phases.find((p) => p.id === r.phaseId) : null;
  const bits = [cat];
  if (phase) bits.push(`when ${phase.name} opens`);
  else if (Number(r.startMonth) > 0) bits.push(`from month ${r.startMonth}`);
  if (r.belowNoi) bits.push('below NOI');
  return bits.join(' - ');
}

export default function ExpensesTab({ deal, model, result, update, replace, canEdit, toastOk }) {
  const T = model.tax;
  const y1 = result.years[0];
  const stab = result.years.find((y) => y.y === Math.max(1, Math.ceil((result.stabMonth || 1) / 12))) || y1;
  const setT = (key) => (v) => update((m) => { m.tax[key] = v; });
  const phaseOptions = [{ key: '', label: 'From the Start' }, ...model.phases.map((p) => ({ key: p.id, label: `When ${p.name} Opens` }))];
  const hasTaxLine = model.expenses.some((e) => e.basis === 'property_tax');
  const rule = stateTax(model.general.state);
  const sf = y1?.availSf || 0;
  // Which lines show their category and timing boxes.
  const [open, setOpen] = useState(() => new Set());
  const toggle = (id) => setOpen((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  // Year 1 by category, the way an operator reads a statement.
  const byCat = new Map();
  for (const e of model.expenses) {
    if (e.belowNoi) continue;
    byCat.set(e.category, (byCat.get(e.category) || 0) + (y1?.expense?.[e.id] || 0));
  }
  const catRows = [...byCat.entries()].filter(([, v]) => Math.abs(v) > 0.5).sort((a, b) => b[1] - a[1]);
  const ranked = useMemo(() => expensesSpec(result, 1), [result]);

  return (
    <div>
      <Section first icon={Receipt} title="Operating Expenses"
        hint="Each line is figured the way you choose. Press a line's category to set when it starts; a line can wait for a phase to open, and a reserve comes out below net operating income."
        actions={<LibraryMenu kind="expenses" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} />}>
        <EditTable rows={model.expenses} onChange={(rows) => update((m) => { m.expenses = rows; })} 
          columns={[
            { key: 'label', label: 'Line', type: 'text', placeholder: 'Insurance' },
            { key: 'basis', label: 'Figured As', type: 'select', width: 180, options: EXPENSE_BASES },
            {
              key: 'amount', label: 'Amount', type: 'num', width: 100,
              kind: (r) => (r.basis === 'formula' || r.basis === 'property_tax' ? 'none' : basisOf(r.basis).unit === '%' ? 'pct' : (r.basis === 'fixed_year' ? 'money' : 'money2')),
              noneText: (r) => (r.basis === 'property_tax' ? 'Rule below' : 'See below'),
            },
            { key: 'growthPct', label: 'Growth a Year', type: 'pct', width: 100, kind: (r) => (r.basis === 'pct_egi' || r.basis === 'property_tax' ? 'none' : 'pct'), noneText: (r) => (r.basis === 'pct_egi' ? 'With income' : '') },
            {
              key: 'more', label: 'Category and Timing', type: 'custom', width: 170, align: 'left',
              render: (r) => (
                <button type="button" className="uw-link" aria-expanded={open.has(r.id)} onClick={() => toggle(r.id)}
                  style={{ padding: '6px 6px', textAlign: 'left', color: 'var(--muted)', fontWeight: 500 }}>
                  {whenWords(r, model.phases)}
                </button>
              ),
            },
            { key: 'y1', label: 'Year 1', type: 'calc', width: 96, render: (r) => money(y1?.expense?.[r.id] ?? 0), tone: (r) => (result.lineErrors?.[r.id] ? TONE.bad : undefined) },
          ]}
          makeRow={() => expenseLine({ id: uid('e') })} copyRow={(r) => expenseLine({ ...r, id: '' })} addLabel="Add an Expense" empty="No expense lines yet."
          sub={(r, _i, set) => ((r.basis === 'formula' || open.has(r.id)) ? (
            <div>
              {r.basis === 'formula' && (
                <div>
                  <Txt formula value={r.formula} placeholder="max(2500, egi * 0.05)" ariaLabel={`Formula for ${r.label || 'this line'}`} onChange={(v) => set('formula', v)} />
                  <div style={{ ...HINT, color: result.lineErrors?.[r.id] ? TONE.bad : undefined }}>
                    {result.lineErrors?.[r.id] || 'Dollars for the month. Names you can use are listed on the Logic tab.'}
                  </div>
                </div>
              )}
              {open.has(r.id) && (
                <div className="uw-fields" style={{ marginTop: 6 }}>
                  <Field label="Category" hint="How the package groups it.">
                    {(id) => <Pick id={id} field value={r.category} options={EXPENSE_CATEGORIES} disabled={!canEdit} onChange={(v) => set('category', v)} />}
                  </Field>
                  <Field label="Starts in Month" hint="0 = from closing.">
                    {(id) => <Num id={id} kind="int" value={r.startMonth} min={0} disabled={!canEdit} onChange={(v) => set('startMonth', v)} />}
                  </Field>
                  {model.phases.length > 0 && (
                    <Field label="Begins" hint="A line can wait for a phase to open.">
                      {(id) => <Pick id={id} field value={r.phaseId || ''} options={phaseOptions} disabled={!canEdit} onChange={(v) => set('phaseId', v)} />}
                    </Field>
                  )}
                  <Field label="Where It Comes Out">
                    {(id) => <Pick id={id} field value={r.belowNoi ? 'below' : 'above'} disabled={!canEdit}
                      options={[{ key: 'above', label: 'An Operating Expense' }, { key: 'below', label: 'Below NOI (a Reserve)' }]} onChange={(v) => set('belowNoi', v === 'below')} />}
                  </Field>
                </div>
              )}
            </div>
          ) : null)}
          foot={[{ text: 'Operating Expenses, Year 1', span: 5 }, money(y1?.opex)]} />
        {!hasTaxLine && (
          <div style={{ ...HINT, color: TONE.bad, marginTop: 6 }}>
            No line uses the Property Tax Rule, so the rule below is not charged.{' '}
            <button type="button" className="uw-link" onClick={() => update((m) => { m.expenses.unshift(expenseLine({ label: 'Property Tax', category: 'Taxes', basis: 'property_tax' })); })}>Add a Property Tax line</button>
          </div>
        )}
      </Section>

      <Section title="Property Tax Rule" hint={rule.note}>
        <Fields>
          <Field label="How It Is Set">
            {(id) => <Pick id={id} field value={T.method} options={[{ key: 'reassess', label: 'Reassessed at the Sale' }, { key: 'manual', label: "Today's Tax, Grown" }]} onChange={setT('method')} />}
          </Field>
          {T.method === 'reassess' ? (
            <>
              <Field label="Tax Rate" hint="Of assessed value, a year.">{(id) => <Num id={id} kind="pct" value={T.ratePct} onChange={setT('ratePct')} />}</Field>
              <Field label="Assessed at" hint="Share of the purchase price the assessor reaches.">{(id) => <Num id={id} kind="pct" value={T.assessedPctOfPrice} onChange={setT('assessedPctOfPrice')} />}</Field>
            </>
          ) : (
            <Field label="Tax Today" hint="A year, from the latest bill.">{(id) => <Num id={id} kind="money" value={T.currentTax} onChange={setT('currentTax')} />}</Field>
          )}
          <Field label="Growth a Year" hint="Of the assessed value.">{(id) => <Num id={id} kind="pct" value={T.growthPct} onChange={setT('growthPct')} />}</Field>
          <Field label="Direct Assessments" hint="Bonds and fixed charges on the bill, a year.">{(id) => <Num id={id} kind="money" value={T.directAssessments} onChange={setT('directAssessments')} />}</Field>
        </Fields>
        {model.phases.length > 0 && (
          <Fields>
            <Field label="New Construction" span={2}>
              {(id) => <Pick id={id} field value={T.includeConstruction ? 'yes' : 'no'} options={[{ key: 'yes', label: 'Added to the Assessed Value When It Opens' }, { key: 'no', label: 'Not Added' }]} onChange={(v) => setT('includeConstruction')(v === 'yes')} />}
            </Field>
            {T.includeConstruction && <Field label="Assessed at" hint="Share of what is built (land is never counted twice).">{(id) => <Num id={id} kind="pct" value={T.constructionAssessedPct} onChange={setT('constructionAssessedPct')} />}</Field>}
          </Fields>
        )}
        <Lines rows={[
          ['Property Tax, Year 1', money(y1?.tax)],
          result.holdYears.length > 1 ? [`Property Tax, Year ${result.holdYears.length}`, money(result.holdYears[result.holdYears.length - 1].tax)] : null,
        ]} />
        {T.method === 'reassess' && <div style={HINT}>The seller is taxed on what they paid. This is the tax on what we pay.</div>}
      </Section>

      <Section title="Year 1 at a Glance">
        <Figure title="Where the Money Goes, Line by Line" spec={ranked} maxWidth={820} style={{ marginBottom: 22 }} />
        <DataTable head={['Category', 'A Year', 'A Sq Ft', 'Of Income']} rows={[
          ...catRows.map(([cat, v]) => [cat, money(v), sf ? money(v / sf, { cents: true }) : '-', y1?.egi ? pct(v / y1.egi) : '-']),
          { cells: ['Operating Expenses', money(y1?.opex), sf ? money((y1?.opex || 0) / sf, { cents: true }) : '-', y1?.egi ? pct(y1.opex / y1.egi) : '-'], total: true },
          y1?.reserves ? { cells: ['Reserves, Below NOI', money(y1.reserves), sf ? money(y1.reserves / sf, { cents: true }) : '-', y1?.egi ? pct(y1.reserves / y1.egi) : '-'], quiet: true } : null,
        ]} />
        <div style={HINT}>
          {stab && stab !== y1 && stab.egi > 0
            ? `Once stabilized (${monthWords(model, result.stabMonth)}), expenses run ${pct(stab.opex / stab.egi, 0)} of income.`
            : 'Storage usually runs 30% to 40% of income once stabilized; a small or newly reassessed property runs higher.'}
        </div>
      </Section>
    </div>
  );
}
