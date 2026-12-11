// Scenarios: the same deal run more than one way, side by side. The base
// case is the one the deals list and Compare read; any scenario can be
// opened, renamed, noted, made the base case or removed.
import { useMemo, useState } from 'react';
import { dialog } from '../../ui/dialog';
import { STRATEGIES, applyStrategy, strategiesFor } from '../engine/strategies';
import { Figure } from '../charts';
import { MenuButton, Pick, Section } from '../ui';
import { compareSpec } from '../viz/specs';
import { HINT, TONE, count, money, mult, pct, problemOf, verdictTone, verdictWords, when } from '../lib';
import { signedFixed } from '../../lib/numberText';

const ROWS = [
  ['Purchase Price', (h) => money(h.price), 'price'],
  ['Total Cost', (h) => money(h.totalCost), 'totalCost'],
  ['Equity Needed', (h) => money(h.equity), 'equity'],
  ['Year 1 NOI', (h) => money(h.noiY1), 'noiY1'],
  ['Stabilized NOI', (h) => money(h.stabilizedNoi), 'stabilizedNoi'],
  ['Going-In Cap Rate', (h) => pct(h.capIn, 2), 'capIn'],
  ['Yield on Cost', (h) => pct(h.yoc, 2), 'yoc'],
  ['Levered IRR', (h) => pct(h.leveredIrr), 'leveredIrr'],
  ['Unlevered IRR', (h) => pct(h.unleveredIrr), 'unleveredIrr'],
  ['Equity Multiple', (h) => mult(h.equityMultiple), 'equityMultiple'],
  ['Profit', (h) => money(h.profit), 'profit'],
  ['Lowest DSCR', (h) => mult(h.dscrMin), 'dscrMin'],
  ['Rentable Sq Ft', (h) => count(h.nrsf), 'nrsf'],
  ['Hold', (h) => (h.holdYears ? `${h.holdYears} years` : '-'), 'holdYears'],
];
// The figures worth seeing as a picture, one at a time.
const PICTURED = [
  { key: 'leveredIrr', label: 'Levered IRR', fmt: 'pct' },
  { key: 'equityMultiple', label: 'Equity Multiple', fmt: 'x' },
  { key: 'profit', label: 'Profit', fmt: 'money' },
  { key: 'equity', label: 'Equity Needed', fmt: 'money' },
  { key: 'stabilizedNoi', label: 'Stabilized NOI', fmt: 'money' },
  { key: 'yoc', label: 'Yield on Cost', fmt: 'pct' },
  { key: 'totalCost', label: 'Total Cost', fmt: 'money' },
];
// How a figure differs from the base case, in words.
function versus(key, h, base) {
  const a = h?.[key]; const b = base?.[key];
  if (typeof a !== 'number' || typeof b !== 'number' || Math.abs(a - b) < 1e-9) return '';
  const d = a - b; const sign = d > 0 ? '+' : '-';
  if (['capIn', 'yoc', 'leveredIrr', 'unleveredIrr'].includes(key)) return `${signedFixed(d * 100, 1)} pts`;
  if (['equityMultiple', 'dscrMin'].includes(key)) return `${signedFixed(d, 2)}x`;
  if (key === 'holdYears') return `${sign}${Math.abs(d)} yr`;
  if (key === 'nrsf') return `${sign}${count(Math.abs(d))}`;
  return `${sign}${money(Math.abs(d), { compact: true })}`;
}

export default function ScenariosTab({ model, scenarios, canEdit, addScenario, switchTo, saveScenarioMeta, makeBase, removeScenario, replace, onTab, toastOk, toastErr }) {
  const [busy, setBusy] = useState('');
  const [pictured, setPictured] = useState('leveredIrr');
  const base = scenarios.find((s) => s.isBase) || scenarios[0];
  const picture = useMemo(() => {
    const def = PICTURED.find((d) => d.key === pictured) || PICTURED[0];
    return compareSpec(scenarios.map((s) => ({ label: s.name, value: s.results?.[def.key] })), { title: `${def.label} by scenario`, fmt: def.fmt, color: 's1' });
  }, [scenarios, pictured]);
  const guard = (key, fn) => async () => {
    setBusy(key);
    try { await fn(); } catch (e) { toastErr?.(problemOf(e)); } finally { setBusy(''); }
  };
  const rename = (s) => guard(s.id, async () => {
    const name = await dialog.prompt('What should this scenario be called?', { title: 'Rename Scenario', defaultValue: s.name, confirmText: 'Rename', required: true });
    if (name && name.trim() !== s.name) await saveScenarioMeta(s.id, { name: name.trim() });
  })();
  const note = (s) => guard(s.id, async () => {
    const text = await dialog.prompt('What is different about this scenario?', { title: s.name, defaultValue: s.note || '', confirmText: 'Save', multiline: true });
    if (text !== null && text !== (s.note || '')) await saveScenarioMeta(s.id, { note: text.trim() });
  })();
  const duplicate = (s) => guard(s.id, async () => {
    const name = await dialog.prompt('Name the copy.', { title: 'Duplicate Scenario', defaultValue: `${s.name} - Copy`, confirmText: 'Create', required: true });
    if (!name) return;
    await addScenario(name.trim(), s.isOpen ? undefined : s.model);
    toastOk?.(`${name.trim()} created`);
  })();
  const remove = (s) => dialog.confirm(`Remove the scenario "${s.name}"? Its numbers are deleted and cannot be brought back.`, {
    title: 'Remove Scenario', confirmText: 'Hold to Remove', hold: true, danger: true,
    onConfirm: async () => { await removeScenario(s.id); toastOk?.(`${s.name} removed`); },
  });
  const run = (key) => guard(key, async () => {
    const out = applyStrategy(key, model);
    if (!out) return;
    if (!canEdit) { replace(out.model); toastOk?.(`${out.name}, shown here only. Nothing is saved.`); onTab('returns'); return; }
    await addScenario(out.name, out.model);
    toastOk?.(`Scenario added: ${out.name}`);
  })();
  const offered = strategiesFor(model);

  return (
    <div className="uw-split">
      <div style={{ minWidth: 0, maxWidth: '100%' }}>
      <Section first title="Side by Side" hint="Each column is a scenario. The small line under a figure is how far it is from the base case.">
        <div className="uw-scroll">
          <table className="uw-grid" style={{ minWidth: 0 }}>
            <thead>
              <tr>
                <th />
                {scenarios.map((s) => (
                  <th key={s.id} style={{ verticalAlign: 'bottom', minWidth: 150 }}>
                    <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end', alignItems: 'center' }}>
                      <button type="button" className="uw-link" disabled={s.isOpen} onClick={() => switchTo(s.id)}
                        style={{ color: 'var(--ink)', fontSize: 'var(--fs-body)', fontWeight: 700, whiteSpace: 'normal', textAlign: 'right' }} title={s.isOpen ? 'On screen now' : 'Open this scenario'}>
                        {s.name}
                      </button>
                      <MenuButton iconOnly ariaLabel={`Actions for ${s.name}`} disabled={busy === s.id} items={[
                        !s.isOpen && { key: 'open', label: 'Open', onPick: () => switchTo(s.id) },
                        canEdit && { key: 'rename', label: 'Rename...', onPick: () => rename(s) },
                        canEdit && { key: 'note', label: s.note ? 'Edit Note...' : 'Add a Note...', onPick: () => note(s) },
                        canEdit && { key: 'dup', label: 'Duplicate...', onPick: () => duplicate(s) },
                        canEdit && !s.isBase && { key: 'base', label: 'Make This the Base Case', hint: 'The deals list and Compare read it', sep: true, onPick: guard(s.id, async () => { await makeBase(s.id); toastOk?.(`${s.name} is the base case`); }) },
                        canEdit && !s.isBase && scenarios.length > 1 && { key: 'rm', label: 'Remove...', sep: true, onPick: () => remove(s) },
                      ]} />
                    </div>
                    <div style={{ fontWeight: 400 }}>{[s.isBase ? 'Base case' : '', s.isOpen ? 'on screen' : ''].filter(Boolean).join(', ') || ' '}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr className="is-total">
                <td>Verdict</td>
                {scenarios.map((s) => <td key={s.id} style={{ color: verdictTone(s.results.verdict), whiteSpace: 'normal' }}>{verdictWords(s.results.verdict, s.results.targetPrice)}</td>)}
              </tr>
              {ROWS.map(([label, fmt, key]) => (
                <tr key={key}>
                  <td>{label}</td>
                  {scenarios.map((s) => {
                    const d = s.isBase ? '' : versus(key, s.results, base?.results);
                    return <td key={s.id}>{fmt(s.results)}{d && <div style={{ ...HINT, fontSize: 'var(--fs-meta)' }}>{d}</div>}</td>;
                  })}
                </tr>
              ))}
              <tr className="is-quiet">
                <td>To Check</td>
                {scenarios.map((s) => <td key={s.id} style={s.results.warnings ? { color: TONE.bad } : undefined}>{s.results.warnings ? count(s.results.warnings) : 'Nothing'}</td>)}
              </tr>
              <tr className="is-quiet">
                <td>Last Changed</td>
                {scenarios.map((s) => <td key={s.id} style={{ whiteSpace: 'normal' }}>{s.updatedByName ? `${s.updatedByName}, ` : ''}{when(s.updatedAt)}</td>)}
              </tr>
            </tbody>
          </table>
        </div>
        {scenarios.length > 1 && (
          <div style={{ marginTop: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
              <span style={{ fontSize: 'var(--fs-body)', fontWeight: 600 }}>One Figure, Every Scenario</span>
              <Pick value={pictured} options={PICTURED} ariaLabel="Figure to compare" onChange={setPictured} style={{ width: 180 }} />
            </div>
            <Figure spec={picture} maxWidth={640} empty="No scenario has this figure yet." />
          </div>
        )}
        {scenarios.some((s) => s.note) && (
          <div style={{ marginTop: 12 }}>
            {scenarios.filter((s) => s.note).map((s) => (
              <div key={s.id} style={{ borderTop: '1px solid var(--line)', padding: '8px 0', fontSize: 'var(--fs-body)' }}><b>{s.name}.</b> {s.note}</div>
            ))}
          </div>
        )}
      </Section>
      </div>

      <div>
      <Section first title="Try a Strategy" hint={canEdit ? 'Each one makes a new scenario from the one on screen and opens it. The one you are on is left as it is.' : 'Each one changes the numbers on your screen only. Nothing is saved.'}>
        <div style={{ marginTop: 6 }}>
          {offered.map((s) => (
            <div key={s.key} style={{ display: 'flex', gap: 16, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '10px 0' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 'var(--fs-body)', fontWeight: 600 }}>{s.label}</div>
                <div style={HINT}>{s.hint}</div>
              </div>
              <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => run(s.key)}>{canEdit ? 'Make Scenario' : 'Show Me'}</button>
            </div>
          ))}
          {offered.length < STRATEGIES.length && <div style={{ ...HINT, borderTop: '1px solid var(--line)', paddingTop: 8 }}>Phasing strategies appear once there is more than one phase to build; the debt one needs a loan.</div>}
        </div>
      </Section>
      </div>
    </div>
  );
}
