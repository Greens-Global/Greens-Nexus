// Logic: where the tool is taught how we think. The rules a deal is judged
// by (the buy box), our own named numbers, and our own figures written as
// formulas. All of it can be saved to the Library and used on the next deal.
import { METRICS, metricDef, uid } from '../engine/defaults';
import { DataTable, EditTable, Section, Txt } from '../ui';
import { HINT, TONE, fmtBy } from '../lib';
import LibraryMenu from '../LibraryMenu';

// A name as it is typed: lowercase, underscores for anything else, never starting with a digit.
const cleanName = (v) => v.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^(\d)/, 'v_$1');

const NAMES_MONTH = [
  ['month', 'The month being worked out (1 = the first month owned)'],
  ['year', 'The year that month is in'],
  ['gpr', 'Potential rent that month, everything full at street rates'],
  ['rent', 'Rent collected that month'],
  ['other_income', 'Other income so far that month (expense lines only)'],
  ['egi', 'Income that month, rent and other (expense lines only)'],
  ['units', 'Units open that month'],
  ['occupied_units', 'Units rented that month'],
  ['occupancy', 'Rented units over open units, as a ratio (0.85)'],
  ['nrsf', 'Rentable sq ft open that month'],
  ['occupied_sf', 'Sq ft rented that month'],
];
const NAMES_DEAL = [
  ['price', 'Purchase price'],
  ['nrsf_existing, units_existing', 'What is there on day one'],
  ['nrsf_planned, units_planned', 'Everything once every phase is built'],
  ['hold_years', 'The hold, in years'],
  ['exit_cap', 'The exit cap rate, as a ratio (0.06)'],
];
const NAMES_YEAR = [
  ['noi_y1, noi_y2 ...', 'Net operating income in that year'],
  ['egi_y1 ...', 'Income in that year'],
  ['cf_y1 ...', 'Cash flow after debt in that year'],
  ['ds_y1 ...', 'Debt service in that year'],
  ['occ_y1 ...', 'Average occupancy in that year, as a ratio'],
];

export default function LogicTab({ deal, model, result, update, replace, canEdit, toastOk }) {
  const checks = new Map((result.verdict?.checks || []).map((c) => [c.id, c]));
  const metricOptions = [
    ...METRICS.map((m) => ({ key: m.key, label: m.label })),
    ...model.metrics.filter((m) => m.label).map((m) => ({ key: `m:${m.id}`, label: `${m.label} (Yours)` })),
  ];
  const fmtOf = (key) => (String(key).startsWith('m:') ? (model.metrics.find((m) => `m:${m.id}` === key)?.fmt || 'num') : (metricDef(key)?.fmt || 'num'));
  const kindOf = (r) => ({ pct: 'pct', money: 'money', money2: 'money2', x: 'x' }[fmtOf(r.metric)] || 'num');
  const names = new Set();
  const dupes = new Set();
  for (const v of model.variables) { if (v.name && names.has(v.name)) dupes.add(v.name); names.add(v.name); }

  return (
    <div>
      <Section first title="Rules"
        hint="What a deal has to clear. Every must-have has to pass for the verdict to read Pursue; the others are shown beside it and do not decide it."
        actions={<LibraryMenu kind="rules" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} />}>
        <EditTable rows={model.criteria} onChange={(rows) => update((m) => { m.criteria = rows; })} minWidth={640}
          columns={[
            { key: 'metric', label: 'Figure', type: 'select', options: metricOptions },
            { key: 'op', label: 'Has to Be', type: 'select', width: 130, options: [{ key: '>=', label: 'At Least' }, { key: '<=', label: 'At Most' }] },
            { key: 'value', label: 'This', type: 'num', width: 130, kind: kindOf },
            { key: 'must', label: 'Must-Have', type: 'check', width: 90 },
            { key: 'now', label: 'Now', type: 'calc', width: 110, render: (r) => { const c = checks.get(r.id); return c ? fmtBy(c.fmt, c.value, { asRule: true }) : '-'; } },
            {
              key: 'pass', label: 'Result', type: 'calc', width: 90, align: 'left',
              render: (r) => { const c = checks.get(r.id); return !c || c.value === null ? 'No answer' : c.pass ? 'Passes' : 'Misses'; },
              tone: (r) => { const c = checks.get(r.id); return !c || c.value === null ? TONE.muted : c.pass ? TONE.good : TONE.bad; },
            },
          ]}
          makeRow={() => ({ id: uid('c'), metric: 'levered_irr', op: '>=', value: 15, must: true })} addLabel="Add a Rule"
          empty="No rules, so the deal is not judged." />
        <div style={HINT}>
          When a must-have misses, the verdict looks for the highest price at which they all pass and reads "Pursue at $X or Below". If no lower price fixes it, it reads Pass.
        </div>
      </Section>

      <Section title="Your Numbers" hint="Name a number once and use it in any formula. Change it here and everything that reads it follows."
        actions={<LibraryMenu kind="logic" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={replace} toastOk={toastOk} label="Numbers and Figures" />}>
        <EditTable rows={model.variables} onChange={(rows) => update((m) => { m.variables = rows; })} minWidth={640}
          columns={[
            {
              key: 'name', label: 'Name', type: 'custom', width: 220,
              render: (r, _i, set, off) => <Txt formula value={r.name} disabled={off} placeholder="insurance_rate" ariaLabel="Name" onChange={(v) => set('name', cleanName(v))} />,
            },
            { key: 'value', label: 'Value or Formula', type: 'custom', width: 240, render: (r, _i, set, off) => <Txt formula value={r.value} disabled={off} placeholder="0.42 or price * 0.01" ariaLabel={`Value of ${r.name || 'this number'}`} onChange={(v) => set('value', v)} /> },
            { key: 'note', label: 'What It Is', type: 'text', placeholder: 'Insurance, dollars a sq ft a year' },
            {
              key: 'is', label: 'Comes To', type: 'calc', width: 120,
              render: (r) => (result.varErrors?.[r.id] ? 'Check it' : dupes.has(r.name) ? 'Name used twice' : r.name && typeof result.scope?.[r.name] === 'number' ? fmtBy('num', result.scope[r.name]) : '-'),
              tone: (r) => (result.varErrors?.[r.id] || dupes.has(r.name) ? TONE.bad : undefined),
            },
          ]}
          makeRow={() => ({ id: uid('v'), name: '', value: '', note: '' })} addLabel="Add a Number" empty="No numbers of your own yet."
          sub={(r) => (result.varErrors?.[r.id] ? <div style={{ ...HINT, color: TONE.bad }}>{result.varErrors[r.id]}</div> : null)} />
        <div style={HINT}>A number can read the ones above it and the deal-wide names below. Use it in an Other Income or Expense line set to Formula.</div>
      </Section>

      <Section title="Your Figures" hint="A figure of your own, worked out from the finished model. It shows on Returns and in the package, and a rule can test it.">
        <EditTable rows={model.metrics} onChange={(rows) => update((m) => { m.metrics = rows; })} minWidth={640}
          columns={[
            { key: 'label', label: 'Figure', type: 'text', width: 220, placeholder: 'Year 3 Yield on Cost' },
            { key: 'formula', label: 'Formula', type: 'custom', render: (r, _i, set, off) => <Txt formula value={r.formula} disabled={off} placeholder="noi_y3 / total_cost" ariaLabel={`Formula for ${r.label || 'this figure'}`} onChange={(v) => set('formula', v)} /> },
            { key: 'fmt', label: 'Shown As', type: 'select', width: 130, options: [{ key: 'pct', label: 'Percent' }, { key: 'money', label: 'Dollars' }, { key: 'x', label: 'Multiple' }, { key: 'num', label: 'Number' }] },
            {
              key: 'is', label: 'Comes To', type: 'calc', width: 120,
              render: (r) => { const c = result.custom.find((x) => x.id === r.id); return c?.error ? 'Check it' : fmtBy(r.fmt, c?.value ?? null); },
              tone: (r) => (result.custom.find((x) => x.id === r.id)?.error ? TONE.bad : undefined),
            },
          ]}
          makeRow={() => ({ id: uid('m'), label: '', formula: '', fmt: 'pct' })} addLabel="Add a Figure" empty="No figures of your own yet."
          sub={(r) => { const c = result.custom.find((x) => x.id === r.id); return c?.error ? <div style={{ ...HINT, color: TONE.bad }}>{c.error}</div> : null; }} />
      </Section>

      <Section title="Writing a Formula" hint="Plain arithmetic. A formula that cannot be worked out says why beside its line - it never quietly becomes zero.">
        <DataTable head={['You Can Write', 'Meaning']} align={['left', 'left']} rows={[
          [<code key="a" className="uw-formula">+ - * / ^ ( )</code>, 'Arithmetic. 5% means 0.05.'],
          [<code key="b" className="uw-formula">{'< <= > >= == !=  and or not'}</code>, 'Comparisons, for use inside if( ).'],
          [<code key="c" className="uw-formula">if(occupancy &gt; 0.85, 1500, 0)</code>, 'One value when the test is true, another when it is not.'],
          [<code key="d" className="uw-formula">min( ) max( ) abs( ) round( ) floor( ) ceil( ) sqrt( ) pow( )</code>, 'The usual functions. round(x, 2) keeps two decimals.'],
        ]} />
        <h3 style={{ fontSize: 'var(--fs-title)', fontWeight: 700, margin: '20px 0 4px' }}>In an Income or Expense Line</h3>
        <DataTable align={['left', 'left']} rows={[...NAMES_MONTH, ...NAMES_DEAL].map(([n, w]) => [<code key={n} className="uw-formula">{n}</code>, w])} />
        <h3 style={{ fontSize: 'var(--fs-title)', fontWeight: 700, margin: '20px 0 4px' }}>In One of Your Figures</h3>
        <DataTable align={['left', 'left']} rows={[
          ...NAMES_DEAL, ...NAMES_YEAR,
          [METRICS.map((m) => m.key).join(', '), 'Every built-in figure, by its name. Percents are ratios here (0.15 for 15%).'],
          ['equity, distributed, debt, exit_value, stabilized_value, npv', 'Dollar totals for the whole deal'],
        ].map(([n, w]) => [<code key={n} className="uw-formula" style={{ whiteSpace: 'normal' }}>{n}</code>, w])} />
        <div style={HINT}>Your own numbers can be used in both places.</div>
      </Section>
    </div>
  );
}
