import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, Pencil } from 'lucide-react';
import { api } from '../../api';
import Amount, { AmountInput, formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';
import { BarMore, BarSearch, ControlBar, CustomizeButton, DENSITIES, EntityPicker, ExportMenu, GlAccountPicker, Pager, SyncButton, control, fitSelect, widest } from './reportControls';
import {
  MGMT_FEE_DEFAULT_BASIS, MGMT_FEE_DEFAULT_FLAT, MGMT_FEE_DEFAULT_MONTHLY_MINIMUM, MGMT_FEE_DEFAULT_PERIOD, MGMT_FEE_DEFAULT_RATE, MGMT_FEE_DEFAULT_THRESHOLD, MGMT_FEE_DEFAULT_THRESHOLD_BASIS, MGMT_FEE_TIER_FLAT_IS_ANNUAL,
} from './assumptions';
import { useCustomizePrefs, useFitHeight, usePaged } from './tableHooks';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { downloadBlob } from './reportModel';
import { linesFile } from './linesExport';
import { useTableSync } from './tableSync';
import { ColumnFilterRow, useColumnFilters } from './columnFilters';
import { cellStyle, headStyle } from './columnStyles';
import { requestStatement } from './drill';
import AddMenu from './AddMenu';
import { Chip } from './LoanSetupDialog';
import { Dialog } from './LoanDialogs';
import { notAvailable } from './LoansTab';
import { DateField } from '../../tasks/components';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import LoadingButton from '../../ui/LoadingButton';
import { ExplainFigure, useExplainPanel } from './ExplainPanel';
import { billedLines, differenceExplain, feeExplain, totalExplain } from './mgmtFeesExplain';

// Accounting -> Reporting -> Management Fees, the Asset Management Agreements
// (Priyanka, Oct 7: "We still need to build AMA"). Oct 15 (Neil): AMA means
// Ask My Accountant (AskAccountantTab.jsx), so this screen is "Management
// Fees" in the menu and its title; its sub key, its API (/accounting/ama/*)
// and its saved column widths ('ama') did not move, so no data changed. The old mock (the "AMA Entity Billing
// Tracker", removed in 78bf25db) listed entity, status, fee rate, billed YTD,
// next billing and the agreement; this is the real version, kept simple and
// editable:
//   - One row per agreement: the managed entity, the manager entity that
//     earns the fee, the status, the fee (a percent of the managed entity's
//     revenue, or a flat amount per billing period), Billed YTD (the net
//     credits on the fee GL account, read from the ledger - click it for the
//     lines in Reports), Expected YTD, the difference and the next billing.
//   - + Add Agreement / the pencil open the editor; the trash removes one,
//     confirmed in place (Remove / Keep - no browser dialog).
//   - The module's standard table controls: filter, Customize (Row Density,
//     Rows per Page, Show Historical Entities), resizable columns, a Pager.
//   - A ledger read that fails shows on its own row; the list still draws.
//
// Oct 23 (Charmi, 22 Oct call, CR-03): the fee can be the operating
// agreement's rule - "Percent or Flat": X% of the managed entity's gross when
// the gross is above a threshold, else a flat amount, each set per agreement.
// A Period picker (Year to Date, a quarter, a month) drives two new columns,
// Gross Revenue (read from the ledger) and Calculated Fee; Billed / Expected
// YTD run through the period's end. Fee GL Account is a searchable picker.
// Every default an open question left to us is in ./assumptions.js.
//
// Oct 23, team answer (Neil): "Usually it's 3% of gross revenue or
// $3,000/month, whichever is higher ... built in property by property" - the
// Greater Of basis, each agreement with its own rate and monthly minimum, the
// default for a new agreement. The Calculated Fee cell says which rule
// applied (Percent / Minimum / Mixed, the months on each side in its tooltip).
//
// 12/10/2026 (Neil: "It's critical we can drill down everything and see how
// these numbers are calculated"): Calculated Fee, Expected YTD and Difference
// open how they are worked out (mgmtFeesExplain.js), Billed YTD its ledger
// lines, and every total the agreements behind it.
//
// 12/16/2026 (Neil, from Urmi's "the billed amount is not pulling up"): Billed
// YTD is read in the PROPERTY's own books on its fee account, the account's
// own side deciding the sign (routers/accounting_ama.py) - it was looked for
// in the manager's books, where a property's fee is never posted. A row whose
// account found nothing says so, and the form checks the pick against the
// ledger before it is saved. The same pass on the screen: no intro paragraph,
// the summary a sentence under the toolbar (it was cut to "..." in it), Title
// Case headings, the seven columns that matter on one screen (Managed By,
// Status, Next Billing and Agreement wait in Columns), a zero as a pale dash,
// and the form read top to bottom in titled parts with the rule in words.

const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const bad = { border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 };
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const dash = <span style={{ color: 'var(--text-muted)' }}>-</span>;
const label = { fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const quiet = { fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 };
const warnText = { color: 'var(--warn-fg, #b45309)' };
const linkBtn = { border: 'none', background: 'none', padding: 0, font: 'inherit', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 };
const fieldError = { fontSize: 12, color: 'var(--bad-fg, #dc2626)', marginTop: 4 };
const hint = { fontSize: 12, color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.45 };
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, alignItems: 'start' };
const full = { ...control, width: '100%' };

export const STATUSES = ['Active', 'Pending Review', 'Ended'];
export const FREQUENCIES = ['Monthly', 'Quarterly', 'Annually'];
const STATUS_TONE = { Active: 'ok', 'Pending Review': 'wait', Ended: 'muted' };
export const BASES = [['greater_of', 'Percent of Gross, With a Monthly Minimum'], ['percent_revenue', 'Percent of Gross Revenue'], ['flat', 'Flat Amount'], ['percent_or_flat', 'Percent Above a Threshold, Else Flat']];
const TIER = { percent: ['ok', 'Percent'], flat: ['muted', 'Flat'], minimum: ['muted', 'Minimum'], mixed: ['wait', 'Mixed'] };
const months = (n) => `${n} ${n === 1 ? 'month' : 'months'}`;
export const THRESHOLD_BASES = [['annual', 'Annual Gross'], ['period', 'Period Gross']];
const basisName = (k) => THRESHOLD_BASES.find(([x]) => x === k)?.[1] || k;
const FLAT_PER = MGMT_FEE_TIER_FLAT_IS_ANNUAL ? 'a year' : 'per billing period';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const pctWords = (v) => `${Number(Number(v || 0).toFixed(2))}%`;

/** "3% of gross or $3,000.00 a month" (whichever is higher - the tooltip and the form say so) / "3.5% of gross revenue" / "$2,500.00 Monthly" / "3% of gross over $100,000.00, else $3,000.00 a year". */
export function feeText(a) {
  if (a.feeBasis === 'flat') return `$${formatAmount(a.flatAmount)} ${a.billingFrequency || 'Monthly'}`;
  if (a.feeBasis === 'greater_of') return `${pctWords(a.feeRate)} of gross or $${formatAmount(a.flatAmount ?? MGMT_FEE_DEFAULT_MONTHLY_MINIMUM)} a month`;
  if (a.feeBasis === 'percent_or_flat') {
    return `${pctWords(a.feeRate)} of gross over $${formatAmount(a.thresholdAmount ?? MGMT_FEE_DEFAULT_THRESHOLD)}, else $${formatAmount(a.flatAmount)} ${FLAT_PER}`;
  }
  return `${pctWords(a.feeRate)} of gross revenue`;
}

const EVERY = { Monthly: 'every month', Quarterly: 'every quarter', Annually: 'every year' };
const filled = (v) => v !== '' && v != null && Number.isFinite(Number(v));

/** The rule being typed, as one sentence ('' until it has what it needs). */
export function ruleSentence(d) {
  const rate = filled(d.feeRate) && Number(d.feeRate) > 0 ? pctWords(d.feeRate) : '';
  if (d.feeBasis === 'flat') return filled(d.flatAmount) && Number(d.flatAmount) > 0 ? `$${formatAmount(d.flatAmount)} ${EVERY[d.billingFrequency] || 'every month'}, whatever the revenue.` : '';
  if (!rate) return '';
  if (d.feeBasis === 'greater_of') return filled(d.flatAmount) ? `Each month, ${rate} of that month's gross revenue or $${formatAmount(d.flatAmount)}, whichever is higher.` : '';
  if (d.feeBasis === 'percent_or_flat') {
    return filled(d.flatAmount) && filled(d.thresholdAmount) ? `${rate} of gross revenue when the gross is above $${formatAmount(d.thresholdAmount)}; otherwise $${formatAmount(d.flatAmount)} ${FLAT_PER}.` : '';
  }
  return `${rate} of the property's gross revenue.`;
}

/** The periods of `year` that have started by `today`: [[key, label]], Year to Date first. */
export function periodOptions(year, today = new Date()) {
  const last = year < today.getFullYear() ? 12 : today.getMonth() + 1;
  const out = [['ytd', year < today.getFullYear() ? 'Full Year' : 'Year to Date']];
  for (let q = 1; q <= 4; q += 1) {
    if (q * 3 - 2 <= last) out.push([`q${q}`, `Q${q} (${MONTHS[q * 3 - 3].slice(0, 3)} - ${MONTHS[q * 3 - 1].slice(0, 3)})`]);
  }
  for (let m = 1; m <= last; m += 1) out.push([`m${String(m).padStart(2, '0')}`, MONTHS[m - 1]]);
  return out;
}

/** Why the Calculated Fee is what it is, for its tooltip. */
export function calcTitle(r) {
  if (r.error) return r.error;
  if (r.calculatedFee == null) return undefined;
  if (!r.feeTier) return 'Not in force in this period';
  if (r.feeBasis === 'greater_of') {
    const pct = `${Number(r.feeRate || 0).toFixed(2)}% of gross`;
    const min = `the $${formatAmount(r.minimumUsed ?? r.flatAmount)} monthly minimum`;
    const by = r.compareBy === 'window' ? 'over the period' : 'month by month';
    if (r.feeTier === 'percent') return `${pct} was higher (${months(r.percentMonths || 0)}, compared ${by})`;
    if (r.feeTier === 'minimum') return `${min} was higher (${months(r.minimumMonths || 0)}, compared ${by})`;
    return `Compared ${by}: ${pct} in ${months(r.percentMonths || 0)}, ${min} in ${months(r.minimumMonths || 0)}`;
  }
  if (r.feeBasis === 'percent_or_flat') {
    const test = `${basisName(r.thresholdBasisUsed)} ${formatAmount(r.testGross)} is ${r.feeTier === 'percent' ? 'above' : 'not above'} the threshold ${formatAmount(r.thresholdUsed)}`;
    return r.feeTier === 'percent'
      ? `${test}: ${Number(r.feeRate || 0).toFixed(2)}% of gross ${formatAmount(r.grossRevenue)}`
      : `${test}: flat ${formatAmount(r.flatAmount)} ${FLAT_PER}, ${r.periodBillings} billing ${r.periodBillings === 1 ? 'date' : 'dates'} in the period`;
  }
  if (r.feeBasis === 'flat') return `${r.periodBillings || 0} billing ${r.periodBillings === 1 ? 'date' : 'dates'} in the period`;
  return `${Number(r.feeRate || 0).toFixed(2)}% of gross ${formatAmount(r.grossRevenue)}`;
}

/** "15000 Greens Escondido, LLC." - number first, as the entity pickers show it. */
export function entityText(entities, code) {
  if (!code) return '';
  const e = (entities || []).find((x) => x.code === code);
  return e?.name ? `${code} ${e.name}` : code;
}

/** "Greens Escondido, LLC." - the name alone, for a sentence. */
export function entityName(entities, code) {
  if (!code) return '';
  return (entities || []).find((x) => x.code === code)?.name || code;
}

/** "Greens Escondido, LLC. 15000" - the name first, so a column sorts by name
 *  and its filter still finds the number (Neil, 12/17/2026: the number is a
 *  quiet line under the name, not the lead). */
export function entityByName(entities, code) {
  if (!code) return '';
  const name = entityName(entities, code);
  return name === code ? code : `${name} ${code}`;
}

/** The rows the filter lets through. */
export function visibleRows(rows, entities, text = '') {
  const q = text.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => [entityText(entities, r.entityCode), entityText(entities, r.managerEntityCode), r.status, r.feeGlAccount, r.notes, feeText(r)]
    .some((v) => String(v || '').toLowerCase().includes(q)));
}

function SkeletonRows({ rows = 5, cols = 10 }) {
  return Array.from({ length: rows }, (_x, i) => (
    <tr key={`sk${i}`} aria-hidden="true">
      {Array.from({ length: cols }, (_y, j) => (
        <td key={j}><div className="nx-skel" style={{ height: 12, borderRadius: 4, width: j < 2 ? '80%' : '60%', '--i': i }} /></td>
      ))}
    </tr>
  ));
}

// Pencil, then Remove held right on the row (Hold to confirm, Neil 10/30/2026).
function RowActions({ row, name, onEdit, onRemove }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      {row.agreementUrl ? (
        <a href={row.agreementUrl} target="_blank" rel="noopener noreferrer" className="icon-btn" aria-label={`View the agreement of ${name}`} title="View Agreement" style={{ padding: 4, color: 'var(--text-muted)', display: 'inline-flex' }}><ExternalLink size={13} /></a>
      ) : null}
      <button type="button" className="icon-btn" aria-label={`Edit the agreement of ${name}`} title="Change Agreement" onClick={onEdit} style={{ padding: 4, color: 'var(--text-muted)' }}><Pencil size={13} /></button>
      <HoldButton size="sm" label="Remove" doneLabel="Removed" holdMs={HOLD_RECORD_MS} ariaLabel={`Remove the agreement of ${name}`} fallbackMessage={`Remove the agreement of ${name}?`} onConfirm={() => onRemove(row)} />
    </span>
  );
}

const blank = () => ({
  entityCode: '', managerEntityCode: '', status: 'Active', feeBasis: MGMT_FEE_DEFAULT_BASIS,
  feeRate: MGMT_FEE_DEFAULT_BASIS === 'greater_of' ? MGMT_FEE_DEFAULT_RATE : '',
  flatAmount: MGMT_FEE_DEFAULT_BASIS === 'greater_of' ? MGMT_FEE_DEFAULT_MONTHLY_MINIMUM : null, billingFrequency: 'Monthly',
  startDate: '', endDate: '', feeGlAccount: '', agreementUrl: '', notes: '', thresholdAmount: null, thresholdBasis: '',
});

/** Field-by-field problems with an agreement being edited ({} = none). */
export function validateAgreement(d) {
  const e = {};
  if (!d.entityCode) e.entityCode = 'Pick the property.';
  if (d.managerEntityCode && d.managerEntityCode === d.entityCode) e.managerEntityCode = 'The manager cannot be the property itself.';
  if (d.feeBasis !== 'flat') {
    const r = Number(d.feeRate);
    if (d.feeRate === '' || d.feeRate == null || !(r > 0 && r <= 100)) e.feeRate = 'Type a percent above 0 and up to 100.';
  }
  if (d.feeBasis === 'greater_of') {
    if (d.flatAmount == null || d.flatAmount === '' || !(Number(d.flatAmount) >= 0)) e.flatAmount = 'Type the monthly minimum.';
  } else if (d.feeBasis !== 'percent_revenue' && !(Number(d.flatAmount) > 0)) {
    e.flatAmount = d.feeBasis === 'flat' ? 'Type the fee per billing period.' : 'Type the flat fee charged at or under the threshold.';
  }
  if (d.feeBasis === 'percent_or_flat' && (d.thresholdAmount == null || d.thresholdAmount === '' || !(Number(d.thresholdAmount) >= 0))) {
    e.thresholdAmount = 'Type the gross income threshold.';
  }
  if (!d.startDate) e.startDate = 'Pick the start date.';
  if (d.endDate && d.startDate && d.endDate < d.startDate) e.endDate = 'It ends before it starts.';
  const url = (d.agreementUrl || '').trim();
  if (url && !/^https?:\/\/[^\s/]+/i.test(url)) e.agreementUrl = 'The link must start with http:// or https://.';
  return e;
}

// One titled part of the form: a title over a hairline, its fields under it.
function Part({ title, note = '', first = false, children }) {
  return (
    <section aria-label={title} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, padding: first ? '0 0 6px' : '16px 0 6px', borderTop: first ? 'none' : '1px solid var(--border-color)' }}>
      <div>
        <h4 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>{title}</h4>
        {note ? <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>{note}</div> : null}
      </div>
      {children}
    </section>
  );
}

// What the property's books hold on the picked fee account, read while the
// form is open - so nobody saves an account Billed YTD cannot find (12/16/2026).
function useFeeAccountCheck(entity, account, year) {
  const key = entity && account ? `${entity}|${account}|${year}` : '';
  const [res, setRes] = useState({ key: '', data: null, failed: false });
  useEffect(() => {
    if (!key) return undefined;
    let alive = true;
    const t = setTimeout(() => {
      const call = api.getAmaFeeAccount?.(entity, account, year);
      if (!call?.then) return;
      call.then((data) => { if (alive) setRes({ key, data, failed: false }); })
        .catch(() => { if (alive) setRes({ key, data: null, failed: true }); });
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [key, entity, account, year]);
  if (!key) return { state: 'none' };
  if (res.key !== key) return { state: 'reading' };
  return res.failed ? { state: 'failed' } : { state: res.data?.found ? 'found' : 'empty', ...res.data };
}

export function AgreementDialog({ agreement = null, entities, showHistorical = false, year = new Date().getFullYear(), onClose, onSaved }) {
  const [d, setD] = useState(() => (agreement ? {
    ...blank(), ...agreement, feeRate: agreement.feeRate ?? '', flatAmount: agreement.flatAmount ?? null,
    managerEntityCode: agreement.managerEntityCode || '', endDate: agreement.endDate || '', feeGlAccount: agreement.feeGlAccount || '',
    agreementUrl: agreement.agreementUrl || '', notes: agreement.notes || '',
    thresholdAmount: agreement.thresholdAmount ?? null, thresholdBasis: agreement.thresholdBasis || '',
  } : blank()));
  const [opened] = useState(() => JSON.stringify(d));
  // Picking Percent or Flat fills the operating agreement's figures (./assumptions.js) into whatever is still empty.
  // Greater Of fills the team's percent and monthly minimum the same way.
  const pickBasis = (feeBasis) => setD((x) => {
    const rate = x.feeRate === '' || x.feeRate == null ? MGMT_FEE_DEFAULT_RATE : x.feeRate;
    if (feeBasis === 'greater_of') return { ...x, feeBasis, feeRate: rate, flatAmount: x.flatAmount ?? MGMT_FEE_DEFAULT_MONTHLY_MINIMUM };
    if (feeBasis !== 'percent_or_flat') return { ...x, feeBasis };
    return { ...x, feeBasis, feeRate: rate, flatAmount: x.flatAmount ?? MGMT_FEE_DEFAULT_FLAT, thresholdAmount: x.thresholdAmount ?? MGMT_FEE_DEFAULT_THRESHOLD };
  });
  const loadAccounts = useCallback(() => api.getAmaAccounts(), []);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const set = (patch) => setD((x) => ({ ...x, ...patch }));
  const check = useFeeAccountCheck(d.entityCode, (d.feeGlAccount || '').trim(), year);
  const save = (ev) => {
    ev.preventDefault();
    if (busy || done) return;
    const found = validateAgreement(d);
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError('');
    const body = {
      entityCode: d.entityCode, managerEntityCode: d.managerEntityCode || '', status: d.status, feeBasis: d.feeBasis,
      feeRate: d.feeBasis !== 'flat' ? Number(d.feeRate) : null, flatAmount: d.feeBasis !== 'percent_revenue' ? Number(d.flatAmount) : null,
      billingFrequency: d.billingFrequency, startDate: d.startDate, endDate: d.endDate || '', feeGlAccount: d.feeGlAccount.trim(),
      agreementUrl: d.agreementUrl.trim(), notes: d.notes.trim(),
      thresholdAmount: d.feeBasis === 'percent_or_flat' ? Number(d.thresholdAmount) : null,
      thresholdBasis: d.feeBasis === 'percent_or_flat' ? d.thresholdBasis || '' : '',
    };
    const call = agreement ? api.updateAmaAgreement(agreement.id, body) : api.createAmaAgreement(body);
    call.then(() => { setBusy(false); setDone(true); }).catch((err) => { setError(err?.message || 'Could not save the agreement.'); setBusy(false); });
  };
  const err = (k) => (errors[k] ? <div style={fieldError} role="alert">{errors[k]}</div> : null);
  const property = entityName(entities, d.entityCode);
  const words = ruleSentence(d);
  const account = (d.feeGlAccount || '').trim();
  const accountName = check.title || (agreement && account === (agreement.feeGlAccount || '') ? agreement.feeGlTitle || '' : '');
  return (
    <Dialog title={agreement ? 'Change Agreement' : 'New Agreement'} onClose={onClose} onSubmit={save} busy={busy} error={error} width={720} dirty={!done && JSON.stringify(d) !== opened}
      sub={agreement && property ? property : 'The fee a property pays to be managed.'}
      submit={<LoadingButton type="submit" busy={busy} done={done} onDone={onSaved} busyLabel="Saving…" doneLabel="Saved">{agreement ? 'Save' : 'Add Agreement'}</LoadingButton>}>
      <Part title="Property and Manager" first>
        <div style={grid}>
          <div>
            <span style={label} id="ama-entity-label">Property</span>
            <EntityPicker entities={entities} value={d.entityCode} onChange={(code) => set({ entityCode: code })} showHistorical={showHistorical}
              placeholder="Pick the Property" ariaLabel="Property" active={false} style={{ ...full, maxWidth: 'none' }} />
            {err('entityCode') || <div style={hint}>The entity that is managed and pays the fee.</div>}
          </div>
          <div>
            <span style={label} id="ama-manager-label">Managed By</span>
            <EntityPicker entities={entities} value={d.managerEntityCode} onChange={(code) => set({ managerEntityCode: code })} showHistorical={showHistorical}
              noneLabel="None" ariaLabel="Managed By" active={false} style={{ ...full, maxWidth: 'none' }} />
            {err('managerEntityCode') || <div style={hint}>Earns the fee. Nothing is read from its books.</div>}
          </div>
        </div>
      </Part>

      <Part title="The Fee">
        <div style={{ ...grid, gridTemplateColumns: d.feeBasis === 'percent_or_flat' ? 'repeat(auto-fit, minmax(180px, 1fr))' : 'minmax(260px, 2fr) repeat(auto-fit, minmax(140px, 1fr))' }}>
          <div style={{ gridColumn: d.feeBasis === 'percent_or_flat' ? '1 / -1' : undefined, maxWidth: d.feeBasis === 'percent_or_flat' ? 420 : undefined }}>
            <label style={label} htmlFor="ama-basis">How It Is Worked Out</label>
            <select id="ama-basis" value={d.feeBasis} onChange={(e) => pickBasis(e.target.value)} style={full}>
              {BASES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          {d.feeBasis !== 'flat' && (
            <div>
              <label style={label} htmlFor="ama-rate">Percent</label>
              <input id="ama-rate" type="number" step="0.01" min="0" max="100" value={d.feeRate} onChange={(e) => set({ feeRate: e.target.value })} style={full} />
              {err('feeRate')}
            </div>
          )}
          {d.feeBasis === 'percent_or_flat' && (
            <>
              <div>
                <label style={label} htmlFor="ama-threshold">Gross Income Threshold</label>
                <AmountInput id="ama-threshold" value={d.thresholdAmount} onChange={(v) => set({ thresholdAmount: v })} style={full} />
                {err('thresholdAmount')}
              </div>
              <div>
                <label style={label} htmlFor="ama-threshold-basis">Threshold Measured On</label>
                <select id="ama-threshold-basis" value={d.thresholdBasis} onChange={(e) => set({ thresholdBasis: e.target.value })} style={full}>
                  <option value="">{`${basisName(MGMT_FEE_DEFAULT_THRESHOLD_BASIS)} (Default)`}</option>
                  {THRESHOLD_BASES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
                <div style={hint}>Annual: the year&apos;s gross through the period. Period: the period&apos;s own gross.</div>
              </div>
            </>
          )}
          {d.feeBasis !== 'percent_revenue' && (
            <div>
              <label style={label} htmlFor="ama-flat">{d.feeBasis === 'flat' ? 'Flat Amount' : d.feeBasis === 'greater_of' ? 'Monthly Minimum' : 'Flat Fee (At or Under Threshold)'}</label>
              <AmountInput id="ama-flat" value={d.flatAmount} onChange={(v) => set({ flatAmount: v })} style={full} />
              {err('flatAmount') || (d.feeBasis === 'greater_of' ? null : <div style={hint}>{d.feeBasis === 'flat' || !MGMT_FEE_TIER_FLAT_IS_ANNUAL ? 'Per billing period.' : 'A year, spread over its billing dates.'}</div>)}
            </div>
          )}
        </div>
        {words ? <div data-testid="ama-rule-words" style={{ fontSize: 13, color: 'var(--text-primary)', lineHeight: 1.5 }}><span style={{ color: 'var(--text-muted)' }}>In words: </span>{words}</div> : null}
      </Part>

      <Part title="Term and Billing">
        <div style={grid}>
          <div>
            <label style={label} htmlFor="ama-start">Start Date</label>
            <span id="ama-start" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={d.startDate} onChange={(picked) => { const v = picked || ''; return set({ startDate: v }); }} placeholder="MM/DD/YYYY" title="Start Date" style={{ width: '100%' }} /></span>
            {err('startDate') || <div style={hint}>The fee counts from this day.</div>}
          </div>
          <div>
            <label style={label} htmlFor="ama-end">End Date</label>
            <span id="ama-end" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={d.endDate} onChange={(picked) => { const v = picked || ''; return set({ endDate: v }); }} placeholder="MM/DD/YYYY" title="End Date" style={{ width: '100%' }} /></span>
            {err('endDate') || <div style={hint}>Leave blank while it runs.</div>}
          </div>
          <div>
            <label style={label} htmlFor="ama-frequency">Billed</label>
            <select id="ama-frequency" value={d.billingFrequency} onChange={(e) => set({ billingFrequency: e.target.value })} style={full}>
              {FREQUENCIES.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </div>
          <div>
            <label style={label} htmlFor="ama-status">Status</label>
            <select id="ama-status" value={d.status} onChange={(e) => set({ status: e.target.value })} style={full}>
              {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
        </div>
      </Part>

      <Part title="Where the Fee Posts" note={`Paid YTD is read from this account in ${property ? `${property.replace(/\.$/, '')}'s` : 'the property\'s'} own cash book.`}>
        <div>
          <span style={label} id="ama-gl-label">Fee Account</span>
          <GlAccountPicker value={d.feeGlAccount} onChange={(code) => set({ feeGlAccount: code.slice(0, 40) })} load={loadAccounts} name={accountName}
            ariaLabel="Fee Account" style={{ ...full, maxWidth: 520 }} />
          <div data-testid="ama-fee-check" role="status" style={{ ...hint, fontSize: 13, marginTop: 6 }}>
            {check.state === 'none' && (account ? 'Pick the property to check this account against its books.' : 'Without an account, Paid YTD stays empty.')}
            {check.state === 'reading' && 'Checking the ledger...'}
            {check.state === 'failed' && 'The ledger could not be checked just now. You can still save.'}
            {check.state === 'found' && (
              <span style={{ color: 'var(--ok-fg, #15803d)' }}>
                Found: <strong>{formatAmount(check.billed)}</strong> posted in {check.year} ({check.side === 'debit' ? 'debits less credits' : 'credits less debits'}). That is what Paid YTD will read.
              </span>
            )}
            {check.state === 'empty' && (
              <span style={warnText}>
                Nothing is posted on {account}{check.title ? ` ${check.title}` : ''} in {property.replace(/\.$/, '')}&apos;s books in {check.year}, so Paid YTD would stay empty. Pick the account the property pays the fee on.
              </span>
            )}
          </div>
        </div>
      </Part>

      <Part title="Agreement and Notes">
        <div>
          <label style={label} htmlFor="ama-url">Agreement Link</label>
          <input id="ama-url" type="url" value={d.agreementUrl} maxLength={1000} onChange={(e) => set({ agreementUrl: e.target.value })} placeholder="https://... (Egnyte or SharePoint)" style={full} />
          {err('agreementUrl')}
        </div>
        <div>
          <label style={label} htmlFor="ama-notes">Notes</label>
          <textarea id="ama-notes" value={d.notes} maxLength={2000} rows={2} onChange={(e) => set({ notes: e.target.value })} style={{ ...full, height: 'auto', resize: 'vertical', fontFamily: 'inherit' }} />
        </div>
      </Part>
    </Dialog>
  );
}

const thisYear = () => new Date().getFullYear();

// The agreements' columns for the standard table view (10/23 meeting, item
// 01): the figures typed as amounts (the totals line adds up the ones it
// always did), the row's buttons last. 12/16/2026: the seven that answer
// "what is owed and what was billed" stand by default, in the order they are
// read (worked out, expected, billed, the difference); who manages it, the
// status, the next billing and the agreement link wait in Columns - the status
// still shows on a row that is not Active, the link is on the row's buttons.
function feeColumns(entities, canEdit) {
  const money = (key, label, field, total = false) => ({
    key, label, type: 'amount', total, value: (r) => (r[field] == null ? null : Number(r[field])), text: (r) => (r[field] == null ? '' : formatAmount(r[field])),
  });
  return [
    { key: 'entity', label: 'Property', text: (r) => entityByName(entities, r.entityCode) },
    { key: 'fee', label: 'Fee', text: (r) => feeText(r) },
    money('gross', 'Gross Revenue', 'grossRevenue'),
    money('calculated', 'Calculated Fee', 'calculatedFee', true),
    money('expected', 'Expected YTD', 'expectedYtd', true),
    money('billed', 'Paid YTD', 'billedYtd', true),
    money('difference', 'Difference', 'difference', true),
    { key: 'manager', label: 'Managed By', off: true, text: (r) => entityByName(entities, r.managerEntityCode) },
    { key: 'status', label: 'Status', off: true, text: (r) => r.status || '' },
    { key: 'next', label: 'Next Billing', off: true, type: 'date', value: (r) => r.nextBilling || '', text: (r) => (r.nextBilling ? formatDate(r.nextBilling) : '') },
    { key: 'agreement', label: 'Agreement', off: true, text: (r) => r.agreementUrl || '' },
    ...(canEdit ? [{ key: 'actions', label: 'Actions', fixed: true, noFilter: true, noSort: true, exportAs: [], text: () => '' }] : []),
  ];
}

// The box under every heading (columnFilters.jsx, chat triage 10/27): "contains"
// for the words, =, >, <, >=, <= and Between for the figures, Next Billing as
// it reads (MM/DD/YYYY). The row buttons get none.
export function feeFilters(columns) {
  return columns.filter((c) => !c.noFilter).map((c) => ({
    key: c.key, label: c.label, text: c.text,
    ...(c.type === 'amount' ? { num: true, value: c.value } : null),
    ...(c.type === 'date' ? { placeholder: 'MM/DD/YYYY' } : null),
  }));
}
// The name and the fee keep to one line while the box has room for it (1320px,
// measured) and wrap below that, so the row's buttons never leave the screen.
// The table's own look: Title Case headings (the readability pass's rule for a
// report, 12/09/2026) and the filter row (the shared row draws plain cells;
// req-table has no rule for them).
const TABLE_CSS = `.req-table.acct-ama thead th { font-size: 12px; font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--text-secondary); }
.acct-ama .acct-filter-row td { padding: 3px 4px 4px; background: var(--bg-card); border-bottom: 1px solid var(--border-color); }
.acct-ama .acct-filter-row input, .acct-ama .acct-filter-row select { width: 100%; min-width: 0; box-sizing: border-box; height: 24px; padding: 0 6px; border: 1px solid var(--border-color); border-radius: 6px; font: inherit; font-size: 12px; font-weight: 400; background: var(--bg-card); color: var(--text-primary); }
.acct-ama .acct-filter-row input::placeholder { color: var(--text-muted); opacity: .7; }
.acct-ama .acct-filter-row input:not(:placeholder-shown) { border-color: var(--wk-brand, #2b45e1); background: var(--wk-brand-tint, #e8ecfd); }
.acct-ama .acct-op-filter { display: flex; gap: 3px; align-items: center; min-width: 0; }
.acct-ama .acct-op-filter select { width: 40px; flex: 0 0 40px; padding: 0 2px; }
.acct-ama .acct-op-filter input { flex: 1 1 auto; min-width: 24px; text-align: right; }
.acct-ama .acct-ama-zero { color: var(--text-muted); opacity: .6; }
@container (min-width: 1320px) { .acct-ama td.acct-ama-one { white-space: nowrap; } }`;

const STATUS_COLOR = { 'Pending Review': 'var(--warn-fg, #b45309)', Ended: 'var(--text-muted)' };
const plural = (n, one, many) => (n === 1 ? one : many);

/** Why Paid YTD reads what it reads, for its tooltip (the field stays `billedYtd`). */
export function billedTitle(r, entities) {
  if (r.error) return r.error;
  if (!r.feeGlAccount) return 'No fee account on this agreement, so nothing can be read. Change the agreement to pick one.';
  const where = `${r.feeGlAccount}${r.feeGlTitle ? ` ${r.feeGlTitle}` : ''} in ${entityName(entities, r.billingEntityCode || r.entityCode)}'s books`;
  if (r.billedFound === false) return `Nothing is posted on ${where} this year.`;
  return `${r.billedSide === 'debit' ? 'Debits less credits' : 'Credits less debits'} on ${where} - click for the ledger lines`;
}

export default function ManagementFeesTab({ canEdit = false }) {
  const custom = useCustomizePrefs(['density', 'pageSize', 'historicalEntities']);
  const py = DENSITIES.find((x) => x.key === custom.density)?.py || '5px';
  const [year, setYear] = useState(thisYear);
  const [picked, setPeriod] = useState(MGMT_FEE_DEFAULT_PERIOD);
  const periods = useMemo(() => periodOptions(year), [year]);
  // A month that has not started in the year now picked falls back to the year.
  const period = periods.some(([k]) => k === picked) ? picked : 'ytd';
  const [text, setText] = useState('');
  const [entities, setEntities] = useState([]);
  const [reloads, setReloads] = useState(0);
  const [res, setRes] = useState({ key: null, data: null, error: null });
  const [dialog, setDialog] = useState(null);   // 'add' | { edit: row }
  const [sent, setSent] = useState(null);
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);

  useEffect(() => {
    api.getAccountingLocations?.().then((x) => setEntities(x?.entities || [])).catch(() => setEntities([]));
  }, []);

  // 10/23 meeting, item 13: Sync reads the agreements again (ts.tick), nothing else.
  const ts = useTableSync();
  const key = JSON.stringify([year, period, reloads, ts.tick]);
  useEffect(() => {
    let alive = true;
    ts.read(() => api.getAmaSummary(year, period))
      .then((x) => { if (alive) setRes({ key, data: x, error: null }); })
      .catch((e) => { if (alive) setRes({ key, data: null, error: e }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const load = () => setReloads((n) => n + 1);
  const loading = res.key !== key;
  const error = loading ? null : res.error;
  const data = res.data;
  const all = useMemo(() => data?.rows || [], [data]);
  const searched = useMemo(() => visibleRows(all, entities, text), [all, entities, text]);
  // 10/23 meeting, item 01: the standard view over what the filter box leaves;
  // the widths dragged before it (saved as 'ama') are the defaults.
  const columns = useMemo(() => feeColumns(entities, canEdit), [entities, canEdit]);
  // The boxes under the headings narrow what the filter box leaves; the view,
  // the totals and the export follow them.
  const filterColumns = useMemo(() => feeFilters(columns), [columns]);
  const boxes = useColumnFilters(searched, filterColumns);
  const view = useTableView('mgmt-fees', columns, boxes.rows, { widthsKey: 'ama' });
  const rows = view.rows;
  const paged = usePaged(rows, custom.pageSize, [year, period, text, view.state, JSON.stringify(boxes.typed)]);
  const [busy, setBusy] = useState('');
  const exportAs = async (format) => {
    setBusy(format);
    try {
      const span = data?.periodFrom ? `${formatDate(data.periodFrom)} - ${formatDate(data.periodTo)}` : asOf ? `Through ${formatDate(asOf)}` : String(year);
      const file = await linesFile(viewTable(rows, view.columns, { title: 'Management Fees', period: span.replace(/\//g, '-'), subtitle: `${rows.length} ${rows.length === 1 ? 'agreement' : 'agreements'} · ${span}` }), format);
      downloadBlob(file.name, file);
    } catch (e) {
      setSent({ text: e?.message || 'Could not export.', bad: true });
    } finally {
      setBusy('');
    }
  };
  const unavailable = error && notAvailable(error);
  const asOf = data?.asOf || '';
  // Expected stops at the last finished month (Neil, 12/16/2026): null = January under way, nothing expected yet;
  // undefined = a server that does not say (it counted through `asOf`).
  const expThrough = data && 'expectedThrough' in data ? data.expectedThrough : undefined;
  const years = Array.from({ length: 6 }, (_x, i) => thisYear() - i);
  const sum = (k) => Math.round(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0) * 100) / 100;
  const cols = view.columns.length;

  const remove = (row) => api.deleteAmaAgreement(row.id)
    .then(() => { setSent({ text: `Removed the agreement of ${entityText(entities, row.entityCode)}.` }); load(); })
    .catch((e) => setSent({ text: e?.message || 'Could not remove the agreement.', bad: true }));
  const [explain, explainPanel] = useExplainPanel({ widthsKey: 'ama' });
  const nameOf = (r) => entityText(entities, r.entityCode);
  const spanText = data?.periodFrom ? `${formatDate(data.periodFrom)} - ${formatDate(data.periodTo)}` : asOf ? `Through ${formatDate(asOf)}` : '';
  // The two year-to-date figures say their own dates: paid through the period's end, expected through the last finished month.
  const jan1 = `${year}-01-01`;
  const ytdSpan = {
    billed: asOf ? `${formatDate(jan1)} - ${formatDate(asOf)}` : '',
    expected: expThrough ? `${formatDate(jan1)} - ${formatDate(expThrough)}` : '',
  };
  const drill = (r) => explain(billedLines(r, nameOf(r), year));
  const totalFig = (which, field, label, zero = 'dash') => (
    <ExplainFigure label={label} lines={which === 'billed'} onOpen={() => explain(totalExplain(rows, which, nameOf, year, ytdSpan[which] || spanText))}><Amount value={sum(field)} zero={zero} /></ExplainFigure>
  );

  // The sentence under the toolbar (12/16/2026): what the rows on screen add up
  // to, every figure opening the agreements behind it - and what still needs a
  // person (an account that found nothing, an agreement with no account).
  const managers = new Set(rows.map((r) => r.managerEntityCode || ''));
  const oneManager = rows.length > 1 && managers.size === 1 && rows[0].managerEntityCode ? rows[0].managerEntityCode : '';
  const gap = sum('difference');
  // In the sentence the words carry the sign ("still to be paid"), so the figure does not.
  const gapFig = (label) => (
    <ExplainFigure label={label} onOpen={() => explain(totalExplain(rows, 'difference', nameOf, year, spanText))} style={{ color: 'inherit' }}><Amount value={Math.abs(gap)} /></ExplainFigure>
  );
  const nothingPosted = rows.filter((r) => !r.error && r.feeGlAccount && r.billedFound === false).length;
  const noAccount = rows.filter((r) => !r.error && !r.feeGlAccount).length;
  const periodLabel = periods.find(([k]) => k === period)?.[1] || '';
  const strong = { color: 'var(--text-primary)', fontWeight: 600 };

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <style>{`.acct-ama tbody > tr > td { padding-top: var(--ama-py, 5px); padding-bottom: var(--ama-py, 5px); }
${TABLE_CSS}`}</style>

      <ControlBar style={{ ...card, padding: '8px 10px' }} trailing={(
        <ExportMenu disabled={!rows.length} items={[
            { key: 'excel', label: 'Excel', hint: 'The agreements on screen, as filtered', onPick: () => exportAs('excel'), busy: busy === 'excel' },
            { key: 'csv', label: 'CSV', hint: 'Plain values, one row per agreement', onPick: () => exportAs('csv'), busy: busy === 'csv' },
          ]} />
      )}>
        <select value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year" style={control}>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <select value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period" style={{ ...control, ...fitSelect(periods.find(([k]) => k === period)?.[1], { base: widest(periods.map(([, l]) => l)) }) }}
          title="The period Gross Revenue and Calculated Fee cover. Paid YTD runs from January 1 through its end; Expected YTD stops at the last finished month.">
          {periods.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <BarSearch value={text} onChange={setText} label="Filter agreements" placeholder="Filter agreements" width={200} />
        <TableViewBar view={view} />
        <div className="acct-bar-end">
          <BarMore level={4}>
          <SyncButton onSync={ts.sync} busy={loading && !!data} syncedAt={ts.syncedAt} />
          </BarMore>
          <BarMore level={1}>
          <CustomizeButton {...custom} />
          </BarMore>
          {canEdit && !unavailable && (
            <AddMenu ariaLabel="New Agreement" items={[{ key: 'agreement', label: 'Agreement', hint: 'Add an asset management agreement', onPick: () => setDialog('add') }]} />
          )}
        </div>
      </ControlBar>

      {/* Nothing read yet: a placeholder, never zeros (11/11/2026 pass, picture 6). */}
      {!error && loading && !data && (
        <div style={{ padding: '0 4px' }}><span className="nx-skel" role="status" aria-label="Loading" style={{ display: 'inline-block', width: 420, maxWidth: '80%', height: 12, borderRadius: 6 }} /></div>
      )}
      {!error && data && rows.length > 0 && (
        <div data-testid="mgmt-fees-summary" style={{ padding: '0 4px', fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
          <span>
            <span style={strong}>{rows.length} {plural(rows.length, 'agreement', 'agreements')}</span>{oneManager ? `, all managed by ${entityName(entities, oneManager).replace(/\.$/, '')}` : ''}.{' '}
            {expThrough === null
              ? 'Nothing is expected yet this year, '
              : <><span style={strong}>{totalFig('expected', 'expectedYtd', 'Expected YTD in all', '0.00')}</span> expected{expThrough ? ` through ${formatDate(expThrough)}` : ''},{' '}</>}
            <span style={strong}>{totalFig('billed', 'billedYtd', 'Paid YTD in all', '0.00')}</span> paid
            {gap < -0.005 ? <>, <span style={{ ...strong, color: 'var(--bad-fg, #dc2626)' }}>{gapFig('Still to be paid in all')}</span> still to be paid.</>
              : gap > 0.005 && expThrough !== null ? <>, <span style={strong}>{gapFig('Paid ahead in all')}</span> paid ahead.</> : expThrough === null ? '.' : ', nothing outstanding.'}
            {period !== 'ytd' ? <> Calculated fee for {periodLabel}: <span style={strong}>{totalFig('calculated', 'calculatedFee', 'Calculated Fee in all', '0.00')}</span>.</> : null}
          </span>
          {nothingPosted > 0 && (
            <span style={{ ...warnText, display: 'block' }}>
              {nothingPosted} {plural(nothingPosted, 'agreement has', 'agreements have')} nothing posted on {plural(nothingPosted, 'its', 'their')} fee account this year - Paid YTD is empty there.
            </span>
          )}
          {noAccount > 0 && (
            <span style={{ ...warnText, display: 'block' }}>
              {noAccount} {plural(noAccount, 'agreement has', 'agreements have')} no fee account yet, so nothing paid can be read.
            </span>
          )}
        </div>
      )}

      {sent && (
        <div role="status" style={{ padding: '0 4px', display: 'flex', alignItems: 'baseline', gap: 10, fontSize: 13, color: sent.bad ? 'var(--bad-fg, #dc2626)' : 'var(--ok-fg, #15803d)' }}>
          <span>{sent.text}</span>
          <button type="button" onClick={() => setSent(null)} style={{ ...linkBtn, fontSize: 12, color: 'var(--text-muted)' }}>Dismiss</button>
        </div>
      )}

      {error && (unavailable ? (
        <div style={{ padding: '10px 4px', fontSize: 14, color: 'var(--text-secondary)' }}>
          <strong style={{ color: 'var(--text-primary)' }}>Management Fees are not available here.</strong> The accounting service is not connected on this environment.
        </div>
      ) : (
        <div style={{ ...bad, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ flex: 1 }}>{error.message || 'Could not read the agreements.'}</span>
          <button type="button" className="secondary-btn" onClick={load} style={{ fontSize: 12 }}>Try Again</button>
        </div>
      ))}

      {!error && !loading && !all.length && (
        <div style={{ padding: '10px 4px', fontSize: 14, color: 'var(--text-secondary)', display: 'grid', gap: 6 }}>
          <strong style={{ color: 'var(--text-primary)' }}>No management agreements yet.</strong>
          <span>{canEdit ? 'Add one with + New: the property, the fee and the account it posts to.' : 'An editor on Accounting can add them here.'}</span>
        </div>
      )}
      {!error && !loading && all.length > 0 && !rows.length && !boxes.filtering && (
        <div style={{ padding: '6px 4px', fontSize: 13, color: 'var(--text-secondary)', display: 'flex', alignItems: 'baseline', gap: 10 }}>
          <span>No agreement matches the filters.</span>
          {view.dirty && <button type="button" onClick={view.clear} style={{ ...linkBtn, color: 'var(--text-muted)' }}>Clear</button>}
        </div>
      )}

      {!error && (loading || rows.length > 0 || (all.length > 0 && boxes.filtering)) && (
        <div style={{ ...card, padding: 0, overflow: 'hidden', containerType: 'inline-size' }} aria-busy={loading}>
          {/* 10/23 meeting, item 05: the agreements scroll inside this box, headings pinned. */}
          <div className="req-table-wrapper acct-scroll-box" ref={setBox} data-testid="mgmt-fees-box" style={fit}>
            <table className="req-table acct-ama acct-sticky-head" style={{ fontVariantNumeric: 'tabular-nums', '--ama-py': py }}>
              <thead>
                <tr>
                  {view.columns.map((c) => (c.key === 'actions' ? <th key={c.key} aria-label="Actions" style={{ width: 60 }} /> : (
                    <ViewHead key={c.key} view={view} col={c} aria-label={c.label} style={headStyle(view.manualWidth(c.key), c.type === 'amount' ? num : null)} />
                  )))}
                </tr>
                <ColumnFilterRow columns={view.columns} filterColumns={filterColumns} typed={boxes.typed} onChange={boxes.setFilter} />
              </thead>
              <tbody>
                {!loading && !rows.length && (
                  <tr><td colSpan={cols || 1} style={{ padding: 14, color: 'var(--text-secondary)', fontSize: 13 }}>
                    No agreement matches these column filters.{' '}
                    <button type="button" onClick={boxes.clear} style={{ ...linkBtn, color: 'var(--text-muted)' }}>Clear Column Filters</button>
                  </td></tr>
                )}
                {loading && !data ? <SkeletonRows cols={cols} /> : paged.rows.map((r) => {
                  const name = entityText(entities, r.entityCode);
                  const failed = !!r.error;
                  const w = (k) => view.manualWidth(k);
                  const manager = r.managerEntityCode && !oneManager ? `Managed by ${entityName(entities, r.managerEntityCode)}` : '';
                  const offStatus = r.status && r.status !== 'Active' ? r.status : '';
                  const empty = !failed && !!r.feeGlAccount && r.billedFound === false;
                  return (
                    <tr key={r.id} style={loading ? { opacity: 0.6 } : undefined}>
                      {viewCells(view, {
                      // Step 3 of the 12/06/2026 plan: with no width dragged, the name
                      // keeps room (it wrapped onto four lines in 71 px while Fee took 380).
                      entity: <td className="acct-ama-one" style={cellStyle(w('entity'), w('entity') ? { fontWeight: 600 } : { fontWeight: 600, minWidth: 190 })} title={name}>
                        {entityName(entities, r.entityCode)}
                        <div style={quiet}>{r.entityCode}</div>
                        {(manager || offStatus || failed) && (
                          <div style={quiet}>
                            {offStatus && <span style={{ color: STATUS_COLOR[offStatus] || 'var(--text-muted)', fontWeight: 600 }}>{offStatus}</span>}
                            {offStatus && manager ? ' - ' : ''}{manager}
                            {failed && <>{offStatus || manager ? ' - ' : ''}<Chip tone="bad" title={r.error}>Not Read</Chip></>}
                          </div>
                        )}
                      </td>,
                      fee: <td className="acct-ama-one" style={cellStyle(w('fee'), w('fee') ? null : { minWidth: 170 })} title={r.feeBasis === 'greater_of' ? `${feeText(r)}, whichever is higher` : feeText(r)}>{feeText(r)}</td>,
                      gross: <td style={cellStyle(w('gross'), num)}
                        title={failed ? r.error : r.grossError || (r.periodFrom ? `${entityText(entities, r.entityCode)} gross revenue, ${formatDate(r.periodFrom)} - ${formatDate(r.periodTo)}` : undefined)}>
                        {/* Gross is many revenue accounts: it opens the Income Statement for the entity and period, each line drilling to its ledger lines. */}
                        {r.grossRevenue == null ? dash : r.periodFrom ? (
                          <button type="button" className="acct-drill" aria-label={`Income Statement behind the gross revenue of ${name}`}
                            onClick={() => requestStatement({ entities: [r.entityCode], from: r.periodFrom, to: r.periodTo })}><Amount value={r.grossRevenue} /></button>
                        ) : <Amount value={r.grossRevenue} />}
                      </td>,
                      calculated: <td style={cellStyle(w('calculated'), { ...num, fontWeight: 600 })} title={calcTitle(r)}>
                        {(r.feeBasis === 'percent_or_flat' || r.feeBasis === 'greater_of') && TIER[r.feeTier] && <span style={{ ...quiet, marginRight: 8 }}>{TIER[r.feeTier][1]}</span>}
                        {r.calculatedFee == null ? dash : <ExplainFigure label={`Calculated fee of ${name}`} onOpen={() => explain(feeExplain(r, 'calculated', name, year))}><Amount value={r.calculatedFee} /></ExplainFigure>}
                      </td>,
                      expected: <td style={cellStyle(w('expected'), num)}
                        title={failed ? r.error : r.feeBasis === 'greater_of' && r.expectedTier ? `Through ${formatDate(r.expectedThrough || r.asOf)}: ${months(r.ytdPercentMonths || 0)} at the percent, ${months(r.ytdMinimumMonths || 0)} at the minimum` : r.feeBasis === 'flat' ? `${r.periodsElapsed || 0} billing ${r.periodsElapsed === 1 ? 'date' : 'dates'} through ${formatDate(r.expectedThrough || r.asOf)}` : r.revenueYtd != null ? `${pctWords(r.feeRate)} of revenue ${formatAmount(r.revenueYtd)}, through ${formatDate(r.expectedThrough || r.asOf)}` : undefined}>
                        {r.expectedYtd == null ? dash : <ExplainFigure label={`Expected YTD of ${name}`} onOpen={() => explain(feeExplain(r, 'expected', name, year))}><Amount value={r.expectedYtd} /></ExplainFigure>}
                      </td>,
                      billed: <td style={cellStyle(w('billed'), num)} title={billedTitle(r, entities)}>
                        {r.billedYtd == null ? (
                          !failed && !r.feeGlAccount && canEdit
                            ? <button type="button" onClick={() => setDialog({ edit: r })} style={{ ...linkBtn, ...warnText, fontSize: 12 }}>Set Fee Account</button>
                            : dash
                        ) : (
                          <button type="button" className="acct-drill" aria-label={`Ledger lines behind the fee paid by ${name}`} onClick={() => drill(r)}>
                            <Amount value={r.billedYtd} zero="dash" className={Math.abs(Number(r.billedYtd) || 0) < 0.005 ? 'acct-ama-zero' : ''} />
                          </button>
                        )}
                        {empty && (
                          <div style={{ fontSize: 12, fontWeight: 400 }}>
                            {canEdit
                              ? <button type="button" onClick={() => setDialog({ edit: r })} style={{ ...linkBtn, ...warnText }}>Nothing on {r.feeGlAccount}</button>
                              : <span style={warnText}>Nothing on {r.feeGlAccount}</span>}
                          </div>
                        )}
                      </td>,
                      difference: <td style={cellStyle(w('difference'), { ...num, color: r.difference != null && r.difference < -0.005 ? 'var(--bad-fg, #dc2626)' : undefined })}
                        title={r.difference != null ? 'Paid less expected' : undefined}>
                        {r.difference == null ? dash : <ExplainFigure label={`Difference of ${name}`} onOpen={() => explain(differenceExplain(r, name, year))} style={{ color: 'inherit' }}><Amount value={r.difference} zero="dash" /></ExplainFigure>}
                      </td>,
                      manager: <td style={cellStyle(w('manager'), w('manager') ? null : { minWidth: 170 })} title={entityText(entities, r.managerEntityCode) || undefined}>{r.managerEntityCode ? <>{entityName(entities, r.managerEntityCode)}<div style={quiet}>{r.managerEntityCode}</div></> : dash}</td>,
                      status: <td style={cellStyle(w('status'))}><Chip tone={STATUS_TONE[r.status] || 'muted'}>{r.status}</Chip></td>,
                      next: <td style={cellStyle(w('next'))}>{r.nextBilling ? formatDate(r.nextBilling) : dash}</td>,
                      agreement: <td style={cellStyle(w('agreement'), { whiteSpace: 'nowrap' })}>
                        {r.agreementUrl ? (
                          <a href={r.agreementUrl} target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--wk-brand-ink, #2b45e1)', fontSize: 13 }}>
                            View Agreement <ExternalLink size={12} />
                          </a>
                        ) : dash}
                      </td>,
                      actions: <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}><RowActions row={r} name={name} onEdit={() => setDialog({ edit: r })} onRemove={remove} /></td>,
                      })}
                    </tr>
                  );
                })}
              </tbody>
              {!loading && rows.length > 0 && (
                <tfoot>
                  <tr style={{ fontWeight: 700 }}>
                    {/* No gross total: two agreements on one entity would count it twice. */}
                    {viewCells(view, {
                      entity: (
                        <td>
                          Total
                          <div style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}>
                            {data?.periodFrom ? `${formatDate(data.periodFrom)} - ${formatDate(data.periodTo)}` : asOf ? `Through ${formatDate(asOf)}` : ''}
                          </div>
                        </td>
                      ),
                      calculated: <td style={num}>{totalFig('calculated', 'calculatedFee', 'Total calculated fee')}</td>,
                      billed: <td style={num}>{totalFig('billed', 'billedYtd', 'Total paid YTD')}</td>,
                      expected: <td style={num}>{totalFig('expected', 'expectedYtd', 'Total expected YTD')}</td>,
                      difference: <td style={{ ...num, color: gap < -0.005 ? 'var(--bad-fg, #dc2626)' : undefined }}>{totalFig('difference', 'difference', 'Total difference')}</td>,
                    })}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {!loading && <Pager {...paged} style={{ borderTop: '1px solid var(--border-color)' }} />}
        </div>
      )}

      {explainPanel}
      {dialog === 'add' && <AgreementDialog entities={entities} showHistorical={custom.showHistorical} year={year} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); load(); }} />}
      {dialog?.edit && <AgreementDialog agreement={dialog.edit} entities={entities} showHistorical={custom.showHistorical} year={year} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); load(); }} />}
    </div>
  );
}
