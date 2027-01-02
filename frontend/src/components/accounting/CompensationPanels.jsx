import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Printer } from 'lucide-react';
import { api } from '../../api';
import { ErrorBanner } from '../AsyncState';
import Amount, { formatAmount } from './Amount';
import { control, ExportMenu } from './reportControls';
import { linesFile } from './linesExport';
import { formatDate } from '../../lib/datetime';
import { printPdf } from '../../lib/printPdf';
import { formatHM, formatHoursHM } from '../../lib/hoursText';
import {
  changeText, drillAccounts, drillSpec, hasWorkedOutPart, HOUR_COLUMNS, lineLabel, MAX_DRILL_ACCOUNTS, payFacts, payMoney, payUnit, periodLabel,
  statementRows, statementTable, visibleRows,
} from './compensationModel';
import SidePanel from './SidePanel';
import LinesPanel from './LinesPanel';
import SideScroll from '../../ui/SideScroll';

// The side panels of Accounting > Reporting > Employee Compensation: the
// ledger lines behind a figure, the days behind a person's hours and Intacct's
// own layout of one person's report (the 10/27 call with Charmi, items 13 and
// 17). They were the lower half of CompensationReport.jsx until the 12/17/2026
// pass split the screen: the list, one person's page and the Bonuses view all
// open the same panels, so a figure opens the same way wherever it stands.

export const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-color)', verticalAlign: 'bottom' };
export const thNum = { ...th, textAlign: 'right' };
export const td = { padding: '4px 8px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
export const tdNum = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
export const muted = { color: 'var(--text-muted)', fontSize: 12 };
export const plainBtn = { border: 'none', background: 'none', padding: 0, margin: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textAlign: 'inherit' };
export const linkBtn = { ...plainBtn, color: 'var(--wk-brand-ink, #2b45e1)', textDecoration: 'underline', textUnderlineOffset: 3 };
const drillBtn = { ...plainBtn, textDecoration: 'underline', textDecorationColor: 'var(--border-color)', textUnderlineOffset: 3 };

const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
// Hours on screen read as H:MM (Neil, 11/04/2026: no decimal hours); exports keep the number.
export const hrs = (min) => formatHM(min);
/** "1.5%" - a percent as People stores it (a workers' comp rate keeps its four decimals). */
export const pctOf = (n, digits = 4) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: digits })}%`;

/** Item 18: "just like dot dot dot that is loading" - never the pale blocks, never a blank screen. */
export function LoadingDots({ hint, compact = false }) {
  return (
    <div role="status" aria-live="polite" className={compact ? undefined : 'acct-stack-card acct-stack-main'}
      style={compact ? { padding: '14px 4px', textAlign: 'center' } : { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 220, padding: '40px 16px', textAlign: 'center' }}>
      <div style={{ fontSize: compact ? 13 : 15, fontWeight: 600, color: 'var(--text-primary)' }}>
        Loading
        <span aria-hidden="true">
          {[0, 1, 2].map((i) => <span key={i} style={{ display: 'inline-block', animation: 'nxl-breathe 1.2s ease-in-out infinite', animationDelay: `${i * 0.2}s` }}>.</span>)}
        </span>
      </div>
      {hint && <div style={{ fontSize: 13, color: 'var(--text-secondary)', maxWidth: 520 }}>{hint}</div>}
    </div>
  );
}

/** An amount that opens the ledger lines behind it (item 17); a zero is a pale dash with nothing to open. */
export function DrillAmount({ value, onOpen, label }) {
  if (!Number(value)) return <Amount value={0} zero="dash" />;
  return <button type="button" style={drillBtn} onClick={onOpen} title={`Open the ledger lines behind ${label}`} aria-label={`${label}: ${formatAmount(value)} - open the ledger lines`}><Amount value={value} /></button>;
}

/** Close on Escape (SidePanel leaves Escape to its caller). */
function useEscape(onClose) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

const fmtHours = (n) => formatHoursHM(n);
const FOLDING = new Set(['section', 'heading']);

/**
 * One person's report in Intacct's own layout (item 13): the person and code
 * over the prior period and the period asked; Employee Metrics (Rates, Hours
 * Worked, Accruals), Employer Expenses and Employee Net Pay, each group
 * folding like Intacct's triangles with its own total; Print and Export as on
 * Intacct's bar. Since 12/17/2026 the person's own page is the way in and
 * this is "Intacct Layout" - the same figures, for tying out to Intacct.
 * `onNetPay(period)` opens how Employee Net Pay is worked out.
 */
export function StatementPanel({ panel, curLabel, priorLabel, onClose, onLines, onNetPay, exportItems, payMeta = null }) {
  useEscape(onClose);
  const { subject, name, code } = panel;
  const rows = useMemo(() => statementRows(subject), [subject]);
  const [folded, setFolded] = useState(() => new Set());
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState('');
  const foldId = (r) => (r.kind === 'section' ? r.section : r.group);
  const toggle = (id) => setFolded((f) => { const n = new Set(f); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allIds = useMemo(() => rows.filter((r) => FOLDING.has(r.kind)).map(foldId), [rows]);
  const anyFolded = folded.size > 0;
  const shown = visibleRows(rows, folded);
  const heading = `${name}${code ? ` (${code})` : ''}`;
  const table = () => statementTable(subject, { name: heading, curLabel, priorLabel, annualHours: payMeta?.annualHours || 2080 });
  const print = async () => {
    setPrinting(true);
    setPrintError('');
    try { await printPdf(() => linesFile(table(), 'pdf')); } catch (e) { setPrintError(e?.message || 'Could not build the page to print.'); } finally { setPrinting(false); }
  };
  const caption = [subject.companyName, subject.department, subject.title].filter(Boolean).join(' · ') || (subject.people > 1 ? `${subject.people} people` : '');
  const cell = (r, period) => {
    const v = r[period];
    const isFolded = FOLDING.has(r.kind) && folded.has(foldId(r));
    // An open heading leaves its figure to its total row; a folded one shows it, as Intacct does.
    if (FOLDING.has(r.kind) && !isFolded) return <td style={tdNum} />;
    const strong = r.kind === 'total' || isFolded;
    const weight = strong ? { fontWeight: 700 } : null;
    if (r.key === 'netPay') {
      // Worked out from the payroll journal: it opens how, and says so when the journal could not be read.
      const known = subject[period]?.netPay != null;
      return (
        <td style={{ ...tdNum, ...weight }}>
          {!known ? <span style={muted} title="The payroll journal could not be read for this period.">Not known</span>
            : <button type="button" className="acct-drill" onClick={() => onNetPay(period)} title="See how this is worked out"><Amount value={v} zero="dash" /></button>}
        </td>
      );
    }
    if (v == null) return <td style={tdNum}><span style={muted}>-</span></td>;
    if (r.hours || r.kind === 'hours') {
      return <td style={{ ...tdNum, ...weight }} title="From Time Clock's payroll cards, for the period asked">{v ? fmtHours(v) : '-'}</td>;
    }
    if (r.kind === 'rate') return <td style={tdNum} title={r.key === 'fixed' ? 'Monthly salary on the pay setup (Time Clock)' : 'Hourly rate on the pay setup (Time Clock)'}><Amount value={v} zero="dash" /></td>;
    return (
      <td style={{ ...tdNum, ...weight }}>
        <DrillAmount value={v} label={`${r.label} for ${name}, ${period === 'cur' ? curLabel : priorLabel}`} onOpen={() => onLines(r.key, period, r.kind === 'account' ? r.account : null)} />
      </td>
    );
  };
  const labelCell = (r) => {
    const pad = 8 + r.level * 16;
    if (FOLDING.has(r.kind)) {
      const id = foldId(r);
      const open = !folded.has(id);
      return (
        <td style={{ ...td, paddingLeft: pad - 2, paddingTop: r.kind === 'section' ? 10 : 6 }}>
          <button type="button" style={{ ...plainBtn, display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 700, color: 'var(--wk-brand-ink, #2b45e1)' }}
            aria-expanded={open} onClick={() => toggle(id)} title={open ? `Fold ${r.label}` : `Open ${r.label}`}>
            {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}{r.label}
          </button>
        </td>
      );
    }
    return <td style={{ ...td, paddingLeft: pad + 16, fontWeight: r.kind === 'total' ? 700 : 400, ...(r.kind === 'account' ? { color: 'var(--text-secondary)' } : null) }}>{r.label}</td>;
  };
  return (
    <SidePanel label="Employee Compensation Report" title={heading} caption={caption || 'Employee Compensation Report'} onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ ...muted, flex: 1, minWidth: 220 }}>Intacct&apos;s Employee Compensation Report, line for line. From the Intacct ledger; hours and rates from Time Clock; pay and tenure from People. An amount opens its ledger lines.</span>
        <button type="button" style={{ ...control, cursor: 'pointer' }} onClick={() => setFolded(anyFolded ? new Set() : new Set(allIds))}>{anyFolded ? 'Expand All' : 'Collapse All'}</button>
        <button type="button" style={{ ...control, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={print} disabled={printing} aria-busy={printing}>
          <Printer size={14} aria-hidden="true" />Print
        </button>
        <ExportMenu items={exportItems(table)} />
      </div>
      {printError && <ErrorBanner message={printError} />}
      <PayAndTenure pay={subject.pay} meta={payMeta} offLedger={!!subject.offLedger} />
      <div style={{ overflowX: 'auto' }}>
        <table aria-label={`Employee Compensation Report - ${name}`} style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead>
            <tr><th style={{ ...th, borderBottom: 'none' }} /><th colSpan={2} style={{ ...thNum, textAlign: 'center', borderBottom: 'none', color: 'var(--text-primary)', fontSize: 13 }}>{heading}</th></tr>
            <tr><th style={th} /><th style={thNum}>{priorLabel}</th><th style={thNum}>{curLabel}</th></tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={`${r.kind}-${r.section}-${r.group || ''}-${r.key || r.label}-${r.account || i}`} style={r.strong ? { background: 'var(--bg-secondary)' } : undefined}>
                {labelCell(r)}
                {cell(r, 'prior')}
                {cell(r, 'cur')}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <WorkersCompNote subject={subject} />
    </SidePanel>
  );
}

/**
 * One person's pay and tenure, then every pay change on record (12/01/2026) -
 * plain rows with hairlines, no box. Nothing for a group or for a ledger row
 * nobody in People matches.
 */
export function PayAndTenure({ pay, meta, offLedger }) {
  if (!pay) return null;
  const facts = payFacts(pay, { annualHours: meta?.annualHours || 2080 });
  const line = { padding: '5px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
  return (
    <section aria-label="Pay and Tenure" data-testid="comp-pay-tenure" style={{ display: 'grid', gap: 10 }}>
      <div>
        <h4 style={{ margin: '0 0 2px', fontSize: 13 }}>Pay and Tenure</h4>
        <SideScroll><table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <tbody>
            {facts.map(([k, v]) => (
              <tr key={k}><th scope="row" style={{ ...line, textAlign: 'left', fontWeight: 400, color: 'var(--text-secondary)', width: 150 }}>{k}</th><td style={line}>{v}</td></tr>
            ))}
          </tbody>
        </table></SideScroll>
        {offLedger && <p style={{ ...muted, margin: '6px 0 0', color: 'var(--warn-fg)' }}>Nothing on the ledger carries this person in these months, so every amount below is zero.</p>}
      </div>
      <div>
        <h4 style={{ margin: '0 0 2px', fontSize: 13 }}>Pay History</h4>
        <PayHistory pay={pay} meta={meta} />
      </div>
    </section>
  );
}

/** Every pay change People has for one person, newest first, and from when Nexus holds them. */
export function PayHistory({ pay, meta }) {
  const history = pay?.history || [];
  return (
    <>
      {history.length ? (
        <SideScroll><table aria-label="Pay History" style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead>
            <tr><th style={th}>Effective</th><th style={thNum}>Rate</th><th style={th}>Change</th><th style={th}>Entered By</th></tr>
          </thead>
          <tbody>
            {history.map((e, i) => (
              <tr key={`${e.effectiveDate}-${i}`}>
                <td style={{ ...td, whiteSpace: 'nowrap' }}>{e.effectiveDate ? formatDate(e.effectiveDate) : 'Since always'}</td>
                <td style={tdNum}>{payMoney(e.rate, e.currency)}<div style={muted}>{payUnit(e.payType)}</div></td>
                <td style={{ ...td, ...(Number(e.change) < 0 ? { color: 'var(--warn-fg)' } : null) }}>{changeText(e) || <span style={muted}>-</span>}</td>
                <td style={td}>{e.changedBy || <span style={muted}>-</span>}{e.changedAt ? <div style={muted}>{formatDate(e.changedAt)}</div> : null}</td>
              </tr>
            ))}
          </tbody>
        </table></SideScroll>
      ) : <p style={{ ...muted, margin: 0 }}>No pay rate is set for this person in People &gt; Pay &amp; Benefits.</p>}
      <p style={{ ...muted, margin: '6px 0 0' }}>
        A change shows from the day it was first recorded in Nexus{pay?.historyFrom ? ` - for this person the earliest took effect ${formatDate(pay.historyFrom)}` : meta?.historyFrom ? ` - across the company the earliest took effect ${formatDate(meta.historyFrom)}` : ''}; pay before that is not here.
      </p>
    </>
  );
}

/** The pay history by itself, opened from a person's page. */
export function PayHistoryPanel({ name, pay, meta, onClose }) {
  useEscape(onClose);
  return (
    <SidePanel label="Pay History" title={`${name} - Pay History`} caption="The pay setup in People > Pay & Benefits" onClose={onClose}>
      <PayHistory pay={pay} meta={meta} />
    </SidePanel>
  );
}

/** How Workers' Comp was worked out: the rate in force each year x that year's gross wages (item 14). */
export function WorkersCompNote({ subject, period = 'cur' }) {
  const parts = subject.workersComp?.[period] || [];
  if (!parts.length) {
    const none = subject.codes?.length === 1 && subject.hasRate === false;
    return <p style={{ ...muted, margin: 0 }}>{none ? "No workers' comp rate is set for this person. HR or payroll adds it on People > Pay, Benefits & Bank." : "Workers' Comp: no rate in force for these months."}</p>;
  }
  return (
    <div style={{ ...muted, display: 'grid', gap: 2 }}>
      <strong>Workers&apos; Comp</strong>
      {parts.map((w, i) => (
        <span key={`${w.name || ''}-${w.year}-${i}`}>
          {w.name && subject.codes?.length > 1 ? `${w.name}: ` : ''}{w.year}: {pctOf(w.ratePct)}{w.classCode ? ` (Class ${w.classCode})` : ''} of {formatAmount(w.gross)} gross wages = {formatAmount(w.amount)}{w.rateYear !== w.year ? ` (the rate set for ${w.rateYear})` : ''}
        </span>
      ))}
    </div>
  );
}

const monthEndOf = (m) => `${m}-${String(new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;
const HOUR_DAY_KEY = { regMin: (d) => d.regMin, overtimeMin: (d) => (d.otMin || 0) + (d.dtMin || 0), sickMin: (d) => d.sickMin, vacationMin: (d) => d.vacationMin };

/** The days behind one person's hours: their Time Sheet's days, month by month, the column clicked first. */
export function HoursPanel({ panel, range, onClose }) {
  useEscape(onClose);
  const { subject, name, key } = panel;
  const [days, setDays] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!range) return undefined;
    let alive = true;
    const months = [];
    for (let m = range[0]; m <= range[1]; m = monthKey(new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1))) months.push(m);
    Promise.all(months.map((m) => api.timePayroll(subject.email, `${m}-01`, monthEndOf(m))))
      .then((cards) => {
        if (!alive) return;
        const seen = new Map();
        cards.forEach((c) => (c?.days || []).forEach((d) => { if (d?.date) seen.set(d.date, d); }));
        setDays([...seen.values()].sort((a, b) => a.date.localeCompare(b.date)));
      })
      .catch((e) => { if (alive) setError(e?.message || 'Could not read the Time Sheet.'); });
    return () => { alive = false; };
  }, [subject.email, range?.[0], range?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  const cols = HOUR_COLUMNS;
  const val = (d, k) => Number(HOUR_DAY_KEY[k](d)) || 0;
  const loaded = range ? days : [];
  const shown = (loaded || []).filter((d) => cols.some((c) => val(d, c.key)));
  const sum = (k) => shown.reduce((n, d) => n + val(d, k), 0);
  const label = cols.find((c) => c.key === key)?.short || 'Worked';
  const openSheet = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'timeclock', sub: 'timesheet' } }));
  return (
    <SidePanel label="Hours" title={`${name} - ${label} Hours`} caption={range ? periodLabel(`${range[0]}-01`, monthEndOf(range[1])) : ''} onClose={onClose}>
      <span style={muted}>Each day from {name}&apos;s Time Sheet. <button type="button" style={linkBtn} onClick={openSheet}>Open Time Sheets</button></span>
      {error ? <ErrorBanner message={error} /> : !loaded ? <LoadingDots compact hint="Reading the Time Sheet." /> : (
        <div style={{ overflowX: 'auto' }}>
          <table aria-label={`Hours by day - ${name}`} style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead><tr><th style={th}>Date</th>{cols.map((c) => <th key={c.key} style={{ ...thNum, ...(c.key === key ? { color: 'var(--text-primary)' } : null) }}>{c.short}</th>)}</tr></thead>
            <tbody>
              {!shown.length && <tr><td colSpan={cols.length + 1} style={{ ...td, padding: 14, color: 'var(--text-secondary)' }}>No hours on the Time Sheet for these months.</td></tr>}
              {shown.map((d) => (
                <tr key={d.date}>
                  <td style={td}>{formatDate(d.date)}</td>
                  {cols.map((c) => <td key={c.key} style={{ ...tdNum, ...(c.key === key ? { fontWeight: 700 } : null) }}>{val(d, c.key) ? hrs(val(d, c.key)) : '-'}</td>)}
                </tr>
              ))}
            </tbody>
            {!!shown.length && (
              <tfoot><tr><td style={{ ...td, fontWeight: 700 }}>Total - {shown.length} {shown.length === 1 ? 'day' : 'days'}</td>{cols.map((c) => <td key={c.key} style={{ ...tdNum, fontWeight: 700 }}>{hrs(sum(c.key))}</td>)}</tr></tfoot>
            )}
          </table>
        </div>
      )}
    </SidePanel>
  );
}

// People's lines as the shared lines panel reads them: newest first (the
// server sends them oldest first) and `more` for a cut-off read.
const compLines = (range, spec) => api.getCompensationLines({ from: range.from, to: range.to, employees: spec.employees, accounts: spec.accounts, ...(spec.payroll ? { payroll: true } : null) })
  .then((d) => ({ lines: [...(d?.lines || [])].reverse(), more: !!d?.truncated }));

/**
 * The ledger lines behind one figure, in the shared lines panel (LinesPanel);
 * each entry opens its transaction (item 17). `panel` = { subject, name, key,
 * period, account?, range?, payroll?, figure?, back? }: `range` when the
 * figure is not the list's own period (a year or a month of one person);
 * `payroll` for the gross the payroll journal paid; `figure` when the lines
 * must add up to something other than the line's own value.
 */
export function LedgerLinesPanel({ panel, periods, onClose, onBack, onReports }) {
  const { subject, name, key, period, account } = panel;
  const range = panel.range || periods[period];
  const spec = useMemo(() => {
    const s = drillSpec(subject, key, period, account);
    return panel.payroll ? { ...s, payroll: true } : s;
  }, [subject, key, period, account, panel.payroll]);
  const nothing = !spec.accounts.length || !spec.employees.length;
  const tooMany = spec.accounts.length > MAX_DRILL_ACCOUNTS;
  const accountRow = account ? drillAccounts(subject, key, period, account) : [];
  const value = account ? accountRow.reduce((s, a) => s + a.amount, 0) : Number(subject[period]?.[key]) || 0;
  const wc = key === 'workersComp';
  // Workers' comp is worked out on the gross wages listed, so a figure with it inside adds up to the rest.
  const posted = wc ? null : hasWorkedOutPart(key) ? Math.round((value - (Number(subject[period]?.workersComp) || 0)) * 100) / 100 : value;
  const figure = panel.figure !== undefined ? panel.figure : posted;
  const title = `${panel.title || lineLabel(key)}${account ? ` - ${account} ${accountRow[0]?.title || ''}`.trimEnd() : ''}`;
  return (
    <LinesPanel label="Ledger Lines" title={title} caption={`${name} · ${periodLabel(range.from, range.to)} · ${formatAmount(panel.figure != null ? panel.figure : value)}`}
      widthsKey="compensation" onClose={onClose}
      load={() => (nothing || tooMany ? Promise.resolve({ lines: [], more: false }) : compLines(range, spec))}
      loadKey={JSON.stringify([spec, range.from, range.to])}
      figure={tooMany ? null : figure}
      after={(lines) => {
        const accounts = [...new Map(lines.map((l) => [l.gl_code, l.account_name])).entries()];
        return accounts.length ? (
          <div style={{ ...muted, display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'baseline', marginTop: 8 }}>
            <span>Open in Reports:</span>
            {accounts.map(([acct, accountName]) => (
              <button key={acct} type="button" style={linkBtn} onClick={() => onReports({ account: acct, accountName, subject, name, range })}>{acct} {accountName}</button>
            ))}
          </div>
        ) : null;
      }}>
      {onBack && <div><button type="button" style={linkBtn} onClick={onBack}>Back to {name}&apos;s report</button></div>}
      {tooMany && (
        <p role="status" style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
          This figure is spread over {spec.accounts.length} accounts, more than can be opened at once. Open one line of it, or one person, to see its ledger lines.
        </p>
      )}
      {spec.payroll && !wc && <div style={muted}>The payroll journal&apos;s lines only: the person&apos;s side of pay is read from it alone.</div>}
      {!wc && posted !== value && panel.figure === undefined && !tooMany && (
        <div style={muted}>Workers&apos; Comp ({formatAmount(subject[period]?.workersComp)}) is worked out, not posted, so these lines add up to the rest of the figure.</div>
      )}
      {wc && <WorkersCompNote subject={subject} period={period} />}
      {wc && <div style={{ ...muted, fontWeight: 600 }}>The gross wages it is worked out on - the Bonus and Salaried / Hourly Payroll lines:</div>}
    </LinesPanel>
  );
}
