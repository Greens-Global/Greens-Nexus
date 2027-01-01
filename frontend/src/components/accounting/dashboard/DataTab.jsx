import { Fragment, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { SkeletonBlocks } from '../../AsyncState';
import { EmptyBox, card, input } from './Bits';
import { useDash } from './DashContext';
import { BarSearchSlot, EntityPicker, TableNote } from '../reportControls';
import NewButton from '../../NewButton';
import { DateField } from '../../../tasks/components';
import HoldButton, { HOLD_RECORD_MS } from '../../../ui/HoldButton';
import { fmtMDY } from '../../../accounting/dashboard/model/months';
import { scheduleProblem } from '../../../accounting/dashboard/model/capital';
import LoadingButton from '../../../ui/LoadingButton';
import { loanLedgerLines } from './capitalExplanations';
import { EdgeTable } from '../columnEdges';

const LinesPanel = lazy(() => import('../LinesPanel'));


// Accounting -> Data. The figures the ledger does not carry: loans and
// covenants, brokerage holdings, partner capital, cap
// rates, the close checklist, the filing calendar and close history. One grid
// per table; a row saves when you leave a field. Editors and up.
//
// Sep 30 (Neil, call of 09/29): Loans replaces the loans spreadsheet. A loan
// is set up once with its number, kind (external, intercompany, given) and
// GL account; with "Balance from" set to Ledger the principal is read from
// Intacct as of the month shown and cannot be typed. Rate and maturity are
// typed, and the rate is fixed or variable.
//
// Oct 7: no browser dialogs - a row that cannot save says why in a line under
// it (a schedule that is not JSON, or the server's answer), and Delete is a
// press and hold on the row (11/12/2026). Headers and buttons in Title Case.
//
// 01/01/2027 (the dashboards' code review): a NEW row saves with its own Save
// button - it used to save on the first field left, so the rest of it was lost
// and a quick second field made a second row. On a saved row one save runs at
// a time, and what was typed meanwhile is kept and saved after it.
//
// 12/06/2026 (Accounting UI pass, step 1 - One Page Frame): the grids are
// plain underlined tabs (the Loans look, `.acct-tabs`), with Seed Defaults,
// "+ New" (the house create button; it was "Add Row" inside the grid) and the
// ledger search at the right end of the same line. A screen of one grid
// (Investments) has its one-line description there instead.

const GRIDS = [
  { id: 'loans', title: 'Loans', table: 'fin_loans', key: 'loans', desc: 'Every loan - external, intercompany, and loans given - set up once: loan number, lender, entity, and the GL account the principal sits on. With Balance from set to Ledger, the balance is read from Intacct as of the month shown; rate, fixed or variable, maturity, monthly principal and interest, DSCR and the covenant minimum are typed.',
    cols: [['loan_no', 'Loan #', 'text'], ['kind', 'Kind', 'select', ['external', 'intercompany', 'given'], { external: 'External', intercompany: 'Intercompany', given: 'Loan Given' }], ['lender', 'Lender', 'text'], ['entity_code', 'Entity / Property', 'entity'], ['gl_account', 'GL Account', 'text'], ['balance_source', 'Balance From', 'select', ['manual', 'ledger'], { manual: 'Kept by Hand', ledger: 'Ledger' }], ['balance', 'Balance', 'balance'], ['rate_pct', 'Rate %', 'number', '0.01'], ['rate_type', 'Rate', 'select', ['fixed', 'variable'], { fixed: 'Fixed', variable: 'Variable' }], ['maturity', 'Maturity', 'date'], ['monthly_pi', 'Monthly P&I', 'number'], ['dscr', 'DSCR', 'number', '0.01'], ['covenant_min', 'Covenant Min', 'number', '0.01'], ['is_active', 'Active', 'check']],
    blank: () => ({ loan_no: '', kind: 'external', lender: '', entity_code: '', gl_account: '', balance_source: 'ledger', balance: 0, rate_pct: 0, rate_type: 'fixed', maturity: null, monthly_pi: 0, dscr: null, covenant_min: null, is_active: true, notes: '' }) },
  { id: 'holdings', title: 'Investments', table: 'fin_holdings', key: 'holdings', desc: 'Brokerage and money-market holdings at market value. The ledger carries book value; the dashboard shows market value and the unrealized gain.',
    cols: [['entity_code', 'Entity', 'entity'], ['account_label', 'Account', 'text'], ['symbol', 'Symbol', 'text'], ['name', 'Name', 'text'], ['asset_class', 'Class', 'select', ['Equity', 'Equity ETF', 'Treasuries', 'Money Market', 'Bonds']], ['quantity', 'Qty', 'number', '0.0001'], ['cost', 'Cost', 'number'], ['market_value', 'Market Value', 'number'], ['prior_value', 'Prior Month Value', 'number'], ['valued_at', 'Valued', 'date']],
    blank: () => ({ entity_code: '', account_label: '', symbol: '', name: '', asset_class: 'Equity', quantity: 0, cost: 0, market_value: 0, prior_value: 0, valued_at: null }) },
  { id: 'partners', title: 'Partner Capital', table: 'fin_partner_capital', key: 'partnerCapital', desc: 'Investor classes per entity with capital, ownership share and the scheduled distribution.',
    cols: [['entity_code', 'Entity', 'entity'], ['class_name', 'Class', 'text'], ['capital', 'Capital', 'number'], ['ownership', 'Ownership (0.72 = 72%)', 'number', '0.0001'], ['distribution', 'Distribution per Period', 'number'], ['frequency', 'Frequency', 'select', ['M', 'Q']], ['sort', 'Order', 'number']],
    blank: () => ({ entity_code: '', class_name: '', capital: 0, ownership: 0, distribution: 0, frequency: 'Q', sort: 0 }) },
  { id: 'caprates', title: 'Cap Rates', table: 'fin_cap_rates', key: 'capRates', desc: 'Market cap rate by asset type, used to imply portfolio value from trailing NOI. Give each property entity its asset type in Nexus Accounting, Setup, Entities.',
    cols: [['asset_type', 'Asset Type', 'text'], ['cap_rate', 'Cap Rate (0.0575 = 5.75%)', 'number', '0.0001']], keyOf: (r) => r.asset_type, match: (r) => ({ asset_type: r.asset_type }),
    blank: () => ({ asset_type: '', cap_rate: 0.06 }) },
  { id: 'close', title: 'Close Checklist', table: 'fin_close_tasks', key: 'closeTasks', desc: 'The month-end plan: phase, task, owner, and the business day after period end it is due.',
    cols: [['phase', 'Phase', 'text'], ['title', 'Task', 'text'], ['owner', 'Owner', 'text'], ['day_offset', 'Due Day', 'number'], ['sort', 'Order', 'number'], ['is_active', 'Active', 'check']],
    blank: () => ({ phase: '', title: '', owner: '', day_offset: 1, sort: 99, is_active: true }) },
  { id: 'deadlines', title: 'Filing Calendar', table: 'fin_deadlines', key: 'deadlines', desc: 'Recurring filings and payments. Monthly entries take a day number; dated entries take month/day pairs.',
    cols: [['title', 'Deadline', 'text'], ['owner', 'Owner', 'text'], ['kind', 'Kind', 'select', ['monthly', 'dates']], ['schedule', 'Schedule', 'json'], ['sort', 'Order', 'number'], ['is_active', 'Active', 'check']],
    blank: () => ({ title: '', owner: '', kind: 'dates', schedule: [], sort: 99, is_active: true }) },
  { id: 'history', title: 'Close History', table: 'fin_close_history', key: 'closeHistory', desc: 'The business day each month closed on. The Close tab records it when a month reaches Closed; correct it here.',
    cols: [['period', 'Month (YYYY-MM)', 'text'], ['closed_day', 'Closed on Business Day', 'number']], keyOf: (r) => r.period, match: (r) => ({ period: r.period }),
    blank: () => ({ period: '', closed_day: 7 }) },
];

// Oct 14 (Charmi: "take them out under Tools and under Loan"): Tools > Data no
// longer carries Loans (Loans & Financing is the loan screen) or Investments,
// which opens from the Loans & Financing menu, one grid (`only`). Intercompany
// is read from the ledger (IntercompanyTab.jsx, 12/31/2026). `exclude` drops grids from the full Data screen.
// A grid's description: its first sentence says what the grid is, the rest how it works.
const splitLead = (desc) => { const i = desc.indexOf('. '); return i < 0 ? [desc, ''] : [desc.slice(0, i + 1), desc.slice(i + 2)]; };

export default function DataTab({ only = null, exclude = null }) {
  const { tables, tablesLoading, tablesDown, act, ix } = useDash();
  const grids = GRIDS.filter((g) => (!only || only.includes(g.id)) && !(exclude || []).includes(g.id));
  const [tab, setTab] = useState(grids[0]?.id);
  const [adding, setAdding] = useState(null);     // the new row being typed, in the grid on screen
  const [seeding, setSeeding] = useState(false);
  const [seedProblem, setSeedProblem] = useState('');
  const [lines, setLines] = useState(null);       // a loan's ledger lines, open on the right
  const def = grids.find((g) => g.id === tab) || grids[0];
  if (!def) return null;
  const seed = async () => {
    setSeeding(true);
    setSeedProblem('');
    try { await act('seed'); } catch (e) { setSeedProblem(e?.message || 'Could not seed the defaults.'); } finally { setSeeding(false); }
  };
  // What the grid is stays on the line; how it works is one link away (Neil,
  // 12/06/2026 plan, step 3 - it was one paragraph over every grid).
  const [what, more] = splitLead(def.desc);
  const how = `${more ? `${more} ` : ''}Edits save when you leave a field; a new row saves with its Save button.`;
  const ready = !tablesLoading && !tablesDown;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="acct-tabs-row">
        {grids.length > 1 ? (
          <div className="scroll-tabs acct-tabs" role="tablist" aria-label="Reference Data">
            {grids.map((g) => <button key={g.id} type="button" role="tab" aria-selected={g.id === def.id} onClick={() => { setTab(g.id); setAdding(null); }}>{g.title}</button>)}
          </div>
        ) : <TableNote key={def.id} className="acct-tabs-lead" how={how}>{what}</TableNote>}
        <div className="acct-tabs-actions">
          {!only && <button type="button" className="secondary-btn" style={{ fontSize: 13, height: 30, padding: '0 12px' }} disabled={seeding || !tables} onClick={seed}>{seeding ? 'Seeding...' : 'Seed Defaults'}</button>}
          {ready && <NewButton items={[{ key: 'row', label: `${def.title} Row` }]} onPick={() => setAdding(def.blank())} style={{ fontSize: 13, height: 30, padding: '0 12px' }} />}
          <BarSearchSlot />
        </div>
      </div>
      {seedProblem ? <div role="alert" style={{ fontSize: 12, color: 'var(--bad-fg, #dc2626)' }}>{seedProblem}</div> : null}
      {grids.length > 1 && <TableNote key={`note-${def.id}`} how={how} style={{ margin: 0 }}>{what}</TableNote>}
      {/* A failed read is never an empty grid to fill in (11/12/2026). */}
      {tablesLoading ? <div style={{ ...card, padding: 12 }}><SkeletonBlocks count={5} /></div> : tablesDown ? <EmptyBox title="Could not load" body="The reference data could not be read. Refresh to try again." />
        : <Grid key={def.id} def={def} rows={tables?.[def.key] ?? []} act={act} ix={ix} adding={adding} setAdding={setAdding} canSeed={!only} onLines={setLines} />}
      {lines ? (
        <Suspense fallback={null}>
          <LinesPanel key={lines.key} title={lines.title} caption={lines.caption} queries={lines.queries} report={lines.report} figure={lines.figure} widthsKey="dash-loans" onClose={() => setLines(null)} />
        </Suspense>
      ) : null}
    </div>
  );
}

function Grid({ def, rows, act, ix, adding, setAdding, canSeed, onLines }) {
  // Confirmed by holding the row's Delete (11/12/2026, Hold to confirm) - never a browser dialog.
  const remove = (r) => act('row-delete', { table: def.table, match: def.match ? def.match(r) : { id: r.id } });
  return (
    <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
      <div className="req-table-wrapper" style={{ overflowX: 'auto' }}>
        <EdgeTable edges="data-tab" className="req-table">
          <thead><tr>{def.cols.map((c) => <th key={c[0]}>{c[1]}</th>)}<th style={{ width: 36 }} /></tr></thead>
          <tbody>
            {rows.map((r) => <EditRow key={def.keyOf ? def.keyOf(r) : r.id} def={def} row={r} act={act} ix={ix} onDelete={() => remove(r)} onLines={onLines} />)}
            {adding ? <EditRow def={def} row={adding} isNew act={act} ix={ix} onSaved={() => setAdding(null)} onDelete={() => setAdding(null)} /> : null}
            {!rows.length && !adding ? <tr><td colSpan={def.cols.length + 1} style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>{canSeed ? 'Nothing here yet. Start a row with New, or bring in the standard set with Seed Defaults.' : 'Nothing here yet. Start a row with New.'}</td></tr> : null}
          </tbody>
        </EdgeTable>
      </div>
    </div>
  );
}

const REQUIRED = ['lender', 'class_name', 'asset_type', 'title', 'period', 'account_label'];

function EditRow({ def, row, isNew, act, ix, onSaved, onDelete, onLines }) {
  const [draft, setDraft] = useState(row);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');     // why the row did not save, shown under it
  const last = useRef(JSON.stringify(row));
  const base = useRef(row);                       // the row as last read: what a field is "edited" against
  const sent = useRef(null);                      // the row a running save carries
  const waiting = useRef(null);                   // what to save once it is done
  useEffect(() => {
    const was = base.current, went = sent.current;
    base.current = row;
    last.current = JSON.stringify(row);
    // A fresh row takes everything but the fields changed since (or since the running save began).
    setDraft((d) => {
      const next = { ...row };
      for (const k of Object.keys(d)) {
        const v = JSON.stringify(d[k]);
        if (v !== JSON.stringify(was[k]) && !(went && v === JSON.stringify(went[k]))) next[k] = d[k];
      }
      return next;
    });
  }, [row]);
  // Top-level entities only (the dashboard rolls figures up to roots), in the
  // module's one entity picker (Oct 7): number order, searchable by number.
  const roots = useMemo(() => ix.roots.map((e) => ({ ...e, parent_code: '' })), [ix]);

  const save = async (next) => {
    if (sent.current) { waiting.current = next; return false; }
    if (!isNew && JSON.stringify(next) === last.current) return false;
    const blank = isNew && def.cols.find(([k, , t]) => t === 'text' && REQUIRED.includes(k) && !String(next[k] ?? '').trim());
    if (blank) { setProblem(`${blank[1]} is needed - not saved.`); return false; }
    const payload = { ...next };
    delete payload.ledger_balance;
    delete payload.ledger_asof;
    for (const [k, , t] of def.cols) {
      if (t === 'number' || t === 'balance') payload[k] = payload[k] === '' || payload[k] == null ? null : Number(payload[k]);
      if (t === 'date' && !payload[k]) payload[k] = null;
      if (t === 'json' && typeof payload[k] === 'string') { try { payload[k] = JSON.parse(payload[k]); } catch { setProblem('The schedule must be JSON, e.g. [[4,15],[6,15]] - not saved.'); return false; } }
    }
    const wrong = def.id === 'deadlines' ? scheduleProblem(payload.kind, payload.schedule ?? []) : '';
    if (wrong) { setProblem(`${wrong} Not saved.`); return false; }
    sent.current = next;
    setSaving(true);
    setProblem('');
    let ok = false;
    try { await act('row-save', { table: def.table, row: payload }); ok = true; }
    catch (e) { setProblem(e?.message || 'Could not save the row.'); }
    finally { setSaving(false); sent.current = null; }
    const then = waiting.current;
    waiting.current = null;
    if (then && !isNew) save(then);
    return ok;
  };
  // Leaving a field saves a row that exists; a new one waits for its Save button.
  const leave = () => { if (!isNew) save(draft); };
  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const setAndSave = (k, v) => { const next = { ...draft, [k]: v }; setDraft(next); if (!isNew) save(next); };
  const style = { ...input, width: '100%', boxSizing: 'border-box', opacity: saving ? 0.6 : 1 };

  const field = ([k, label, t, extra, names]) => {
    const v = draft[k];
    switch (t) {
      case 'check': return <input type="checkbox" checked={!!v} onChange={(e) => setAndSave(k, e.target.checked)} aria-label={label} />;
      case 'entity': return <EntityPicker entities={roots} value={v ?? ''} onChange={(code) => setAndSave(k, code)} noneLabel="None" ariaLabel={label} active={false} disabled={saving} style={{ width: '100%', maxWidth: 'none' }} />;
      case 'select': return <select value={v ?? ''} onChange={(e) => setAndSave(k, e.target.value)} aria-label={label} style={style}>{extra.map((o) => <option key={o} value={o}>{names?.[o] || o}</option>)}</select>;
      case 'balance': {
        // A ledger-sourced loan shows the figure the ledger gave as of the month shown; only a hand-kept one is typed.
        if (draft.balance_source === 'ledger') {
          const has = draft.ledger_balance != null;
          const hint = has ? `From the ledger as of ${draft.ledger_asof ? fmtMDY(String(draft.ledger_asof).slice(0, 10)) : 'the month shown'}` : draft.gl_account ? 'No balance on that account in this entity yet' : 'Give the loan its GL account';
          const words = has ? Number(draft.ledger_balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : draft.gl_account ? 'Not on the ledger' : 'Needs a GL account';
          // A posted figure opens the lines behind it (the saved row's, not a draft's).
          const drill = has && onLines ? loanLedgerLines(row) : null;
          return (
            <span aria-label={label} title={hint} style={{ display: 'block', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: has ? 'var(--text-primary)' : 'var(--text-muted)', fontSize: 13 }}>
              {drill ? <button type="button" className="acct-drill" title={`${hint} - see the ledger lines behind it`} onClick={() => onLines(drill)}>{words}</button> : words}
            </span>
          );
        }
        return <input type="number" step="0.01" value={v == null ? '' : String(v)} onChange={(e) => set(k, e.target.value)} onBlur={leave} aria-label={label} style={{ ...style, textAlign: 'right' }} />;
      }
      case 'json': return <input value={typeof v === 'string' ? v : JSON.stringify(v ?? [])} onChange={(e) => set(k, e.target.value)} onBlur={leave} placeholder="monthly: [1] · dates: [[4,15],[6,15]]" aria-label={label} style={{ ...style, fontFamily: 'monospace' }} />;
      case 'number': return <input type="number" step={extra ?? '0.01'} value={v == null ? '' : String(v)} onChange={(e) => set(k, e.target.value)} onBlur={leave} aria-label={label} style={{ ...style, textAlign: 'right' }} />;
      // The house date box (11/11/2026 Accounting pass, picture 11): a pick saves, as a select does.
      case 'date': return <span style={{ ...style, display: 'flex', alignItems: 'center' }}><DateField value={v ? String(v).slice(0, 10) : ''} onChange={(picked) => setAndSave(k, picked || null)} placeholder="MM/DD/YYYY" title={label} style={{ width: '100%' }} /></span>;
      default: return <input value={v ?? ''} onChange={(e) => set(k, e.target.value)} onBlur={leave} onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }} aria-label={label} style={style} />;
    }
  };
  return (
    <Fragment>
      <tr style={isNew ? { background: 'var(--wk-brand-tint, #e8ecfd)' } : undefined}>
        {def.cols.map((c) => <td key={c[0]} style={{ padding: '4px 6px' }}>{field(c)}</td>)}
        <td style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>
          {isNew ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <LoadingButton className="primary-btn" style={{ fontSize: 12, padding: '4px 10px' }} onClick={async () => ((await save(draft)) ? () => onSaved?.() : false)}>Save</LoadingButton>
            <button type="button" className="icon-btn" aria-label="Delete row" onClick={onDelete} style={{ padding: 4, color: 'var(--text-muted)' }}><Trash2 size={13} /></button>
            </div>
          ) : (
            // A saved row is deleted for everyone: press and hold (HoldButton says why a refusal failed).
            <HoldButton label="Delete" ariaLabel="Delete row" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS} onConfirm={onDelete} fallbackMessage="Delete this row? This cannot be undone." />
          )}
        </td>
      </tr>
      {problem && (
        <tr>
          <td colSpan={def.cols.length + 1} role="alert" style={{ padding: '2px 8px 6px', fontSize: 12, color: 'var(--bad-fg, #dc2626)' }}>{problem}</td>
        </tr>
      )}
    </Fragment>
  );

}
