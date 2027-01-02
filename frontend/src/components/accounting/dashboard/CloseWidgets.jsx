import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { fmtMDY, mEnd, monthLong, MONTH_SHORT, mShort, mStart, shiftKey, whenTxt } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { icState } from '../../../accounting/dashboard/model/capital';
import { RECON_TYPES } from '../../../accounting/dashboard/model/recon';
import { TARGET_CLOSE_DAY } from '../../../accounting/dashboard/model/close';
import { BAD, Chip, EmptyBox, Footnote, LoadingBox, Meter, RTh, WARN, mono, num, toneColor, useDashCols } from './Bits';
import { WarnMark } from '../warnMark';
import { DrillFigure, useLineDrill } from './LineDrill';
import { dialog } from '../../../ui/dialog';
import { useDash } from './DashContext';
import { useDashNav } from './nav';
import { useActivity, useCloseState, useDeadlines, useFlux, useIntercompany, useRecon } from './hooks';
import { TaskViewSwitch, useCloseViews } from './closeViews';
import { requestReportDrill } from '../drill';
import { activityReportOf, activitySub, downloadBlob } from '../reportModel';
import { ViewHead, useTableView, viewCells, viewTable } from '../tableView';
import { ColumnFilterRow, ColumnFiltersEmpty, useColumnFilters } from '../columnFilters';
import { ExportMenu } from '../reportControls';
import { linesFile } from '../linesExport';
import { headStyle } from '../columnStyles';
import { useFitHeight } from '../tableHooks';
import { formatDate, formatDateTime } from '../../../lib/datetime';
import { useRole } from '../../../contexts/RoleContext';
import ReconPanel from './ReconPanel';
import { isReconBehind, peekReconFocus, remainingParts, takeReconFocus } from './reconFocus';
import { ExplainFigure, useExplain } from './CashExplain';
import { fluxPctExplain, icExplain, reconDiffExplain, reconStmtExplain } from './closeExplanations';

// Close and controls widgets: the close card, reconciliations, activity,
// intercompany, balance-sheet flux, and the filing calendar.

export function CloseWidget({ onOpenClose }) {
  const { period, act } = useDash();
  const canEdit = !!useRole()?.canAccessModule?.('accounting', 'administrator', 'editor');
  const { state, isLoading, failed } = useCloseState();
  const [busy, setBusy] = useState(null);
  // My Tasks / All Tasks / Overdue on the card itself (Priyanka, Sep 24); the
  // Bookkeeper view opens on My Tasks with no setup.
  const { view, setView, role, showRow } = useCloseViews(state?.rows ?? []);
  if (isLoading || !state) return <LoadingBox failed={failed} />;
  if (!state.n) return <EmptyBox title="No close plan yet" body="Add the close checklist under Tools > Reference Data, Close Checklist." setUp={['data', 'Tools > Reference Data']} />;
  const open = state.rows.filter((r) => !r.done && showRow(r));
  const shownTotal = state.rows.filter(showRow).length;
  const shownDone = state.rows.filter((r) => r.done && showRow(r)).length;
  const complete = async (r) => {
    setBusy(r.id);
    try { await act('close-task', { period, task_id: r.id, done: true, detail: `${r.title} · ${monthLong(period)}` }); }
    catch (e) { await dialog.alert(e?.message || 'The task could not be saved. Try again.', { title: 'Close Checklist' }); }
    finally { setBusy(null); }
  };
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 13 }}>
        <span>{monthLong(period)} · target day {TARGET_CLOSE_DAY}</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <TaskViewSwitch view={view} onChange={setView} late={state.late.length} size="xs" />
          <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{view === 'all' ? `${state.nDone}/${state.n}` : `${shownDone}/${shownTotal}`}</span>
        </span>
      </div>
      <Meter segments={state.phases.map((p) => ({ share: p.rows.length / state.n, color: p.done === p.rows.length ? 'var(--wk-brand-ink, #2b45e1)' : p.done ? '#0998c3' : 'var(--border-color)', title: `${p.phase}: ${p.done}/${p.rows.length}` }))} />
      {open.length ? (
        <div>
          {open.slice(0, 5).map((r, i) => (
            <label key={r.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 0', cursor: canEdit ? 'pointer' : 'default', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
              <input type="checkbox" checked={false} disabled={!canEdit || busy === r.id} onChange={() => complete(r)} aria-label={`Complete ${r.title}`} style={{ marginTop: 3 }} />
              <span style={{ minWidth: 0, flex: 1 }}>
                <span style={{ display: 'block', fontSize: 13, lineHeight: 1.3 }}>{r.title}</span>
                <span style={{ fontSize: 11, color: r.state === 'past_due' ? BAD : 'var(--text-muted)' }}>{r.owner} · day {r.day_offset}{r.state === 'past_due' ? ' · past due' : ''}</span>
              </span>
              <Chip>{r.phase}</Chip>
            </label>
          ))}
          {open.length > 5 ? <div style={{ paddingTop: 8, fontSize: 11, color: 'var(--text-muted)' }}>+{open.length - 5} more open</div> : null}
        </div>
      ) : view === 'overdue' ? <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nothing overdue.</div>
        : view === 'mine' && !shownTotal ? <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>{role ? `No tasks owned by ${role} this month.` : 'Pick your role on the Close tab and My Tasks lists what is yours.'}</div>
        : view === 'mine' ? <div style={{ fontSize: 13, color: toneColor(true) }}>All of your tasks are done.</div>
        : <div style={{ fontSize: 13, color: toneColor(true) }}>Closed - package delivered</div>}
      {onOpenClose ? <button type="button" onClick={onOpenClose} style={{ alignSelf: 'flex-start', border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>Open the Close tab →</button> : null}
    </div>
  );
}

// The bookkeeper's reconciliation list (Charmi, Sep 23): per entity, every
// bank and card account with its last reconciled date, the statement
// (reconciled) balance recorded then, and the current book balance.
// Oct 7 (Neil, comment 5): reconciling is an Intacct function only, so there
// is no way to mark an account reconciled from Nexus. Marks recorded here
// before that still show read-only (who and when) under Last Reconciled.
//
// Oct 22 (Charmi and Neil, item 07): every bank and card account here opens
// Reports > Banking & Credit Cards on itself - Bank Activity or Credit Card
// Activity, already filtered to the account, its entity, the dashboard's
// months and book. A loan or brokerage row opens one only when its GL account
// is a bank or card account on the ledger; the rest stay plain text.
// `onNavigate` is the dashboard's navigator (DashNav, handed down by WidgetPanel).
//
// Oct 27 (Charmi, item 08: "Need to have the ability to drill down"): an
// account name opens the account on the right (ReconPanel) - its status and
// its ledger lines for the month, Open Full, and its activity report as a full
// page - on the Overview card and the Close tab alike. Mortgages, loans and
// credit lines are reconciled there, in Nexus only (item 09). Item 10: every
// date on the list reads MM/DD/YYYY, and a ledger cash account with no Intacct
// bank record says so instead of "Never".
// 12/08/2026 (Neil: "the last columns on the table are not able to be sorted
// or filtered - add the same filter where we can search within the column like
// we can in other places"): the list is the standard Accounting table now -
// every heading sorts and filters (./tableView, kept per person under
// `dash-recon`, the key its widths were already kept under), the box under
// every heading searches within the column (../columnFilters), the headings pin
// while the rows scroll in their own box, and Export takes the rows shown.
// The groups stay (Bank, Credit Card, Mortgage...): a sort or a filter works
// inside each, a group with nothing left is not drawn, and a group folds.
// Status sorts by how urgent it is, worst first, never by its letters.
// The entity is never cut off (Neil, same day): it wraps, and where the table
// has no room for it (a half-width card, a phone, the column hidden) it moves
// under the account's name instead of running off the side.
const RECON_STATUS_RANK = { Difference: 0, Behind: 1, 'In progress': 2, Reconciled: 3 };
const reconStatusRank = (s) => RECON_STATUS_RANK[s] ?? 1;
const noIntacctRecord = (r) => r.key?.startsWith('gl:') && r.source !== 'intacct' && !r.mark && !r.thru;
/** A row Intacct has no record for here, in words: the entity that does have it
 *  (12/21/2026), else that there is none. */
const noRecordText = (r) => (r.intacctOther ? `Kept Under ${r.intacctOtherEntity || 'Another Entity'}` : 'No Intacct bank record');
const hasDiff = (r) => Math.abs(Number(r.diff) || 0) >= 0.005;
/** Below this width the Entity column folds under the account's name. */
const RECON_FOLD_PX = 860;

/** The columns of the reconciliation list (exported for its tests). `entityOf(r)`
 *  names a row's entity; `entityUnder` says whether the entity is drawn
 *  under the account's name (so the Account box finds it there). */
export function reconColumns(entityOf, entityUnder = false) {
  return [
    {
      key: 'account', label: 'Account', fixed: true,
      text: (r) => [r.name, r.gl ? `GL ${r.gl}` : r.ref, r.nc ? 'Non-controllable' : '', entityUnder ? entityOf(r) : ''].filter(Boolean).join(' '),
      sortBy: (r) => String(r.name || '').toLowerCase(),
      exportAs: [
        { label: 'Type', width: 90, get: (r) => r.type || '' },
        { label: 'Account', width: 220, get: (r) => r.name || '' },
        { label: 'GL / Reference', width: 110, get: (r) => (r.gl ? r.gl : r.ref || '') },
      ],
    },
    { key: 'entity', label: 'Entity', text: (r) => entityOf(r) || '', width: 220 },
    {
      key: 'last', label: 'Last Reconciled', type: 'date',
      value: (r) => r.thru || '',
      text: (r) => (r.thru ? fmtMDY(r.thru) : noIntacctRecord(r) ? noRecordText(r) : 'Never'),
      placeholder: 'MM/DD/YYYY',
      exportAs: [{ label: 'Last Reconciled', width: 110, get: (r) => (r.thru ? fmtMDY(r.thru) : noIntacctRecord(r) ? noRecordText(r) : 'Never') }],
    },
    { key: 'stmt', label: 'Reconciled Balance', type: 'amount', num: true, value: (r) => (r.thru ? Number(r.stmt) : null), width: 150 },
    { key: 'book', label: 'Current Balance', type: 'amount', num: true, value: (r) => Number(r.book), width: 140 },
    { key: 'diff', label: 'Difference', type: 'amount', num: true, value: (r) => (hasDiff(r) ? Number(r.diff) : 0), width: 120, total: true },
    { key: 'status', label: 'Status', text: (r) => r.status || '', sortBy: (r) => reconStatusRank(r.status), width: 150 },
  ];
}

/** A status as plain words in its own color (11/17 rule: never a pill). */
function ReconStatus({ status }) {
  const color = status === 'Reconciled' ? 'var(--ok-fg, #15803d)'
    : status === 'In progress' ? 'var(--wk-live-ink, #b45309)'
      : BAD;
  return <span style={{ fontWeight: 600, color }}>{status === 'In progress' ? 'In Progress' : status}</span>;
}

/** Watch an element's width: [setRef, width] (0 until measured). */
function useWidthOf() {
  const [el, setEl] = useState(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return undefined;
    const read = () => setW(el.getBoundingClientRect().width || 0);
    read();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

export function ReconWidget({ compact, onNavigate }) {
  const { period, fromKey, book, scope, reconAccounts, m, ix, invalidate } = useDash();
  const { rows: allRows, reconciled, isLoading, failed, missing } = useRecon();
  const rows = useMemo(() => allRows || [], [allRows]);
  // 'behind': only the accounts the Overview's "N accounts behind" counts -
  // that link lands here showing them (reconFocus.js); "N behind" in the line
  // below shows them too, Show All brings every account back.
  const [show, setShow] = useState(() => peekReconFocus() || 'all');
  useEffect(() => { takeReconFocus(); }, []);
  const parts = useMemo(() => remainingParts(rows), [rows]);
  const behindOnly = show === 'behind';
  const listRows = useMemo(() => (behindOnly ? rows.filter(isReconBehind) : rows), [rows, behindOnly]);
  const role = useRole();
  const can = (lvl) => !!role?.canAccessModule?.('accounting', 'administrator', lvl);
  const [openKey, setOpenKey] = useState(null);
  const [folded, setFolded] = useState(() => new Set());
  const [busy, setBusy] = useState('');
  const [setOuter, outerW] = useWidthOf();
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);
  const entityOf = useCallback((r) => (r.entityCode ? (ix?.byCode?.get(r.entityCode)?.name || r.entityCode) : r.ref || ''), [ix]);
  const narrow = outerW > 0 && outerW < RECON_FOLD_PX;
  // With no room for an Entity column the entity sits under the account's
  // name, and the Account box searches it there.
  const folds = !!compact || narrow;
  const columns = useMemo(() => reconColumns(entityOf), [entityOf]);
  const filterColumns = useMemo(() => reconColumns(entityOf, folds), [entityOf, folds]);
  const boxes = useColumnFilters(listRows, filterColumns);
  const tv = useTableView('dash-recon', columns, boxes.rows, { widthsKey: 'dash-recon' });
  // A person who hid the Entity column still sees it under the name.
  const entityUnder = folds || !tv.columns.some((c) => c.key === 'entity');
  const shownCols = useMemo(() => (entityUnder ? tv.columns.filter((c) => c.key !== 'entity') : tv.columns), [entityUnder, tv.columns]);
  const view = useMemo(() => ({ ...tv, columns: shownCols }), [tv, shownCols]);
  const linkOf = (r) => (onNavigate ? activityLink(r, { period, fromKey, book, scope, reconAccounts }) : null);
  const [explain, explainPanel] = useExplain();

  if (isLoading) return <LoadingBox failed={failed} />;
  if (!rows.length && missing) return <EmptyBox title="Could not load" body={missing} />;
  if (!rows.length) return <EmptyBox title="No accounts to reconcile" body="Bank and credit card accounts with activity in this scope appear here, plus loans and brokerage accounts from Financing > Loans and Financing > Investments." setUp={['loans', 'Financing > Loans']} />;

  const totalsByType = RECON_TYPES.map((t) => ({ t, rows: rows.filter((r) => r.type === t) })).filter((g) => g.rows.length);
  // The view's rows in its order, in their groups (a group with nothing left is not drawn).
  const groups = RECON_TYPES.map((t) => ({ t, rows: tv.rows.filter((r) => r.type === t) })).filter((g) => g.rows.length);
  const cols = shownCols.length;
  const shown = tv.rows.length;
  const narrowed = shown !== listRows.length;
  const open = openKey ? rows.find((r) => r.key === openKey) ?? null : null;
  const toggleGroup = (t) => setFolded((cur) => { const next = new Set(cur); if (next.has(t)) next.delete(t); else next.add(t); return next; });
  const clearAll = () => { boxes.clear(); setShow('all'); if (tv.count) tv.setState({ picks: {}, rules: [] }); };
  const quietLink = { border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer' };
  // "100 remaining - 92 behind, 8 in progress": the split is said whenever
  // both kinds are there, so this count and the Overview's agree on sight.
  const behindWords = `${parts.behind} behind`;
  const remainingLine = (
    <>
      {parts.remaining} remaining
      {parts.behind && parts.inProgress ? (
        <>{' - '}{behindOnly ? behindWords : <button type="button" onClick={() => setShow('behind')} title="Show only the accounts behind" style={quietLink}>{behindWords}</button>}, {parts.inProgress} in progress</>
      ) : null}
    </>
  );

  const exportAs = async (format) => {
    if (busy) return;
    setBusy(format);
    try {
      const table = viewTable(tv.rows, tv.columns, {
        title: 'Account Reconciliations',
        period: `Through ${fmtMDY(mEnd(period))}`,
        subtitle: `${shown.toLocaleString('en-US')} of ${rows.length.toLocaleString('en-US')} accounts${behindOnly ? ' (behind only)' : ''} · ${reconciled} reconciled`,
      });
      const file = await linesFile(table, format);
      downloadBlob(file.name, file);
    } finally {
      setBusy('');
    }
  };

  const cells = (r) => ({
    account: (
      <td style={{ minWidth: 180 }}>
        <div>
          <button type="button" title={r.liability ? 'Open this account: reconcile the month and see its ledger lines' : 'Open this account: its status and ledger lines for the month'} onClick={() => setOpenKey(r.key)}
            aria-pressed={r.key === openKey}
            style={{ border: 'none', background: 'none', padding: 0, margin: 0, font: 'inherit', color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', textAlign: 'left', whiteSpace: 'nowrap' }}>
            {r.name}
          </button>
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.gl ? `GL ${r.gl}` : r.ref}{r.nc ? ' · Non-controllable' : ''}</div>
        {entityUnder && entityOf(r) ? <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{entityOf(r)}</div> : null}
      </td>
    ),
    entity: <td style={{ fontSize: 13, minWidth: 160, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{entityOf(r) || '-'}</td>,
    last: <td style={{ fontSize: 13, whiteSpace: 'nowrap' }}><LastReconciled r={r} /></td>,
    // Every figure opens how it is worked out (Neil, 12/10/2026).
    stmt: <td style={num}>{r.thru ? <ExplainFigure label={`${r.name} reconciled balance`} onOpen={() => explain((c) => reconStmtExplain(c, r))}>{m(r.stmt, { report: true })}</ExplainFigure> : '-'}</td>,
    book: (
      <td style={num}>{r.gl ? (
        <button type="button" title="See the ledger lines behind this balance (Reports tab)"
          onClick={() => requestReportDrill({ account: r.gl, accountName: r.name, from: '', to: mEnd(period), entity: r.entityCode || '', book: book === 'all' ? 'both' : book })}
          style={{ border: 'none', background: 'none', padding: 0, margin: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textDecoration: 'underline', textDecorationColor: 'var(--border-color)', textUnderlineOffset: 3 }}>
          {m(r.book, { report: true })}
        </button>
      ) : m(r.book, { report: true })}</td>
    ),
    diff: <td style={{ ...num, color: hasDiff(r) ? (r.source === 'intacct' ? 'var(--text-muted)' : BAD) : undefined }} title={r.source === 'intacct' && hasDiff(r) ? 'Book balance less the statement balance Intacct reconciled to - outstanding items' : undefined}>{hasDiff(r) ? <ExplainFigure label={`${r.name} difference`} onOpen={() => explain((c) => reconDiffExplain(c, r))}>{m(r.diff, { report: true })}</ExplainFigure> : '-'}</td>,
    status: (
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <ReconStatus status={r.status} />
          {/* Charmi, Teams 11/05/2026 ("Not able to see any option under close to reconcile the mortgage account"): said on the row, not only behind the name. */}
          {r.liability ? <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '2px 10px' }} onClick={() => setOpenKey(r.key)}>Reconcile</button> : null}
        </div>
      </td>
    ),
  });

  return (
    <div ref={setOuter} style={{ display: 'grid', gap: 12, minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <div>
          <span style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{reconciled}/{rows.length} completed</span>{' '}
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>| {remainingLine} · through {fmtMDY(mEnd(period))}{rows.some((r) => r.source === 'intacct') ? ' · bank and card status from Intacct' : ''}</span>
          {behindOnly ? (
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }} data-testid="recon-behind-only">{' · '}showing the {parts.behind} {parts.behind === 1 ? 'account' : 'accounts'} behind{' '}
              <button type="button" onClick={() => setShow('all')} style={quietLink}>Show All</button>
            </span>
          ) : null}
          {narrowed ? (
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{' · '}showing {shown} of {listRows.length}{' '}
              <button type="button" onClick={clearAll} style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline' }}>Clear Filters</button>
            </span>
          ) : null}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 11, color: 'var(--text-muted)' }}>{totalsByType.map((g) => <span key={g.t}>{g.t}: {g.rows.filter((r) => r.status === 'Reconciled').length}/{g.rows.length}</span>)}</span>
          <ExportMenu disabled={!shown} items={[
            { key: 'excel', label: 'Excel', hint: 'The accounts shown, in this order', onPick: () => exportAs('excel'), busy: busy === 'excel' },
            { key: 'csv', label: 'CSV', hint: 'Plain values, one row per account', onPick: () => exportAs('csv'), busy: busy === 'csv' },
            { key: 'pdf', label: 'PDF', hint: 'Landscape, page numbers', onPick: () => exportAs('pdf'), busy: busy === 'pdf' },
          ]} />
        </div>
      </div>
      {missing ? <div role="status" style={{ fontSize: 13, color: WARN }}><WarnMark />{missing}</div> : null}
      <Meter segments={[{ share: rows.length ? reconciled / rows.length : 0, color: 'var(--wk-brand-ink, #2b45e1)' }]} />
      <div className="req-table-wrapper acct-scroll-box" ref={setBox} style={fit} data-testid="recon-box">
        <table className="req-table acct-recon acct-sticky-head" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr>
              {shownCols.map((c) => (
                <ViewHead key={c.key} view={view} col={c} aria-label={c.label}
                  style={headStyle(tv.manualWidth(c.key), c.type === 'amount' ? num : null)} />
              ))}
            </tr>
            <ColumnFilterRow columns={shownCols} filterColumns={filterColumns} typed={boxes.typed} onChange={boxes.setFilter} />
          </thead>
          <tbody>
            {!groups.length ? <ColumnFiltersEmpty colSpan={cols} onClear={clearAll} text="No accounts match these filters." /> : null}
            {groups.map((g) => {
              const isFolded = folded.has(g.t);
              const done = g.rows.filter((r) => r.status === 'Reconciled').length;
              return (
                <Fragment key={g.t}>
                  <tr className="acct-recon-group">
                    <td colSpan={cols}>
                      <button type="button" onClick={() => toggleGroup(g.t)} aria-expanded={!isFolded}
                        title={isFolded ? `Show the ${g.t} accounts` : `Fold the ${g.t} accounts away`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: 'none', background: 'none', padding: 0, font: 'inherit', cursor: 'pointer', color: 'var(--text-primary)' }}>
                        {isFolded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        <span style={{ fontSize: 13, fontWeight: 600 }}>{g.t} Accounts</span>
                        <span style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 }}>{done} of {g.rows.length} reconciled</span>
                      </button>
                    </td>
                  </tr>
                  {isFolded ? null : g.rows.map((r) => (
                    <tr key={r.key} className={r.key === openKey ? 'is-open' : undefined} style={r.nc ? { color: 'var(--text-muted)' } : undefined}>
                      {viewCells(view, cells(r))}
                    </tr>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {!rows.some((r) => r.liability) ? (
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No mortgages, loans or credit lines to reconcile in this scope. They come from Financing &gt; Loans: an active loan with its GL account set shows here with a Reconcile button.</div>
      ) : null}
      {open ? (
        <ReconPanel key={`${open.key}@${period}`} row={open} entityName={entityOf(open)} fullLink={linkOf(open)} onNavigate={onNavigate}
          canEdit={can('editor')} canManage={can('full')} onSaved={() => invalidate?.('liability-recons')} onClose={() => setOpenKey(null)} />
      ) : null}
      {explainPanel}
    </div>
  );
}

// The quiet line under a date: one line, cut with an ellipsis past 220px (the
// whole of it in the tooltip) so a long Intacct name never widens the column.
const subLine = { fontSize: 11, color: 'var(--text-muted)', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' };

/** The Last Reconciled cell: the date (MM/DD/YYYY) and, under it, where it came from. */
export function LastReconciled({ r }) {
  if (noIntacctRecord(r)) {
    // The record is another entity's: say whose and when, and never count it
    // here - these are postings on that account filed under this entity.
    if (r.intacctOther) {
      const when = r.intacctOtherThru ? `Reconciled ${fmtMDY(r.intacctOtherThru)}` : 'Never reconciled';
      return (
        <span title={`Intacct keeps this account as ${r.intacctOther} under ${r.intacctOtherEntity || 'another entity'}. ${when}. This row is what is posted to the account under this entity.`}>
          <span style={{ color: 'var(--text-secondary)' }}>{noRecordText(r)}</span>
          <div style={subLine}>{when} · {r.intacctOther}</div>
        </span>
      );
    }
    return (
      <span title="This ledger cash account has no bank or credit card record in Intacct, so Intacct keeps no reconciliation for it">
        <span style={{ color: 'var(--text-muted)' }}>No Intacct bank record</span>
      </span>
    );
  }
  return (
    <>
      {r.thru ? fmtMDY(r.thru) : 'Never'}
      {r.source === 'intacct' ? (
        <div style={subLine} title={`${r.intacctRef ? `Intacct · ${r.intacctRef}\n` : ''}${r.intacctAsOf ? `Read from Intacct ${formatDateTime(r.intacctAsOf)}` : 'Read from Intacct'}${r.intacctMatch === 'gl' ? ` - matched on the GL account; Intacct keeps it under ${r.intacctOtherEntity || 'no entity'}` : ''}`}>Intacct{r.intacctRef ? ` · ${r.intacctRef}` : ''}</div>
      ) : r.source === 'nexus' && r.nexus ? (
        <div style={subLine} title="Reconciled in Nexus (never sent to Intacct)">Nexus · {r.nexus.reconciledBy || r.nexus.savedBy}</div>
      ) : r.mark ? <div style={subLine}>{r.mark.marked_by} · {formatDateTime(r.mark.marked_at)}</div> : null}
    </>
  );
}

/**
 * The Accounting sub key a reconciliation row opens (Bank Activity or Credit
 * Card Activity on its GL account), or null. Bank and Credit Card rows open by
 * their type; any other row only when its GL account is on the ledger's bank
 * and card list (`reconAccounts`, the same list the rows come from). The
 * account's own entity, else the one entity the dashboard is scoped to; the
 * dashboard's months; its book when that is Cash.
 */
export function activityLink(r, { period, fromKey, book, scope, reconAccounts = [] }) {
  if (!r?.gl) return null;
  const kind = r.type === 'Credit Card' ? 'card' : r.type === 'Bank' ? 'bank' : reconAccounts.find((a) => a.gl_code === r.gl)?.kind || null;
  if (!kind) return null;
  const oneEntity = scope && !['ALL', 'CTL', 'NC'].includes(scope) ? scope : '';
  return activitySub(activityReportOf(kind), {
    account: r.gl, entity: r.entityCode || oneEntity, from: mStart(fromKey || period), to: mEnd(period), book: book === 'cash' ? 'cash' : '',
  });
}

export function ActivityWidget() {
  const { rows, isLoading, failed } = useActivity(10);
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!rows.length) return <EmptyBox title="No activity yet" body="Tick a close step or leave a note and it shows up here for the team." />;
  return (
    <div>
      {rows.map((r, i) => (
        <div key={r.id} style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
          <div style={{ minWidth: 0 }}><div style={{ fontSize: 13 }}>{r.what}</div><div style={{ fontSize: 12, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.detail}</div></div>
          <div style={{ flexShrink: 0, textAlign: 'right' }}><Chip>{r.by_name}</Chip><div style={{ marginTop: 2, fontSize: 11, color: 'var(--text-muted)' }}>{whenTxt(r.at)}</div></div>
        </div>
      ))}
    </div>
  );
}

const IC_SHOWN = 6;
export function IcWidget() {
  const { m, ix } = useDash();
  const nav = useDashNav();
  const { rows, isLoading, failed } = useIntercompany();
  const [explain, explainPanel] = useExplain();
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!rows.length) return <EmptyBox title="No intercompany balances for this scope" body="Nothing is posted between entities through this month." />;
  const off = rows.filter((r) => !r.matched);
  const name = (c) => ix.byCode.get(c)?.name || c;
  // Each figure opens both sides of the pair, then their ledger lines (12/10/2026).
  const open = (r) => explain((c) => icExplain(c, r, name));
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div>{off.length ? <Chip tone="bad">{off.length} of {rows.length} out of balance</Chip> : <Chip tone="ok">All {rows.length} matched</Chip>}</div>
      <div>
        {off.slice(0, IC_SHOWN).map((r, i) => (
          <div key={r.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
            <div style={{ minWidth: 0 }}><div style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name(r.from_code)} → {name(r.to_code)}</div><div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{icState(r)}</div></div>
            <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}><ExplainFigure label={`${name(r.from_code)} to ${name(r.to_code)}`} onOpen={() => open(r)}>{m(r.due_from, { compact: true })}</ExplainFigure></span>
              <span style={{ fontSize: 13, fontWeight: 600, color: BAD, fontVariantNumeric: 'tabular-nums' }}>Off <ExplainFigure label={`${name(r.from_code)} to ${name(r.to_code)} difference`} onOpen={() => open(r)}>{m(r.difference)}</ExplainFigure></span>
            </div>
          </div>
        ))}
      </div>
      {nav.can?.('intercompany') ?? true ? <button type="button" onClick={() => nav('intercompany')} style={{ justifySelf: 'start', border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--wk-brand-ink)' }}>See All {rows.length} Balances</button> : null}
      {explainPanel}
    </div>
  );
}

/** The lines behind a flux figure: a balance (`bal`) is every line through the month end, a change the month's own lines. */
export const fluxSpan = (k, bal = false) => ({ from: bal ? '' : mStart(k), to: mEnd(k) });

export function FluxWidget() {
  const { m, period, loading } = useDash();
  const { rows, hasPrior } = useFlux();
  const [drill, lines] = useLineDrill();
  const [explain, explainPanel] = useExplain();
  const cw = useDashCols('flux');
  // Oct 6 (Neil: a loading animation everywhere): not "No prior month" while the ledger is still on its way.
  if (loading) return <LoadingBox />;
  if (!hasPrior) return <EmptyBox title="No prior month to compare." />;
  if (!rows.length) return <EmptyBox title="No changes above the review threshold" body="Balances that moved more than $25K or 10% month over month appear here." />;
  const pk = shiftKey(period, 1);
  return (
    <div className="req-table-wrapper">
      {lines}
      <table className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <thead><tr><RTh cols={cw} id="account" label="Account" /><RTh cols={cw} id="prior" label={mShort(pk)} style={num} /><RTh cols={cw} id="balance" label={mShort(period)} style={num} /><RTh cols={cw} id="change" label="Change" style={num} /><RTh cols={cw} id="pct" label="%" style={num} /></tr></thead>
        <tbody>
          {rows.slice(0, 10).map((r) => (
            <tr key={r.id}>
              <td><span style={mono}>{r.gl}</span>{r.name}</td>
              <td style={{ ...num, color: 'var(--text-muted)' }}><DrillFigure onOpen={() => drill(r, fluxSpan(pk, true))}>{m(r.prior, { report: true })}</DrillFigure></td>
              <td style={num}><DrillFigure onOpen={() => drill(r, fluxSpan(period, true))}>{m(r.balance, { report: true })}</DrillFigure></td>
              <td style={{ ...num, fontWeight: 600, color: toneColor(r.change >= 0) }}><DrillFigure onOpen={() => drill(r, fluxSpan(period))}>{m(r.change, { report: true })}</DrillFigure></td>
              <td style={{ ...num, fontSize: 12, color: 'var(--text-muted)' }}><ExplainFigure label={`${r.gl} ${r.name} change`} onOpen={() => explain((c) => fluxPctExplain(c, r))}>{r.prior ? pctTxt(r.changePct, 0) : 'New'}</ExplainFigure></td>
            </tr>
          ))}
        </tbody>
      </table>
      {explainPanel}
    </div>
  );
}

export function DeadlinesWidget() {
  const { items, isLoading, failed } = useDeadlines(6);
  if (isLoading) return <LoadingBox failed={failed} />;
  if (!items.length) return <EmptyBox title="No deadlines on the calendar" body="Add filings and payment dates under Tools > Reference Data, Filing Calendar." setUp={['data', 'Tools > Reference Data']} />;
  return (
    <div>
      {items.map(({ deadline, date, days }, i) => (
        <div key={deadline.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
          <div style={{ width: 40, flexShrink: 0, textAlign: 'center' }}><div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-muted)' }}>{MONTH_SHORT[Number(date.slice(5, 7)) - 1]}</div><div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{Number(date.slice(8, 10))}</div></div>
          <div style={{ minWidth: 0, flex: 1 }}><div style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{deadline.title}</div><div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{deadline.owner}</div></div>
          <Chip tone={days <= 7 ? 'bad' : days <= 30 ? 'wait' : 'neutral'}>{days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `In ${days} days`}</Chip>
        </div>
      ))}
      <Footnote>Standard due dates. Confirm entity-specific deadlines with your CPA. Next: {formatDate(items[0].date)}.</Footnote>
    </div>
  );
}
