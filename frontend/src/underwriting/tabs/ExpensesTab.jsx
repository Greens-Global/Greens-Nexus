// Expenses: the operating lines, and the property tax rule - the one line
// most broker packages get wrong, because the tax follows the price we pay.
import { EXPENSE_BASES, EXPENSE_CATEGORIES, expenseLine, stateTax, uid } from '../engine/defaults';
import { DataTable, EditTable, Field, Fields, Lines, Num, Pick, Section, Txt } from '../ui';
import { HINT, TONE, money, monthWords, pct } from '../lib';
import LibraryMenu from '../LibraryMenu';

const basisOf = (key) => EXPENSE_BASES.find((b) => b.key === key) || EXPENSE_BASES[0];

export default function ExpensesTab({ deal, model, result, update, replace, canEdit, toastOk }) {
  const T = model.tax;
  const y1 = result.years[0];
  const stab = result.years.find((y) => y.y === Math.max(1, Math.ceil((result.stabMonth || 1) / 12))) || y1;
  const setT = (key) => (v) => update((m) => { m.tax[key] = v; });
  const phaseOptions = [{ key: '', label: 'From the Start' }, ...model.phases.map((p) => ({ key: p.id, label: `When ${p.name} Opens` }))];
  const hasTaxLine = model.expenses.some((e) => e.basis === 'property_tax');
  const rule = stateTax(model.general.state);
  const sf = y1?.availSf || 0;

  // Year 1 by category, the way an operator reads a statement.
  const byCat = new Map();
  for (const e of model.expenses) {
    if (e.belowNoi) continue;
    byCat.set(e.category, (byCat.get(e.category) || 0) + (y1?.expense?.[e.id] || 0));
  }
  const catRows = [...byCat.entries()].filter(([, v]) => Math.abs(v) > 0.5).sort((a, b) => b[1] - a[1]);

  return (
    <div>
      <Section first title="Operating Expenses"
        hint="Each line is figured the way you choose. A line can wait for a phase to open, and anything marked Below NOI (reserves) comes out after net operating income."
        actions={<LibraryMenu kind="expenses" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} />}>
        <EditTable rows={model.expenses} onChange={(rows) => update((m) => { m.expenses = rows; })} minWidth={980}
          columns={[
            { key: 'label', label: 'Line', type: 'text', placeholder: 'Insurance' },
            { key: 'category', label: 'Category', type: 'select', width: 140, options: EXPENSE_CATEGORIES },
            { key: 'basis', label: 'Figured As', type: 'select', width: 210, options: EXPENSE_BASES },
            {
              key: 'amount', label: 'Amount', type: 'num', width: 112,
              kind: (r) => (r.basis === 'formula' || r.basis === 'property_tax' ? 'none' : basisOf(r.basis).unit === '%' ? 'pct' : (r.basis === 'fixed_year' ? 'money' : 'money2')),
              noneText: (r) => (r.basis === 'property_tax' ? 'Rule below' : 'See below'),
            },
            { key: 'growthPct', label: 'Growth a Year', type: 'pct', width: 108, kind: (r) => (r.basis === 'pct_egi' || r.basis === 'property_tax' ? 'none' : 'pct'), noneText: (r) => (r.basis === 'pct_egi' ? 'With income' : '') },
            { key: 'startMonth', label: 'Starts Month', type: 'int', width: 96, min: 0, title: '0 = from closing.' },
            model.phases.length > 0 && { key: 'phaseId', label: 'Begins', type: 'select', width: 180, options: phaseOptions },
            { key: 'belowNoi', label: 'Below NOI', type: 'check', width: 84 },
            { key: 'y1', label: 'Year 1', type: 'calc', width: 104, render: (r) => money(y1?.expense?.[r.id] ?? 0), tone: (r) => (result.lineErrors?.[r.id] ? TONE.bad : undefined) },
          ]}
          makeRow={() => expenseLine({ id: uid('e') })} copyRow={(r) => expenseLine({ ...r, id: '' })} addLabel="Add an Expense" empty="No expense lines yet."
          sub={(r, _i, set) => (r.basis === 'formula' ? (
            <div>
              <Txt formula value={r.formula} placeholder="max(2500, egi * 0.05)" ariaLabel={`Formula for ${r.label || 'this line'}`} onChange={(v) => set('formula', v)} />
              <div style={{ ...HINT, color: result.lineErrors?.[r.id] ? TONE.bad : undefined }}>
                {result.lineErrors?.[r.id] || 'Dollars for the month. Names you can use are listed on the Logic tab.'}
              </div>
            </div>
          ) : null)}
          foot={['Operating Expenses, Year 1', '', '', '', '', '', model.phases.length > 0 ? '' : null, '', money(y1?.opex)].filter((x) => x !== null)} />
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
