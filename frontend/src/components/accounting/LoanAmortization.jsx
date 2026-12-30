import { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp, Hammer, Paperclip, Trash2, X } from 'lucide-react';
import { api } from '../../api';
import Amount, { AmountInput } from './Amount';
import { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { ColumnResizer, ExportMenu, control } from './reportControls';
import { useColumnWidths } from './tableHooks';
import { headStyle } from './columnStyles';
import { downloadBlob } from './reportModel';
import { uploadToSupabase, safeFileName } from '../../investor/lib/upload';
import {
  DAY_COUNTS, FREQUENCIES, PAYMENT_SIZING, PAYMENT_TYPES, SCHEDULE_FIELDS, addMonths, buildSchedule, dayCountOf, daysInMonth, expectedBalanceAt, findHeaderRow, footingGaps, frequencyOf, guessColumns, impliedRemainingMonths, methodWords,
  normalizeLoan, round2, rowsFromMatrix, scheduleTotals, yearlySchedule,
} from './loanMath';
import { WarnMark } from './warnMark';
import { DateField } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import { HOLD_RECORD_MS } from '../../ui/HoldButton';
import LoadingButton from '../../ui/LoadingButton';
import { badDate, useBackdropClose } from './LoanDialogs';

// Accounting -> Loans & Financing -> Amortization (Charmi and Neil, 10/06:
// "Add in Amortization schedule for Commercial loans, allow us to build it or
// upload an existing file from the bank").
//
//   Build    principal, rate, term, amortization (longer than the term =
//            balloon at maturity), interest-only months, first payment and
//            funding dates, how interest is counted (30/360, Actual/360,
//            Actual/365, Actual/Actual, 30E/360), how principal is paid
//            (level, fixed principal, interest only), what the level payment
//            is sized on and how often it is paid (Neil, 12/30/2026). The
//            schedule is computed on screen (loanMath.js, audited to the cent)
//            and shown before it is saved.
//   Upload   the bank's Excel or CSV (or cells pasted from it): the header
//            row is found, each column guessed from its title and can be
//            changed, the parsed rows are previewed before saving. The file
//            itself is kept in the PRIVATE task-files bucket and opens
//            through the signed viewer like any other evidence.
//   Compare  what the schedule says is owed on the day the Loans screen reads
//            against the ledger balance on it.
// One schedule per loan; saving again replaces it. Export is the shared
// Export menu (PDF / Excel / CSV) with banded rows, like the ledger lines.
//
// 12/30/2026 (Neil: "Review the entire amortization schedule section"): it
// opens filled in from what the loan already says (defaultParams - the payment
// on file, the maturity's day, the month after the balance); a schedule reads
// by payment or by year and says when it no longer matches the loan; a bank's
// file is checked to add up; a schedule that could not be read is never shown
// as one that does not exist; replacing the bank's file asks first.
//
// Props: { loan, canEdit, asOf } - `loan` is the Loans review row (or any
// object with id, lender, balance, rate/ratePct, maturity, monthlyPi); `asOf`
// is the day (YYYY-MM-DD) or month (YYYY-MM) the ledger balance is as of
// (default this month).

// 11/19/2026 Loans clean-up (Charmi: "very hard to work with"): no bordered box
// around each part - a hairline above it, the page's own background.
const card = { borderTop: '1px solid var(--border-color)' };
const bad = { border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 };
const warn = { fontSize: 13, color: 'var(--warn-fg)', background: 'var(--warn-bg)', border: '1px solid color-mix(in srgb, var(--warn-fg) 35%, transparent)', borderRadius: 8, padding: '6px 10px' };
const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 };
const btn = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 12px' };
const thisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const notAvailable = (e) => e?.status === 503 || /not configured|not available/i.test(e?.message || '');
const FILE_TYPES = '.xlsx,.xls,.csv';

function Chip({ tone = 'muted', children, title }) {
  const tones = {
    ok: { fg: 'var(--ok-fg, #15803d)', bg: 'rgba(21,128,61,0.10)' }, bad: { fg: 'var(--bad-fg, #dc2626)', bg: 'rgba(220,38,38,0.10)' },
    wait: { fg: 'var(--warn-fg)', bg: 'var(--warn-bg)' }, brand: { fg: 'var(--wk-brand, #2b45e1)', bg: 'var(--wk-brand-tint, #e8ecfd)' },
    muted: { fg: 'var(--text-secondary)', bg: 'var(--bg-secondary)' },
  }[tone];
  // 11/19/2026 Loans clean-up (no pills - CLAUDE.md): a state is plain colored text in its row.
  return <span title={title} style={{ fontSize: 12, fontWeight: 600, color: tones.fg, whiteSpace: 'nowrap' }}>{children}</span>;
}

/** Months from the first payment to the maturity, inclusive (the term a
 *  loan's maturity implies). */
function termFromMaturity(firstPaymentDate, maturity, step = 1) {
  if (!firstPaymentDate || !maturity) return '';
  const a = Number(firstPaymentDate.slice(0, 4)) * 12 + Number(firstPaymentDate.slice(5, 7));
  const b = Number(maturity.slice(0, 4)) * 12 + Number(maturity.slice(5, 7));
  return b >= a ? b - a + step : '';
}

/** The form as it opens: what is owed on `asOf` and what the loan says from
 *  there. The first payment is in the month after the balance, on the maturity's
 *  day of the month. A payment on file is the note's own payment - or, when it is
 *  only the interest (within 4%: a 31-day month), an interest-only loan. */
export function defaultParams(l, asOf = thisMonth()) {
  const next = addMonths(`${String(asOf).slice(0, 7)}-01`, 1);
  const day = Math.min(Number(String(l.maturity || '').slice(8, 10)) || 1, daysInMonth(Number(next.slice(0, 4)), Number(next.slice(5, 7))));
  const first = `${next.slice(0, 8)}${String(day).padStart(2, '0')}`;
  const term = termFromMaturity(first, l.maturity) || 120;
  const interest = l.balance > 0 && l.ratePct > 0 ? (l.balance * l.ratePct) / 1200 : 0;
  const onFile = interest && l.monthlyPi > 0 ? l.monthlyPi : 0;
  const interestOnly = onFile && Math.abs(onFile / interest - 1) <= 0.04;
  const left = onFile && !interestOnly ? impliedRemainingMonths(l.balance, l.ratePct, onFile) : null;
  return { principal: l.balance > 0 ? round2(l.balance) : null, ratePct: l.ratePct ?? '', termMonths: term, amortMonths: left && left >= term && left <= 480 ? left : Math.max(360, term), ioMonths: 0, firstPaymentDate: first, startDate: '', dayCount: '30/360', frequency: 'monthly', paymentType: interestOnly ? 'interest' : 'level', paymentSizing: left ? 'typed' : 'standard', paymentAmount: l.monthlyPi || null };
}

/** Where a kept schedule no longer says what the loan does, in words. */
export function staleWords(sched, l) {
  const p = sched?.params || {};
  if (sched?.source !== 'build') return [];
  const out = [];
  if (l.ratePct != null && p.ratePct !== '' && p.ratePct != null && Math.abs(Number(p.ratePct) - l.ratePct) > 0.0005) out.push(`The loan's rate is now ${l.ratePct}%; this schedule was built at ${Number(p.ratePct)}%.`);
  const end = p.firstPaymentDate ? addMonths(p.firstPaymentDate, (Number(p.termMonths) || 0) - frequencyOf(p.frequency).months) : '';
  if (l.maturity && end && end.slice(0, 7) !== String(l.maturity).slice(0, 7)) out.push(`The loan matures ${formatDate(l.maturity)}; this schedule runs to ${formatDate(end)}.`);
  return out;
}

/** The schedule as the shared export table (linesExport.js). */
function scheduleExportTable(rows, l, sched) {
  const hasBalloon = rows.some((r) => r.balloon);
  const t = scheduleTotals(rows);
  const columns = [
    { label: '#', width: 40 }, { label: 'Date', width: 90 }, { label: 'Payment', num: true, width: 110 }, { label: 'Interest', num: true, width: 110 },
    { label: 'Principal', num: true, width: 110 }, ...(hasBalloon ? [{ label: 'Balloon', num: true, width: 110 }] : []), { label: 'Balance', num: true, width: 120 },
  ];
  const body = rows.map((r) => [String(r.n), formatDate(r.date), r.payment, r.interest, r.principal, ...(hasBalloon ? [r.balloon] : []), r.balance]);
  const totals = ['Total', '', t.payment, t.interest, t.principal, ...(hasBalloon ? [t.balloon] : []), ''];
  const source = sched?.source === 'upload' ? `From the bank's file${sched.fileName ? ` ${sched.fileName}` : ''}` : `Built in Nexus, ${methodWords(sched?.params)}`;
  return {
    title: `Amortization Schedule - ${l.lender || 'Loan'}${l.loanNo ? ` #${l.loanNo}` : ''}`,
    subtitle: `${l.entityName || l.entityCode || ''}${l.entityName ? ' · ' : ''}${source} · ${rows.length} payments${rows.length ? ` · ${formatDate(rows[0].date)} - ${formatDate(rows[rows.length - 1].date)}` : ''}`,
    columns, rows: body, totals,
  };
}

export default function LoanAmortization({ loan, canEdit = false, asOf: day = '', month = '' }) {
  const l = useMemo(() => normalizeLoan(loan), [loan]);
  const asOf = day || month || thisMonth();
  const [sched, setSched] = useState(undefined);   // undefined = loading, null = none kept
  const [failed, setFailed] = useState(null);      // the read's error: NOT the same as "none kept"
  const [tries, setTries] = useState(0);
  const [error, setError] = useState(null);
  const [mode, setMode] = useState('view');        // view | build | upload
  const [busy, setBusy] = useState('');
  const [exporting, setExporting] = useState('');

  useEffect(() => {
    // One dialog = one loan: a different loan mounts a fresh component.
    let live = true;
    api.getLoanSchedule(l.id)
      .then((d) => { if (live) { setSched(d?.schedule || null); setFailed(null); } })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [l.id, tries]);

  const rows = useMemo(() => sched?.rows || [], [sched]);
  const expected = useMemo(() => expectedBalanceAt(rows, asOf), [rows, asOf]);
  const totals = useMemo(() => scheduleTotals(rows), [rows]);
  const read = loan.wiring !== 'missing' && loan.wiring !== 'unread';   // was the ledger balance read at all?
  const variance = expected && read ? round2(l.balance - expected.balance) : null;
  const stale = staleWords(sched, l);

  // Resolves the button's next step (back to the schedule once its check is seen); a refusal throws.
  const save = async (body) => {
    if (sched?.source === 'upload' && body.source === 'build'
      && !await dialog.confirm('The schedule kept now was read from the bank\'s file. Replace it with the one built here?', { title: 'Replace the Bank\'s Schedule?', confirmText: 'Replace' })) return false;
    setError(null);
    try {
      const d = await api.saveLoanSchedule(l.id, body);
      return () => { setSched(d.schedule); setMode('view'); };
    } catch (e) { setError(e); throw e; }
  };
  // The house dialog, press and hold (11/11/2026 Accounting pass, picture 10).
  const remove = async () => {
    if (!await dialog.confirm('Remove this amortization schedule? The bank file stays in storage; the rows are removed.', { title: 'Remove Schedule', confirmText: 'Remove Schedule', doneText: 'Removed', hold: true, holdMs: HOLD_RECORD_MS })) return;
    setBusy('delete');
    api.deleteLoanSchedule(l.id).then(() => setSched(null)).catch((e) => setError(e)).finally(() => setBusy(''));
  };
  const doExport = async (format) => {
    setExporting(format);
    try {
      const { linesFile } = await import('./linesExport');
      const table = scheduleExportTable(rows, l, sched);
      const file = await linesFile(table, format);
      downloadBlob(file.name, file);
    } catch (e) {
      setError(e);
    } finally {
      setExporting('');
    }
  };

  if (notAvailable(failed || error)) {
    return <div style={{ ...card, padding: 18, fontSize: 14, color: 'var(--text-secondary)' }}><strong style={{ color: 'var(--text-primary)' }}>Amortization is not available here.</strong> The accounting service is not connected on this environment, so the loan cannot be read.</div>;
  }
  if (failed) {
    return (
      <div style={{ ...card, padding: '14px 0', fontSize: 13, display: 'grid', gap: 10, justifyItems: 'start' }}>
        <div role="alert" style={bad}>The schedule could not be read: {failed.message || 'no answer'}.</div>
        <button type="button" className="secondary-btn" style={btn} onClick={() => { setFailed(null); setTries((n) => n + 1); }}>Try Again</button>
      </div>
    );
  }
  if (sched === undefined) return <SkeletonBlocks count={3} />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: '1 0 auto' }}>
      {error && mode === 'view' && <div role="alert" style={bad}>{error.message || 'Something went wrong.'}</div>}
      {mode === 'view' && (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: '8px 16px' }}>
            {sched ? (
              <div style={{ flex: '1 1 320px', minWidth: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
                <div><Chip tone={sched.source === 'upload' ? 'brand' : 'muted'}>{sched.source === 'upload' ? 'Bank File' : 'Built in Nexus'}</Chip>{sched.source !== 'upload' && <> · {methodWords(sched.params)}</>}
                  {sched.fileUrl && <> · <a href={sched.fileUrl} target="_blank" rel="noreferrer"><Paperclip size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {sched.fileName || 'Bank File'}</a></>}
                  {sched.at && <span style={{ color: 'var(--text-muted)' }}> · saved {formatDate(sched.at)}{sched.by ? ` by ${sched.by}` : ''}</span>}
                </div>
                {rows.length > 0 && <div>{rows.length} payments, {formatDate(rows[0].date)} - {formatDate(rows[rows.length - 1].date)} · total interest <Amount value={totals.interest} />{totals.balloon ? <> · balloon <Amount value={totals.balloon} /></> : ''}</div>}
              </div>
            ) : <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>No amortization schedule kept for this loan yet.</span>}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {canEdit && <button type="button" className="secondary-btn" style={btn} onClick={() => { setError(null); setMode('build'); }}><Hammer size={14} /> {sched?.source === 'build' ? 'Rebuild' : 'Build Schedule'}</button>}
              {canEdit && <button type="button" className="secondary-btn" style={btn} onClick={() => { setError(null); setMode('upload'); }}><FileUp size={14} /> Upload Bank File</button>}
              {canEdit && sched && <button type="button" className="secondary-btn" style={btn} onClick={remove} disabled={busy === 'delete'}><Trash2 size={14} /> Remove</button>}
              <ExportMenu disabled={!rows.length} items={[
                { key: 'pdf', label: 'PDF', hint: 'Banded, landscape', onPick: () => doExport('pdf'), busy: exporting === 'pdf' },
                { key: 'excel', label: 'Excel', hint: 'Amounts as numbers', onPick: () => doExport('excel'), busy: exporting === 'excel' },
                { key: 'csv', label: 'CSV', onPick: () => doExport('csv'), busy: exporting === 'csv' },
              ]} />
            </div>
          </div>
          {stale.length > 0 && <div style={warn}><WarnMark />{stale.join(' ')}{canEdit && ' Rebuild it to match.'}</div>}
          {sched && expected && (
            <div style={{ ...card, padding: '10px 0 2px', display: 'flex', flexWrap: 'wrap', gap: '4px 18px', fontSize: 13, fontVariantNumeric: 'tabular-nums', alignItems: 'center' }}>
              <strong>Schedule vs Ledger - {asOf.length > 7 ? formatDate(asOf) : monthLabel(asOf)}</strong>
              {!read ? null : Math.abs(variance) < 1 ? <Chip tone="ok">Matches</Chip> : <Chip tone="wait" title="The ledger balance differs from what the schedule says is owed: a missed or extra payment, a fee, or the schedule needs updating">Check</Chip>}
              <span>Expected per Schedule <strong><Amount value={expected.balance} /></strong>{expected.asOf ? <span style={{ color: 'var(--text-muted)' }}> (after payment {expected.n}, {formatDate(expected.asOf)})</span> : <span style={{ color: 'var(--text-muted)' }}> (before the first payment)</span>}</span>
              {read ? <span>Ledger Balance <strong><Amount value={l.balance} /></strong></span> : <span style={{ color: 'var(--warn-fg)' }}><WarnMark />The ledger balance was not read, so there is nothing to compare</span>}
              {read && <span>Difference <strong style={{ color: Math.abs(variance) >= 1 ? 'var(--bad-fg, #dc2626)' : undefined }}><Amount value={variance} /></strong></span>}
            </div>
          )}
          {rows.length > 0 && <ScheduleTable rows={rows} highlight={expected?.n} />}
          <div style={{ height: 10, flexShrink: 0 }} />
        </>
      )}
      {mode === 'build' && <BuildForm loan={l} initial={sched?.source === 'build' ? sched.params : null} asOf={asOf} error={error} onCancel={() => { setError(null); setMode('view'); }} onSave={save} />}
      {mode === 'upload' && <UploadForm loan={l} error={error} onCancel={() => { setError(null); setMode('view'); }} onSave={save} />}
    </div>
  );
}

/** A schedule, by payment or by year. It takes the height its sheet has left (never
 *  under 260px) and scrolls inside it, the headings and the total staying put. */
export function ScheduleTable({ rows, highlight }) {
  const cw = useColumnWidths('loan-amortization', {}, { min: 50 });
  const [byYear, setByYear] = useState(false);
  const shown = useMemo(() => (byYear ? yearlySchedule(rows) : rows), [byYear, rows]);
  const hasBalloon = rows.some((r) => r.balloon);
  const t = scheduleTotals(rows);
  const ref = useRef(null);
  useEffect(() => {
    // Bring the payment being compared into view.
    const el = ref.current?.querySelector('[data-current="1"]');
    if (ref.current) ref.current.scrollTop = el ? Math.max(0, el.offsetTop - 80) : 0;
  }, [highlight, rows, byYear]);
  const columns = [byYear ? ['year', 'Year'] : ['n', 'Payment Number', '#'], byYear ? ['payments', 'Payments'] : ['date', 'Date'], ['payment', 'Payment'], ['interest', 'Interest'], ['principal', 'Principal'], ...(hasBalloon ? [['balloon', 'Balloon']] : []), ['balance', byYear ? 'Year-End Balance' : 'Balance']];
  const foot = (extra = null) => ({ ...(extra || {}), background: 'var(--bg-secondary)' });   // solid: the rows pass under it
  const right = (key) => key !== 'n' && key !== 'date' && key !== 'year';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 300px', minHeight: 300 }}>
      <div role="group" aria-label="Schedule by" style={{ display: 'flex', gap: 4 }}>
        {[[false, 'By Payment'], [true, 'By Year']].map(([k, text]) => (
          <button key={text} type="button" className="secondary-btn" aria-pressed={byYear === k} onClick={() => setByYear(k)}
            style={{ fontSize: 12, height: 26, padding: '0 10px', ...(byYear === k ? { color: 'var(--wk-brand, #2b45e1)', borderColor: 'var(--wk-brand, #2b45e1)' } : null) }}>{text}</button>
        ))}
      </div>
      <div ref={ref} style={{ overflow: 'auto', flex: '1 1 0', minHeight: 0, position: 'relative', border: '1px solid var(--border-color)', borderRadius: 8 }}>
        <table className="acct-lines" style={{ width: '100%', minWidth: hasBalloon ? 760 : 660, borderCollapse: 'collapse', fontSize: 13, fontVariantNumeric: 'tabular-nums', '--acct-row-py': '5px' }}>
          <thead>
            <tr>{columns.map(([key, name, text = name]) => (
              <th key={key} aria-label={name} style={headStyle(cw.width(key), { position: 'sticky', top: 0, zIndex: 2, background: 'var(--bg-secondary)', padding: '6px 10px', textAlign: right(key) ? 'right' : 'left', fontSize: 12, fontWeight: 700, textTransform: 'none', letterSpacing: 0, color: 'var(--text-secondary)', whiteSpace: 'nowrap', ...(key === 'n' ? { width: 48 } : null) })}>{text}<ColumnResizer {...cw.resizer(key, name)} /></th>
            ))}</tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const cur = !byYear && highlight != null && r.n === highlight;
              const td = (extra = null) => ({ ...(extra || {}), ...(cur ? { background: 'var(--wk-brand-tint, #e8ecfd)', fontWeight: 600 } : {}) });
              return (
                <tr key={byYear ? r.year : r.n} data-current={cur ? '1' : undefined}>
                  <td style={td()}>{byYear ? r.year : r.n}</td><td style={td(byYear ? num : null)}>{byYear ? r.payments : formatDate(r.date)}</td>
                  <td style={td(num)}><Amount value={r.payment} zero="dash" /></td><td style={td(num)}><Amount value={r.interest} zero="dash" /></td><td style={td(num)}><Amount value={r.principal} zero="dash" /></td>
                  {hasBalloon && <td style={td(num)}>{r.balloon ? <strong><Amount value={r.balloon} /></strong> : <Amount value={0} zero="dash" />}</td>}
                  <td style={td(num)}><Amount value={r.balance} /></td>
                </tr>
              );
            })}
            <tr className="acct-grand">
              {byYear ? <><td style={foot()}>Total</td><td style={foot(num)}>{rows.length}</td></> : <td colSpan={2} style={foot()}>Total</td>}
              <td style={foot(num)}><Amount value={t.payment} /></td><td style={foot(num)}><Amount value={t.interest} /></td><td style={foot(num)}><Amount value={t.principal} /></td>
              {hasBalloon && <td style={foot(num)}><Amount value={t.balloon} /></td>}<td style={foot()} />
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Cancel and Save at the foot of the sheet, always in view, with what went wrong beside them. */
function FormFoot({ error, onCancel, children }) {
  return (
    <div style={{ position: 'sticky', bottom: 0, zIndex: 3, background: 'var(--bg-card)', borderTop: '1px solid var(--border-color)', padding: '10px 0 14px', marginTop: 'auto', display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', alignItems: 'center' }}>
      {error && <div role="alert" style={{ flex: 1, minWidth: 200, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{error.message || 'Could not save the schedule.'}</div>}
      <button type="button" className="secondary-btn" onClick={onCancel}>Cancel</button>
      {children}
    </div>
  );
}

function Field({ id, title, children, hint }) {
  return (
    <div>
      <label style={label} htmlFor={id}>{title}</label>
      {children}
      {hint && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>{hint}</div>}
    </div>
  );
}

function BuildForm({ loan, initial, asOf, error, onCancel, onSave }) {
  const [p, setP] = useState(() => ({ ...defaultParams(loan, asOf), ...(initial || {}) }));
  const box = useRef(null);
  const set = (patch) => setP((x) => ({ ...x, ...patch }));
  const result = useMemo(() => buildSchedule(p), [p]);
  const ok = !result.errors.length;
  const input = { ...control, width: '100%' };
  const f = frequencyOf(p.frequency);
  const type = PAYMENT_TYPES.find((t) => t.key === p.paymentType) || PAYMENT_TYPES[0];
  const sizing = PAYMENT_SIZING.find((t) => t.key === p.paymentSizing) || PAYMENT_SIZING[0];
  const method = dayCountOf(p.dayCount);
  const level = type.key === 'level';
  const impliedTerm = termFromMaturity(p.firstPaymentDate, loan.maturity, f.months);
  // What the method costs against plain 30/360, the same loan otherwise.
  const plain = useMemo(() => (p.dayCount === '30/360' ? null : buildSchedule({ ...p, dayCount: '30/360' })), [p]);
  const more = ok && plain && !plain.errors.length ? round2(result.totalInterest - plain.totalInterest) : 0;
  // Sized to pay off by maturity, and still something owed then.
  const short = ok && level && sizing.key !== 'typed' && result.balloon > 0 && Number(p.amortMonths) + Number(p.ioMonths || 0) <= Number(p.termMonths);
  const negative = ok && result.notes.find((n) => n.key === 'negative');
  const select = (id, value, options, field) => <select id={id} value={value} onChange={(e) => set({ [field]: e.target.value })} style={input}>{options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}</select>;
  return (
    <div ref={box} style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: '1 0 auto' }}>
      <div style={{ display: 'grid', gap: 12 }}>
        <strong style={{ fontSize: 15 }}>Build Schedule</strong>
        <div style={grid}>
          <Field id="am-principal" title="Principal"><AmountInput id="am-principal" value={p.principal} onChange={(v) => set({ principal: v })} style={input} /></Field>
          <Field id="am-rate" title="Annual Rate %"><input id="am-rate" type="number" step="0.001" min="0" value={p.ratePct} onChange={(e) => set({ ratePct: e.target.value })} style={input} /></Field>
          <Field id="am-term" title="Term (Months)" hint={loan.maturity ? `Maturity on file: ${formatDate(loan.maturity)}` : 'Months to maturity'}>
            <input id="am-term" type="number" min="1" max="1200" value={p.termMonths} onChange={(e) => set({ termMonths: e.target.value })} style={input} />
          </Field>
          {type.key !== 'interest' && !(level && sizing.key === 'typed') && <Field id="am-amort" title="Amortization (Months)" hint="Longer than the term leaves a balloon"><input id="am-amort" type="number" min="1" max="1200" value={p.amortMonths} onChange={(e) => set({ amortMonths: e.target.value })} style={input} /></Field>}
          {type.key !== 'interest' && <Field id="am-io" title="Interest-Only Months"><input id="am-io" type="number" min="0" max="1200" value={p.ioMonths} onChange={(e) => set({ ioMonths: e.target.value })} style={input} /></Field>}
          <Field id="am-first" title="First Payment Date"><span id="am-first" style={{ ...input, display: 'flex', alignItems: 'center' }}><DateField typeable value={p.firstPaymentDate} onChange={(picked) => { const v = picked || ''; return set({ firstPaymentDate: v }); }} placeholder="MM/DD/YYYY" title="First Payment Date" style={{ width: '100%' }} /></span></Field>
          <Field id="am-start" title="Funding Date" hint="Optional - interest runs from it to the first payment"><span id="am-start" style={{ ...input, display: 'flex', alignItems: 'center' }}><DateField typeable value={p.startDate} onChange={(picked) => { const v = picked || ''; return set({ startDate: v }); }} placeholder="MM/DD/YYYY" title="Funding Date" style={{ width: '100%' }} /></span></Field>
          <Field id="am-freq" title="Payment Frequency">{select('am-freq', f.key, FREQUENCIES, 'frequency')}</Field>
          <Field id="am-day" title="Calculation Method" hint={method.hint}>{select('am-day', method.key, DAY_COUNTS, 'dayCount')}</Field>
          <Field id="am-type" title="Payment Type" hint={type.hint}>{select('am-type', type.key, PAYMENT_TYPES, 'paymentType')}</Field>
          {level && <Field id="am-sizing" title="Payment Amount" hint={sizing.hint}>{select('am-sizing', sizing.key, PAYMENT_SIZING, 'paymentSizing')}</Field>}
          {level && sizing.key === 'typed' && <Field id="am-payment" title="Payment on the Note"><AmountInput id="am-payment" value={p.paymentAmount} onChange={(v) => set({ paymentAmount: v })} style={input} /></Field>}
        </div>
        {impliedTerm && Number(p.termMonths) !== impliedTerm && (
          <div style={warn}>
            <WarnMark />
            The maturity on file ({formatDate(loan.maturity)}) makes the term {impliedTerm} months.{' '}
            <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '1px 8px', marginLeft: 6 }} onClick={() => set({ termMonths: impliedTerm })}>Use It</button>
          </div>
        )}
        {!ok ? <div style={warn}><WarnMark />{result.errors.join(' ')}</div> : (<>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
            {result.ioPayment > 0 && <span>{method.key.startsWith('actual') ? 'First Interest-Only Payment' : 'Interest-Only Payment'} <strong><Amount value={result.ioPayment} /></strong></span>}
            {type.key === 'principal' && <span>Principal Each Payment <strong><Amount value={result.principalPayment} /></strong></span>}
            {type.key !== 'interest' && <span>{level ? `${f.label} Payment` : 'First Payment With Principal'} <strong><Amount value={result.payment} /></strong></span>}
            <span>Total Interest <strong><Amount value={result.totalInterest} /></strong></span>
            <span>Balloon at Maturity <strong>{result.balloon ? <Amount value={result.balloon} /> : 'None'}</strong></span>
            {level && f.months === 1 && sizing.key !== 'typed' && loan.monthlyPi != null && Math.abs(loan.monthlyPi - result.payment) >= 1 && <span style={{ color: 'var(--warn-fg)' }}><WarnMark />Monthly payment on file: <Amount value={loan.monthlyPi} /></span>}
          </div>
          {Math.abs(more) >= 0.01 && <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}><Amount value={Math.abs(more)} /> {more > 0 ? 'more' : 'less'} interest over the term than 30/360.</div>}
          {short && <div style={warn}><WarnMark /><Amount value={result.balloon} /> is still owed at maturity: this payment does not cover all the interest at {method.label}.{sizing.key !== 'exact' && ' Choose Pays Off Exactly under Payment Amount to size it so nothing is left.'}</div>}
          {negative && <div style={warn}><WarnMark />Payment {negative.n} does not cover its interest, so <Amount value={negative.amount} /> is added to the balance. Check the funding date and the payment.</div>}
        </>)}
      </div>
      {ok && <ScheduleTable rows={result.rows} />}
      <FormFoot error={error} onCancel={onCancel}>
        <LoadingButton disabled={!ok} onClick={() => (badDate(box.current) ? undefined : onSave({ source: 'build', params: p, rows: result.rows }))}>Save Schedule</LoadingButton>
      </FormFoot>
    </div>
  );
}

/** Cells copied from Excel arrive as tab-separated lines. */
function matrixFromPaste(text) {
  return String(text || '').replace(/\r/g, '').split('\n').filter((line) => line.trim()).map((line) => line.split('\t').map((c) => c.trim()));
}

function UploadForm({ loan, error, onCancel, onSave }) {
  const [file, setFile] = useState(null);
  const [book, setBook] = useState(null);         // { sheets: { name: matrix }, names }
  const [sheet, setSheet] = useState('');
  const [headerRow, setHeaderRow] = useState(0);
  const [map, setMap] = useState({});
  const [err, setErr] = useState('');
  const inputRef = useRef(null);

  const loadMatrix = (sheets, names) => {
    const first = names[0];
    setBook({ sheets, names });
    setSheet(first);
    const h = findHeaderRow(sheets[first]);
    setHeaderRow(h);
    setMap(guessColumns(sheets[first][h] || []));
  };
  const read = async (f) => {
    setErr('');
    setFile(f);
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
      const sheets = {};
      for (const n of wb.SheetNames) sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' });
      if (!wb.SheetNames.length) throw new Error('The file has no sheets.');
      loadMatrix(sheets, wb.SheetNames);
    } catch (e) {
      setBook(null);
      setErr(`Could not read "${f.name}": ${e?.message || 'not an Excel or CSV file'}.`);
    }
  };
  const onPaste = (e) => {
    const text = e.clipboardData?.getData('text/plain');
    if (!text || !text.includes('\t')) return;
    e.preventDefault();
    setFile(null);
    setErr('');
    loadMatrix({ Pasted: matrixFromPaste(text) }, ['Pasted']);
  };
  const pickSheet = (n) => {
    setSheet(n);
    const h = findHeaderRow(book.sheets[n]);
    setHeaderRow(h);
    setMap(guessColumns(book.sheets[n][h] || []));
  };
  const matrix = useMemo(() => (book ? book.sheets[sheet] || [] : []), [book, sheet]);
  const headers = matrix[headerRow] || [];
  const parsed = useMemo(() => (book ? rowsFromMatrix(matrix, headerRow, map) : { rows: [], skipped: 0 }), [book, matrix, headerRow, map]);
  const missing = SCHEDULE_FIELDS.filter((f) => f.required && !(map[f.key] >= 0)).map((f) => f.label);
  const gaps = useMemo(() => footingGaps(parsed.rows), [parsed]);
  const canSave = book && !missing.length && parsed.rows.length > 0;

  const save = async () => {
    let fileUrl = '';
    let note = '';
    if (file) {
      const path = `accounting/loan-schedules/${safeFileName(String(loan.id))}/${Date.now()}-${safeFileName(file.name)}`;
      // The private task-files bucket (Sep 22): the file opens only through
      // the signed /files/view redirect, for a signed-in person.
      const up = await uploadToSupabase(file, 'task-files', path, null);
      if (up.error) note = up.error;
      fileUrl = up.url || '';
    }
    if (note && !await dialog.confirm(`The bank's file could not be stored (${note}). Save the rows without it?`, { title: 'Save Without The File?', confirmText: 'Save Without It' })) return false;
    const columnMap = Object.fromEntries(Object.entries(map).map(([k, i]) => [k, i >= 0 ? String(headers[i] ?? `Column ${i + 1}`) : '']));
    return onSave({ source: 'upload', rows: parsed.rows, columnMap, fileUrl, fileName: file ? file.name : 'Pasted from Excel' });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: '1 0 auto' }} onPaste={onPaste}>
      <div style={{ display: 'grid', gap: 12 }}>
        <strong style={{ fontSize: 15 }}>Upload Bank File</strong>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <input ref={inputRef} type="file" accept={FILE_TYPES} style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) read(f); e.target.value = ''; }} />
          <button type="button" className="secondary-btn" style={btn} onClick={() => inputRef.current?.click()}><FileUp size={14} /> Choose File</button>
          <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>{file ? file.name : book ? 'Pasted cells' : 'Excel (.xlsx, .xls) or CSV - or press Ctrl+V to paste the rows copied from Excel'}</span>
        </div>
        {err && <div style={bad}>{err}</div>}
        {book && (
          <>
            <div style={grid}>
              {book.names.length > 1 && (
                <Field id="up-sheet" title="Sheet"><select id="up-sheet" value={sheet} onChange={(e) => pickSheet(e.target.value)} style={{ ...control, width: '100%' }}>{book.names.map((n) => <option key={n} value={n}>{n}</option>)}</select></Field>
              )}
              <Field id="up-header" title="Header Row" hint={`Row ${headerRow + 1}: ${headers.filter(Boolean).slice(0, 4).join(', ') || '(empty)'}`}>
                <input id="up-header" type="number" min="1" max={Math.max(1, matrix.length)} value={headerRow + 1}
                  onChange={(e) => { const h = Math.max(0, Math.min(matrix.length - 1, Number(e.target.value) - 1 || 0)); setHeaderRow(h); setMap(guessColumns(matrix[h] || [])); }} style={{ ...control, width: '100%' }} />
              </Field>
              {SCHEDULE_FIELDS.map((f) => (
                <Field key={f.key} id={`up-${f.key}`} title={`${f.label}${f.required ? ' *' : ''}`}>
                  <select id={`up-${f.key}`} value={map[f.key] ?? -1} onChange={(e) => setMap((m) => ({ ...m, [f.key]: Number(e.target.value) }))} style={{ ...control, width: '100%' }}>
                    <option value={-1}>{f.required ? 'Pick a column' : 'Not in the file'}</option>
                    {headers.map((h, i) => <option key={i} value={i}>{String(h || `Column ${i + 1}`)}</option>)}
                  </select>
                </Field>
              ))}
            </div>
            {missing.length > 0 ? <div style={warn}><WarnMark />Pick the {missing.join(' and ')} column{missing.length > 1 ? 's' : ''}.</div>
              : <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{parsed.rows.length} payments read{parsed.skipped ? `; ${parsed.skipped} rows without a date or balance left out (titles, totals)` : ''}. A missing principal is the payment less the interest.</div>}
            {canSave && gaps.length > 0 && <div style={warn}><WarnMark />{gaps.length} {gaps.length === 1 ? 'balance does' : 'balances do'} not follow from the one before, first at payment {gaps[0].n} ({formatDate(gaps[0].date)}), out by <Amount value={gaps[0].by} />. Check the columns picked, or the bank's file.</div>}
          </>
        )}
      </div>
      {canSave && <ScheduleTable rows={parsed.rows} />}
      <FormFoot error={error} onCancel={onCancel}>
        <LoadingButton disabled={!canSave} onClick={save}>{parsed.rows.length ? `Save ${parsed.rows.length} Payments` : 'Save Payments'}</LoadingButton>
      </FormFoot>
    </div>
  );
}

/** The schedule in a dialog - what the Loans table opens from a row. */
export function LoanAmortizationDialog({ loan, canEdit = false, asOf, onClose }) {
  const l = normalizeLoan(loan);
  const backdrop = useBackdropClose(onClose);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-overlay" role="presentation" {...backdrop}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Amortization schedule" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Amortization Schedule</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>{l.lender || 'Loan'}{l.loanNo ? ` #${l.loanNo}` : ''}{l.entityName ? ` · ${l.entityName}` : ''} · ledger balance <Amount value={l.balance} /></div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '14px 24px 0', flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          <LoanAmortization loan={loan} canEdit={canEdit} asOf={asOf} />
        </div>
      </div>
    </div>
  );
}
