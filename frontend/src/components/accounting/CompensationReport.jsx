import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { api } from '../../api';
import { ErrorBanner } from '../AsyncState';
import Amount from './Amount';
import { BarMore, ControlBar, control, CustomizeButton, ExportMenu, PopoverPanel, SyncButton, Toggle, usePopover } from './reportControls';
import { accountingPrefsLoaded, useAccountingPrefs } from './prefs';
import { useTableSync } from './tableSync';
import { useFitHeight } from './tableHooks';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { downloadBlob } from './reportModel';
import { linesFile } from './linesExport';
import { formatDate } from '../../lib/datetime';
import { isStepUpRequired, StepUpNeeded } from '../../stepup/StepUp';
import { useRole } from '../../contexts/RoleContext';
import {
  annualBaseTotals, buildingHint, changeText, coveredLabel, employmentLabel, emptyReason, gapNotes, groupRows, HOUR_COLUMNS, hoursRange,
  HOW_TO_READ, insight, INSIGHT_COLUMNS, COLUMN_LINES, leftWords, loadErrorMessage, missingWords, monthsBetween, moreOrLess, paidOnlyBefore, payChangeRows, payMoney,
  payTypeLabel, payUnit, pctText, periodLabel, periodPhrase, PERIODS, presetOf, presetRange, priorWords, rowKey, tenureText, VIEWS,
  vsPrior, wholeDollars, withHours, withPay, withPriorOf, withRange, worksAs,
} from './compensationModel';
import { compColumns, insightText, payOf } from './compensationColumns';
import { bonusRound, readBonusDraft, writeBonusDraft } from './compensationPerson';
import { COMP_REQUEST_TIMEOUT_MS } from './assumptions';
import { ColumnFilterRow, ColumnFiltersEmpty, useColumnFilters } from './columnFilters';
import { filterCellOf, filterColumnsOf } from './viewFilterColumns';
import PayHistoryImport from './PayHistoryImport';
import { parkDrillReturn, requestReportDrill, takeDrillReturn } from './drill';
import { Avatar, DateField } from '../../tasks/components';
import { WarnMark } from './warnMark';
import { ExplainFigure, useExplainPanel } from './ExplainPanel';
import { annualBaseExplain, burdenExplain, costPerHourExplain, netPayExplain, overtimeExplain, vsPriorExplain, yoyExplain } from './compensationExplain';
import {
  DrillAmount, HoursPanel, hrs, LedgerLinesPanel, linkBtn, LoadingDots, muted, PayHistoryPanel, pctOf, plainBtn, StatementPanel, td, tdNum, th, thNum,
} from './CompensationPanels';
import CompensationPerson from './CompensationPerson.jsx';   // .jsx: beside compensationPerson.js, a case-blind disk (macOS) took the helper

// Accounting > Reporting > Employee Compensation (Neil, 10/15: "We still need
// to make employee compensation report"). Rebuilt after the 10/27 call with
// Charmi (items 11-19): every figure is the Intacct LEDGER's - the lines that
// carry the employee. Hours stay Time Clock's and say so; the pay setup,
// tenure and pay history are People's (12/01/2026), read under this report's
// own gate. Wages for everyone are payroll figures: the screen is only
// offered at the Full level on Accounting, and the backend also asks for a
// fresh identity check (step-up).
//
// THE 12/17/2026 PASS (Neil: "messy and needs a full code review and pass ...
// see an individual employee in a very clear manner ... analyze and calculate
// how much of a bonus we want to give and what they've earned to date as well
// as what may have been spent on their behalf"; he approved the pictures):
//   The list    ten columns that fit, read one way - what was paid to the
//               person, what the company paid on top, what was spent in
//               support, all in, and against the same days a year before.
//               Every column of the old table is still under Columns. What
//               the page has to say is one sentence, what is missing one
//               link, the long note How to Read This.
//   One person  a name opens the person on a page of their own
//               (CompensationPerson.jsx), not a side panel: everything
//               between the company and them, with a bonus worksheet.
//               Intacct's own layout of their report is one button there.
//   Bonuses     the whole round on one sheet: a worksheet that saves nothing
//               to anybody - what is typed stays in this browser.
// Every posted amount still opens its ledger lines and every worked-out
// figure how it is made (CLAUDE.md, Charmi 10/27/2026 item 17 and Neil
// 12/10/2026); the files beside this one hold the panels (CompensationPanels),
// the columns (compensationColumns) and the arithmetic (compensationModel,
// compensationPerson). Looks and reading only: the figures are the server's.

const MAX_MONTHS = 12;
const RETURN = 'compensation';
// The new default columns reach everyone once (their saved views stay in the list).
const LAYOUT_RESET = 'comp-2026-12-17';
const inline = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' };
const sub = { ...muted, display: 'block' };
const warnSub = { ...sub, color: 'var(--warn-fg)' };

// 10/27: the boxes under the headings (columnFilters.jsx). The Person box also finds the employee ID.
const compFilterColumns = (columns) => filterColumnsOf(columns, { instead: { name: (r) => `${r.name || ''} ${r.code || ''}` } });
// The first column (the name) stays put while the amounts scroll sideways. Its
// background comes from the .acct-comp row rules in style.css (banding and
// hover, Charmi 10/30), which paint every cell solid so the amounts scroll
// UNDER the pinned name rather than through it.
const PINNED = new Set(['name', 'label']);
const pin = { position: 'sticky', left: 0, zIndex: 1 };
const NAME_MIN = 270;
const filterCell = (col) => filterCellOf(PINNED.has(col.key) ? col.key : '')(col);
const dash = <span style={muted}>-</span>;

/** A choice between ways to see the page, drawn as one joined control. */
function Seg({ label, options, value, onChange }) {
  return (
    <div className="acct-cp-seg" role="group" aria-label={label}>
      {options.map((o) => <button key={o.key} type="button" aria-pressed={value === o.key} className={value === o.key ? 'on' : undefined} onClick={() => onChange(o.key)}>{o.label}</button>)}
    </div>
  );
}

const PERIOD_OPTIONS = [...PERIODS.map((p) => ({ key: p.key, label: p.label })), { key: 'custom', label: 'Custom' }];

/**
 * The period: three picks and Custom, which shows the two month boxes. The
 * list and one person's page share it, so a person opens on the months the
 * list was showing.
 */
function PeriodPicker({ range, onRange, custom, onCustom, error }) {
  // In December "Last 12 Months" is the same months as "This Year So Far": the one pressed stays lit.
  const [last, setLast] = useState('');
  const same = (k) => { const r = presetRange(k); return r[0] === range[0] && r[1] === range[1]; };
  const picked = custom ? 'custom' : last && last !== 'custom' && same(last) ? last : presetOf(range);
  const pick = (k) => {
    setLast(k);
    if (k === 'custom') { onCustom(true); return; }
    onCustom(false);
    onRange(presetRange(k));
  };
  return (
    <span style={{ ...inline, flexWrap: 'wrap' }}>
      <Seg label="Period" options={PERIOD_OPTIONS} value={picked} onChange={pick} />
      {picked === 'custom' && (
        <span style={inline}>
          <span style={{ width: 124 }}><DateField monthOnly value={range[0]} onChange={(v) => v && onRange([v, range[1]])} title="From Month" style={{ ...control, width: '100%' }} /></span>
          to
          <span style={{ width: 124 }}><DateField monthOnly value={range[1]} onChange={(v) => v && onRange([range[0], v])} title="To Month" style={{ ...control, width: '100%' }} /></span>
        </span>
      )}
      {error && <span role="alert" style={{ fontSize: 12, color: 'var(--dk-red-ink, #b91c1c)' }}>{error}</span>}
    </span>
  );
}

/** How to Read This: the note that stood under the table, behind one link (the Income Roll pattern). */
function HowToRead() {
  const [open, setOpen, ref] = usePopover();
  return (
    <span ref={ref} style={{ display: 'inline-flex' }}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} style={{ ...linkBtn, textDecoration: 'none', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <CircleHelp size={13} aria-hidden="true" /> How to Read This
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align="left" role="dialog" aria-label="How to read this page"
        style={{ width: 460, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: '10px 14px' }}>
        <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 2 }}>How to Read This</div>
        {HOW_TO_READ.map(([term, text], i) => (
          <div key={term} style={{ display: 'grid', gridTemplateColumns: '128px minmax(0, 1fr)', gap: 10, fontSize: 13, lineHeight: 1.45, padding: '7px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
            <strong>{term}</strong><span style={{ color: 'var(--text-secondary)' }}>{text}</span>
          </div>
        ))}
      </PopoverPanel>
    </span>
  );
}

/** The box a bonus being thought about is typed into: a number in the person's own currency, kept as typed. */
function AddBox({ value, currency, onChange, label }) {
  const [text, setText] = useState(value ? String(value) : '');
  // Cleared from outside (Clear What I Typed): the box follows.
  useEffect(() => { setText((t) => ((Number(t.replace(/,/g, '')) || 0) === (Number(value) || 0) ? t : value ? String(value) : '')); }, [value]);
  const type = (v) => {
    const clean = v.replace(/[^0-9.,]/g, '');
    setText(clean);
    onChange(Math.max(0, Number(clean.replace(/,/g, '')) || 0));
  };
  return (
    <span className={`acct-cp-add${value ? ' on' : ''}`}>
      <span aria-hidden="true">{payMoney(0, currency).replace(/[0-9.,]/g, '') || '$'}</span>
      <input type="text" inputMode="decimal" value={text} onChange={(e) => type(e.target.value)} aria-label={label} placeholder="0" />
    </span>
  );
}

export default function CompensationReport() {
  // Back from the ledger lines in Reports (drill.js): the screen as it was.
  const [parked] = useState(() => takeDrillReturn(RETURN));
  const [range, setRange] = useState(() => parked?.asked || presetRange('year'));
  const [asked, setAsked] = useState(() => parked?.asked || presetRange('year'));
  const [custom, setCustom] = useState(() => presetOf(parked?.asked || presetRange('year')) === 'custom');
  const [view, setView] = useState(() => parked?.view || 'people');
  // One person on a page of their own: { key, code, email, name }.
  const [person, setPerson] = useState(() => parked?.person || null);
  const [report, setReport] = useState(null);
  const [state, setState] = useState({ loading: true, error: '', stepUp: false });
  const [hours, setHours] = useState(null);
  const [hoursState, setHoursState] = useState({ loading: true, error: '' });
  // People's pay setup and tenure (12/01/2026): as of today, so it is read once and again on Refresh.
  const [pay, setPay] = useState(null);
  const [payError, setPayError] = useState('');
  const [panel, setPanel] = useState(null);
  const [busy, setBusy] = useState('');
  const [missingOpen, setMissingOpen] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  // 12/10/2026 (Neil: "see how these numbers are calculated"): a worked-out
  // figure opens how it is made (compensationExplain.js); one panel on the right at a time.
  const [explainOpen, explainPanel, explainClose] = useExplainPanel({ widthsKey: 'compensation' });
  useEffect(() => { if (panel) explainClose(); }, [panel, explainClose]);
  const explain = (build) => { setPanel(null); explainOpen(build); };
  // Item 05 (fix 10/24): the list is as tall as the window; the table scrolls in its own box (style.css .acct-fit-stack).
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);

  const [from, to] = range;
  const span = monthsBetween(from, to);
  const rangeError = span < 1 ? 'The start month must be on or before the end month.' : span > MAX_MONTHS ? `Pick at most ${MAX_MONTHS} months.` : '';

  // Each read keeps only its LATEST answer: two periods picked quickly never leave the older one on screen.
  const reportSeq = useRef(0);
  const hoursSeq = useRef(0);
  // The ledger figures (`quiet` = a Refresh, 10/23 item 13: the table stays on screen while it reads - and when it fails).
  const loadReport = useCallback(([f, t], quiet = false) => {
    const id = ++reportSeq.current;
    if (quiet) setState((s) => ({ ...s, syncing: true, syncError: '' }));
    else { setState({ loading: true, error: '', stepUp: false }); setPanel(null); }
    return api.getCompensationReport(f, t)
      .then((d) => { if (id !== reportSeq.current) return; setReport(d); setState({ loading: false, error: '', stepUp: false }); })
      .catch((e) => {
        if (id !== reportSeq.current) return;
        const stepUp = isStepUpRequired(e);
        const message = e?.message || 'Could not read payroll from the ledger.';
        if (stepUp) { setReport(null); setState({ loading: false, error: '', stepUp: true }); return; }
        if (quiet) { setState({ loading: false, error: '', stepUp: false, syncError: message }); return; }
        setReport(null);
        setState({ loading: false, error: message, stepUp: false });
      });
  }, []);
  // Time Clock's hours for the months that have started - the slow read, so it
  // never holds the ledger figures back. One attempt (api.js noRetry).
  const loadHours = useCallback((r, quiet = false) => {
    const id = ++hoursSeq.current;
    const hr = hoursRange(r);
    if (!hr) { setHours({ people: [] }); setHoursState({ loading: false, error: '' }); return Promise.resolve(); }
    if (quiet) setHoursState((s) => ({ ...s, syncing: true }));
    else { setHours(null); setHoursState({ loading: true, error: '' }); }
    return api.getCompensationPeople(hr[0], hr[1], { timeoutMs: COMP_REQUEST_TIMEOUT_MS })
      .then((d) => { if (id !== hoursSeq.current) return; setHours(d); setHoursState({ loading: false, error: '' }); })
      .catch((e) => { if (id === hoursSeq.current) setHoursState({ loading: false, error: isStepUpRequired(e) ? '' : loadErrorMessage(e, monthsBetween(hr[0], hr[1])) }); });
  }, []);
  // A failed read never blanks the ledger's figures: the pay columns stay empty and a line says why.
  const loadPay = useCallback(() => api.getCompensationPay()
    .then((d) => { setPay(d); setPayError(''); })
    .catch((e) => setPayError(isStepUpRequired(e) ? '' : (e?.message || 'Could not read pay and tenure from People.'))), []);
  useEffect(() => { loadReport(asked); loadHours(asked); }, [asked, loadReport, loadHours]);
  useEffect(() => { loadPay(); }, [loadPay]);
  // Refresh reads the ledger fresh (a correction made in Intacct shows, item 11), the hours and the pay setup again.
  const sync = useTableSync(useCallback(() => { setSyncTick((n) => n + 1); return Promise.all([loadReport(asked, true), loadHours(asked, true), loadPay()]); }, [asked, loadReport, loadHours, loadPay]));
  const reloadAll = () => { loadReport(asked); loadHours(asked); loadPay(); };

  // 10/30 (Neil: "What does this RUN REPORT do? If nothing then please take
  // it out"): no button - a valid range runs itself; typed months wait a beat
  // so picking both costs one read, a pick from the three runs at once.
  useEffect(() => {
    if (rangeError || (from === asked[0] && to === asked[1])) return undefined;
    const t = setTimeout(() => setAsked([from, to]), custom ? 600 : 0);
    return () => clearTimeout(t);
  }, [from, to, rangeError, asked, custom]);

  // Every range the figures are read over ends where the server read to (a year still running: today).
  const periods = useMemo(() => (report ? {
    cur: { from: report.from, to: report.through || report.to },
    prior: { from: report.prior?.from || '', to: report.prior?.through || report.prior?.to || '' },
  } : null), [report]);
  const curLabel = periods ? periodLabel(periods.cur.from, periods.cur.to) : '';
  const priorLabel = periods?.prior.from ? periodLabel(periods.prior.from, periods.prior.to) : '';
  // Neil, 12/30/2026 (was: everyone who has left is hidden, 11/05/2026): the list is whoever has something in the
  // period, a leaver included. Gone AND nothing in it = off the list, their cost still in the year before's total,
  // unless Customize > Show Inactive Employees is on (off by default, kept per person).
  const [prefs, setPrefs] = useAccountingPrefs();
  const showInactive = !!prefs.compShowInactive;
  const paid = useMemo(() => withPay(report?.people, pay, { to: report?.through || report?.to }), [report, pay]);
  const merged = useMemo(() => {
    const m = withHours(paid.rows, hours);
    // By name: the company and department moved under the name (12/17/2026), so their order no longer reads.
    const byName = [...m.rows].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a.code || '').localeCompare(String(b.code || '')));
    return { ...m, rows: withRange(byName, hoursRange(asked)) };
  }, [paid, hours, asked]);
  const before = useMemo(() => (showInactive ? [] : merged.rows.filter(paidOnlyBefore)), [merged, showInactive]);
  const kept = useMemo(() => (showInactive ? merged.rows : merged.rows.filter((r) => !paidOnlyBefore(r))), [merged, showInactive]);
  const here = useMemo(() => kept.filter((r) => r.active !== false), [kept]);   // working here today
  const leavers = useMemo(() => kept.filter((r) => r.active === false && !r.priorOnly).length, [kept]);
  // A change dated after the day the period was read to has not taken effect yet.
  const changes = useMemo(() => (report ? payChangeRows(pay, { from: report.from, to: report.through || report.to, showInactive }) : []), [pay, report, showInactive]);

  // ── Bonuses: a worksheet. What is typed stays in this browser, for the person signed in.
  const myEmail = useRole()?.myEmail || '';
  const [draft, setDraft] = useState(() => readBonusDraft(myEmail));
  const typeBonus = useCallback((key, amount) => setDraft((d) => {
    const next = { ...d };
    if (amount > 0) next[key] = amount; else delete next[key];
    writeBonusDraft(myEmail, next);
    return next;
  }), [myEmail]);
  const clearDraft = () => { setDraft({}); writeBonusDraft(myEmail, {}); };
  // All of the calendar year before the period's: the prior column when that is what it holds, else one more read.
  const lastYear = report ? String(Number((report.through || report.to).slice(0, 4)) - 1) : '';
  const priorIsLastYear = !!report?.prior && report.prior.from === `${lastYear}-01-01` && (report.prior.through || report.prior.to) === `${lastYear}-12-31`;
  const [lastYearRead, setLastYearRead] = useState(null);   // { year, byCode } | { year, error }
  const needLastYear = (view === 'bonuses' || !!person) && !!lastYear && !priorIsLastYear;
  useEffect(() => {
    if (!needLastYear || lastYearRead?.year === lastYear) return undefined;
    let alive = true;
    api.getCompensationReport(`${lastYear}-01`, `${lastYear}-12`)
      .then((d) => { if (alive) setLastYearRead({ year: lastYear, byCode: Object.fromEntries((d?.people || []).map((p) => [String(p.code || '').toUpperCase(), Number(p.cur?.bonus) || 0])) }); })
      .catch((e) => { if (alive) setLastYearRead({ year: lastYear, error: isStepUpRequired(e) ? 'Confirm it is you, then open Bonuses again.' : (e?.message || 'Could not read last year from the ledger.') }); });
    return () => { alive = false; };
  }, [needLastYear, lastYear, lastYearRead?.year, syncTick]);
  const lastYearBonuses = useMemo(() => {
    if (!report) return null;
    if (priorIsLastYear) return Object.fromEntries((report.people || []).map((p) => [String(p.code || '').toUpperCase(), Number(p.prior?.bonus) || 0]));
    return lastYearRead?.year === lastYear && lastYearRead.byCode ? lastYearRead.byCode : null;
  }, [report, priorIsLastYear, lastYearRead, lastYear]);
  const round = useMemo(() => bonusRound((showInactive ? kept : here).filter((r) => !r.priorOnly), draft, lastYearBonuses, rowKey), [kept, here, showInactive, draft, lastYearBonuses]);

  const onChanges = view === 'changes';
  const onBonuses = view === 'bonuses';
  const onPeople = view === 'people';
  const all = useMemo(() => (onPeople ? kept : onChanges ? changes : onBonuses ? round.rows : groupRows(kept, view)), [kept, view, changes, round, onPeople, onChanges, onBonuses]);
  const baseTotals = useMemo(() => annualBaseTotals(here), [here]);
  const gaps = useMemo(() => gapNotes({ pay, rows: kept, notInPeople: report?.notInPeople || 0, paycheckRead: report?.paycheckRead !== false, timeClockOnly: merged.timeClockOnly }), [pay, kept, report, merged]);
  // Item 01: the standard view over the rows of the view picked (each keeps its own); the totals follow it.
  const columns = useMemo(() => compColumns(view, { report, lastYear }), [view, report, lastYear]);
  const boxes = useMemo(() => compFilterColumns(columns), [columns]);
  const filters = useColumnFilters(all, boxes);
  const tv = useTableView(`comp-ledger-${view}`, columns, filters.rows, { resetOnce: LAYOUT_RESET, ready: accountingPrefsLoaded() });
  const rows = tv.rows;
  const narrowed = !!tv.count || filters.filtering;
  // Filtered, the total is the rows on screen and nobody else.
  const total = useMemo(() => withPriorOf(onChanges ? [] : rows, onChanges || onBonuses || narrowed ? [] : before), [rows, onChanges, onBonuses, narrowed, before]);
  const pickView = (k) => { if (k !== view) filters.clear(); setView(k); };
  const hoursPending = hoursState.loading && !hours;
  const payPending = !pay && !payError;

  const exportFile = async (key, build, format) => {
    setBusy(`${key}-${format}`);
    try {
      const file = await linesFile(build(), format);
      downloadBlob(file.name, file);
    } finally { setBusy(''); }
  };
  const exportItems = (key, build, disabled) => [
    { key: 'excel', label: 'Excel', hint: 'Workbook with the totals as formulas', onPick: () => exportFile(key, build, 'excel'), busy: busy === `${key}-excel`, disabled },
    { key: 'pdf', label: 'PDF', hint: 'Landscape, ready to print', onPick: () => exportFile(key, build, 'pdf'), busy: busy === `${key}-pdf`, disabled },
    { key: 'csv', label: 'CSV', onPick: () => exportFile(key, build, 'csv'), busy: busy === `${key}-csv`, disabled },
  ];
  const covered = coveredLabel(report);
  // Exactly what the view leaves (no Personal Hours anywhere, item 15).
  const tableExport = () => viewTable(rows, tv.columns, {
    title: `Compensation - ${VIEWS.find((v) => v.key === view)?.label || ''}`,
    subtitle: onChanges ? `${covered}  ·  Pay changes that took effect in these days, from People`
      : onBonuses ? `${covered}  ·  A worksheet: the Add column is typed, not saved or paid. Totals count the people paid in dollars.`
        : `${covered}  ·  From the Intacct ledger; hours from Time Clock; pay and tenure from People`,
    period: covered.replace(/\//g, '-'), ...(onChanges ? { totals: false } : null),
    // Rupees are never added to dollars: the worksheet's totals take the dollar rows.
    ...(onBonuses ? { totalLabel: 'Total, Paid in Dollars' } : null),
  });

  const nameOf = (r) => r.name || r.label || 'Total';
  const openStatement = (r, name = nameOf(r)) => setPanel({ kind: 'statement', subject: r, name, code: r.code || '' });
  const openPerson = (r) => { setPanel(null); explainClose(); setPerson({ key: rowKey(r), code: r.code || '', email: r.email || '', name: r.name || '' }); window.scrollTo?.(0, 0); };
  const closePerson = () => { setPanel(null); explainClose(); setPerson(null); };
  const openLines = (subject, name, key, period, account = null, back = null, extra = null) => setPanel({ kind: 'lines', subject, name, key, period, account, back, ...extra });
  const openHours = (r, key) => setPanel({ kind: 'hours', subject: r, name: r.name, key });
  // A drill all the way to Reports' ledger lines; Back there returns here as it is (drill.js).
  const openInReports = ({ account, accountName, subject, name, range: r }) => {
    parkDrillReturn(RETURN, { asked, view, person });
    const codes = subject.codes || [];
    requestReportDrill({
      account, accountName, from: r.from, to: r.to,
      ...(codes.length === 1 ? { party: { kind: 'employee', code: codes[0], name } } : { dims: { employee: codes } }),
      back: { label: 'Back to Compensation', sub: RETURN },
    });
  };
  // What an explanation's rows open: a line's ledger lines, a person's days, the gross the payroll journal paid.
  const goFor = (r, name) => ({
    lines: (key, period) => openLines(r, name, key, period),
    hours: r.email && r.codes?.length === 1 ? (key) => openHours(r, key) : null,
    gross: (period) => openLines(r, name, 'totalPayroll', period, null, null, { payroll: true, figure: Number(r[period]?.pjGross) || 0, title: 'Gross Pay in the Payroll Journal' }),
  });
  const explainNetPay = (r, name, period = 'cur') => explain(() => netPayExplain(r, name, period === 'cur' ? curLabel : priorLabel, goFor(r, name), period));

  const moneyCells = (r, name, strong = false) => Object.fromEntries(COLUMN_LINES.map((l) => {
    const v = r.cur?.[l.key];
    const style = { ...tdNum, ...(strong || l.key === 'allIn' ? { fontWeight: strong ? 700 : 600 } : null) };
    if (l.worked) {
      return [l.key, (
        <td style={style}>
          {v == null ? <span style={muted} title="The payroll journal could not be read for this person in this period.">Not known</span>
            : !Number(v) ? <Amount value={0} zero="dash" />
              : <ExplainFigure label={`${l.label} for ${name}`} onOpen={() => explainNetPay(r, name)}><Amount value={v} /></ExplainFigure>}
        </td>
      )];
    }
    const fees = Number(r.cur?.fees) || 0;
    const wages = Number(r.cur?.totalPayroll) || 0;
    return [l.key, (
      <td style={style}>
        <DrillAmount value={v} label={`${l.label} for ${name}`} onOpen={() => openLines(r, name, l.key, 'cur')} />
        {l.key === 'paid' && !strong && fees > 0 && <span style={sub}>{wages ? `${wholeDollars(fees)} of it fees` : 'Fees'}</span>}
      </td>
    )];
  }));
  // Charmi, Teams 11/05/2026 ("Can we have drill down options here as well"):
  // a person's hours open the days behind them, from their Time Sheet.
  const hourCells = (r, strong = false) => Object.fromEntries(HOUR_COLUMNS.map((c) => [c.key, (
    <td style={{ ...tdNum, ...(strong ? { fontWeight: 700 } : null) }} title="From Time Clock's payroll cards">
      {hoursPending ? <span style={muted}>...</span> : !r[c.key] ? '-' : r.email && onPeople
        ? <button type="button" className="acct-drill" onClick={() => openHours(r, c.key)} title={`Open the days behind ${r.name}'s ${c.short} hours`}>{hrs(r[c.key])}</button>
        : hrs(r[c.key])}
    </td>
  )]));

  // Worked out, not posted: each opens how it is made (12/10/2026), its posted
  // inputs opening their ledger lines and a person's hours their days.
  const explainers = {
    costPerHour: (r, name, go) => costPerHourExplain(r, name, curLabel, go),
    burdenPct: (r, name, go) => burdenExplain(r, name, curLabel, go),
    overtimePct: (r, name, go) => overtimeExplain(r, name, curLabel, go),
    yoyPct: (r, name, go) => yoyExplain(r, name, curLabel, priorLabel, go),
  };
  const insightCells = (r, strong = false, name = nameOf(r)) => {
    const v = insight(r);
    const go = { ...goFor(r, name), hours: r.email && onPeople ? (key) => openHours(r, key) : null };
    const vp = vsPrior(r);
    return {
      ...Object.fromEntries(INSIGHT_COLUMNS.map((c) => [c.key, (
        <td style={{ ...tdNum, ...(strong ? { fontWeight: 700 } : null) }} title={c.hint}>
          {v[c.key] == null ? dash : (
            <ExplainFigure label={`${c.label} for ${name}`} onOpen={() => explain(() => explainers[c.key](r, name, go))}>{insightText(c, v[c.key])}</ExplainFigure>
          )}
        </td>
      )])),
      vsPrior: (
        <td style={{ ...tdNum, color: 'var(--text-secondary)', ...(strong ? { fontWeight: 700 } : null) }}>
          {!vp.text ? dash : <ExplainFigure label={`All In against before for ${name}`} onOpen={() => explain(() => vsPriorExplain(r, name, curLabel, priorLabel, go))}>{vp.text}</ExplainFigure>}
        </td>
      ),
    };
  };
  const personCell = (r, notes = null) => (
    <td style={{ ...td, ...pin, minWidth: NAME_MIN }}>
      <button type="button" style={{ ...plainBtn, display: 'inline-flex', alignItems: 'center', gap: 10 }} onClick={() => openPerson(r)} title={`Open ${r.name} - everything between the company and them${r.code ? ` (${r.code})` : ''}`}>
        <Avatar email={r.email} name={r.name} size={28} card={false} />
        <span>
          <strong>{r.name}</strong>
          <span style={sub}>{[r.title, r.companyName].filter(Boolean).join(' · ') || r.code}</span>
          {notes}
        </span>
      </button>
    </td>
  );
  const peopleCells = (r) => {
    const p = r.pay;
    const now = payOf(r);
    const lc = p?.lastChange;
    const w = worksAs(r);
    return {
      name: personCell(r, (
        <>
          {r.nameMismatch && <span style={warnSub} title={`In People, ${r.code} is on ${r.nameMismatch}'s record. Fix the employee code on People > Job.`}><WarnMark />People has {r.code} on {r.nameMismatch}</span>}
          {leftWords(r) && <span style={sub}>{leftWords(r)}</span>}
          {r.offLedger && <span style={warnSub} title="This person works here today and has a pay rate in People, but no ledger line in these months carries them as the Employee in Intacct.">Nothing on the ledger yet</span>}
          {r.priorOnly && <span style={sub} title="The ledger carries this person in the same days a year before and not in this period. They stay on the list so the comparison is like for like.">Nothing in this period</span>}
        </>
      )),
      worksAs: <td style={{ ...td, whiteSpace: 'nowrap' }}>{w.main || dash}{w.sub && <span style={sub}>{w.sub}</span>}</td>,
      company: <td style={td}>{r.companyName || <span style={muted}>No Company</span>}</td>,
      department: <td style={td}>{r.department || dash}</td>,
      title: <td style={td}>{r.title || dash}</td>,
      startDate: (
        <td style={{ ...td, whiteSpace: 'nowrap' }}>
          {p?.startDate ? <>{formatDate(p.startDate)}<span style={sub}>{tenureText(p.tenureMonths)}</span></> : p ? <span style={{ color: 'var(--warn-fg)' }}>Not set in People</span> : dash}
        </td>
      ),
      tenure: <td style={{ ...td, whiteSpace: 'nowrap' }}>{tenureText(p?.tenureMonths) || dash}</td>,
      employmentType: <td style={td}>{employmentLabel(p?.employmentType) || dash}</td>,
      payType: <td style={td}>{payTypeLabel(now.payType) || dash}</td>,
      rate: (
        <td style={tdNum} title={p?.rateEffective ? `In force since ${formatDate(p.rateEffective)} (People > Pay & Benefits)` : p && Number(p.rate) > 0 ? 'The pay setup in People > Pay & Benefits' : now.rate ? "Time Clock's rate for these months; nobody in People matches this row" : undefined}>
          {payPending ? <span style={muted}>...</span> : now.rate ? <>{payMoney(now.rate, now.currency)}<span style={sub}>{payUnit(now.payType)}{r.active === false ? ', when they left' : ''}</span></> : dash}
        </td>
      ),
      annualBase: (
        <td style={tdNum} title={p?.annualBase ? (p.payType === 'salary' ? 'The monthly salary x 12' : `The hourly rate x ${Number(pay?.annualHours || 2080).toLocaleString('en-US')} hours`) : undefined}>
          {p?.annualBase ? payMoney(p.annualBase, p.currency) : dash}
        </td>
      ),
      lastChange: (
        <td style={{ ...td, whiteSpace: 'nowrap' }}>
          {lc ? <>{formatDate(lc.effectiveDate)}<span style={sub}>{changeText(lc)}</span></> : p && Number(p.rate) > 0 ? <span style={muted}>None on record</span> : dash}
        </td>
      ),
      monthsSinceChange: <td style={tdNum}>{p?.monthsSinceChange == null ? dash : p.monthsSinceChange}</td>,
    };
  };
  const changeCells = (c) => ({
    name: personCell(c),
    company: <td style={td}>{c.companyName || <span style={muted}>No Company</span>}</td>,
    department: <td style={td}>{c.department || dash}</td>,
    title: <td style={td}>{c.title || dash}</td>,
    effectiveDate: <td style={{ ...td, whiteSpace: 'nowrap' }}>{formatDate(c.effectiveDate)}</td>,
    kind: <td style={{ ...td, ...(c.kind === 'Decrease' ? { color: 'var(--warn-fg)' } : null) }}>{c.kind}</td>,
    payType: <td style={td}>{payTypeLabel(c.payType)}<span style={sub}>{payUnit(c.payType)}</span></td>,
    previous: <td style={tdNum}>{c.previous == null ? dash : <Amount value={c.previous} />}</td>,
    rate: <td style={tdNum}>{payMoney(c.rate, c.currency)}</td>,
    change: <td style={tdNum}>{c.change == null ? dash : <Amount value={c.change} />}</td>,
    pct: <td style={tdNum}>{pctText(c.pct) || dash}</td>,
    currency: <td style={td}>{c.currency || 'USD'}</td>,
    changedBy: <td style={td}>{c.changedBy || dash}</td>,
    changedAt: <td style={{ ...td, whiteSpace: 'nowrap' }}>{c.changedAt ? formatDate(c.changedAt) : dash}</td>,
  });
  const bonusCells = (r) => {
    const w = worksAs(r);
    const p = r.pay;
    const cur = p?.currency || 'USD';
    const b = r.round;
    const base = Number(p?.annualBase) || 0;
    const given = Number(r.cur?.bonus) || 0;
    const ofBase = (n) => (base > 0 && b.usd ? `${pctOf(n / base * 100, 1)} of base` : '');
    return {
      name: personCell(r),
      worksAs: <td style={{ ...td, whiteSpace: 'nowrap' }}>{w.main || dash}{w.sub && <span style={sub}>{w.sub}</span>}</td>,
      company: <td style={td}>{r.companyName || <span style={muted}>No Company</span>}</td>,
      department: <td style={td}>{r.department || dash}</td>,
      annualBase: <td style={tdNum}>{payPending ? <span style={muted}>...</span> : base ? payMoney(base, cur) : dash}</td>,
      paid: <td style={tdNum}><DrillAmount value={r.cur?.paid} label={`Paid to ${r.name}`} onOpen={() => openLines(r, r.name, 'paid', 'cur')} />{Number(r.cur?.fees) > 0 && !Number(r.cur?.totalPayroll) && <span style={sub}>Fees</span>}</td>,
      bonusLast: <td style={tdNum}>{r.bonusLastYear == null ? <span style={muted}>...</span> : r.bonusLastYear ? <Amount value={r.bonusLastYear} /> : dash}</td>,
      bonus: <td style={tdNum}><DrillAmount value={given} label={`Bonuses for ${r.name}`} onOpen={() => openLines(r, r.name, 'bonus', 'cur')} />{given > 0 && ofBase(given) && <span style={sub}>{ofBase(given)}</span>}</td>,
      add: <td style={tdNum}><AddBox value={r.add} currency={cur} onChange={(v) => typeBonus(rowKey(r), v)} label={`Bonus to add for ${r.name}`} /></td>,
      wouldBe: <td style={tdNum}>{!r.add ? dash : b.usd ? <><Amount value={b.periodBonuses} />{ofBase(b.periodBonuses) && <span style={sub}>{ofBase(b.periodBonuses)}</span>}</> : payMoney(r.add, cur)}</td>,
      cost: <td style={tdNum}>{!r.add ? dash : <>{b.usd ? <Amount value={b.cost} /> : payMoney(b.cost, cur)}<span style={sub}>{b.taxes > 0 ? `${wholeDollars(b.taxes)} payroll taxes` : 'No payroll taxes'}</span></>}</td>,
    };
  };
  const rowCells = (r) => {
    if (onChanges) return changeCells(r);
    if (onBonuses) return bonusCells(r);
    return {
      ...(onPeople ? peopleCells(r) : null),
      label: <td style={{ ...td, ...pin }}><button type="button" style={{ ...plainBtn, fontWeight: 700 }} onClick={() => openStatement(r)} title={`Open the compensation report for ${r.label}`}>{r.label}</button></td>,
      people: <td style={tdNum}>{r.people}</td>,
      ...hourCells(r),
      ...moneyCells(r, nameOf(r)),
      ...insightCells(r),
    };
  };
  const strongNum = { ...tdNum, fontWeight: 700 };
  const totalCells = () => {
    if (onBonuses) {
      const u = round.usd;
      const sum = (k) => rows.filter((r) => r.round.usd).reduce((s, r) => s + (Number(k(r)) || 0), 0);
      return {
        name: <td style={{ ...td, ...pin, fontWeight: 700 }}>Total, Paid in Dollars</td>,
        paid: <td style={strongNum}><Amount value={sum((r) => r.cur?.paid)} zero="dash" /></td>,
        bonusLast: <td style={strongNum}>{lastYearBonuses ? <Amount value={sum((r) => r.bonusLastYear)} zero="dash" /> : <span style={muted}>...</span>}</td>,
        bonus: <td style={strongNum}><Amount value={sum((r) => r.cur?.bonus)} zero="dash" /></td>,
        add: <td style={strongNum}><Amount value={sum((r) => r.add)} zero="dash" /></td>,
        wouldBe: <td style={strongNum}>{u.add ? <Amount value={sum((r) => (r.add ? r.round.periodBonuses : r.cur?.bonus))} /> : dash}</td>,
        cost: <td style={strongNum}><Amount value={sum((r) => (r.add ? r.round.cost : 0))} zero="dash" /></td>,
      };
    }
    return {
      [onPeople ? 'name' : 'label']: <td style={{ ...td, ...pin, fontWeight: 700 }}><button type="button" style={{ ...plainBtn, fontWeight: 700 }} onClick={() => openStatement(total, 'Total')} title="Open the compensation report for everyone listed">Total</button></td>,
      people: <td style={strongNum}>{total.people}</td>,
      ...hourCells(total, true),
      ...moneyCells(total, 'Total', true),
      ...insightCells(total, true, 'Total'),
    };
  };

  // ── What the page has to say, as one sentence (no tiles, no boxes).
  const sentence = () => {
    if (!report) return null;
    const s = { color: 'var(--text-primary)' };
    const lead = <span>{covered}{narrowed ? `, ${rows.length} of ${all.length} rows pass the filters` : ''}. </span>;
    if (onChanges) {
      return <>{lead}{payPending ? 'Reading pay changes from People...' : `${changes.length} pay ${changes.length === 1 ? 'change' : 'changes'} took effect in these days.`}</>;
    }
    if (onBonuses) {
      const u = round.usd;
      const typed = u.people > 0 || round.other.length > 0;
      const sawLast = !!lastYearBonuses;
      return (
        <>
          <strong style={s}>{wholeDollars(u.given)}</strong> in bonuses {periodPhrase(report)} to {u.givenPeople} {u.givenPeople === 1 ? 'person' : 'people'}
          {sawLast ? <>, against <strong style={s}>{wholeDollars(u.lastYear)}</strong> in all of {lastYear}</> : ''}.{' '}
          {typed ? (
            <>Typed here: {u.people > 0 && <><strong style={s}>{wholeDollars(u.add)}</strong> for {u.people} {u.people === 1 ? 'person' : 'people'}, <strong style={s}>{wholeDollars(u.cost)}</strong> with the payroll taxes the company adds</>}
              {round.other.map((o, i) => <span key={o.currency}>{u.people > 0 || i ? ', and ' : ''}<strong style={s}>{payMoney(o.add, o.currency)}</strong> for {o.people} {o.people === 1 ? 'person' : 'people'} paid in {o.currency}</span>)}.</>
          ) : 'Nothing is typed yet.'}
        </>
      );
    }
    const c = total.cur || {};
    const than = moreOrLess(c.allIn, Number(total.prior?.allIn) || 0);
    const count = onPeople ? rows.length : total.people;
    return (
      <>
        <span>{covered}, {count} {count === 1 ? 'person' : 'people'}{leavers && !narrowed ? `, ${leavers} of whom ${leavers === 1 ? 'has' : 'have'} left` : ''}{narrowed ? `, ${rows.length} of ${all.length} rows pass the filters` : ''}. </span>
        <strong style={s}>{wholeDollars(c.paid)}</strong> paid to them, <strong style={s}>{wholeDollars(c.onTop)}</strong> paid on top by the company and{' '}
        <strong style={s}>{wholeDollars(c.support)}</strong> spent in support of their work: <strong style={s}>{wholeDollars(c.allIn)}</strong> all in{than ? `, ${than} ${priorWords(report)}` : ''}.
        {before.length > 0 && !narrowed && <span title={before.map((r) => r.name).join(', ')}> {before.length} {before.length === 1 ? 'person' : 'people'} paid only a year before {before.length === 1 ? 'is' : 'are'} not listed; what they cost is in that year's total.</span>}
      </>
    );
  };

  const periodControl = <PeriodPicker range={range} onRange={setRange} custom={custom} onCustom={setCustom} error={rangeError} />;
  const refresh = <SyncButton onSync={sync.sync} busy={!!state.syncing || !!hoursState.syncing} syncedAt={sync.syncedAt} what="Compensation" />;
  const personRow = person ? merged.rows.find((r) => rowKey(r) === person.key) || merged.rows.find((r) => (person.email && r.email === person.email && !r.nameMismatch) || (!person.email && person.code && r.code === person.code)) : null;

  return (
    <>
    {person ? (
      <CompensationPerson
        key={person.key} who={person} row={personRow} report={report} loading={state.loading} error={state.error} stepUp={state.stepUp} onRetry={reloadAll}
        asked={asked} syncTick={syncTick} payMeta={pay} payPending={payPending} peers={kept} hoursPending={hoursPending}
        lastYear={lastYear} lastYearBonus={lastYearBonuses ? Number(lastYearBonuses[String(person.code || '').toUpperCase()]) || 0 : null}
        draft={draft[person.key] || 0} onDraft={(v) => typeBonus(person.key, v)}
        periodControl={periodControl} refresh={refresh} onBack={closePerson} onRange={(r) => { setCustom(presetOf(r) === 'custom'); setRange(r); }}
        onLines={openLines} onHours={openHours} onExplain={explain} onNetPay={explainNetPay} goFor={goFor}
        onStatement={(r, name) => openStatement(r, name)} onPayHistory={(r) => setPanel({ kind: 'payHistory', name: r.name, pay: r.pay })}
        exportItems={(build) => exportItems('statement', build, false)} curLabel={curLabel} priorLabel={priorLabel}
      />
    ) : (
    <div ref={setBox} className="acct-fit-stack acct-cp-list" data-testid="compensation-stack" style={fit}>
      {/* The two picks that decide what the page is - the period and the view - always in sight;
          the table's own tools (its saved views, filters, columns) end the line under them. */}
      <div className="acct-cp-picks">
        {periodControl}
        <Seg label="View" options={VIEWS} value={view} onChange={pickView} />
      </div>
      <ControlBar className="acct-cp-bar" trailing={(
        <ExportMenu disabled={!report || !rows.length} items={exportItems('people', tableExport, !report)} />
      )}>
        <TableViewBar key={view} view={tv} />
        {onBonuses && Object.keys(draft).length > 0 && <button type="button" style={{ ...control, cursor: 'pointer' }} onClick={clearDraft}>Clear What I Typed</button>}
        <BarMore level={2} active={showInactive ? 1 : 0}>
          <CustomizeButton active={showInactive}>
            <Toggle checked={showInactive} onChange={(v) => setPrefs({ compShowInactive: v })} label="Show Inactive Employees"
              hint="People who have left and have nothing in the period, and leavers under Pay Changes and Bonuses, are left out until this is on." />
          </CustomizeButton>
        </BarMore>
        {/* Round 3 (item 02): on a short row Refresh is the fourth to move into More, Export the fifth. */}
        <div className="acct-bar-end">
          <BarMore level={4}>{refresh}</BarMore>
        </div>
      </ControlBar>

      {state.stepUp ? (
        <StepUpNeeded label="Payroll, benefits and taxes by person." onVerified={reloadAll} />
      ) : state.loading ? (
        <LoadingDots hint={buildingHint(monthsBetween(asked[0], asked[1]))} />
      ) : state.error ? (
        <ErrorBanner message={state.error} onRetry={reloadAll} />
      ) : report && !merged.rows.length && !changes.length ? (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-secondary)', fontSize: 14 }}>{emptyReason(report)}</div>
      ) : report && (
        <div className="acct-stack-card acct-stack-main" data-testid="compensation-main">
          <p className="acct-cp-say" data-testid="comp-sentence">{sentence()}</p>
          {onBonuses && (
            <p className="acct-cp-quiet">
              A worksheet for deciding. What you type stays in this browser for you alone; nothing is saved to a person, sent or paid. Paying a bonus stays on the Time Sheet.
              {lastYearRead?.year === lastYear && lastYearRead.error ? <span style={{ color: 'var(--warn-fg)' }}> {lastYear} could not be read: {lastYearRead.error}</span> : ''}
            </p>
          )}
          {!onChanges && !onBonuses && (
            <p className="acct-cp-quiet">
              {gaps.length > 0 && (
                <>
                  <button type="button" style={{ ...linkBtn, color: 'var(--warn-fg)' }} aria-expanded={missingOpen} aria-controls="comp-gaps" onClick={() => setMissingOpen((v) => !v)}><WarnMark />{missingWords(gaps.length)}</button>
                  {' · '}
                </>
              )}
              <HowToRead />
              {hoursPending && <span role="status"> · Loading Time Clock hours... {buildingHint(monthsBetween(asked[0], asked[1]))}</span>}
              {baseTotals.length > 0 && (
                <span data-testid="comp-base-line"> · Annualized base pay today: {baseTotals.map((t, i) => (
                  <span key={t.currency}>{i ? ' and ' : ''}<ExplainFigure label={`Annualized base pay today${baseTotals.length > 1 ? ` in ${t.currency}` : ''}`} onOpen={() => explain(() => annualBaseExplain(here, pay?.annualHours || 2080, pay?.asOf ? formatDate(pay.asOf) : ''))}>{payMoney(t.amount, t.currency)}</ExplainFigure> for {t.people} {t.people === 1 ? 'person' : 'people'}{baseTotals.length > 1 ? ` paid in ${t.currency}` : ''}</span>
                ))}</span>
              )}
            </p>
          )}
          {onChanges && (
            <p className="acct-cp-quiet">
              From People &gt; Pay &amp; Benefits, newest first{pay?.historyFrom ? `; Nexus holds pay changes from ${formatDate(pay.historyFrom)} on` : ''}. An hourly rate is never compared with a salary, or one currency with another - those rows say what changed.
              {' '}Pay from before it was recorded in Nexus can be loaded once from payroll records:{' '}
              <button type="button" style={linkBtn} onClick={() => setPanel({ kind: 'import' })}>Import Earlier Pay History</button>
            </p>
          )}
          {missingOpen && !onChanges && !onBonuses && gaps.length > 0 && (
            <ul id="comp-gaps" data-testid="comp-gaps" aria-label="Missing From This Report" className="acct-cp-gaps">
              {gaps.map((g) => <li key={g}>{g}</li>)}
            </ul>
          )}
          {state.syncError && (
            <div role="alert" className="acct-cp-alert"><WarnMark />Could not refresh, so these are the figures from the last read: {state.syncError}</div>
          )}
          {payError && (
            <div role="alert" className="acct-cp-alert">
              <WarnMark />Pay and tenure could not be read from People: {payError}{' '}
              <button type="button" style={linkBtn} onClick={loadPay}>Try Again</button>
            </div>
          )}
          {hoursState.error && !onChanges && !onBonuses && (
            <div role="alert" className="acct-cp-alert">
              <WarnMark />Time Clock hours could not be built: {hoursState.error}{' '}
              <button type="button" style={linkBtn} onClick={() => loadHours(asked)}>Try Again</button>
            </div>
          )}
          {/* Item 05 (round 3): the heading block pins as one piece (acct-sticky-head) -
              each heading keeps position: relative for its drag handle (ViewHead's ColumnResizer:
              widths are kept per person, item 17). 10/27: the filter boxes are in that block. */}
          <table className="acct-sticky-head acct-comp" style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr>
                {tv.columns.map((c) => {
                  const w = tv.manualWidth(c.key);
                  return (
                    <ViewHead key={c.key} view={tv} col={c} aria-label={c.label} className={PINNED.has(c.key) ? 'acct-head' : undefined}
                      style={{ ...(c.type ? thNum : th), position: PINNED.has(c.key) ? 'sticky' : 'relative', ...(w ? { width: w, minWidth: w, maxWidth: w } : null) }}>
                      <span style={{ whiteSpace: 'normal' }}>{c.label}</span>
                    </ViewHead>
                  );
                })}
              </tr>
              <ColumnFilterRow columns={tv.columns} filterColumns={boxes} typed={filters.typed} onChange={filters.setFilter} cellProps={filterCell} />
            </thead>
            <tbody>
              {!rows.length && (onChanges && !narrowed
                ? (
                  <tr><td colSpan={tv.columns.length} style={{ ...td, padding: 24, textAlign: 'center', color: 'var(--text-secondary)' }}>
                    {payPending ? 'Reading pay changes from People...' : payError ? 'Pay changes could not be read from People.' : 'No pay change took effect in these days.'}
                  </td></tr>
                )
                : <ColumnFiltersEmpty colSpan={tv.columns.length} onClear={filters.clear} />)}
              {rows.map((r) => (
                <tr key={onPeople || onBonuses ? rowKey(r) : r.key || 'none'}>{viewCells(tv, rowCells(r))}</tr>
              ))}
            </tbody>
            {!!rows.length && !onChanges && (
              <tfoot>
                <tr>{viewCells(tv, totalCells(), () => <td style={td} />)}</tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
    )}
    {/* Beside the stack, not in it: the stack lets each child grow to its content
        (.acct-fit-stack > *), which stretched the fixed panel past the window so a
        long report could not scroll (1440 check, 10/28). */}
    {panel?.kind === 'statement' && report && (
      <StatementPanel key={`s-${panel.name}`} panel={panel} curLabel={curLabel} priorLabel={priorLabel} onClose={() => setPanel(null)}
        onLines={(key, period, account) => openLines(panel.subject, panel.name, key, period, account, panel)}
        onNetPay={(period) => explainNetPay(panel.subject, panel.name, period)}
        exportItems={(build) => exportItems('statement', build, false)} payMeta={pay} />
    )}
    {panel?.kind === 'import' && (
      <PayHistoryImport pay={pay} onClose={() => setPanel(null)} onImported={loadPay} />
    )}
    {panel?.kind === 'payHistory' && (
      <PayHistoryPanel name={panel.name} pay={panel.pay} meta={pay} onClose={() => setPanel(null)} />
    )}
    {panel?.kind === 'hours' && (
      <HoursPanel key={`h-${panel.subject.email}-${panel.key}`} panel={panel} range={hoursRange(asked)} onClose={() => setPanel(null)} />
    )}
    {explainPanel}
    {panel?.kind === 'lines' && periods && (
      <LedgerLinesPanel key={`l-${panel.name}-${panel.key}-${panel.period}-${panel.account || ''}-${panel.range?.from || ''}-${panel.payroll ? 'p' : ''}`} panel={panel} periods={periods}
        onClose={() => setPanel(null)} onBack={panel.back ? () => setPanel(panel.back) : null} onReports={openInReports} />
    )}
    </>
  );
}
