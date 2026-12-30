import { useEffect, useMemo, useRef, useState } from 'react';
import { Calculator, ChevronDown, ChevronRight, CreditCard, Database, FileText, FolderOpen, FolderUp, Gauge, Landmark, ListFilter, Mail, MoreHorizontal, PenLine, Pencil } from 'lucide-react';
import { api } from '../../api';
import { getCached, putCached } from '../../lib/offline/store';
import Amount, { formatAmount, parseAmountInput } from './Amount';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { BarMore, BarSearch, ControlBar, CustomizeButton, DENSITIES, EntitiesPicker, ExportMenu, Pager, PeriodStepper, SyncButton, ValuesPicker, control, fitSelect, widest } from './reportControls';
import { useCustomizePrefs, useFitHeight, usePaged } from './tableHooks';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { useTableSync } from './tableSync';
import { ColumnFilterRow, useColumnFilters } from './columnFilters';
import { cellStyle, headStyle } from './columnStyles';
import { requestReportDrill } from './drill';
import LinesPanel from './LinesPanel';
import NewButton from '../NewButton';
import AnchoredMenu from '../AnchoredMenu';
import { GROUPS, NEEDS, STATUSES, expectedPaid, groupLoans, marketLine, maturityWords, missingTerms, needsOk, owedTotal, owing, periodMonths, statusOk, summaryParts, underIndex } from './loansView';
import { downloadBlob, iso, presetRange } from './reportModel';
import { useAccountingPrefs } from './prefs';
import { linesFile } from './linesExport';
import SendReportDialog from './SendReportDialog';
import EntryDetail from './EntryDetail';
import { INTEREST_SOURCE } from './LoanDetail';
import LoanSheet, { Flags } from './LoanSheet';
import LoanSetupDialog, { DEBIT_NOTE } from './LoanSetupDialog';
import { prepayWords } from './loanPrepay';
import { EditLoanDialog, ManualLoanDialog, folderName, loanTypeLabel } from './LoanDialogs';
import { POLL_MS } from './LedgerScan';
import { LoanAmortizationDialog } from './LoanAmortization';
import { LoanStressDialog, LoanStressPortfolio } from './LoanStress';
import LoanPlanning from './LoanPlanning';
import LoanTermOffers from './LoanTermOffers';
import { offerBody, offersFor } from './loanTermModel';
import { WarnMark } from './warnMark';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { createPortal } from 'react-dom';
import { useMarketRates } from '../../lib/marketRates';
import { DateField } from '../../tasks/components';
import { noteCancel } from '../../lib/dialogEdits';
import { formatPhone } from '../../lib/phone';

// Accounting -> Loans & Financing (Neil and Charmi, 10/02: "Nothing has been
// done on Loans & Financing for me to review"). The loans table was empty on
// production, so the Data > Loans grid and every loan widget opened blank.
//
// Oct 6 (Charmi and Neil, feedback of 10/03-10/04), the screen as it is now:
//   - Filters on top like Reports: Entities (the Reports picker - "see only
//     Rajesh's loans"), the period with its arrows (Month-to-Date by default:
//     balances as of TODAY), Internal / External, and a quick text filter.
//   - The loans as of the period's end. A loan with nothing owed (paid off)
//     or marked inactive is CLOSED and hidden unless Customize > Show Closed
//     Loans - the old loans used to flood the list.
//   - Columns: Lender, Loan #, Entity, Monthly Payment, Original Principal,
//     Balance, Principal Paid, Interest Paid, Debt Service, Rate, Maturity,
//     DSCR, Type, Egnyte. No GL line under the name, no Debit Balance chip
//     (the balance is the positive amount owed; a debit balance gets a note
//     on hover), no Month Ago / Year Ago.
//   - Principal paid = the debits to the loan's liability account in the
//     period; interest paid = its own interest expense account (wired under
//     Edit Loan, or matched by title) - read from the ledger, not derived.
//   - Click a loan: the payments in the period (every entry opens), and the
//     whole payment history in a section that opens and closes.
//   - Export as Reports does it: Excel, CSV, PDF, Email, Save to Files.
//   - + Add: From the Ledger (the scan, active entities only) or Manual.
//   - Skeleton rows while the ledger is read.
//   - Fix: "I added a few of the loans and they do not show up" - the API
//     cached the review for five minutes per worker; it is read fresh now,
//     and a failed read no longer says "No loans set up".
//
// The amortization schedule and stress test plug into the per-loan detail
// (LoanDetail's `extras`, see renderLoanExtras below).
//
// Oct 7 (Charmi and Neil):
//   - The pencil works again (Change Loan "closed by itself" - the cause and
//     the fix are in LoanDialogs.jsx: the backdrop took the second click of a
//     double-click, or a drag that ended outside the window, as "close"). The
//     review also reads with a long timeout: at the 18s default a slow ledger
//     read was aborted, retried three times and reported the whole API as
//     down, which remounts the screen when it comes back (App.jsx viewEpoch).
//   - A trash beside the pencil removes a loan, confirmed in place (Remove /
//     Keep - no browser dialog); a ledger loan is remembered as removed so
//     + Add > From the Ledger stops offering it.
//   - The period opens on the last closed month, not month-to-date (six days
//     into a month nothing has posted, so every loan read "-"); a period with
//     nothing posted says so ("No payments posted <range>").
//   - Draws only for a Line of Credit (Loan Type under Edit Loan, guessed
//     from the GL title); the type shows beside the lender.
//   - Loans | Stress Test: the portfolio stress test is its own full-width
//     sub-tab (LoanStress.jsx) instead of a pop-up. Loan Planning (Charmi,
//     item 25, Oct 15) is the third: the mortgage calculator and the planned
//     loans per entity (LoanPlanning.jsx). It works with no loans read at
//     all - a calculator needs no ledger.
//   - The module's shared controls (items 9, 21, 32, 33): the standard
//     Customize (Row Density, Rows per Page, Show Historical Entities, plus
//     Show Closed Loans), a Pager under the loans (totals and exports always
//     cover every loan), columns resized by dragging a header edge, the
//     shared + Add menu, and Balance / Principal Paid / Interest Paid opening
//     the ledger lines behind them in Reports.
//
// Oct 14 (Charmi and Neil, feedback of 10/13):
//   - Neil's circled Balance column: the drill buttons (Balance, Principal
//     Paid, Interest Paid) were bare browser buttons here - the link style
//     only existed inside Reports - so they drew grey boxes with padding and
//     rows came out at different heights. They are styled as links in this
//     table now; every figure column is right-aligned, tabular, never wraps
//     and has a minimum width; lender and entity names wrap cleanly. Same
//     for the By Lender / By Entity tables.
//   - A liability on the wrong side shows a small "Check Sign" (the plain
//     note on hover) instead of the bare asterisk.
//   - Rate, Maturity and Monthly Payment are typed, not from Intacct: an
//     editor changes them right in the row (click the figure), as well as
//     under Edit Loan.
//   - + Add > From the Ledger reads active entities only and no longer
//     follows Customize > Show Historical Entities (a Reports preference);
//     the scan window has its own Include Historical Entities box, off.
//
// Oct 22 (Charmi):
//   - "These are GL codes, Loan # will be different": GL Code is its own
//     column (the principal account); Loan # is the loan's real number, typed
//     under Edit Loan ("-" until it is). A loan set up from the ledger had
//     its account stored as its number - that no longer shows as Loan #.
//   - No "Interest Shared" tag under the lender; the Interest Paid hover says
//     how the figure was read, and why when it is negative.
//   - Vendor wiring: a loan wired to its lender's vendor counts only that
//     vendor's lines (Edit Loan > Vendor; shown in the row detail).

// 11/19/2026 Loans clean-up (Charmi: "very hard to work with"): no bordered box
// around each part - a hairline above it, the page's own background.
const card = { borderTop: '1px solid var(--border-color)' };
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
// The narrowest a column gets while nobody has dragged its width (Oct 14):
// figures never wrap, names wrap inside a sensible band.
const MIN_WIDTH = { glCode: 76, monthly: 112, original: 124, balance: 136, principal: 112, interest: 112, ds: 112, rate: 96, maturity: 96, dscr: 72 };
const NAME_BAND = { lender: [180, 300], entity: [160, 260] };
const dash = <span style={{ color: 'var(--text-muted)' }}>-</span>;
const KIND = { external: 'External', intercompany: 'Intercompany', given: 'Loan Given' };
const typeText = (r) => (r.kind === 'given' ? KIND.given : r.internal ? 'Internal' : 'External');

// A loan with no lender typed, as the Lender filter lists it.
const NO_LENDER = '(No Lender)';
const TYPES = [['all', 'Internal and External'], ['external', 'External Only'], ['internal', 'Internal Only']];
const dscrText = (v) => (v == null ? '-' : `${v.toFixed(2)}x`);
/** "1.12x - Below 1.25x" when the covenant breaks: the words, never the color alone. */
// 11/21/2026: "(default)" when no covenant minimum is typed for the loan - the
// flag then rests on the 1.35x assumption, not on the loan documents (all 14
// loans in production were on the default).
export const dscrCovenantText = (r) => (r.dscr == null ? '-' : r.belowCovenant ? `${dscrText(r.dscr)} - Below ${Number(r.covenantMin).toFixed(2)}x${r.covenantTyped === false ? ' (default)' : ''}` : dscrText(r.dscr));
const rateText = (r) => (r.ratePct == null ? '' : `${Number(r.ratePct).toFixed(2)}%${r.rateType ? ` ${r.rateType === 'variable' ? 'variable' : 'fixed'}` : ''}`);
const sumOf = (rows, k) => Math.round(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0) * 100) / 100;
/** The vendor a loan's Principal Paid was read from (Oct 22 vendor wiring), or null. */
export const loanVendor = (r) => (r.vendorId && !r.vendorUnread ? { kind: 'vendor', code: r.vendorId, name: r.vendorName || r.vendorId } : null);
/** ... and its Interest Paid: only when the interest came from the vendor's lines. */
export const interestVendor = (r) => (r.interestSource === 'vendor' ? loanVendor(r) : null);
/** "Not in the balance total: Chase - Greens Escondido 1,200.00 debit." '' = none. */
export function debitLine(rows) {
  const d = rows.filter((r) => r.debitBalance);
  if (!d.length) return '';
  return `Not in the balance total - ${d.length === 1 ? 'a debit balance' : `${d.length} debit balances`} (the account went the wrong way; open the loan to check): ${d.map((r) => `${r.lender || r.loanNo || 'a loan'}${r.entityName ? ` - ${r.entityName}` : ''} ${formatAmount(r.balance)}`).join(', ')}.`;
}
/** How a row's Interest Paid was read, for its hover (Oct 22: the "Interest
 *  Shared" tag is gone, the hover still says it; a negative figure says why). */
export function interestTitle(r) {
  if (!r.interestAccounts?.length) return 'No interest account - wire one under Edit Loan';
  const how = `GL ${r.interestAccounts.map((a) => `${a.code} ${a.title}`).join(', ')} - ${INTEREST_SOURCE[r.interestSource] || ''}`;
  const shared = r.interestSource === 'shared' ? ` (with ${r.interestSharedWith || 'other'} more loans, by balance - wire the loan's vendor or its own interest account under Edit Loan)` : '';
  const vendor = r.interestSource === 'vendor' && r.vendorId ? ` (${r.vendorName || r.vendorId})` : '';
  const negative = Number(r.interestPaid) < -0.005 ? '. Negative: more was credited to the interest account than debited in the period (a reversal or a reclass to principal) - open the lines to check' : '';
  return `${how}${shared}${vendor}${negative}`;
}
/** Not configured on this environment: the accounting service is not connected (503 from the API). */
export const notAvailable = (e) => e?.status === 503 || /not configured|not available/i.test(e?.message || '');

// The amortization schedule and the stress test open from the loan's sheet
// (LoanSheet.jsx, 11/19/2026), over it.

// The bar's Matures filter (Neil, 12/02/2026): it replaced the "Maturities -
// Next 24 Months" list under the table - the same question, asked of the list.
const shiftMonth = (m, by) => { const i = Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1 + by; return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`; };
export const MATURES = [['any', 'Any Maturity'], ['past', 'Already Matured'], ['6', 'Matures in 6 Months'], ['12', 'Matures in 12 Months'], ['24', 'Matures in 24 Months'], ['none', 'No Maturity Typed']];
/** Does the loan's maturity fall in the Matures pick, counted from `asOf`
 *  (the period's last day)? "In 12 months" = from that day through the end of
 *  the twelfth month after it. */
export function maturesIn(r, matures, asOf) {
  if (!matures || matures === 'any') return true;
  const m = r.maturity ? String(r.maturity).slice(0, 10) : '';
  if (matures === 'none') return !m;
  if (!m || !asOf) return false;
  if (matures === 'past') return m < asOf;
  return m >= asOf && m.slice(0, 7) <= shiftMonth(asOf.slice(0, 7), Number(matures));
}

/** The loans the filters let through, closed ones only when asked for.
 *  `lenders` (12/02/2026): the names picked in the bar's Lender filter, [] = all;
 *  `matures` / `asOf`: the Matures filter. */
export function visibleLoans(loans, { type = 'all', text = '', showClosed = false, status = null, needs = 'any', lenders = [], matures = 'any', asOf = '' } = {}) {
  const q = text.trim().toLowerCase();
  const pick = new Set(lenders);
  const st = status || (showClosed ? 'all' : 'open');
  return loans.filter((r) => statusOk(r, st) && needsOk(r, needs)
    && (type === 'all' || (type === 'internal') === !!r.internal)
    && (!pick.size || pick.has(r.lender || NO_LENDER))
    && maturesIn(r, matures, asOf)
    && (!q || [r.lender, r.loanNo, r.entityName, r.entityCode, r.glAccount, r.vendorName, r.vendorId, r.notes].some((v) => String(v || '').toLowerCase().includes(q))));
}

/** Rate, Maturity or Monthly Payment not typed yet (Neil, 11/12/2026: 14
 *  active loans missing their terms, so the weighted rate, the maturity chart
 *  and the stress test cannot work them out). A closed loan needs none. */
export { missingTerms };

// The loans on screen as a table for linesFile (Excel / CSV / PDF and the
// Email / Save to Files dialog) - the Reports tab's export path.
const EXPORT_COLUMNS = [
  { label: 'Lender', width: 200 }, { label: 'Loan #', width: 90 }, { label: 'GL Code', width: 80 }, { label: 'Entity', width: 200 }, { label: 'Monthly Payment', num: true, width: 110 },
  { label: 'Original Principal', num: true, width: 120 }, { label: 'Balance', num: true, width: 120 }, { label: 'Principal Paid', num: true, width: 110 },
  { label: 'Interest Paid', num: true, width: 110 }, { label: 'Debt Service', num: true, width: 110 }, { label: 'Rate', width: 90 }, { label: 'Maturity', width: 90 },
  { label: 'DSCR', width: 70 }, { label: 'Type', width: 80 }, { label: 'Principal Account', width: 90 }, { label: 'Interest Account', width: 90 },
  { label: 'Loan Type', width: 90 }, { label: 'Vendor', width: 140 }, { label: 'Draws', num: true, width: 100 }, { label: 'Documents Folder', width: 160 }, { label: 'Statements Folder', width: 160 },
];
export function loansTable(rows, { from, to, entityLabel }) {
  const n = (v) => (v == null ? '' : v);
  return {
    title: 'Loans & Financing',
    period: `${formatDate(from)} - ${formatDate(to)}`.replace(/\//g, '-'),
    subtitle: `${entityLabel} · ${formatDate(from)} - ${formatDate(to)} · balances as of ${formatDate(to)}`,
    columns: EXPORT_COLUMNS,
    rows: rows.map((r) => [r.lender, r.loanNo, r.glCode ?? r.glAccount ?? '', r.entityName, n(r.monthlyPayment), n(r.originalPrincipal), r.balance, n(r.principalPaid), n(r.interestPaid), n(r.debtService),
      rateText(r), r.maturity ? formatDate(r.maturity) : '', dscrText(r.dscr), typeText(r), r.glAccount || '', r.interestAccount || '',
      loanTypeLabel(r.loanType), r.vendorId ? `${r.vendorName || r.vendorId} (${r.vendorId})` : '', r.lineOfCredit ? n(r.draws) : '', r.docsPath || '', r.statementsPath || '']),
    totals: ['Total', '', '', '', sumOf(owing(rows), 'monthlyPayment'), sumOf(owing(rows), 'originalPrincipal'), owedTotal(rows), sumOf(owing(rows), 'principalPaid'), sumOf(owing(rows), 'interestPaid'), sumOf(owing(rows), 'debtService'), '', '', '', '', '', '',
      '', '', sumOf(owing(rows).filter((r) => r.lineOfCredit), 'draws'), '', ''],
  };
}

const limitOf = (r) => (r.lineOfCredit && r.creditLimit != null ? Number(r.creditLimit) : null);
const officerText = (r) => [r.loanOfficer?.name, formatPhone(r.loanOfficer?.phone), r.loanOfficer?.email].filter(Boolean).join(', ');
const prepayText = (r) => prepayWords(r.prepayment, iso(new Date()));

// The loans table's columns for the standard table view (10/23 meeting, item
// 01). The figures compare as amounts (the Total line adds up the ones it
// always did), Rate and DSCR as numbers, Maturity as a date. The details the
// export always carried (Charmi, 10/06) are columns too, hidden until shown
// from Columns - and `alwaysExport`: the file carries them shown or not
// (loanExportColumns).
function loanColumns(canEdit) {
  const money = (key, label, field, extra = null) => ({ key, label, type: 'amount', total: true, value: (r) => (r[field] == null ? null : Number(r[field])), text: (r) => (r[field] == null ? '' : formatAmount(r[field])), ...(extra || {}) });
  const n = (v) => (v == null ? '' : v);
  // 12/02/2026 (Neil, plan https://claude.ai/artifact/7CTQ5HBXXc8YfPwGZFenUZ):
  // eight columns by default - Lender (the loan # and GL on its second line),
  // Entity, Balance, Rate, Monthly Payment, Paid in Period (the debt service,
  // principal under it), Maturity, DSCR. The rest are under Columns, and the
  // export carries every one of them shown or not (`alwaysExport`).
  const later = { off: true, alwaysExport: true };
  return [
    { key: 'lender', label: 'Lender', text: (r) => r.lender || '', exportAs: [{ label: 'Lender', width: 200, get: (r) => r.lender }] },
    { key: 'entity', label: 'Entity', text: (r) => r.entityName || '', exportAs: [{ label: 'Entity', width: 200, get: (r) => r.entityName }] },
    money('balance', 'Balance', 'balance'),
    { key: 'rate', label: 'Rate', type: 'number', value: (r) => (r.ratePct == null ? null : Number(r.ratePct)), text: rateText, exportAs: [{ label: 'Rate', width: 90, get: rateText }] },
    // Neil, 12/11/2026: one payment column - Paid in Period, with "expected" under it
    // when the typed Monthly Payment says otherwise. Monthly Payment is under Columns.
    money('monthly', 'Monthly Payment', 'monthlyPayment', later),
    money('ds', 'Paid in Period', 'debtService', { title: 'Debt service: principal plus interest paid in the period' }),
    { key: 'maturity', label: 'Maturity', type: 'date', value: (r) => r.maturity || '', text: (r) => (r.maturity ? formatDate(r.maturity) : ''), exportAs: [{ label: 'Maturity', width: 90, get: (r) => (r.maturity ? formatDate(r.maturity) : '') }] },
    { key: 'dscr', label: 'DSCR', type: 'number', value: (r) => (r.dscr == null ? null : Number(r.dscr)), text: (r) => (r.dscr == null ? '' : dscrText(r.dscr)), exportAs: [{ label: 'DSCR', width: 70, get: (r) => dscrText(r.dscr) }] },
    { key: 'loanNo', label: 'Loan #', ...later, text: (r) => r.loanNo || '', exportAs: [{ label: 'Loan #', width: 90, get: (r) => r.loanNo }] },
    { key: 'glCode', label: 'GL Code', ...later, text: (r) => String(r.glCode ?? r.glAccount ?? ''), exportAs: [{ label: 'GL Code', width: 80, get: (r) => r.glCode ?? r.glAccount ?? '' }] },
    money('original', 'Original Principal', 'originalPrincipal', later),
    money('principal', 'Principal Paid', 'principalPaid', later),
    money('interest', 'Interest Paid', 'interestPaid', later),
    { key: 'type', label: 'Type', ...later, text: typeText, exportAs: [{ label: 'Type', width: 80, get: typeText }] },
    { key: 'egnyte', label: 'Egnyte', off: true, text: (r) => [r.docsPath, r.statementsPath].filter(Boolean).map(folderName).join(' · '), exportAs: [] },
    { key: 'principalAccount', label: 'Principal Account', ...later, text: (r) => r.glAccount || '', exportAs: [{ label: 'Principal Account', width: 90, get: (r) => r.glAccount || '' }] },
    { key: 'interestAccount', label: 'Interest Account', ...later, text: (r) => r.interestAccount || '', exportAs: [{ label: 'Interest Account', width: 90, get: (r) => r.interestAccount || '' }] },
    { key: 'loanType', label: 'Loan Type', ...later, text: (r) => loanTypeLabel(r.loanType), exportAs: [{ label: 'Loan Type', width: 90, get: (r) => loanTypeLabel(r.loanType) }] },
    { key: 'vendor', label: 'Vendor', ...later, text: (r) => (r.vendorId ? `${r.vendorName || r.vendorId} (${r.vendorId})` : ''), exportAs: [{ label: 'Vendor', width: 140, get: (r) => (r.vendorId ? `${r.vendorName || r.vendorId} (${r.vendorId})` : '') }] },
    { key: 'draws', label: 'Draws', ...later, type: 'amount', total: true, value: (r) => (r.lineOfCredit && r.draws != null ? Number(r.draws) : null), text: (r) => (r.lineOfCredit && r.draws != null ? formatAmount(r.draws) : ''),
      exportAs: [{ label: 'Draws', num: true, width: 100, total: true, get: (r) => (r.lineOfCredit ? n(r.draws) : '') }] },
    // 12/28/2026 (Neil): a line's limit, and what paying a loan off early costs, in words.
    { key: 'creditLimit', label: 'Credit Limit', ...later, type: 'amount', total: true, value: limitOf, text: (r) => (limitOf(r) == null ? '' : formatAmount(limitOf(r))),
      exportAs: [{ label: 'Credit Limit', num: true, width: 110, total: true, get: (r) => n(limitOf(r)) }] },
    { key: 'prepayment', label: 'Prepayment Penalty', ...later, text: prepayText, exportAs: [{ label: 'Prepayment Penalty', width: 220, get: prepayText }] },
    { key: 'officer', label: 'Loan Officer', ...later, text: officerText, exportAs: [{ label: 'Loan Officer', width: 220, get: officerText }] },
    { key: 'docs', label: 'Documents Folder', ...later, text: (r) => r.docsPath || '', exportAs: [{ label: 'Documents Folder', width: 160, get: (r) => r.docsPath || '' }] },
    { key: 'statements', label: 'Statements Folder', ...later, text: (r) => r.statementsPath || '', exportAs: [{ label: 'Statements Folder', width: 160, get: (r) => r.statementsPath || '' }] },
    ...(canEdit ? [{ key: 'actions', label: 'Actions', fixed: true, noFilter: true, noSort: true, exportAs: [], text: () => '' }] : []),
  ];
}

// The box under every heading (columnFilters.jsx, chat triage 10/27): "contains"
// for the words, =, >, <, >=, <= and Between for the figures, Rate and DSCR;
// Maturity as it reads (MM/DD/YYYY). The arrow and the row buttons get none.
export const LOAN_FILTERS = loanColumns(true).filter((c) => !c.noFilter).map((c) => ({
  key: c.key, label: c.label, text: c.text,
  ...(c.type === 'amount' || c.type === 'number' ? { num: true, value: c.value } : null),
  ...(c.type === 'date' ? { placeholder: 'MM/DD/YYYY' } : null),
}));
// The filter row's look (the shared row draws plain cells; req-table has no rule for them).
const FILTER_CSS = `
        .acct-loans .acct-filter-row td { padding: 3px 4px 4px; background: var(--bg-card); border-bottom: 1px solid var(--border-color); }
        .acct-loans .acct-filter-row input, .acct-loans .acct-filter-row select { width: 100%; min-width: 0; box-sizing: border-box; height: 24px; padding: 0 6px; border: 1px solid var(--border-color); border-radius: 6px; font: inherit; font-size: 12px; font-weight: 400; background: var(--bg-card); color: var(--text-primary); }
        .acct-loans .acct-filter-row input::placeholder { color: var(--text-muted); opacity: .7; }
        .acct-loans .acct-filter-row input:not(:placeholder-shown) { border-color: var(--wk-brand, #2b45e1); background: var(--wk-brand-tint, #e8ecfd); }
        .acct-loans .acct-op-filter { display: flex; gap: 3px; align-items: center; min-width: 0; }
        .acct-loans .acct-op-filter select { width: 40px; flex: 0 0 40px; padding: 0 2px; }
        .acct-loans .acct-op-filter input { flex: 1 1 auto; min-width: 24px; text-align: right; }`;

/** The export's columns (round 3, Charmi 10/06): the columns shown, in their
 *  order, then each `alwaysExport` detail column that is hidden, in setup
 *  order - so an untouched view exports the 10/06 file. */
export function loanExportColumns(shown, all) {
  const on = new Set(shown.map((c) => c.key));
  return [...shown, ...all.filter((c) => c.alwaysExport && !on.has(c.key))];
}

function SkeletonRows({ rows = 6, cols = 14 }) {
  return Array.from({ length: rows }, (_x, i) => (
    <tr key={`sk${i}`} aria-hidden="true">
      {Array.from({ length: cols }, (_y, j) => (
        <td key={j}><div className="nx-skel" style={{ height: 12, borderRadius: 4, width: j === 0 ? '80%' : '60%', marginLeft: j > 2 ? 'auto' : 0, '--i': i }} /></td>
      ))}
    </tr>
  ));
}

// The last closed month (Charmi, item 46 #4): month-to-date six days in had
// nothing posted, so every loan read "-" and looked broken.
const firstPeriod = () => { const [f, t] = presetRange('last-month').map(iso); return { preset: 'last-month', from: f, to: t }; };
/** Nothing paid on any loan shown in the period (principal and interest). */
export const nothingPosted = (rows) => rows.length > 0 && rows.every((r) => !(Math.abs(Number(r.principalPaid) || 0) > 0.005) && !(Math.abs(Number(r.interestPaid) || 0) > 0.005));

// Rate, Maturity and Monthly Payment are typed by hand (the ledger cannot say
// them - Charmi, 10/14): an editor clicks the figure to change it in place.
// Enter or leaving the field saves, Escape keeps the old value. Maturity is the
// Nexus date box (12/30/2026, Neil): the browser's own one follows the computer's
// region, so an accountant in India saw 30-06-2027 on a date saved as 06/30/2027.
const TERMS = {
  ratePct: { label: 'Rate', start: (l) => (l.ratePct == null ? '' : String(l.ratePct)) },
  maturity: { label: 'Maturity', start: (l) => l.maturity || '' },
  monthlyPayment: { label: 'Monthly Payment', start: (l) => (l.monthlyPayment == null ? '' : formatAmount(l.monthlyPayment)) },
  // 11/21/2026: the loan's own DSCR covenant, on its sheet. Not typed = the default applies.
  covenantMin: { label: 'Covenant Minimum', start: (l) => (l.covenantTyped ? String(l.covenantMin) : '') },
};
/** The PUT body for a typed term, or { error }; null when nothing changed. */
export function termBody(field, text, loan) {
  const t = String(text ?? '').trim();
  if (t === TERMS[field].start(loan)) return null;
  if (field === 'maturity') return { maturity: t };
  if (field === 'ratePct') {
    if (t === '') return { ratePct: null };     // cleared = not set
    const v = Number(t.replace('%', ''));
    return Number.isFinite(v) && v >= 0 ? { ratePct: v } : { error: 'The rate is a number, like 6.25.' };
  }
  if (field === 'covenantMin') {
    if (t === '') return { covenantMin: null };     // cleared = back to the default
    const v = Number(t.replace(/x$/i, ''));
    return Number.isFinite(v) && v > 0 ? { covenantMin: v } : { error: 'The covenant minimum is a number, like 1.25.' };
  }
  if (t === '') return { monthlyPayment: null };
  const v = parseAmountInput(t);
  return v != null && v >= 0 ? { monthlyPayment: v } : { error: 'The monthly payment is an amount, like 5,995.51.' };
}

// Escape in a box changed in place drops what was typed, in the box only. The box
// carries data-nx-esc-layer, so the popup guard leaves the key to it: its question
// took the focus, and the box saved what it held on the way (12/30/2026).
const dropTyped = (e) => { e.stopPropagation(); noteCancel(e.currentTarget.closest('.modal-overlay')); };

/** A date changed in place: typed as MM/DD/YYYY or picked from the calendar. A
 *  picked or typed date saves; leaving it alone, or Escape, closes the box. A
 *  date that cannot be read keeps the box open with its hint - never dropped. */
function DateInPlace({ value, title, disabled, onSave, onCancel }) {
  const wrap = useRef(null);
  const live = useRef({ onCancel, saving: false, dropped: false });
  useEffect(() => { live.current.onCancel = onCancel; });
  const calendarOpen = () => !!document.querySelector('[data-nx-calendar]');
  // After the field's own blur or Enter has handed its date on.
  const leave = (now = false) => setTimeout(() => {
    const el = wrap.current;
    if (!el || live.current.saving || calendarOpen() || el.querySelector('[aria-invalid="true"]')) return;
    if (now || !el.contains(document.activeElement)) live.current.onCancel();
  }, 0);
  useEffect(() => {
    const box = wrap.current?.querySelector('input');
    box?.focus();
    box?.select?.();
    // A press outside once the calendar has gone: nothing holds focus, so no blur comes.
    const onDown = (e) => { if (!wrap.current?.contains(e.target) && !e.target.closest?.('[data-nx-calendar]')) leave(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps -- `leave` reads refs only
  return (
    <span ref={wrap} role="presentation" className="acct-term-date" data-nx-esc-layer="" onClick={(e) => e.stopPropagation()} onBlur={() => leave()}
      onKeyDownCapture={(e) => { if (e.key === 'Escape' && !calendarOpen()) { dropTyped(e); live.current.dropped = true; onCancel(); } }}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter' && e.target.tagName === 'INPUT') leave(true); }}
      style={{ ...control, height: 26, width: 140, display: 'inline-flex', alignItems: 'center', fontVariantNumeric: 'tabular-nums' }}>
      <DateField typeable value={value} title={title} placeholder="MM/DD/YYYY" disabled={disabled} style={{ width: '100%' }}
        onChange={(picked) => { if (live.current.dropped) return; live.current.saving = true; onSave(picked || ''); }} />
    </span>
  );
}

// 11/19/2026 (Charmi: Loans "very hard to work with"; Neil 11/12: 14 loans
// missing their terms): a term not typed yet reads "Add" for an editor, so
// the empty ones are found and filled where they are; a save says so.
function TermCell({ loan, field, canEdit, onSaved, onError, onDone = null, addLabel = 'Add', children }) {
  const [text, setText] = useState(null);   // null = not editing
  const [busy, setBusy] = useState(false);
  const dropped = useRef(false);            // Escape: the browser blurs a box as it goes, and a blur saves
  if (!canEdit) return children;
  const term = TERMS[field];
  const name = loan.lender || loan.loanNo;
  const stop = (e) => e.stopPropagation();
  const save = (value = text) => {
    if (busy || value == null || dropped.current) return;
    const body = termBody(field, value, loan);
    if (!body) { setText(null); return; }
    if (body.error) { onError(body.error); setText(null); return; }
    setBusy(true);
    api.updateLoan(loan.id, '', body)
      .then(() => { setText(null); onDone?.(`Saved the ${term.label.toLowerCase()} of ${name}${/\.$/.test(name || '') ? '' : '.'}`); onSaved(); })
      .catch((e) => { onError(e?.message || `Could not save the ${term.label.toLowerCase()}.`); setText(null); })
      .finally(() => setBusy(false));
  };
  if (text != null && field === 'maturity') return <DateInPlace value={text} title={`${term.label} of ${name}`} disabled={busy} onSave={(v) => { setText(v); save(v); }} onCancel={() => setText(null)} />;
  if (text != null) {
    const figure = field !== 'monthlyPayment';
    return (
      <input autoFocus data-nx-esc-layer="" type={figure ? 'number' : 'text'} value={text} disabled={busy} aria-label={`${term.label} of ${name}`} onClick={stop}
        step={field === 'ratePct' ? '0.001' : field === 'covenantMin' ? '0.01' : undefined} min={figure ? '0' : undefined}
        onChange={(e) => setText(e.target.value)} onBlur={() => save()}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') { dropTyped(e); dropped.current = true; setText(null); } }}
        style={{ ...control, height: 26, width: 104, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }} />
    );
  }
  const empty = field === 'maturity' ? !loan.maturity : field === 'covenantMin' ? !loan.covenantTyped : loan[field] == null;
  return (
    <button type="button" className={`acct-term${empty ? ' acct-term-add' : ''}`} aria-label={`Change ${term.label} of ${name}`} title={`${term.label} is typed, not read from Intacct - click to ${empty ? 'add it' : 'change'}`}
      onClick={(e) => { stop(e); dropped.current = false; setText(term.start(loan)); }}>{empty ? addLabel : children}</button>
  );
}

// A filter on the bar as a plain select that names its pick; blue while it is not the default.
function FilterSelect({ label, value, onChange, options, title = undefined, plain = null }) {
  const at = options.find(([k]) => k === value)?.[1] || '';
  const off = value === (plain ?? options[0][0]);
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} title={title}
      style={{ ...control, ...fitSelect(at, { base: widest(options.map(([, l]) => l)), max: 176 }), color: off ? 'var(--text-primary)' : 'var(--wk-brand-ink, #2b45e1)' }}>
      {options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </select>
  );
}

// 12/02/2026 (Neil): a row's actions under one "..." - Edit Loan, the
// amortization schedule, the stress test, and Remove (still a hold to
// confirm, right in the menu - Neil 10/30/2026).
const MENU_ITEM = { display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 10px', border: 'none', background: 'none', font: 'inherit', fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer', borderRadius: 6, textAlign: 'left' };
function RowMenu({ loan, onEdit, onPlan, onRemove }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const name = loan.lender || loan.loanNo;
  const pick = (fn) => (e) => { e.stopPropagation(); setOpen(false); fn(); };
  return (
    <>
      <button ref={btn} type="button" className="icon-btn" aria-haspopup="menu" aria-expanded={open} aria-label={`Actions for ${name}`} title="Edit Loan, Amortization, Stress Test, Remove"
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} style={{ padding: 4, color: 'var(--text-muted)', background: 'none', border: 'none', cursor: 'pointer', display: 'inline-flex' }}>
        <MoreHorizontal size={16} />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} align="end" aria-label={`Actions for ${name}`}
        style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,.12))', padding: 4, minWidth: 200 }}>
        <div role="none" onClick={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" className="acct-loan-menu-item" style={MENU_ITEM} onClick={pick(onEdit)}><Pencil size={14} /> Edit Loan</button>
          <button type="button" role="menuitem" className="acct-loan-menu-item" style={MENU_ITEM} onClick={pick(() => onPlan('amortization'))}><Calculator size={14} /> Amortization Schedule</button>
          <button type="button" role="menuitem" className="acct-loan-menu-item" style={MENU_ITEM} onClick={pick(() => onPlan('stress'))}><Gauge size={14} /> Stress Test</button>
          <div role="separator" style={{ borderTop: '1px solid var(--border-color)', margin: '4px 0' }} />
          <div style={{ padding: '4px 6px' }}>
            <HoldButton size="sm" label="Remove" doneLabel="Removed" holdMs={HOLD_RECORD_MS} ariaLabel={`Remove ${name}`} fallbackMessage={`Remove ${name}?`} onConfirm={() => { onRemove(loan); setOpen(false); }} />
          </div>
        </div>
      </AnchoredMenu>
    </>
  );
}

export default function LoansTab({ canEdit = false }) {
  const [prefs, setPrefs] = useAccountingPrefs();
  // Status (12/02/2026) replaced Customize > Show Closed Loans; a person who
  // had it on starts on Open and Closed.
  const status = STATUSES.some(([k]) => k === prefs.loansStatus) ? prefs.loansStatus : prefs.loansShowClosed ? 'all' : 'open';
  const setStatus = (v) => setPrefs({ loansStatus: v });
  const showClosed = status !== 'open';
  const groupBy = GROUPS.some(([k]) => k === prefs.loansGroupBy) ? prefs.loansGroupBy : 'none';
  const setGroupBy = (v) => setPrefs({ loansGroupBy: v });
  const custom = useCustomizePrefs(['density', 'pageSize', 'historicalEntities']);
  const showHistorical = custom.showHistorical;
  const py = DENSITIES.find((d) => d.key === custom.density)?.py || '5px';
  // A column nobody has sized: figures keep their minimum width and never
  // wrap; lender and entity names wrap inside their band (Oct 14). The width
  // set by hand is the standard view's (item 01; the old 'loans' widths are
  // its defaults).
  const mw = (k) => tv?.manualWidth(k);
  const colStyle = (k, isNum, extra = null) => {
    if (mw(k)) return isNum ? { ...num, ...(extra || {}) } : extra;
    if (NAME_BAND[k]) return { minWidth: NAME_BAND[k][0], maxWidth: NAME_BAND[k][1], ...(extra || {}) };
    return { ...(isNum ? num : { whiteSpace: 'nowrap' }), ...(MIN_WIDTH[k] ? { minWidth: MIN_WIDTH[k] } : {}), ...(extra || {}) };
  };
  const cell = (k, isNum, extra = null) => cellStyle(mw(k), colStyle(k, isNum, extra));
  const [period, setPeriod] = useState(firstPeriod);
  const [picked, setPicked] = useState([]);
  const [type, setType] = useState('all');
  const [lenders, setLenders] = useState([]);   // the Lender filter (12/02/2026)
  const [matures, setMatures] = useState('any'); // the Matures filter (12/02/2026)
  const [text, setText] = useState('');
  const [entities, setEntities] = useState([]);
  const [limited, setLimited] = useState(false);
  // The answer is kept with the key of the read it belongs to: a new read
  // (another period, other entities, after a save) shows as loading over
  // the last answer, without resetting state inside the effect.
  const [reloads, setReloads] = useState(0);
  const [res, setRes] = useState({ key: null, data: null, error: null });
  const [dialog, setDialog] = useState(null);   // 'ledger' | 'manual' | { edit: loan }
  const [openId, setOpenId] = useState(null);     // the loan open in its sheet (11/19/2026)
  const [needs, setNeeds] = useState('any');           // the Needs filter (12/02/2026; was the Missing Terms button)
  const [showBoxes, setShowBoxes] = useState(false);   // the boxes under the headings, shown when asked for (12/02/2026)
  const [folded, setFolded] = useState(() => new Set());   // Group By: the groups folded shut
  // Terms typed on a property in Asset Management, for the loans that lack them (11/19/2026).
  const [suggested, setSuggested] = useState({ key: null, list: [] });
  const [offersOpen, setOffersOpen] = useState(false);
  const [filling, setFilling] = useState(false);
  const [entry, setEntry] = useState(null);
  const [lines, setLines] = useState(null);           // { title, caption, queries } - several accounts behind one figure
  const [sending, setSending] = useState(null);
  const [sent, setSent] = useState(null);
  const [busy, setBusy] = useState('');
  const [view, setView] = useState('loans');      // 'loans' | 'stress' (Oct 7: the stress test is its own tab)

  // A success notice goes by itself; an error stays until dismissed.
  useEffect(() => {
    if (!sent || sent.bad || sent.url) return undefined;
    const t = setTimeout(() => setSent(null), 6000);
    return () => clearTimeout(t);
  }, [sent]);

  useEffect(() => {
    api.getAccountingLocations?.().then((d) => { setEntities(d?.entities || []); setLimited(!!d?.limited); }).catch(() => setEntities([]));
  }, []);

  // 10/23 meeting, item 13: Sync reads the loans again (ts.tick), nothing else;
  // an open loan row, its schedule or a dialog stays open.
  const ts = useTableSync();
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);   // item 05: the loans scroll inside their own box
  const key = JSON.stringify([period.from, period.to, picked, reloads, ts.tick]);
  // The accounting audit, 12/22/2026 (item 8): the first open waited about 40
  // seconds on the ledger. The last answer for the same start and entities is
  // kept on this device for this person (the offline store: cleared on sign
  // out and Act As) and shown at once, said in a quiet line, while the fresh
  // one is read - the fresh answer always replaces it, so a loan added
  // anywhere still shows (Oct 6).
  const keptName = `accounting:loans-review:${period.from}|${[...picked].sort().join(',')}`;
  useEffect(() => {
    let alive = true;
    if (!res.data) {
      getCached(keptName).then((hit) => {
        if (alive && hit?.data) setRes((cur) => (cur.data ? cur : { key: 'kept', data: hit.data, error: null, keptAt: hit.savedAt }));
      });
    }
    const read = api.getLoansReviewSlow || api.getLoansReview;
    ts.read(() => read({ from: period.from, to: period.to, entities: picked }))
      .then((d) => { if (alive) { setRes({ key, data: d, error: null }); putCached(keptName, d); } })
      .catch((e) => { if (alive) setRes({ key, data: null, error: e }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const load = () => setReloads((n) => n + 1);
  // An offer is a convenience: a read that fails (or a person with no Asset
  // Management access) simply offers nothing, and never gets in the way.
  const offerKey = `${period.to}|${reloads}|${ts.tick}`;
  useEffect(() => {
    if (!canEdit || !api.getLoanTermSuggestions) return undefined;
    let alive = true;
    api.getLoanTermSuggestions(String(period.to || '').slice(0, 7))
      .then((d) => { if (alive) setSuggested({ key: offerKey, list: d?.suggestions || [] }); })
      .catch(() => { if (alive) setSuggested({ key: offerKey, list: [] }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offerKey, canEdit]);
  const loading = res.key !== key;
  const error = loading ? null : res.error;      // Error | null
  const review = res.data;

  const rates = useMarketRates();
  const all = useMemo(() => (review?.loans || []).map((r) => (underIndex(r, rates) ? { ...r, underIndex: true } : r)), [review, rates]);
  const asOf = review?.to || period.to;
  const filtered = useMemo(() => visibleLoans(all, { type, text, status, needs, lenders, matures, asOf }), [all, type, text, status, needs, lenders, matures, asOf]);
  // Neil, 12/11/2026: Entities, Lenders and Internal or External are on the bar;
  // Needs, Matures and Status are picked from the summary sentence, named after
  // it ("Showing Below Covenant") with Show All.
  const barFiltersOn = picked.length > 0 || lenders.length > 0 || type !== 'all';
  const clearBarFilters = () => { setPicked([]); setLenders([]); setType('all'); };
  const showing = [
    needs !== 'any' && NEEDS.find((n) => n.key === needs)?.label,
    matures !== 'any' && MATURES.find(([k]) => k === matures)?.[1],
    status !== 'open' && STATUSES.find(([k]) => k === status)?.[1],
  ].filter(Boolean);
  const clearSentencePicks = () => { setNeeds('any'); setMatures('any'); setStatus('open'); };
  const pickPart = (pick) => {
    if (pick.needs) setNeeds(pick.needs);
    if (pick.matures) setMatures(pick.matures);
    if (pick.status) setStatus(pick.status);
    if (pick.offers) setOffersOpen(true);
  };
  // The lenders the Lender filter offers: those of the loans read (closed ones only while shown).
  const lenderNames = useMemo(() => [...new Set(all.filter((r) => showClosed || !r.closed).map((r) => r.lender || NO_LENDER))], [all, showClosed]);
  const offers = useMemo(() => (canEdit ? offersFor(suggested.list, all) : []), [canEdit, suggested, all]);
  // Each offer through the ordinary loan save, one after another; what did not save is said.
  const fillOffers = async (chosen) => {
    if (filling || !chosen.length) return;
    setFilling(true);
    let ok = 0;
    const failed = [];
    for (const o of chosen) {
      try { await api.updateLoan(o.loanId, '', offerBody(o)); ok += 1; } catch (e) { failed.push(`${o.loan.lender || o.loan.loanNo || 'a loan'}${e?.message ? ` (${e.message})` : ''}`); }
    }
    setFilling(false);
    setOffersOpen(false);
    setSent(failed.length
      ? { text: `${ok ? `Filled the terms of ${ok} ${ok === 1 ? 'loan' : 'loans'}. ` : ''}Could not fill ${failed.join(', ')}.`, bad: true }
      : { text: `Filled the terms of ${ok} ${ok === 1 ? 'loan' : 'loans'} from Asset Management.` });
    load();
  };
  // 10/23 meeting, item 01: the standard view over what the type, the filter
  // box and Show Closed leave; the totals, By Lender / By Entity, the
  // maturities and the export follow it.
  const columns = useMemo(() => loanColumns(canEdit), [canEdit]);
  // The boxes under the headings narrow what the type, the filter box and
  // Show Closed leave; the view, the totals and the export follow them.
  const boxes = useColumnFilters(filtered, LOAN_FILTERS);
  const tv = useTableView('loans', columns, boxes.rows);
  const rows = tv.rows;
  const closedCount = all.filter((r) => r.closed).length;
  const hiddenClosed = showClosed ? 0 : closedCount;
  const unavailable = error && notAvailable(error);
  const to = review?.to || period.to;
  const from = review?.from || period.from;
  const entityLabel = (!picked.length ? (limited ? 'All My Entities' : 'All Entities')
    : picked.length === 1 ? `${entities.find((o) => o.code === picked[0])?.name || 'Unnamed'} (${picked[0]})` : `${picked.length} entities`)
    + (!lenders.length ? '' : lenders.length === 1 ? ` · ${lenders[0]}` : ` · ${lenders.length} lenders`)
    + (matures === 'any' ? '' : ` · ${MATURES.find(([k]) => k === matures)?.[1] || ''}`);
  // Rows per Page (Customize): the page shown; totals and exports keep every row.
  const paged = usePaged(rows, custom.pageSize, [period.from, period.to, picked, lenders, matures, type, text, status, needs, tv.state, JSON.stringify(boxes.typed)]);
  // A figure read from a ledger account opens its lines in Reports (item 33),
  // the way the dashboard's Close tab does.
  // `party`: a loan wired to its lender's vendor (Oct 22) reads Principal and
  // Interest Paid from that vendor's lines only, so its drill opens those
  // lines only (12/02/2026 review: it opened every vendor's). The balance is
  // the whole account's and drills without one.
  const drill = (e, account, accountName, entity, range, party = null) => {
    e.stopPropagation();
    requestReportDrill({ account, accountName, from: range ? from : '', to, entity: entity || '', ...(party ? { party } : null) });
  };
  // A figure read from several accounts opens their lines together in the side panel.
  const drillMany = (e, title, caption, accounts, range) => {
    e?.stopPropagation?.();
    setLines({ title, caption, queries: accounts.map((a) => ({ account: a.account, location: a.location, from: range ? from : undefined, to, ...(a.party ? { party_kind: a.party.kind, party: a.party.code } : null) })) });
  };
  const interestOf = (r) => { const p = interestVendor(r); return (r.interestAccounts || []).map((a) => ({ account: a.code, location: r.entityCode, ...(p ? { party: p } : null) })); };
  // 12/10/2026 (Neil: "drill down everything"): a total or a lender / entity
  // subtotal opens the lines of every loan in it that is read from the ledger -
  // each account once - and says how many are kept by hand instead.
  const accountsOf = (r, key) => {
    if (r.wiring !== 'ok' || !r.glAccount) return [];
    const principal = { account: r.glAccount, location: r.entityCode, party: key === 'balance' ? null : loanVendor(r) };
    if (key === 'balance') return r.debitBalance ? [] : [principal];
    if (key === 'interest') return interestOf(r);
    if (key === 'ds') return [principal, ...interestOf(r)];
    return [principal];   // principal paid, draws
  };
  const LABEL = { balance: 'Balance', principal: 'Principal Paid', interest: 'Interest Paid', ds: 'Debt Service', draws: 'Draws' };
  const drillTotal = (e, name, list, key) => {
    const seen = new Set();
    const accounts = list.flatMap((r) => accountsOf(r, key)).filter((a) => {
      const k = `${a.account}|${a.location}|${a.party ? `${a.party.kind}:${a.party.code}` : ''}`;
      if (seen.has(k)) return false; seen.add(k); return true;
    });
    const fromLedger = list.filter((r) => accountsOf(r, key).length).length;
    const byHand = list.length - fromLedger;
    const range = key !== 'balance';
    drillMany(e, `${name} - ${LABEL[key]}`,
      `${fromLedger} ${fromLedger === 1 ? 'loan' : 'loans'} read from the ledger${byHand ? `; ${byHand} kept by hand or not wired, not in these lines` : ''} · ${range ? `${formatDate(from)} - ${formatDate(to)}` : `balance through ${formatDate(to)}`}`,
      accounts, range);
  };
  const totalCell = (name, list, key, value, zero = 'dash') => (list.some((r) => accountsOf(r, key).length) && Math.abs(Number(value) || 0) > 0.005
    ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind ${name} ${LABEL[key].toLowerCase()}`} onClick={(e) => drillTotal(e, name, list, key)}><Amount value={value} zero={zero} /></button>
    : <Amount value={value} zero={zero} />);
  // Audit 11/19/2026: the loan's posted figures, drawn ONE way for the table
  // and the loan sheet, so a figure in the sheet opens its ledger lines too
  // (CLAUDE.md: every posted amount drills to its lines).
  const figureOf = (r, key) => {
    switch (key) {
      case 'original': return (<>
                        {r.originalPrincipal == null ? dash : r.originalPrincipalEdited || r.wiring !== 'ok' || !r.glAccount
                          ? <><Amount value={r.originalPrincipal} />{r.originalPrincipalEdited && <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 4 }}>edited</span>}</>
                          : <button type="button" className="acct-drill" aria-label={`Ledger lines behind the original principal of ${r.lender || r.loanNo}`}
                            onClick={(e) => { e.stopPropagation(); requestReportDrill({ account: r.glAccount, accountName: r.glTitle || r.lender, from: r.originalPrincipalDate || '', to: r.originalPrincipalDate || to, entity: r.entityCode || '' }); }}><Amount value={r.originalPrincipal} /></button>}
      </>);
      case 'balance': return (<>
                        {r.debitBalance && <span style={{ marginRight: 6, fontSize: 11, fontWeight: 700, color: 'var(--warn-fg)' }}><WarnMark size={11} />Check Sign</span>}
                        {r.wiring === 'missing' || r.wiring === 'unread' ? dash : r.wiring === 'ok' && r.glAccount
                          ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind the balance of ${r.lender || r.loanNo}`} onClick={(e) => drill(e, r.glAccount, r.glTitle || r.lender, r.entityCode, false)}><Amount value={r.balance} /></button>
                          : <Amount value={r.balance} />}
      </>);
      case 'principal': return (<>
                        {r.principalPaid == null ? dash : r.wiring === 'ok' && r.glAccount && Math.abs(Number(r.principalPaid) || 0) > 0.005
                          ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind the principal paid on ${r.lender || r.loanNo}`} onClick={(e) => drill(e, r.glAccount, r.glTitle || r.lender, r.entityCode, true, loanVendor(r))}><Amount value={r.principalPaid} zero="dash" /></button>
                          : <Amount value={r.principalPaid} zero="dash" />}
      </>);
      case 'interest': return (<>
                        {r.interestPaid == null ? dash : r.interestAccounts?.length && Math.abs(Number(r.interestPaid) || 0) > 0.005
                          ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind the interest paid on ${r.lender || r.loanNo}`}
                            onClick={(e) => (r.interestAccounts.length === 1 ? drill(e, r.interestAccounts[0].code, r.interestAccounts[0].title, r.entityCode, true, interestVendor(r))
                              : drillMany(e, `${r.lender || r.loanNo} - Interest Paid`, `GL ${r.interestAccounts.map((a) => a.code).join(', ')}, ${formatDate(from)} - ${formatDate(to)}`, interestOf(r), true))}><Amount value={r.interestPaid} zero="dash" /></button>
                          : <Amount value={r.interestPaid} zero="dash" />}
      </>);
      case 'ds': return (<>
                        {r.wiring === 'ok' && r.glAccount && Math.abs(Number(r.debtService) || 0) > 0.005
                          ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind the debt service of ${r.lender || r.loanNo}`}
                            onClick={(e) => drillMany(e, `${r.lender || r.loanNo} - Debt Service`, `Principal (debits to GL ${r.glAccount}) and interest${r.interestAccounts?.length ? ` (GL ${r.interestAccounts.map((a) => a.code).join(', ')})` : ''}, ${formatDate(from)} - ${formatDate(to)}`, [{ account: r.glAccount, location: r.entityCode, party: loanVendor(r) }, ...interestOf(r)], true)}><Amount value={r.debtService} zero="dash" /></button>
                          : <Amount value={r.debtService} zero="dash" />}
      </>);
      default: return null;
    }
  };
  const openLoan = all.find((r) => r.id === openId) || null;
  const onPeriod = (p) => {
    if (p.preset && p.preset !== 'custom') { const [f, t] = presetRange(p.preset).map(iso); setPeriod({ preset: p.preset, from: f, to: t }); return; }
    setPeriod((cur) => ({ ...cur, ...p }));
  };

  const openLoans = useMemo(() => all.filter((r) => !r.closed), [all]);
  const removeLoan = (loan) => api.deleteLoan(loan.id)
    .then((d) => {
      setSent({ text: `Removed ${loan.lender || loan.loanNo}${loan.entityName ? ` (${loan.entityName})` : ''}.${d?.dismissed ? ' + New > From the Ledger will not offer it again unless Show Removed is on.' : ''}` });
      load();
    })
    .catch((e) => setSent({ text: e?.message || 'Could not remove the loan.', bad: true }));
  // What the view leaves - its rows, order and columns - plus the 10/06 details, shown or not.
  const table = () => {
    const base = loansTable([], { from, to, entityLabel });
    const out = viewTable(rows, loanExportColumns(tv.columns, tv.allColumns), { title: base.title, period: base.period, subtitle: base.subtitle });
    // The Balance total is what is owed: debit balances stay out of it (12/02/2026), as on screen.
    const at = out.columns.findIndex((c) => c.label === 'Balance');
    if (out.totals && at >= 0) out.totals[at] = owedTotal(rows);
    // Loans given out are listed, never in a total of what is owed and paid (as on screen).
    if (out.totals && owing(rows).length < rows.length) {
      const owe = viewTable(owing(rows), loanExportColumns(tv.columns, tv.allColumns), {}).totals || [];
      out.totals = out.totals.map((v, i) => (i !== at && typeof v === 'number' ? owe[i] ?? v : v));
    }
    return out;
  };
  const exportAs = async (format) => {
    if (busy) return;
    setBusy(format);
    try {
      const file = await linesFile(table(), format);
      downloadBlob(file.name, file);
    } catch (e) {
      setSent({ text: e?.message || 'Could not export the loans.', bad: true });
    } finally {
      setBusy('');
    }
  };

  const cols = tv.columns.length;
  // Group By (12/02/2026): every row shows, in its group - no pages; a group folds.
  const groups = groupLoans(rows, groupBy);
  const term = { canEdit, onSaved: load, onError: (t) => setSent({ text: t, bad: true }), onDone: (t) => setSent({ text: t }) };
  // Neil, 12/11/2026: the second line under Paid in Period says the most useful
  // thing it can - what the typed Monthly Payment says was due, when that is not
  // what was paid (short in the warning color); else Add Monthly Payment for an
  // editor when none is typed; else the principal part of what was paid.
  const months = periodMonths(from, to);
  const paidSub = (r) => {
    const due = expectedPaid(r, months);
    if (due != null) {
      const short = Number(r.debtService) < due;
      const words = <Amount value={due} />;
      return (
        <span className={`loan-sub${short ? ' soon' : ''}`} title={`Monthly Payment ${formatAmount(r.monthlyPayment)}${months > 1 ? ` x ${months} months` : ''}`}>
          expected {months === 1 ? <TermCell loan={r} field="monthlyPayment" {...term}>{words}</TermCell> : words}
        </span>
      );
    }
    if (canEdit && r.monthlyPayment == null && !r.closed && !r.lineOfCredit) {   // a line of credit has no set payment
      return <span className="loan-sub"><TermCell loan={r} field="monthlyPayment" addLabel="Add Monthly Payment" {...term} /></span>;
    }
    return Math.abs(Number(r.principalPaid) || 0) > 0.005 ? <span className="loan-sub">{figureOf(r, 'principal')} principal</span> : null;
  };
  const stop = (e) => e.stopPropagation();
  // One loan's row (12/02/2026): the loan # and GL and the flags under the lender, the rate type under the
  // rate, the principal under Paid in Period, "in 7 months" under Maturity, "Below 1.25x" under DSCR.
  const loanRow = (r) => {
    const when = r.maturity && !r.closed ? maturityWords(r.maturity, asOf) : null;
    const meta = [r.loanNo && `#${r.loanNo}`, r.glAccount && `GL ${r.glAccount}`, r.kind === 'given' ? KIND.given : r.internal && 'Internal'].filter(Boolean).join(' · ');
    return (
      <tbody key={r.id} className="loan">
        <tr className={`loan-row${r.closed ? ' closed' : ''}`} onClick={() => setOpenId(r.id)} style={loading ? { opacity: 0.6 } : undefined}>
          {viewCells(tv, {
          lender: <td className={mw('lender') ? undefined : 'loan-name'} style={cell('lender', false)} title={mw('lender') ? r.lender : undefined}>
            <button type="button" className="loan-open" aria-haspopup="dialog" aria-label={`Open ${r.lender || r.loanNo}`} onClick={(e) => { stop(e); setOpenId(r.id); }}>{r.lender || '(no lender)'}</button>
            {/* The loan # and GL, then the flags (Line of Credit, Manual, Check Wiring, Not Read,
                Link Interest Account, Closed) as plain words on the quiet line under the name. */}
            <span className="loan-sub" style={{ whiteSpace: 'normal', display: 'flex', flexWrap: 'wrap', gap: '0 6px' }}>
              {meta && <span title={r.glTitle || undefined}>{meta}</span>}
              <Flags loan={r} style={{ display: 'inline-flex' }} />
            </span>
          </td>,
          loanNo: <td style={cell('loanNo', false)} title={r.loanNo ? undefined : 'No loan number yet - type it under Edit Loan'}>{r.loanNo || dash}</td>,
          glCode: <td style={cell('glCode', false)} title={r.glTitle || undefined}>{r.glCode || r.glAccount || dash}</td>,
          entity: <td className={mw('entity') ? undefined : 'loan-name'} style={cell('entity', false)} title={mw('entity') ? r.entityName : undefined}>{r.entityName}</td>,
          monthly: <td style={cell('monthly', true)}><TermCell loan={r} field="monthlyPayment" {...term}>{r.monthlyPayment == null ? dash : <Amount value={r.monthlyPayment} />}</TermCell></td>,
          original: <td style={cell('original', true)} title={r.originalPrincipalEdited ? `Typed over the ledger${r.originalPrincipalLedger != null ? `'s ${formatAmount(r.originalPrincipalLedger)}` : ''}` : r.originalPrincipalDate ? `The first credit on the account, ${formatDate(r.originalPrincipalDate)}` : undefined}>
            {figureOf(r, 'original')}
          </td>,
          balance: <td style={cell('balance', true)} title={r.debitBalance ? DEBIT_NOTE : r.wiring === 'ok' ? `GL ${r.glAccount} as of ${formatDate(to)} - click for the ledger lines` : undefined}>
            {figureOf(r, 'balance')}
          </td>,
          principal: <td style={cell('principal', true)} title={r.wiring === 'ok' ? `Debits to GL ${r.glAccount} in the period${r.lineOfCredit && r.draws ? `; draws (credits) ${formatAmount(r.draws)}` : ''}` : undefined}>
            {figureOf(r, 'principal')}
          </td>,
          interest: <td style={cell('interest', true)} title={interestTitle(r)}>
            {figureOf(r, 'interest')}
          </td>,
          ds: <td style={cell('ds', true)} title={r.wiring === 'ok' ? 'Principal paid plus interest paid - click for the lines of both accounts' : undefined}>
            {figureOf(r, 'ds')}
            {paidSub(r)}
          </td>,
          rate: <td style={cell('rate', true)}>
            <TermCell loan={r} field="ratePct" {...term}>{r.ratePct == null ? dash : `${Number(r.ratePct).toFixed(2)}%`}</TermCell>
            {r.ratePct != null && r.rateType && <span className="loan-sub">{r.rateType === 'variable' ? 'variable' : 'fixed'}</span>}
          </td>,
          maturity: <td style={cell('maturity', false)}>
            <TermCell loan={r} field="maturity" {...term}>{r.maturity ? formatDate(r.maturity) : dash}</TermCell>
            {when && <span className={`loan-sub ${when.tone}`}>{when.text}</span>}
          </td>,
          dscr: <td style={cell('dscr', true)}>
            {r.dscr == null ? <span title={r.wiring === 'unread' ? 'The ledger was not read this time' : 'Nothing was serviced in the trailing twelve months'} style={{ color: 'var(--text-muted)' }}>-</span>
              : <span title={`NOI ${formatAmount(r.noiT12)} over the entity's debt service ${formatAmount(r.entityDebtServiceT12)} (trailing 12); minimum ${r.covenantMin.toFixed(2)}x${r.covenantTyped ? '' : ' (default)'}`}
                style={{ color: r.belowCovenant ? 'var(--bad-fg, #dc2626)' : undefined, fontWeight: r.belowCovenant ? 600 : undefined }}>{dscrText(r.dscr)}</span>}
            {r.dscr != null && r.belowCovenant && <span className="loan-sub bad">{`Below ${Number(r.covenantMin).toFixed(2)}x${r.covenantTyped === false ? ' (default)' : ''}`}</span>}
          </td>,
          type: <td style={cell('type', false, { color: r.internal ? 'var(--text-secondary)' : undefined })} title={r.kind === 'intercompany' ? 'Owed to another entity' : r.kind === 'given' ? 'Owed to this entity - not in the total owed' : KIND[r.kind] || undefined}>{typeText(r)}</td>,
          egnyte: <td onClick={stop} style={cell('egnyte', false)}>
            {r.docsUrl ? <a href={r.docsUrl} target="_blank" rel="noreferrer" aria-label={`Loan documents of ${r.lender}`} title={`Documents: ${folderName(r.docsPath) || 'Egnyte'}`} style={{ marginRight: 8, color: 'var(--wk-brand-ink, #2b45e1)' }}><FolderOpen size={14} /></a> : null}
            {r.statementsUrl ? <a href={r.statementsUrl} target="_blank" rel="noreferrer" aria-label={`Loan statements of ${r.lender}`} title={`Statements: ${folderName(r.statementsPath) || 'Egnyte'}`} style={{ color: 'var(--wk-brand-ink, #2b45e1)' }}><FileText size={14} /></a> : null}
            {!r.docsUrl && !r.statementsUrl && dash}
          </td>,
          principalAccount: <td style={cell('principalAccount', false)}>{r.glAccount || dash}</td>,
          interestAccount: <td style={cell('interestAccount', false)}>{r.interestAccount || dash}</td>,
          loanType: <td style={cell('loanType', false)}>{loanTypeLabel(r.loanType) || dash}</td>,
          vendor: <td style={cell('vendor', false)}>{r.vendorId ? `${r.vendorName || r.vendorId} (${r.vendorId})` : dash}</td>,
          draws: <td style={cell('draws', true)}>{r.lineOfCredit && r.draws != null ? totalCell(r.lender || r.loanNo, [r], 'draws', r.draws) : dash}</td>,
          creditLimit: <td style={cell('creditLimit', true)}>{limitOf(r) == null ? dash : <Amount value={limitOf(r)} />}</td>,
          prepayment: <td style={cell('prepayment', false)}>{prepayText(r) || dash}</td>,
          officer: <td style={cell('officer', false)}>{officerText(r) || dash}</td>,
          docs: <td style={cell('docs', false)}>{r.docsPath || dash}</td>,
          statements: <td style={cell('statements', false)}>{r.statementsPath || dash}</td>,
          actions: <td onClick={stop} style={{ whiteSpace: 'nowrap' }}><RowMenu loan={r} onEdit={() => setDialog({ edit: r })} onPlan={(kind) => setDialog({ plan: kind, loan: r })} onRemove={removeLoan} /></td>,
          })}
        </tr>
      </tbody>
    );
  };
  const owed = owing(rows);   // the total row is what is owed and paid: a loan given out is listed, never added
  const totals = { monthly: sumOf(owed, 'monthlyPayment'), original: sumOf(owed, 'originalPrincipal'), balance: owedTotal(rows), principal: sumOf(owed, 'principalPaid'), interest: sumOf(owed, 'interestPaid'), ds: sumOf(owed, 'debtService') };

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <style>{`
        .acct-loans tbody.loan:nth-of-type(even) > tr.loan-row > td { background: var(--acct-band); }
        .acct-loans tbody.loan > tr.loan-row:hover > td { background: var(--wk-brand-tint, #e8ecfd); }
        .acct-loans tbody.loan > tr.loan-row { cursor: pointer; }
        .acct-loans tbody.loan > tr.loan-row.closed > td { color: var(--text-muted); }
        .acct-loans tbody.loan > tr.loan-row > td { padding-top: var(--loan-py, 5px); padding-bottom: var(--loan-py, 5px); vertical-align: top; line-height: 1.35; }
        .acct-loans thead th { text-transform: none; letter-spacing: normal; font-size: 12px; font-weight: 600; color: var(--text-secondary); }
        .acct-loans .loan-sub { display: block; margin-top: 2px; font-size: 12px; font-weight: 400; color: var(--text-muted); white-space: nowrap; }
        .acct-loans .loan-sub .acct-drill { font-size: 12px; color: var(--text-muted); }
        .acct-loans .loan-sub.soon { color: var(--warn-fg); }
        .acct-loans .loan-sub.past, .acct-loans .loan-sub.bad { color: var(--bad-fg, #dc2626); }
        .acct-loans .loan-open { border: none; background: none; padding: 0; margin: 0; font: inherit; font-weight: 600; color: inherit; cursor: pointer; text-align: left; }
        .acct-loans .loan-open:hover, .acct-loans .loan-open:focus-visible { color: var(--wk-brand-ink, #2b45e1); }
        .acct-loans tbody.loan-group > tr > td { padding-top: 10px; padding-bottom: 6px; font-weight: 700; border-bottom: 1px solid var(--border-color); background: var(--bg-card); }
        .acct-loans .loan-group-toggle { border: none; background: none; padding: 0; font: inherit; font-weight: 700; color: inherit; cursor: pointer; display: inline-flex; align-items: flex-start; gap: 6px; text-align: left; }
        .acct-loans .loan-group-toggle svg { flex-shrink: 0; margin-top: 2px; }
        .acct-loans .acct-term { border: none; background: none; padding: 0; margin: 0; font: inherit; color: inherit; line-height: inherit; cursor: pointer; display: inline; text-align: inherit; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--border-color); }
        .acct-loans .acct-term { text-decoration-style: dotted; }
        .acct-term-date:focus-within { outline: 2px solid var(--wk-brand, #2b45e1); outline-offset: -1px; }
        .acct-term-date input:focus { outline: none; box-shadow: none; }
        /* Neil, 12/11/2026: in the list a typed term shows its underline only on its row's hover or focus. */
        table.acct-loans .acct-term { text-decoration-color: transparent; }
        table.acct-loans tr:hover .acct-term, table.acct-loans .acct-term:focus-visible { text-decoration-color: var(--border-color); }
        .acct-loan-lead .acct-term-add { color: var(--wk-brand-ink, #2b45e1); }
        .acct-loan-when.soon { color: var(--warn-fg); }
        .acct-loan-when.past { color: var(--bad-fg, #dc2626); }
        /* 12/10/2026 (UI/UX pass, step 5): "Add" is quiet until its row is pointed at or it
           has the focus. A loan with no terms drew three or four bold links, 13 rows deep. */
        .acct-loans .acct-term-add { color: var(--text-secondary); text-decoration: none; }
        .acct-loans tr:hover .acct-term-add, .acct-loans .acct-term-add:focus-visible { color: var(--wk-brand-ink, #2b45e1); text-decoration: underline; text-decoration-style: solid; }
        .acct-loans .acct-term:hover { color: var(--wk-brand-ink, #2b45e1); text-decoration-color: var(--wk-brand, #2b45e1); }
        .acct-loans .loan-name { white-space: normal; overflow-wrap: anywhere; }
        .acct-loan-menu-item:hover, .acct-loan-menu-item:focus-visible { background: var(--bg-secondary) !important; }
        .acct-loan-summary { font-size: 13px; color: var(--text-secondary); line-height: 1.6; }
        .acct-loan-summary strong { color: var(--text-primary); }
        .acct-loan-summary .pick { border: none; background: none; padding: 0; font: inherit; cursor: pointer; text-decoration: underline; text-decoration-color: currentColor; text-decoration-thickness: 1px; text-underline-offset: 3px; }
        .acct-loan-summary .pick.bad { color: var(--bad-fg, #dc2626); }
        .acct-loan-summary .pick.warn { color: var(--warn-fg); }
        .acct-loan-summary .pick.muted, .acct-loan-summary .quiet { color: var(--text-muted); }
        .acct-loan-summary .showing { color: var(--text-primary); }${FILTER_CSS}
      `}</style>
      {/* 12/02/2026 (Neil): plain tabs, the active one underlined - no filled pills. The look is `.acct-tabs` in style.css, shared since 12/06/2026. */}
      <div className="scroll-tabs acct-tabs acct-loan-tabs" role="tablist" aria-label="Loans & Financing" style={{ display: 'flex', borderBottom: '1px solid var(--border-color)' }}>
        {[['loans', 'Loans'], ['stress', 'Stress Test'], ['planning', 'Loan Planning']].map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}>{l}</button>
        ))}
      </div>
      {/* 12/02/2026 (Neil, plan https://claude.ai/artifact/7CTQ5HBXXc8YfPwGZFenUZ): the period, the
          search, the view and Group By on the first line; Export, Customize, Sync and + New at its end;
          every filter on the second; the summary sentence under them. */}
      <ControlBar style={{ padding: '2px 0 4px' }} trailing={view === 'loans' ? (
        <ExportMenu disabled={!rows.length} items={[
            { key: 'excel', label: 'Excel', hint: 'The loans shown, totals in bold', onPick: () => exportAs('excel'), busy: busy === 'excel' },
            { key: 'csv', label: 'CSV', hint: 'Plain values, one row per loan', onPick: () => exportAs('csv'), busy: busy === 'csv' },
            { key: 'pdf', label: 'PDF', hint: 'Landscape, banded, page numbers', onPick: () => exportAs('pdf'), busy: busy === 'pdf' },
            { key: 'email', group: 'send', label: 'Email...', hint: 'From your own mailbox, the loans attached', Icon: Mail, onPick: () => setSending('email') },
            { key: 'egnyte', group: 'send', label: 'Save to Files...', hint: 'Into a folder in Files, named as you like', Icon: FolderUp, onPick: () => setSending('egnyte') },
          ]} />
      ) : null}>
        {/* One order on every toolbar (step 2 of the 12/06 plan): the period, then the entities. */}
        <PeriodStepper config={period} period="range" onChange={onPeriod} />
        <EntitiesPicker entities={entities} value={picked} onChange={setPicked} limited={limited} showHistorical={showHistorical} fold={false} />
        {view === 'loans' && <>
        {/* Neil, 12/11/2026: the three filters that are not in the summary sentence stand on
            this line (Charmi, 11/05/2026: Internal or External stays in sight); Needs, Matures
            and Status are the sentence's phrases, so there is no second row of filters. */}
        {/* Only on a row too tight for everything else do they fold into More - Lenders first,
            Internal or External last - and More then counts the one that is set. */}
        <BarMore level={6} active={lenders.length ? 1 : 0}>
        <ValuesPicker values={lenderNames} value={lenders} onChange={setLenders} allLabel="All Lenders" noun="lenders" ariaLabel="Lenders"
          placeholder="Search lender" empty="No lenders on the loans read." Icon={Landmark} fold={false} />
        </BarMore>
        <BarMore level={7} active={type !== 'all' ? 1 : 0}>
        <FilterSelect label="Internal or External" value={type} onChange={setType} options={TYPES} />
        </BarMore>
        {barFiltersOn && <button type="button" onClick={clearBarFilters} style={{ border: 'none', background: 'none', padding: '0 4px', font: 'inherit', fontSize: 13, color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}>Clear Filters</button>}
        <BarSearch value={text} onChange={setText} label="Search loans" placeholder="Search loans" width={220} />
        {/* Neil, 12/11/2026: with the filters on this line, the saved views are the last to fold into More on a tight row. */}
        <BarMore level={5}>
        <TableViewBar view={tv} />
        </BarMore>
        {/* Step 2 of the 12/06 plan: every button keeps its word, so on a tight row Group By, then Column Filters, move into More. */}
        <BarMore level={3} active={showBoxes || boxes.filtering ? 1 : 0}>
        <button type="button" aria-label="Column Filters" aria-pressed={showBoxes || boxes.filtering} onClick={() => setShowBoxes((v) => !v)}
          title="A box under each heading to filter that column"
          style={{ ...control, width: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: showBoxes || boxes.filtering ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-primary)' }}>
          <ListFilter size={14} style={{ flexShrink: 0, color: showBoxes || boxes.filtering ? 'inherit' : 'var(--text-muted)' }} /> <span className="acct-bar-label">Column Filters</span>
        </button>
        </BarMore>
        <BarMore level={2} active={groupBy !== 'none' ? 1 : 0}>
        <select value={groupBy} onChange={(e) => { setGroupBy(e.target.value); setFolded(new Set()); }} aria-label="Group By"
          style={{ ...control, ...fitSelect(GROUPS.find(([k]) => k === groupBy)?.[1], { base: widest(GROUPS.map(([, l]) => l)) }), color: groupBy === 'none' ? 'var(--text-primary)' : 'var(--wk-brand-ink, #2b45e1)' }}>
          {GROUPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        </BarMore>
        <div className="acct-bar-end">
          <BarMore level={4}>
          <SyncButton onSync={ts.sync} busy={loading && !!review} syncedAt={ts.syncedAt} />
          </BarMore>
          <BarMore level={1}>
          <CustomizeButton {...custom} />
          </BarMore>
          {canEdit && !unavailable && (
            <NewButton menuLabel="New Loan" onPick={(k) => setDialog(k)} items={[
              { key: 'ledger', label: 'From the Ledger', hint: 'Liability accounts that look like loans in Intacct', Icon: Database },
              { key: 'manual', label: 'Manual', hint: 'A loan that is not in Intacct', Icon: PenLine },
              { key: 'line', label: 'Line of Credit', hint: 'Its credit limit, and what is left to draw', Icon: CreditCard },
            ]} />
          )}
        </div>
        </>}
        {view === 'stress' && <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>NOI (T12) and balances as of {formatDate(to)} - the period picks them</span>}
        {view === 'planning' && <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>Entities filter the planned loans; NOI and existing debt as of {formatDate(to)}</span>}
      </ControlBar>
      {view === 'loans' && (review ? (
        <div className="acct-loan-summary" role="status">
          {summaryParts(rows, { status, from, to, asOf, maturesIn, closedHidden: hiddenClosed, offers: offersOpen ? 0 : offers.length }).map((p, i) => (
            <span key={p.key}>
              {i > 0 && ' - '}
              {p.pick ? <button type="button" className={`pick ${p.tone || ''}`} onClick={() => pickPart(p.pick)}>{p.text}</button>
                : p.figure ? <><strong>{p.figure}</strong> {p.text}</> : p.key === 'loans' ? <strong>{p.text}</strong> : <span className={p.tone === 'muted' ? 'quiet' : undefined}>{p.text}</span>}
            </span>
          ))}
          {/* What the sentence picked, named, with the way back. */}
          {showing.length > 0 && (
            <span className="showing">
              {` - Showing ${showing.join(', ')} `}
              <button type="button" className="pick" onClick={clearSentencePicks}>Show All</button>
            </span>
          )}
          {rates?.t10 && <div className="quiet" style={{ marginTop: 4, fontSize: 12 }}>{marketLine(all, rates, { asOf })}</div>}
        </div>
      ) : loading ? <span className="nx-skel" role="status" aria-label="Loading" style={{ display: 'block', width: 420, maxWidth: '100%', height: 12, borderRadius: 6 }} /> : null)}

      {sent && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: sent.bad ? 'var(--bad-fg, #dc2626)' : 'var(--ok-fg, #15803d)' }}>
          <span>{sent.text}{sent.url && <> <a href={sent.url} target="_blank" rel="noreferrer">Open the File</a></>}</span>
          <button type="button" onClick={() => setSent(null)} style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline' }}>Dismiss</button>
        </div>
      )}
      {loading && res.keptAt && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Showing the copy from {formatDateTime(res.keptAt)} - reading the ledger again.</div>}
      {(review?.notes || []).length > 0 && <div style={{ fontSize: 13, color: 'var(--warn-fg)' }}><WarnMark />{review.notes.join(' · ')} - open again to retry.</div>}
      {view === 'loans' && offersOpen && offers.length > 0 && <LoanTermOffers offers={offers} busy={filling} onApply={fillOffers} onClose={() => setOffersOpen(false)} />}

      {error && (unavailable ? (
        <div style={{ padding: '14px 0', fontSize: 14, color: 'var(--text-secondary)' }}>
          <strong style={{ color: 'var(--text-primary)' }}>Loans & Financing is not available here.</strong> The accounting service is not connected on this environment, so there is no ledger to read loans from.
        </div>
      ) : (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>
          <span>{error.message || 'Could not read the loans.'}</span>
          <button type="button" className="secondary-btn" onClick={load} style={{ fontSize: 12 }}>Try Again</button>
        </div>
      ))}

      {/* A failed read is not "no loans" (Oct 6). */}
      {view !== 'planning' && !error && !loading && review && !all.length && (
        <div style={{ padding: '14px 0', fontSize: 14, color: 'var(--text-secondary)', display: 'grid', gap: 6 }}>
          <strong style={{ color: 'var(--text-primary)' }}>No loans set up for {picked.length ? 'the entities picked' : 'the entities you may read'}.</strong>
          <span>+ New &gt; From the Ledger reads each active entity's balance sheet as of {formatDate(to)} and proposes a loan for every liability account whose title says {(review?.lookedFor || []).join(', ')}. Accounts payable, credit cards, payroll, accrued, deferred and deposit balances are left out unless the title says loan.</span>
          <span>{canEdit ? 'Or + New > Manual for a loan that is not in Intacct.' : 'An editor on Accounting can add them here.'}</span>
        </div>
      )}
      {view === 'stress' && !error && (loading && !review ? <div style={{ ...card, padding: 8 }}><table className="req-table"><tbody><SkeletonRows cols={8} /></tbody></table></div> : (
        <LoanStressPortfolio loans={openLoans} canEdit={canEdit} to={to} onEditLoan={canEdit ? (l) => setDialog({ edit: l }) : null} />
      ))}
      {view === 'planning' && <LoanPlanning loans={openLoans} entities={entities} picked={picked} canEdit={canEdit} to={to} />}

      {view === 'loans' && !error && !loading && all.length > 0 && !rows.length && !boxes.filtering && (
        <div style={{ padding: '10px 0', fontSize: 13, color: 'var(--text-secondary)' }}>
          No loan matches the filters{hiddenClosed ? ` - ${hiddenClosed} closed ${hiddenClosed === 1 ? 'loan is' : 'loans are'} hidden (Status: Open and Closed shows them)` : ''}.
        </div>
      )}

      {view === 'loans' && !unavailable && (loading || rows.length > 0 || boxes.filtering) && (
        <div style={{ overflow: 'hidden' }} aria-busy={loading}>
          <div className="req-table-wrapper acct-scroll-box" ref={setBox} data-testid="loans-box" style={fit}>
            <table className="req-table acct-loans acct-sticky-head" style={{ fontVariantNumeric: 'tabular-nums', '--loan-py': py }}>
              <thead>
                <tr>
                  {tv.columns.map((c) => (c.key === 'actions' ? <th key={c.key} style={{ width: 36 }} />
                    : <ViewHead key={c.key} view={tv} col={c} aria-label={c.label} title={c.title} style={headStyle(mw(c.key), colStyle(c.key, c.type === 'amount' || c.type === 'number'))} />))}
                </tr>
                {/* 12/02/2026 (Neil): the boxes under the headings when asked for (Column Filters), kept while one is typed in. */}
                {(showBoxes || boxes.filtering) && <ColumnFilterRow columns={tv.columns} filterColumns={LOAN_FILTERS} typed={boxes.typed} onChange={boxes.setFilter} />}
              </thead>
              {!loading && !rows.length && (
                <tbody>
                  <tr><td colSpan={cols || 1} style={{ padding: 14, color: 'var(--text-secondary)', fontSize: 13 }}>
                    No loan matches these column filters{hiddenClosed ? ` - ${hiddenClosed} closed ${hiddenClosed === 1 ? 'loan is' : 'loans are'} hidden (Status: Open and Closed shows them)` : ''}.{' '}
                    <button type="button" onClick={boxes.clear} style={{ border: 'none', background: 'none', font: 'inherit', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}>Clear Column Filters</button>
                  </td></tr>
                </tbody>
              )}
              {loading && !review ? <tbody><SkeletonRows cols={cols} /></tbody> : groups ? groups.map((g) => {
                const shut = folded.has(g.key);
                return [
                  <tbody key={`g:${g.key}`} className="loan-group">
                    <tr>
                      {viewCells(tv, {
                        lender: <td className="loan-name">
                          <button type="button" className="loan-group-toggle" aria-expanded={!shut}
                            onClick={() => setFolded((f) => { const n = new Set(f); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })}>
                            {shut ? <ChevronRight size={14} /> : <ChevronDown size={14} />}{g.label}
                          </button>
                          <span style={{ marginLeft: 8, fontWeight: 400, fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{g.rows.length} {g.rows.length === 1 ? 'loan' : 'loans'}</span>
                        </td>,
                        balance: <td style={num}>{totalCell(g.label, owing(g.rows), 'balance', g.owed, '0.00')}</td>,
                        monthly: <td style={num}><Amount value={g.monthly} zero="dash" /></td>,
                        ds: <td style={num}>{totalCell(g.label, g.rows.filter((r) => r.kind !== 'given'), 'ds', g.paid)}</td>,
                      })}
                    </tr>
                  </tbody>,
                  ...(shut ? [] : g.rows.map(loanRow)),
                ];
              }) : paged.rows.map(loanRow)}
              {!loading && rows.length > 0 && (
                <tfoot>
                  <tr style={{ fontWeight: 700 }}>
                    {viewCells(tv, {
                      lender: (
                        <td>
                          Total
                          {hiddenClosed > 0 && <div style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}>{`${hiddenClosed} closed ${hiddenClosed === 1 ? 'loan' : 'loans'} hidden`}</div>}
                        </td>
                      ),
                      monthly: <td style={num}><Amount value={totals.monthly} zero="dash" /></td>,
                      original: <td style={num}><Amount value={totals.original} zero="dash" /></td>,
                      balance: <td style={num}>{totalCell('All Loans', owed, 'balance', totals.balance, '0.00')}</td>,
                      principal: <td style={num}>{totalCell('All Loans', owed, 'principal', totals.principal)}</td>,
                      interest: <td style={num}>{totalCell('All Loans', owed, 'interest', totals.interest)}</td>,
                      ds: <td style={num}>{totalCell('All Loans', owed, 'ds', totals.ds)}</td>,
                      draws: <td style={num}>{totalCell('All Loans', owed.filter((r) => r.lineOfCredit), 'draws', sumOf(owed.filter((r) => r.lineOfCredit), 'draws'))}</td>,
                      creditLimit: <td style={num}><Amount value={sumOf(owed.filter((r) => r.lineOfCredit), 'creditLimit')} zero="dash" /></td>,
                    })}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {!loading && !groups && <Pager {...paged} style={{ borderTop: '1px solid var(--border-color)' }} />}
        </div>
      )}

      {/* Neil, 12/11/2026: no Guarantees list under the loans - it repeated the
          Guarantee section each loan's sheet already shows (LoanSheet.jsx). */}

      {openLoan && (
        <LoanSheet loan={openLoan} from={from} to={to} canEdit={canEdit} rateText={rateText} dscrText={dscrCovenantText}
          blocked={!!(dialog || entry || lines || sending)}
          term={(field, shown, addLabel) => <TermCell loan={openLoan} field={field} addLabel={addLabel} canEdit={canEdit} onSaved={load} onError={(t) => setSent({ text: t, bad: true })} onDone={(t) => setSent({ text: t })}>{shown}</TermCell>}
          onEdit={() => setDialog({ edit: openLoan })} onPlan={(kind) => setDialog({ plan: kind, loan: openLoan })}
          onOpenEntry={(l) => setEntry({ id: l.entryId, no: l.entryNo })} onDrill={(d) => requestReportDrill({ ...d, to, entity: openLoan.entityCode || '' })}
          figure={(key) => figureOf(openLoan, key)}
          onSaved={load} onClose={() => setOpenId(null)} />
      )}
      {dialog === 'ledger' && (
        <LoanSetupDialog asof={iso(new Date()) < to ? iso(new Date()) : to} entities={picked} entityLabel={entityLabel}
          onClose={() => setDialog(null)} onCreated={() => { setDialog(null); load(); }} />
      )}
      {(dialog === 'manual' || dialog === 'line') && <ManualLoanDialog loanType={dialog === 'line' ? 'line_of_credit' : 'term'} entities={entities} showHistorical={showHistorical} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); load(); }} />}
      {dialog?.edit && <EditLoanDialog loan={dialog.edit} to={to} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); load(); }} />}
      {/* Over the loan's sheet: portalled after it, so they paint on top. */}
      {dialog?.plan === 'amortization' && createPortal(<LoanAmortizationDialog loan={dialog.loan} canEdit={canEdit} asOf={to} onClose={() => setDialog(null)} />, document.body)}
      {dialog?.plan === 'stress' && createPortal(<LoanStressDialog loan={dialog.loan} canEdit={canEdit} onClose={() => setDialog(null)} />, document.body)}
      {entry && createPortal(<EntryDetail key={entry.id} entryId={entry.id} entryNo={entry.no} onClose={() => setEntry(null)} panel />, document.body)}
      {lines && createPortal(<LinesPanel label={lines.title} title={lines.title} caption={lines.caption} queries={lines.queries} widthsKey="loans-lines" onClose={() => setLines(null)} />, document.body)}
      {sending && (
        <SendReportDialog mode={sending} title="Loans & Financing" baseName={`Loans & Financing - ${entityLabel} - ${formatDate(to).replace(/\//g, '-')}`.replace(/[\\/:*?"<>|]+/g, ' ')} what="loan list"
          makeFile={async (format, name) => linesFile(table(), format, name)}
          onClose={() => setSending(null)} onDone={(t, url) => { setSending(null); setSent({ text: t, url }); }} />
      )}
    </div>
  );
}

/** The ledger scan dialog, still importable by its old name. */
export function SetupDialog({ month, asof, onClose, onCreated, pollMs = POLL_MS }) {
  const date = asof || (month ? (() => { const [y, m] = month.split('-').map(Number); return iso(new Date(y, m, 0)); })() : iso(new Date()));
  return <LoanSetupDialog asof={date} onClose={onClose} onCreated={onCreated} pollMs={pollMs} />;
}

export const _test = { dscrText, visibleLoans, loansTable, termBody, interestTitle, maturesIn, owedTotal, debitLine, loanVendor, interestVendor };
