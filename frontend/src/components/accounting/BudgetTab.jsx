import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Save } from 'lucide-react';
import { api, withFreshReads } from '../../api';
import Amount, { Figure, formatAmount, parseAmountInput } from './Amount';
import { setInlineDirty } from '../../lib/dialogGuard';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import { BarMore, BarSummary, ColumnResizer, ControlBar, EntityPicker, ExportMenu, SyncButton, ValueStepper, control, entityOptions } from './reportControls';
import { useColumnWidths, useFitHeight } from './tableHooks';
import { headStyle } from './columnStyles';
import LinesPanel from './LinesPanel';
import { ExplainFigure, useExplainPanel } from './ExplainPanel';
import { bvaTotalExplain, budgetExplain, pctExplain, varianceExplain } from './budgetExplain';
import { useTableSync } from './tableSync';
import { useAccountingPrefs } from './prefs';
import { downloadCsv, iso } from './reportModel';
import { formatDateTime } from '../../lib/datetime';
import { useNameResolver } from '../../lib/useNameResolver';
import { dialog } from '../../ui/dialog';
import { MONTHS, actualsByAccount, budgetVsActual, copyActuals, gridTotals, pctText, rowTotal } from './budgetModel';
import { intacctBudgetFile } from './budgetExport';

// Accounting > Budget (Charmi and Neil, 10/01: "add a budget - open and
// edit"). One entity, one year: every P&L account by month, editable in
// place, saved to the accounting app (contract B1/B2 through the backend).
// "Copy From Last Year's Actuals" fills the grid from the ledger's by-month
// buckets; "Copy From Intacct Budget" takes the budget as pulled from
// Intacct when there is one. Budget vs Actual (contract B3) is computed
// here from the saved budget and the same buckets - Actual, Budget,
// Variance $ and Variance %, year to date through a month.
//
// Until the accounting app ships the budgets route it answers 404, which
// the backend passes on as 501: the tab says so and nothing else breaks.
//
// Call of 10/27 with Charmi, item 17 ("everything should have the drill down
// option ... make sure this is also all resizable"): every Actual on Budget vs
// Actual opens the ledger lines behind it on the right (LinesPanel - year
// start through the month picked, this entity; Open in Reports for the
// General Ledger), the budget still on screen; the Total, the lines of every
// account with an Actual. Budget and Variance are the plan, not ledger
// postings - they have no lines to open. The columns of both tables drag wider or narrower,
// the widths kept per person.
//
// 12/10/2026 (Neil: "It's critical we can drill down everything and see how
// these numbers are calculated"): on Budget vs Actual the Budget opens the
// months entered behind it, Variance $ the Actual (its lines) less the
// Budget, Variance % its division (budgetExplain.js). The Budget grid's own
// cells stay plain - they ARE the entered figures, typed right there.

const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const th = { textAlign: 'right', padding: '6px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--border-color)', position: 'sticky', top: 0, background: 'var(--bg-card)' };
const td = { padding: '2px 4px', borderBottom: '1px solid var(--border-color)', fontVariantNumeric: 'tabular-nums' };
const cellInput = { ...control, width: 104, textAlign: 'right', padding: '3px 6px', height: 26, fontSize: 13 };
// A cell reads 12,345.00 at rest and the plain number while it is being typed in.
const shown = (v) => (v ? formatAmount(v) : '');
const typed = (v) => (v ? v.toFixed(2) : '');
const SOURCE = { nexus: 'Saved in Nexus', intacct: 'As pulled from Intacct', none: 'Nothing saved yet - zeros' };

export default function BudgetTab({ canEdit = false }) {
  const nameOf = useNameResolver();
  const [entities, setEntities] = useState(null);
  const [location, setLocation] = useState('');
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [data, setData] = useState(null);          // what the accounting app holds
  const [rows, setRows] = useState([]);            // the grid as edited
  const [dirty, setDirty] = useState(false);
  const [state, setState] = useState({ loading: false, error: '', notReady: false });
  const [view, setView] = useState('grid');        // grid | bva
  const [through, setThrough] = useState(() => new Date().getMonth() + 1);
  const [actuals, setActuals] = useState(null);    // Map for the Budget vs Actual view
  const [actualsError, setActualsError] = useState('');
  const [busy, setBusy] = useState('');
  const seq = useRef(0);
  const rowsNow = useRef(rows);
  rowsNow.current = rows;
  // Historical (H) entities follow the person's Customize choice elsewhere in the module.
  const [prefs, setPrefs] = useAccountingPrefs();
  // Export Intacct Import File (item 43): the panel, the budget ID typed
  // (remembered per viewer), and what stops the file.
  const [intacct, setIntacct] = useState(null);    // null | { problems: [] }
  const [budgetId, setBudgetId] = useState(() => prefs.intacctBudgetId || '');

  useEffect(() => {
    let alive = true;
    api.getAccountingLocations().then((d) => {
      if (!alive) return;
      const list = (d?.entities || []).filter((e) => e.code);
      setEntities(list);
      // The first entity in number order (historical ones aside), as the picker lists them.
      setLocation((cur) => cur || entityOptions(list)[0]?.code || list[0]?.code || '');
    }).catch(() => { if (alive) setEntities([]); });
    return () => { alive = false; };
  }, []);

  const load = useCallback((loc, y) => {
    if (!loc) return;
    const mine = ++seq.current;
    setState({ loading: true, error: '', notReady: false });
    return api.getAccountingBudget(loc, y).then((d) => {
      if (mine !== seq.current) return;
      setData(d);
      setRows((d.rows || []).map((r) => ({ ...r, months: [...r.months] })));
      setDirty(false);
      setState({ loading: false, error: '', notReady: false });
    }).catch((e) => {
      if (mine !== seq.current) return;
      setData(null);
      setRows([]);
      setState({ loading: false, error: e?.status === 501 ? '' : (e?.message || 'Could not load the budget.'), notReady: e?.status === 501 });
    });
  }, []);
  useEffect(() => { load(location, year); }, [location, year, load]);

  // Unsaved edits: another entity or year asks first, and leaving the module
  // asks through the app-wide guard (lib/dialogGuard.js).
  useEffect(() => { setInlineDirty('budget', dirty, { labels: ['Budget'] }); return () => setInlineDirty('budget', false); }, [dirty]);
  const unlessDirty = (go) => {
    if (!dirty) { go(); return; }
    dialog.confirm('Your budget changes are not saved. Discard them?', { title: 'Unsaved Budget', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true })
      .then((ok) => { if (ok) go(); });
  };

  // Actuals for the year (Budget vs Actual) - read once per entity and year.
  // A Sync (actualsTick) reads them again with the table left on screen.
  const [actualsTick, setActualsTick] = useState(0);
  const [actualsBusy, setActualsBusy] = useState(false);
  const lastActualsTick = useRef(0);
  useEffect(() => {
    if (view !== 'bva' || !location) return;
    let alive = true;
    const quiet = actualsTick !== lastActualsTick.current;
    lastActualsTick.current = actualsTick;
    setActualsError('');
    if (quiet) setActualsBusy(true); else setActuals(null);
    const read = () => api.getAccountingBuckets({ from: `${year}-01-01`, to: `${year}-12-31`, by: 'month', location });
    (quiet ? withFreshReads(read) : read())
      .then((d) => { if (alive) setActuals(actualsByAccount(d?.rows || [], year)); })
      // Said, never shown as zeros: an account with nothing read looked 100% under budget.
      .catch((e) => { if (alive) setActualsError(`The actuals could not be read${e?.message ? ` - ${e.message}` : ''}. ${quiet ? 'The figures below are from before. ' : ''}Press Refresh to try again.`); })
      .finally(() => { if (alive) setActualsBusy(false); });
    return () => { alive = false; };
  }, [view, location, year, actualsTick]);
  // 10/23 meeting, item 13: Sync reads the table on screen again - the budget,
  // or the actuals of Budget vs Actual - and nothing else. Not over unsaved
  // budget edits: those would be lost, so Save comes first.
  const ts = useTableSync(useCallback(() => {
    if (view === 'bva') { setActualsTick((n) => n + 1); return undefined; }
    if (dirty) return undefined;
    return load(location, year);
  }, [view, location, year, load, dirty]));
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);   // item 05: the grid scrolls inside its own box

  const totals = useMemo(() => gridTotals(rows), [rows]);
  const gridCols = useColumnWidths('budget-grid', {}, { min: 60 });
  const bvaCols = useColumnWidths('budget-bva', {}, { min: 60 });
  const gridHead = (key, label, extra = null) => <th key={key} style={{ ...th, ...headStyle(gridCols.width(key), { position: 'sticky', ...(extra || {}) }) }}>{label}<ColumnResizer {...gridCols.resizer(key, label)} /></th>;
  const bvaHead = (key, label, extra = null) => <th key={key} style={{ ...th, ...headStyle(bvaCols.width(key), { position: 'sticky', ...(extra || {}) }) }}>{label}<ColumnResizer {...bvaCols.resizer(key, label)} /></th>;
  const bva = useMemo(() => (actuals ? budgetVsActual(rows, actuals, through) : null), [rows, actuals, through]);
  const entityName = entities?.find((e) => e.code === location)?.name || location;
  // The lines behind an Actual: the year to the end of the month picked.
  const [lines, setLines] = useState(null);   // { key, title, caption, queries, report }
  const [explainOpen, explainPanel, explainClose] = useExplainPanel({ widthsKey: 'budget' });
  const explain = (ex) => { setLines(null); explainOpen(ex); };
  const xctx = { year, through: bva?.through || through, location, entityName };
  const budgetRowOf = (code) => rows.find((x) => x.accountNo === code);
  const drillActual = (accountNo, title) => {
    explainClose();
    const m = bva?.through || through;
    const span = { from: `${year}-01-01`, to: `${year}-${String(m).padStart(2, '0')}-${String(new Date(year, m, 0).getDate()).padStart(2, '0')}`, book: 'accrual', location };
    const accounts = accountNo ? [accountNo] : (bva?.rows || []).filter((r) => r.actual).map((r) => r.accountNo);
    if (!accounts.length) return;
    setLines({
      key: `${accountNo || 'total'}-${location}-${year}-${m}`,
      title: accountNo ? `${accountNo} ${title}` : 'Actual - every account',
      caption: `${entityName} · Jan - ${MONTHS[m - 1]} ${year}`,
      queries: accounts.map((account) => ({ account, ...span })),
      report: accountNo ? { account: accountNo, accountName: title, from: span.from, to: span.to, book: 'accrual', entity: location } : null,
    });
  };

  const setCell = (i, m, text) => {
    const v = parseAmountInput(text);
    setRows((cur) => cur.map((r, idx) => (idx === i ? { ...r, months: r.months.map((x, mi) => (mi === m ? (v == null ? 0 : v) : x)) } : r)));
    setDirty(true);
  };

  async function save() {
    setBusy('save');
    const sent = rows;
    const mine = seq.current;
    try {
      const d = await api.saveAccountingBudget({ location, year, rows: sent.map((r) => ({ accountNo: r.accountNo, months: r.months })) });
      if (mine !== seq.current) { setBusy(''); return; }      // another entity or year is on screen now
      setData(d);
      // What was typed while it saved stays, unsaved (review, 01/01/2027).
      const was = new Map(sent.map((r) => [r.accountNo, r.months]));
      const now = new Map(rowsNow.current.map((r) => [r.accountNo, r.months]));
      const typed = (no, m) => now.has(no) && now.get(no)[m] !== was.get(no)?.[m];
      setRows((d.rows || []).map((r) => ({ ...r, months: r.months.map((v, m) => (typed(r.accountNo, m) ? now.get(r.accountNo)[m] : v)) })));
      setDirty([...now.keys()].some((no) => now.get(no).some((_, m) => typed(no, m))));
    } catch (e) { await dialog.alert(e?.message || 'Could not save the budget.', { title: 'Budget' }); }
    setBusy('');
  }

  async function copyLastYear() {
    if (dirty && !await dialog.confirm('Replace the grid with last year\'s actuals? Unsaved edits are lost.', { title: 'Copy From Last Year', confirmText: 'Replace' })) return;
    setBusy('actuals');
    try {
      const d = await api.getAccountingBuckets({ from: `${year - 1}-01-01`, to: `${year - 1}-12-31`, by: 'month', location });
      const a = actualsByAccount(d?.rows || [], year - 1);
      if (!a.size) { await dialog.alert(`Nothing posted for ${entityName} in ${year - 1}.`, { title: 'Copy From Last Year' }); }
      else { setRows((cur) => copyActuals(cur, a)); setDirty(true); }
    } catch (e) { await dialog.alert(e?.message || 'Could not read last year\'s actuals.', { title: 'Copy From Last Year' }); }
    setBusy('');
  }

  async function copyIntacct() {
    if (dirty && !await dialog.confirm('Replace the grid with the Intacct budget? Unsaved edits are lost.', { title: 'Copy From Intacct', confirmText: 'Replace' })) return;
    setBusy('intacct');
    try {
      const d = await api.getAccountingBudget(location, year, 'intacct');
      if (d?.source !== 'intacct' || !(d.rows || []).some((r) => r.months.some((v) => v))) {
        await dialog.alert(`No Intacct budget was pulled for ${entityName} in ${year}.`, { title: 'Copy From Intacct' });
      } else {
        const byCode = new Map(d.rows.map((r) => [r.accountNo, r]));
        setRows((cur) => {
          const seen = new Set();
          const out = cur.map((r) => { seen.add(r.accountNo); const x = byCode.get(r.accountNo); return x ? { ...r, months: [...x.months] } : r; });
          d.rows.filter((r) => !seen.has(r.accountNo)).forEach((r) => out.push({ ...r, months: [...r.months] }));
          return out;
        });
        setDirty(true);
      }
    } catch (e) { await dialog.alert(e?.message || 'Could not read the Intacct budget.', { title: 'Copy From Intacct' }); }
    setBusy('');
  }

  function exportCsv() {
    if (view === 'bva' && !bva) return;
    const stamp = iso(new Date());
    if (view === 'bva' && bva) {
      downloadCsv(`Budget vs Actual - ${entityName} - ${year} through ${MONTHS[bva.through - 1]} - ${stamp}.csv`,
        [['Account', 'Title', 'Actual', 'Budget', 'Variance $', 'Variance %'], ...bva.rows.map((r) => [r.accountNo, r.title, r.actual, r.budget, r.variance, r.pct ?? '']), ['', 'Total', bva.totals.actual, bva.totals.budget, bva.totals.variance, bva.totals.pct ?? '']]);
      return;
    }
    downloadCsv(`Budget - ${entityName} - ${year} - ${stamp}.csv`,
      [['Account', 'Title', ...MONTHS, 'Total'], ...rows.map((r) => [r.accountNo, r.title, ...r.months, rowTotal(r.months)]), ['', 'Total', ...totals.months, totals.total]]);
  }

  function exportIntacct(e) {
    e.preventDefault();
    const file = intacctBudgetFile({ budgetId, location, year, rows, dirty });
    if (file.problems.length) { setIntacct({ problems: file.problems }); return; }
    if (budgetId.trim() !== (prefs.intacctBudgetId || '')) setPrefs({ intacctBudgetId: budgetId.trim() });
    downloadCsv(`Intacct Budget Import - ${location} - ${year} - ${budgetId.trim().replace(/[^A-Za-z0-9._-]+/g, '-')}.csv`, file.lines);
    setIntacct({ problems: [], done: `${(file.lines.length - 1).toLocaleString('en-US')} rows written. Import it in Intacct under General Ledger > Budgets.` });
  }

  if (state.notReady) {
    return (
      <div style={{ ...card, padding: 24, textAlign: 'center' }}>
        <h3 style={{ margin: '0 0 6px', fontSize: 15 }}>Budget</h3>
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 14 }}>Not available yet - the accounting app needs its update. Once it serves budgets, this tab opens the grid for {entityName || 'each entity'} by month.</p>
      </div>
    );
  }

  return (
    <AsyncSection loading={entities === null} skeleton={<SkeletonBlocks count={2} />}>
      <div style={{ display: 'grid', gap: 10 }}>
        {/* Step 2 of the 12/06 plan: one Export at the far right (it was a CSV button and a bare download icon). */}
        <ControlBar style={{ ...card, padding: '8px 10px' }} trailing={(
          <ExportMenu disabled={!rows.length || (view === 'bva' && !bva)} items={[
            { key: 'csv', label: 'CSV', hint: 'The grid on screen, plain values', onPick: exportCsv },
            ...(view === 'grid' ? [{ key: 'intacct', label: 'Intacct Import File', hint: 'A budget file to import in Intacct', onPick: () => setIntacct((v) => (v ? null : { problems: [] })) }] : []),
          ]} />
        )}>
          <EntityPicker entities={entities || []} value={location} onChange={(code) => { if (code !== location) unlessDirty(() => setLocation(code)); }} showHistorical={!!prefs.showHistoricalEntities}
            placeholder={entities?.length ? 'Pick an Entity' : 'No Entities'} disabled={!entities?.length} active={false}
            // The budget's entity is what the screen is about: room for its name (it read "Rajesh & Da...").
            base="An Entity's Name in Full (00000)" />
          <ValueStepper value={year} noun="year" onPrev={() => unlessDirty(() => setYear((y) => y - 1))} onNext={() => unlessDirty(() => setYear((y) => y + 1))} />
          <div className="scroll-tabs" style={{ display: 'flex', gap: 4 }}>
            {[['grid', 'Budget'], ['bva', 'Budget vs Actual']].map(([k, label]) => (
              <button key={k} type="button" onClick={() => setView(k)} aria-pressed={view === k}
                style={{ ...control, cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: view === k ? 700 : 500, border: `1px solid ${view === k ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`, color: view === k ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-secondary)', background: view === k ? 'var(--wk-brand-tint, #e8ecfd)' : 'var(--bg-card)' }}>
                {label}
              </button>
            ))}
          </div>
          {view === 'bva' && (
            <select value={through} onChange={(e) => setThrough(Number(e.target.value))} aria-label="Through month" style={control}>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>Through {m}</option>)}
            </select>
          )}
          {/* Item 02, round 3 (UI test 10/24: two lines at 1100): where the
              budget came from shortens with "..." (full text in the
              tooltip); into More go the two Copy buttons, then that note,
              then Refresh. Export is at the far right. */}
          <div className="acct-bar-end">
            {data && (
              <BarSummary level={3} style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {SOURCE[data.source] || data.source}{data.updatedAt ? ` · ${nameOf(data.updatedBy) || ''} ${formatDateTime(data.updatedAt)}` : ''}
              </BarSummary>
            )}
            {canEdit && view === 'grid' && (
              <>
                <BarMore level={1}>
                <button type="button" className="secondary-btn" disabled={!!busy || !location} onClick={copyLastYear} title="Copy From Last Year's Actuals" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Copy size={13} /> <span className="acct-bar-label">Copy From Last Year&apos;s Actuals</span></button>
                <button type="button" className="secondary-btn" disabled={!!busy || !location} onClick={copyIntacct} title="Copy From Intacct Budget" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Copy size={13} /> <span className="acct-bar-label">Copy From Intacct Budget</span></button>
                </BarMore>
                <button type="button" className="primary-btn" disabled={!!busy || !dirty} onClick={save} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Save size={13} /> {busy === 'save' ? 'Saving...' : dirty ? 'Save' : 'Saved'}</button>
              </>
            )}
            <BarMore level={4}>
            {dirty && view === 'grid'
              ? <button type="button" className="secondary-btn" disabled title="Save your changes first - a Refresh would read the saved budget over them" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }} aria-label="Refresh">Refresh</button>
              : <SyncButton onSync={ts.sync} ledger={view === 'bva'} busy={view === 'bva' ? actualsBusy : state.loading && !!data} syncedAt={ts.syncedAt} />}
            </BarMore>
          </div>
        </ControlBar>

        {intacct && view === 'grid' && (
          <form onSubmit={exportIntacct} aria-label="Export Intacct Import File" style={{ ...card, padding: '10px 12px', display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
                Intacct Budget ID
                <input type="text" value={budgetId} onChange={(e) => setBudgetId(e.target.value)} maxLength={40} placeholder="e.g. 2026 Operating" style={{ ...control, width: 200 }} />
              </label>
              <button type="submit" className="primary-btn" style={{ fontSize: 13 }}>Download File</button>
              <button type="button" className="secondary-btn" onClick={() => setIntacct(null)} style={{ fontSize: 13 }}>Close</button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              One row per account and month for {entityName || 'the entity'} {year}: Budget ID, Account No., Location ID, Period Name (&quot;Month Ended January {year}&quot;), Amount. Months at zero are left out. The layout is provisional until it is matched to the Intacct import template.
            </div>
            {intacct.problems.length > 0 && (
              <div role="alert" style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                <strong>Fix these first - no file was made:</strong>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{intacct.problems.map((p) => <li key={p}>{p}</li>)}</ul>
              </div>
            )}
            {intacct.done && <div role="status" style={{ fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>{intacct.done}</div>}
          </form>
        )}

        {state.error && <div style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>{state.error}</div>}

        <AsyncSection loading={state.loading && !data} skeleton={<SkeletonBlocks count={2} />}>
          {view === 'grid' ? (
            <div className="acct-scroll-box" ref={setBox} data-testid="budget-box" style={{ ...card, ...fit }}>
              {!rows.length ? (
                <p style={{ margin: 0, padding: 24, color: 'var(--text-secondary)', fontSize: 14, textAlign: 'center' }}>
                  {location ? `No income statement accounts came back for ${entityName}.` : 'Pick an entity to open its budget.'}
                </p>
              ) : (
                <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
                  <thead>
                    <tr>
                      {gridHead('account', 'Account', { textAlign: 'left', left: 0, zIndex: 1 })}
                      {MONTHS.map((m) => gridHead(m, m))}
                      {gridHead('total', 'Total')}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.accountNo}>
                        <td style={{ ...td, whiteSpace: 'nowrap', padding: '4px 8px' }}><span style={{ color: 'var(--text-muted)', marginRight: 6 }}>{r.accountNo}</span>{r.title}</td>
                        {r.months.map((v, m) => (
                          <td key={m} style={{ ...td, textAlign: 'right' }}>
                            {canEdit
                              ? <input type="text" inputMode="decimal" className="num" aria-label={`${r.accountNo} ${MONTHS[m]}`} defaultValue={shown(v)} key={`${r.accountNo}-${m}-${v}`} placeholder="0.00"
                                  onFocus={(e) => { e.target.value = typed(v); e.target.select(); }}
                                  onBlur={(e) => { if (Math.round(((parseAmountInput(e.target.value) ?? 0) - (v || 0)) * 100) !== 0) setCell(i, m, e.target.value); else e.target.value = shown(v); }}
                                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } }} style={cellInput} />
                              : <Amount value={v} zero="dash" />}
                          </td>
                        ))}
                        <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '4px 8px' }}><Amount value={rowTotal(r.months)} zero="dash" /></td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td style={{ ...td, fontWeight: 700, padding: '6px 8px' }}>Total</td>
                      {totals.months.map((v, m) => <td key={m} style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}><Amount value={v} zero="dash" /></td>)}
                      <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}><Amount value={totals.total} zero="dash" /></td>
                    </tr>
                  </tfoot>
                </table>
              )}
            </div>
          ) : (
            <AsyncSection loading={!bva && !actualsError} skeleton={<SkeletonBlocks count={2} />}>
              {actualsError && <div role="alert" style={{ color: 'var(--bad-fg, #dc2626)', fontSize: 13, padding: '4px 2px 8px' }}>{actualsError}</div>}
              {bva && <div className="acct-scroll-box" ref={setBox} data-testid="budget-box" style={{ ...card, ...fit }}>
                {!bva?.rows.length ? (
                  <p style={{ margin: 0, padding: 24, color: 'var(--text-secondary)', fontSize: 14, textAlign: 'center' }}>Nothing budgeted or posted for {entityName} through {MONTHS[(bva?.through || 1) - 1]} {year}.</p>
                ) : (
                  <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
                    <thead>
                      <tr>
                        {bvaHead('account', 'Account', { textAlign: 'left' })}
                        {bvaHead('actual', 'Actual')}{bvaHead('budget', 'Budget')}{bvaHead('variance', 'Variance $')}{bvaHead('pct', 'Variance %')}
                      </tr>
                    </thead>
                    <tbody>
                      {bva.rows.map((r) => (
                        <tr key={r.accountNo}>
                          <td style={{ ...td, padding: '4px 8px', whiteSpace: 'nowrap' }}><span style={{ color: 'var(--text-muted)', marginRight: 6 }}>{r.accountNo}</span>{r.title}</td>
                          <td style={{ ...td, textAlign: 'right', padding: '4px 8px' }}>
                            {r.actual ? <button type="button" className="acct-drill" title="See the lines behind this amount" onClick={() => drillActual(r.accountNo, r.title)}><Amount value={r.actual} /></button> : <Amount value={r.actual} zero="dash" />}
                          </td>
                          <td style={{ ...td, textAlign: 'right', padding: '4px 8px' }}>
                            {r.budget ? <ExplainFigure label={`Budget of ${r.accountNo} ${r.title}`} onOpen={() => explain(budgetExplain(r, budgetRowOf(r.accountNo), xctx))}><Amount value={r.budget} /></ExplainFigure> : <Amount value={r.budget} zero="dash" />}
                          </td>
                          <td style={{ ...td, textAlign: 'right', padding: '4px 8px' }}>
                            {r.variance ? <ExplainFigure label={`Variance of ${r.accountNo} ${r.title}`} onOpen={() => explain(varianceExplain(r, budgetRowOf(r.accountNo), xctx))}><Amount value={r.variance} /></ExplainFigure> : <Amount value={r.variance} zero="dash" />}
                          </td>
                          <td style={{ ...td, textAlign: 'right', padding: '4px 8px' }}>
                            {r.pct != null ? <ExplainFigure label={`Variance percent of ${r.accountNo} ${r.title}`} onOpen={() => explain(pctExplain(r, budgetRowOf(r.accountNo) || null, xctx))}><Figure text={pctText(r.pct)} /></ExplainFigure> : <Figure text={pctText(r.pct)} />}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td style={{ ...td, fontWeight: 700, padding: '6px 8px' }}>Total</td>
                        <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}>
                          {bva.totals.actual ? <button type="button" className="acct-drill" title="See every line behind this total" onClick={() => drillActual('', 'Actual')}><Amount value={bva.totals.actual} /></button> : <Amount value={bva.totals.actual} zero="dash" />}
                        </td>
                        <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}>
                          {bva.totals.budget ? <ExplainFigure label="Total budget" onOpen={() => explain(bvaTotalExplain(bva, rows, 'budget', xctx))}><Amount value={bva.totals.budget} /></ExplainFigure> : <Amount value={bva.totals.budget} zero="dash" />}
                        </td>
                        <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}>
                          {bva.totals.variance ? <ExplainFigure label="Total variance" onOpen={() => explain(bvaTotalExplain(bva, rows, 'variance', xctx))}><Amount value={bva.totals.variance} /></ExplainFigure> : <Amount value={bva.totals.variance} zero="dash" />}
                        </td>
                        <td style={{ ...td, textAlign: 'right', fontWeight: 700, padding: '6px 8px' }}>
                          {bva.totals.pct != null ? <ExplainFigure label="Total variance percent" onOpen={() => explain(pctExplain({ accountNo: '', title: 'Total', ...bva.totals }, undefined, xctx))}><Figure text={pctText(bva.totals.pct)} /></ExplainFigure> : <Figure text={pctText(bva.totals.pct)} />}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </div>}
            </AsyncSection>
          )}
          {explainPanel}
          {lines && <LinesPanel key={lines.key} title={lines.title} caption={lines.caption} queries={lines.queries} report={lines.report} widthsKey="budget" onClose={() => setLines(null)} />}
        </AsyncSection>
      </div>
    </AsyncSection>
  );
}
