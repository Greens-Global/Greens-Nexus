import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUp, Check, ChevronDown, FolderOpen, FolderSearch, FolderUp, Mail, MapPin, MessageSquarePlus, Pencil, Phone, X } from 'lucide-react';
import { formatPhone } from '../../lib/phone';
import { api, withFreshReads } from '../../api';
import { useRightAway } from './rightAway';
import Amount, { AmountInput, formatAmount } from './Amount';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { useAccountingPrefs } from './prefs';
import { BarMore, BarSearch, ColumnResizer, ControlBar, CustomizeButton, DENSITIES, EntitiesPicker, EntityPicker, ExportMenu, Pager, PopoverPanel, SyncButton, control, fitSelect } from './reportControls';
import { useColumnWidths, useCustomizePrefs, useFitHeight, usePaged } from './tableHooks';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { useTableSync } from './tableSync';
import { cellStyle, headStyle } from './columnStyles';
import LinesPanel from './LinesPanel';
import { ExplainFigure, useExplainPanel } from './ExplainPanel';
import { monthPaidExplain, rowBalanceExplain, rowExpectedExplain, summaryExplain, totalPaidExplain } from './mreExplain';
import UntrackedRecurring from './UntrackedRecurring';
import { downloadBlob, iso } from './reportModel';
import { ColumnFilterRow, ColumnFiltersEmpty, columnFiltersActive, filterRowsByColumns, useColumnFilters } from './columnFilters';
import { linesFile } from './linesExport';
import SendReportDialog from './SendReportDialog';
import { ScanOutcome, ScanProgress, entitiesScannedText, mergeScans, useLedgerScan, useScanRetry, POLL_MS } from './LedgerScan';
import AddMenu from './AddMenu';
import AnchoredMenu from '../AnchoredMenu';
import { EgnyteField } from './LoanDialogs';
import { CUSTOM_MAX_MONTHS, FREQUENCY, LeaveConfirm, PeriodPicker, PossiblyEndedChip, RecheckStatus, RecurringSettingsButton, StillNeeded, frequencyLabel, periodMonths, periodText, stepMonths, useStaleRecheck } from './recurringShared';
import { CompletenessButton, CompletenessPanel, gapCount, mreGaps, useJumpToRow } from './completeness';
import { usePopupNudge } from '../../lib/usePopupNudge';
import { DateField } from '../../tasks/components';
import HoldButton from '../../ui/HoldButton';
import { isBypassing } from '../../lib/dialogGuard';
import { ExceptionsButton, ExceptionsPanel, MonthNotePanel, clearNoteDrafts } from './MreExceptions';
import { REASON, buildExceptions, exceptionsTable, fixBody, lineItems, mergeMonthNotes, monthNotesText, noteLine, summarizeNotes, taskDefaults, withMonthNotes } from './mreExceptionsModel';
import { TaskComposer } from '../../forms/entryMounts';

export { CUSTOM_MAX_MONTHS, frequencyLabel, stepMonths };

// Accounting -> Reporting -> MRE, Expense Roll (Oct 6: Neil
// listed MRE as pending; Charmi wants it under Reporting next to MRI). The
// expense-side mirror of MRI's Leasing:
//
//   a LINE      one vendor that one entity pays from the same expense
//               account(s) on a schedule (monthly / quarterly / annual), the
//               amount expected each time, a category, and notes. Debt service
//               is not here - Loans & Financing covers it.
//   the GRID    a row per line, a column per month: what was PAID - read from
//               the ledger, what posted to the line's expense accounts for that
//               vendor that month, never keyed - colored against what was
//               expected (Paid / Short / Over / Missed / Upcoming), the year's
//               total, the Balance (expected - paid, to date) and the Notes.
//
// "+ Add" offers Manual. (Oct 14, Charmi: "Set up ledger option needs to be
// taken out from MRE" - the From the Ledger scan is off the menu; its dialog
// and the API stay.) The toolbar matches Reports: Entities, the year, a
// vendor search, category, Customize, Export.
//
// Oct 14 (Charmi, Urmi, Priyanka, Neil): the vendor is a searchable dropdown
// of the Intacct vendors (number on the LEFT of the name, free text still
// allowed); Mortgage, Dues & Subscriptions, Property Tax, Advertising, Auto
// Registration and State Tax categories; Semi-Annual and Custom (every N
// months) frequencies; and per line a Variance % (0-50 in steps of 5: a month
// paid within it of expected is Paid), the Account Number with the vendor,
// Account Details and Contact Information - the last three also as columns
// under Customize.
//
// Oct 7 (items 9, 12, 21, 32, 33): the standard Customize adds Rows per Page
// (a Pager under the grid; the Total Paid row and the exports always cover
// every line), the grid's columns resize by dragging a header edge, the
// entity on a line is the module's entity picker (search by number), and a
// paid month or a line's Total opens the ledger lines behind it - what
// posted to the line's expense accounts for its vendor - each entry number
// opening the entry.
//
// Oct 22 (Priyanka, Urmi, Neil):
//   - The period control is MRI's: the year, then Full Year / Year-to-Date /
//     a quarter / This Month / Custom Months. The grid shows those months;
//     Total and Balance cover them.
//   - Saving a line (add, edit, end, delete) updates its own row from the
//     save and ONE ledger read for that line (/grid?ids=) - never the whole
//     grid again, which read the ledger once per line.
//   - Vendor, Entity, Category, Expected, Total and Balance sort on a click
//     of the header (again for the other way), remembered per viewer.
//   - Each line can link to its vendor's contract folder in Egnyte: Find
//     Folder proposes the best-named folders under the root in Settings and
//     from Egnyte's search, the person picks, changes or clears it.
//   - Possibly Ended: a line with nothing posted for months (the daily
//     check, recurring_stale.py) carries a chip.
//
// Oct 23 (Charmi, Teams): a filter box under every heading, as on AMA and the
// Reports - text columns hold the words typed, amount columns compare with
// =, >, <, >=, <=, Between (OpFilter). They stack with the vendor search, the
// category and Customize, and the exports follow what is left. View only.
//
// Call of 10/27 with Charmi (items 04, 05, 07, 08):
//   - Vendor and Entity show the name, its code underneath in small muted
//     text ("like how annual it is written underneath"), the Ended /
//     Inactive / Possibly Ended chips beside the code - both columns
//     narrower by default. Filters, sort and exports are unchanged.
//   - Every month column drags narrower or wider like the others (the
//     width saved per person with the view); they start narrow enough for
//     nine months at 1440 with the side menu open.
//   - The legend is a filter, as on MRI: Paid / Short / Over / Missed /
//     Upcoming, several at once - the lines with a month in a picked state
//     within the months shown; the figures and Total Paid follow; Clear.
//   - Expected Amount sits on the left of its box in Add and Edit (she
//     first said right, then corrected herself: left).

const CATEGORIES = [
  { key: 'utilities', label: 'Utilities' },
  { key: 'insurance', label: 'Insurance' },
  { key: 'payroll_services', label: 'Payroll Services' },
  { key: 'software', label: 'Software' },
  { key: 'rent_paid', label: 'Rent Paid' },
  { key: 'mortgage', label: 'Mortgage' },
  { key: 'dues_subscriptions', label: 'Dues & Subscriptions' },
  { key: 'property_tax', label: 'Property Tax' },
  { key: 'advertising', label: 'Advertising' },
  { key: 'auto_registration', label: 'Auto Registration' },
  { key: 'state_tax', label: 'State Tax' },
  { key: 'other', label: 'Other' },
];
const CATEGORY = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));
export const VARIANCES = Array.from({ length: 11 }, (_v, i) => i * 5);   // 0%, 5%, ... 50%

/** What a line expects in a month ('YYYY-MM') and whether the tenant pays it
 *  then: the Expected Amount until the first change, then the latest change
 *  dated in or before that month (Charmi, 11/18/2026). The API's amount_in. */
export function amountIn(line, key) {
  let amount = Number(line?.expectedAmount) || 0;
  let tenantPays = false;
  [...(line?.amountChanges || [])].sort((a, b) => (a.from || '').localeCompare(b.from || '')).forEach((c) => {
    if ((c.from || '').slice(0, 7) > key) return;
    if (c.tenantPays) tenantPays = true;
    else { amount = Number(c.amount) || 0; tenantPays = false; }
  });
  return { amount, tenantPays };
}
const thisMonthKey = () => iso(new Date()).slice(0, 7);

/** Whether a line falls due in a month (1-12): inside its start / end, on its
 *  frequency counted from the start month. The API's due_in_month, kept in step. */
export function dueInMonth(line, year, month) {
  const key = `${year}-${String(month).padStart(2, '0')}`;
  const start = (line?.startDate || '').slice(0, 7);
  const end = (line?.endDate || '').slice(0, 7);
  if (start && key < start) return false;
  if (end && key > end) return false;
  if (line?.status === 'ended' && !end) return false;
  if (amountIn(line, key).tenantPays) return false;
  const step = stepMonths(line);
  if (step === 1 || !start) return true;
  const idx = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
  return (idx(key) - idx(start)) % step === 0;
}

// 10/27 (Charmi): an Annual / Semi-Annual / Quarterly line is settled by one
// charge anywhere in its calendar year / half / quarter (the API's
// period_cells); Missed only once the period is over with nothing posted.
// 12/02/2026 (Neil): and a payment covers the line's own length from the month
// it posts - those months read Covered (the API's apply_cover).
const COVERS = 'those months read Covered, and the next one is due the month after';
const PERIOD_HINT = {
  annual: `A payment covers 12 months from the month it posts: ${COVERS}. Missed only after December with nothing posted.`,
  semi_annual: `A payment covers 6 months from the month it posts: ${COVERS}. Missed only after a half (Jan - Jun, Jul - Dec) ends with nothing posted.`,
  quarterly: `A payment covers 3 months from the month it posts: ${COVERS}. Missed only after a quarter ends with nothing posted.`,
};
/** The hint under Frequency for an every-N-months line (2 or more). */
export const customHint = (n) => `A payment covers ${n} months from the month it posts: ${COVERS}.`;

/** "May 2026 to Apr 2027" - both ends of a covered period, always (Neil: "It should show what period it covers"). */
export const coverSpan = (c) => (c ? `${monthLabel(c.from)} to ${monthLabel(c.to)}` : '');
/** The line under the vendor: { text, tone } - "Covered May 2026 to Apr 2027",
 *  or "Cover Ended May 2026" once it is over with nothing posted since (red
 *  after a whole month has gone by; the month it falls due in is still open).
 *  Nothing for a line that has ended. */
export function coverCaption(row, thisMonth = thisMonthKey()) {
  const c = row?.cover;
  if (!c || row.line?.status === 'ended') return null;
  if (!c.ended) return { text: `Covered ${coverSpan(c)}`, tone: 'ok', title: `The last payment covers ${coverSpan(c)}. The next one is due the month after.` };
  const idx = (m) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
  const late = idx(thisMonth) - idx(c.to) > 1;
  return { text: `Cover Ended ${monthLabel(c.to)}`, tone: late ? 'bad' : 'muted', title: `The last payment covered ${coverSpan(c)}. Nothing has posted since.` };
}

// "Over by 50.00" / "Short by 12.40" (Neil, 12/02/2026): what the month's own
// money came to against what was expected - a part that settles another month
// (applied) is not this month's, a part settled from another month (covered) is.
function offBy(cell, period) {
  if (cell.status !== 'over' && cell.status !== 'short') return '';
  const paid = period ? Number(period.paid) || 0 : (Number(cell.paid) || 0) - (Number(cell.applied) || 0) + (Number(cell.covered) || 0);
  const gap = Math.abs(paid - (Number(period ? period.expected : cell.expected) || 0));
  return gap > 0.005 ? ` by ${formatAmount(gap)}` : '';
}

/** A month's tooltip: what it reads, and for a periodic line what its period expects and got. */
export function monthTitle(cell, statusLabel) {
  const p = cell.period;
  const cv = cell.cover;
  // 12/02/2026: a month inside a covered period names the payment and both ends of the period.
  if (cv && cell.status === 'covered') return `${monthLabel(cell.month)} - Covered. The ${formatAmount(cv.paid)} paid in ${monthLabel(cv.paidIn)} covers ${coverSpan(cv)}.`;
  const covers = cv ? ` Covers ${coverSpan(cv)}.` : '';
  const base = `${monthLabel(cell.month)} - ${statusLabel}${offBy(cell, p)}.`;
  if (!p) return `${base} Expected ${formatAmount(cell.expected)}, paid ${formatAmount(cell.paid)}.${catchUpText(cell)}${covers}`;
  const span = p.from === p.to ? monthLabel(p.from) : `${monthLabel(p.from)} - ${monthLabel(p.to)}`;
  return `${base} One charge any month ${span} settles it: expected ${formatAmount(p.expected)}, paid ${formatAmount(p.paid)} in the period${cell.paid ? ` (${formatAmount(cell.paid)} this month)` : ''}.${covers}`;
}

// 12/01/2026 (the production pass): a bill that posted late, or two in one
// month, no longer reads Missed and Over. The API settles the open month from
// the month that carried the extra (accounting_mre.apply_credits, MRI's rule)
// and each month says where its money went or came from.
const monthList = (keys = []) => keys.map(monthLabel).join(', ');
function catchUpText(cell) {
  const out = [];
  if (cell.covered && cell.coveredBy?.length) {
    const full = cell.status === 'covered' || cell.prepaid;
    out.push(` ${full ? 'Settled' : `${formatAmount(cell.covered)} settled`} by the payment in ${monthList(cell.coveredBy)}${cell.prepaid ? ' (paid ahead)' : ''}.`);
  }
  if (cell.applied && cell.appliedTo?.length) out.push(` ${formatAmount(cell.applied)} of it settles ${monthList(cell.appliedTo)}.`);
  return out.join('');
}

/** "Posting 120.00 since Sep 2026" - the row's note when the last three
 *  months all posted one amount outside the line's variance (the API's
 *  amount_drift). Empty when there is nothing to say. */
export function driftText(drift) {
  if (!drift || !(Number(drift.amount) > 0)) return '';
  return `Posting ${formatAmount(drift.amount)} since ${monthLabel(drift.from)}`;
}
/** The line as the editor should open it to accept a drift: the same line with
 *  the posted amount added as an amount change from the month it began.
 *  Nothing is saved until the person presses Save. */
export function withDrift(line, drift) {
  const from = `${drift.from}-01`;
  const kept = (line.amountChanges || []).filter((c) => (c.from || '').slice(0, 10) !== from);
  return { ...line, amountChanges: [...kept, { from, amount: Number(drift.amount) }] };
}

/** Vendor number on the LEFT of the name (Oct 14, item 7): "V-SDGE - San Diego Gas & Electric". */
export function vendorLabel(code, name) {
  if (!code) return name || '';
  return name && name !== code ? `${code} - ${name}` : code;
}

/** The vendors a search leaves: by number, name or "number - name". */
export function matchVendors(vendors, query) {
  const s = (query || '').trim().toLowerCase();
  if (!s) return vendors || [];
  return (vendors || []).filter((v) => (v.code || '').toLowerCase().includes(s) || (v.name || '').toLowerCase().includes(s)
    || vendorLabel(v.code, v.name).toLowerCase().includes(s));
}

/** A scan's progress that never goes backward (Oct 14, Urmi: "the number
 *  keeps reducing back"). Each API worker runs its own copy of a scan, so
 *  consecutive polls can land on copies at different points; the dialog
 *  keeps the furthest it has seen for the same run (same total). */
export function steadyProgress(prev, next) {
  if (!next || !next.scanning) return next;
  if (!prev || !prev.scanning || (prev.total || 0) !== (next.total || 0)) return next;
  return { ...next, done: Math.max(prev.done || 0, next.done || 0) };
}

// Optional columns under Customize (Oct 14, item 5): [key, label, pref].
const OPTIONAL_COLUMNS = [
  ['accountNumber', 'Account Number', 'mreShowAccountNumber'],
  ['accountDetails', 'Account Details', 'mreShowAccountDetails'],
  ['contactInfo', 'Contact Information', 'mreShowContactInfo'],
  ['variancePct', 'Variance', 'mreShowVariance'],
];
const optionalValue = (line, key) => (key === 'variancePct' ? `${Number(line.variancePct) || 0}%` : (line[key] || ''));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STATUS = {
  paid: { label: 'Paid', fg: 'var(--ok-fg, #15803d)', bg: 'rgba(21,128,61,0.10)' },
  covered: { label: 'Covered', fg: 'var(--ok-fg, #15803d)', bg: 'rgba(21,128,61,0.04)' },
  short: { label: 'Short', fg: 'var(--warn-fg)', bg: 'var(--warn-bg)' },
  // Neil, 12/02/2026: "make things that are Over in a more obvious red ... so that we can see that this
  // is wrong". Red, bold, an up arrow before the figure (MonthCell) - never the blue it was.
  over: { label: 'Over', fg: 'var(--bad-fg, #dc2626)', bg: 'rgba(220,38,38,0.17)' },
  missed: { label: 'Missed', fg: 'var(--bad-fg, #dc2626)', bg: 'rgba(220,38,38,0.10)' },
  upcoming: { label: 'Upcoming', fg: 'var(--text-muted)', bg: 'transparent' },
  unknown: { label: 'Not Read', fg: 'var(--text-muted)', bg: 'var(--bg-secondary)' },
};
const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const icon = { border: 'none', background: 'none', padding: 5, cursor: 'pointer', display: 'inline-flex', color: 'var(--text-muted)' };
const bad = { border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 };
const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const monthLabel = (m) => (m ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : '');
const notAvailable = (e) => e?.status === 503 || /not configured|not available/i.test(e?.message || '');

/** The rows the toolbar leaves on screen. `states`: the legend's picks (rowInStates); `possiblyEnded`: only the flagged lines. */
export function visibleRows(rows, { q = '', category = '', showEnded = false, showInactive = false, showZero = false, states = [], span = [0, 11], possiblyEnded = false } = {}) {
  const s = q.trim().toLowerCase();
  return (rows || []).filter((r) => {
    const l = r.line;
    // 11/18/2026 (Charmi: the Greens Escondido insurer changed in 08/2026 and
    // the ended line left the sheet with its paid months): an ended line stays
    // for a year it has anything in; Show Ended brings back the rest.
    if (!showEnded && l.status === 'ended' && !r.paidTotal && !r.expectedYear) return false;
    if (!showInactive && r.vendorInactive) return false;
    if (category && l.category !== category) return false;
    if (!showZero && !r.paidTotal && !r.expectedYear && !(showEnded && l.status === 'ended')) return false;
    if (!rowInStates(r, states, span)) return false;
    if (possiblyEnded && !l.possiblyEnded) return false;
    return !s || [l.vendorName, l.vendorId, l.entityName, l.entityCode, l.notes].some((v) => (v || '').toLowerCase().includes(s));
  });
}

// The legend as a filter (10/27 call, item 07 - Charmi: "if you can just make
// this clickable, then whichever is missed, then we click on missed and all
// the missed transactions will show up"), MRI's StateFilter for MRE.
export const LEGEND = ['paid', 'covered', 'short', 'over', 'missed', 'upcoming'];
// The months counted in Expected / Paid To Date and Balance (the API's JUDGED).
export const JUDGED = ['paid', 'short', 'over', 'missed', 'covered'];
/** Whether a line has a month in one of the picked states within the months shown (nothing picked: every line). */
export function rowInStates(row, picked = [], [from, to] = [0, 11]) {
  if (!picked.length) return true;
  const want = new Set(picked);
  return (row.months || []).slice(from, to + 1).some((c) => c && want.has(c.status));
}

// Default widths (10/27 call, items 04 and 05): Vendor and Entity narrower now
// their codes sit underneath, and month columns narrow enough for nine months
// at 1440 with the side menu open (measured: the grid box is 1,136 px there,
// 176 + 128 + 84 + 76 + 9 x 74 = 1,130). A long vendor name wraps onto a
// second line instead of being cut to "..." (nameWrap); the Vendor column
// fits the code and the Possibly Ended chip under it (156 px). Entity and
// Category stay on one line with the full text on hover, so rows keep their
// height. A width the person drags wins.
// Step 3 of the 12/06/2026 plan: the headings read "Category" and "Expected"
// in full (they were "CATE..." and "EXPE..."). They need 92 and 82 px as
// Title Case words; the Vendor column gives the 14 px (a long name already
// wraps, and it keeps the 156 px its chip needs): 166 + 128 + 92 + 82 +
// 9 x 74 = 1,134, still nine months in the 1,136 px box.
export const MRE_WIDTHS = { vendor: 166, entity: 128, category: 92, expected: 82 };
export const MONTH_WIDTH = 74;
const nameWrap = { whiteSpace: 'normal', overflowWrap: 'anywhere' };
export const defaultWidth = (key) => MRE_WIDTHS[key] || (/^m\d+$/.test(key) ? MONTH_WIDTH : undefined);

/** One row's paid and balance over the months shown. The full year is the
 *  server's own figures (paidTotal, balance - expected less paid, to date);
 *  a part of the year is added up from its months the same way. */
export function spanFigures(row, [from, to]) {
  if (from === 0 && to === 11) return { paid: row.paidTotal || 0, balance: row.balance || 0 };
  const cells = (row.months || []).slice(from, to + 1);
  const r2 = (n) => Math.round(n * 100) / 100;
  return {
    paid: r2(cells.reduce((s, c) => s + (Number(c.paid) || 0), 0)),
    balance: r2(cells.reduce((s, c) => s + (JUDGED.includes(c.status) ? (Number(c.expected) || 0) - (Number(c.paid) || 0) : 0), 0)),
  };
}

// The filter box under each heading (Oct 23), in the grid's column order:
// Vendor, Entity, Category, the optional columns shown, Expected, the months
// shown, Total, Balance, Notes. A month filters on the figure in its cell.
export function mreFilterColumns(extra = [], span = [0, 11]) {
  const [from, to] = span;
  const shownFigure = (c) => (c?.status === 'upcoming' && !c.paid ? Number(c.expected) || 0 : Number(c?.paid) || 0);
  return [
    { key: 'vendor', label: 'Vendor', text: (r) => `${vendorLabel(r.line.vendorId, r.line.vendorName)} ${r.line.vendorName || ''}` },
    { key: 'entity', label: 'Entity', text: (r) => `${r.line.entityCode || ''} ${r.line.entityName || ''}` },
    { key: 'category', label: 'Category', text: (r) => CATEGORY[r.line.category] || 'Other' },
    ...OPTIONAL_COLUMNS.filter(([k]) => extra.includes(k)).map(([k, l]) => (k === 'variancePct'
      ? { key: k, label: l, num: true, value: (r) => Number(r.line.variancePct) || 0 }
      : { key: k, label: l, text: (r) => optionalValue(r.line, k) })),
    { key: 'expected', label: 'Expected', num: true, value: (r) => Number(r.line.expectedAmount) || 0 },
    ...MONTHS.map((m, i) => ({ key: `m${i}`, label: m, num: true, value: (r) => shownFigure(r.months?.[i]) })).slice(from, to + 1),
    { key: 'total', label: 'Total', num: true, value: (r) => spanFigures(r, span).paid },
    { key: 'balance', label: 'Balance', num: true, value: (r) => spanFigures(r, span).balance },
    { key: 'notes', label: 'Notes', text: (r) => r.line.notes || '' },
  ];
}

/** Ended / Inactive / Possibly Ended - the chips beside the vendor, for the export (10/27: the export follows a re-check). */
export const lineStanding = (r) => [r.line.status === 'ended' ? 'Ended' : '', r.vendorInactive ? 'Inactive' : '', r.line.possiblyEnded ? 'Possibly Ended' : ''].filter(Boolean).join(', ');

// The grid's columns for the standard table view (10/23 meeting, item 01):
// the filter columns above, typed for the rules (amounts) and the value lists,
// the vendor pinned first and sorting by name (Urmi, 10/22), each with what
// it exports as - the export is the view's rows and columns.
export function mreViewColumns(extra = [], span = [0, 11]) {
  const money = (c) => ({ ...c, type: 'amount', text: (r) => formatAmount(c.value(r)) });
  return mreFilterColumns(extra, span).map((c) => {
    if (c.key === 'vendor') {
      return { ...c, fixed: true, text: (r) => vendorLabel(r.line.vendorId, r.line.vendorName), sortBy: (r) => (r.line.vendorName || r.line.vendorId || '').toLowerCase(),
        exportAs: [{ label: 'Vendor No.', width: 80, get: (r) => r.line.vendorId }, { label: 'Vendor', width: 200, get: (r) => r.line.vendorName }, { label: 'Status', width: 100, get: lineStanding },
          { label: 'Covered', width: 150, get: (r) => (r.cover ? `${r.cover.ended ? 'Ended: ' : ''}${coverSpan(r.cover)}` : '') }] };
    }
    if (c.key === 'entity') return { ...c, text: (r) => `${r.line.entityCode || ''} ${r.line.entityName || ''}`.trim(), exportAs: [{ label: 'Entity', width: 170, get: (r) => `${r.line.entityName} (${r.line.entityCode})` }] };
    if (c.key === 'category') return { ...c, exportAs: [{ label: 'Category', width: 100, get: (r) => CATEGORY[r.line.category] || 'Other' }, { label: 'Frequency', width: 80, get: (r) => frequencyLabel(r.line) }] };
    if (c.key === 'expected') return { ...money(c), exportAs: [{ label: 'Expected', num: true, width: 80, get: (r) => r.line.expectedAmount }] };
    if (c.key === 'total') return { ...money(c), total: true, exportAs: [{ label: 'Total', num: true, width: 84, total: true, get: (r) => spanFigures(r, span).paid }] };
    if (c.key === 'balance') return { ...money(c), total: true, exportAs: [{ label: 'Balance', num: true, width: 84, total: true, get: (r) => spanFigures(r, span).balance }] };
    // 12/02/2026: what was said about each month goes out beside the line's own note.
    if (c.key === 'notes') return { ...c, exportAs: [{ label: 'Notes', width: 160, get: (r) => r.line.notes || '' }, { label: 'Month Notes', width: 260, get: (r) => monthNotesText(r, span) }] };
    if (/^m\d+$/.test(c.key)) {
      const i = Number(c.key.slice(1));
      // A month with nothing posted that a payment covers says so in the file too (12/02/2026); the totals add up the amounts.
      const covered = (m) => m?.status === 'covered' && !(Math.abs(Number(m.paid) || 0) > 0.005);
      return { ...money(c), exportAs: [{ label: c.label, num: true, width: 70, total: true, get: (r) => (covered(r.months?.[i]) ? 'Covered' : r.months?.[i]?.paid || 0) }] };
    }
    // The optional columns under Customize.
    return c.num ? { ...money(c), exportAs: [{ label: c.label, width: 120, get: (r) => optionalValue(r.line, c.key) }] } : { ...c, exportAs: [{ label: c.label, width: 120, get: (r) => optionalValue(r.line, c.key) }] };
  });
}

/** The summary over some rows: what the full year's server summary says, added up from them. */
function mreSummary(rows, [from, to]) {
  const r2 = (n) => Math.round(n * 100) / 100;
  if (from === 0 && to === 11) {
    return {
      expectedToDate: r2(rows.reduce((s, r) => s + (r.expectedToDate || 0), 0)),
      paidToDate: r2(rows.reduce((s, r) => s + (r.paidToDate || 0), 0)),
      balance: r2(rows.reduce((s, r) => s + (r.balance || 0), 0)),
      missed: rows.filter((r) => r.monthsMissed).length,
    };
  }
  const cells = (r) => r.months.slice(from, to + 1).filter((c) => JUDGED.includes(c.status));
  return {
    expectedToDate: r2(rows.reduce((s, r) => s + cells(r).reduce((t, c) => t + (Number(c.expected) || 0), 0), 0)),
    paidToDate: r2(rows.reduce((s, r) => s + cells(r).reduce((t, c) => t + (Number(c.paid) || 0), 0), 0)),
    balance: r2(rows.reduce((s, r) => s + spanFigures(r, [from, to]).balance, 0)),
    missed: rows.filter((r) => cells(r).some((c) => c.status === 'missed')).length,
  };
}

/** Whether any of these column filters is typed (the shared columnFilters.jsx). */
export const mreFiltering = (columns, typed) => columnFiltersActive(columns, typed);

/** The rows every typed column filter lets through: a text column holds the
 *  words typed (each must appear, any case), an amount column compares. They
 *  stack. A filter on a column not shown (a month outside the period, an
 *  optional column turned off) is ignored. */
export function mreColumnFilter(rows, typed = {}, columns = mreFilterColumns()) {
  return filterRowsByColumns(rows, typed, columns);
}

// Sortable headers (Oct 22, Urmi), remembered per viewer (prefs.mreSort).
const SORTS = {
  vendor: (r) => (r.line.vendorName || r.line.vendorId || '').toLowerCase(),
  entity: (r) => `${r.line.entityName || ''} ${r.line.entityCode || ''}`.toLowerCase(),
  category: (r) => (CATEGORY[r.line.category] || 'Other').toLowerCase(),
  expected: (r) => Number(r.line.expectedAmount) || 0,
};
/** The rows in the picked order; ties (and no pick) keep the server's order. */
export function sortRows(rows, sort, span = [0, 11]) {
  if (!sort?.key) return rows;
  const get = sort.key === 'total' ? (r) => spanFigures(r, span).paid : sort.key === 'balance' ? (r) => spanFigures(r, span).balance : SORTS[sort.key];
  if (!get) return rows;
  const dir = sort.dir === 'desc' ? -1 : 1;
  return rows.map((r, i) => [r, i, get(r)]).sort((a, b) => {
    const x = a[2], y = b[2];
    const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'en-US', { numeric: true });
    return c ? c * dir : a[1] - b[1];
  }).map(([r]) => r);
}

/** The grid with one row put in place (or taken out: row null), its totals and summary added up again. */
export function withRow(data, id, row) {
  const rows = data.rows || [];
  const at = rows.findIndex((r) => r.line.id === id);
  const next = row ? (at >= 0 ? rows.map((r, i) => (i === at ? row : r)) : [...rows, row]) : rows.filter((r) => r.line.id !== id);
  const r2 = (n) => Math.round(n * 100) / 100;
  const totals = Array.from({ length: 12 }, (_v, i) => ({
    month: next[0]?.months?.[i]?.month || data.totals?.[i]?.month || '',
    expected: r2(next.reduce((s, r) => s + (Number(r.months[i]?.expected) || 0), 0)),
    paid: r2(next.reduce((s, r) => s + (Number(r.months[i]?.paid) || 0), 0)),
  }));
  const summary = {
    ...(data.summary || {}),
    lines: next.filter((r) => r.line.status === 'active').length,
    expectedToDate: r2(next.reduce((s, r) => s + (r.expectedToDate || 0), 0)),
    paidToDate: r2(next.reduce((s, r) => s + (r.paidToDate || 0), 0)),
    balance: r2(next.reduce((s, r) => s + (r.balance || 0), 0)),
    missed: next.filter((r) => r.monthsMissed).length,
  };
  return { ...data, rows: next, totals, summary };
}

/** The grid as a table for linesExport (PDF / Excel / CSV / Email / Save to Files).
 *  `extra`: the optional columns shown under Customize (keys of OPTIONAL_COLUMNS). */
export function mreTable(rows, year, entityLabel, extra = [], span = [0, 11], periodLabel = '') {
  const opt = OPTIONAL_COLUMNS.filter(([k]) => extra.includes(k));
  const [from, to] = span;
  const shown = MONTHS.slice(from, to + 1);
  const columns = [
    { label: 'Vendor No.', width: 80 }, { label: 'Vendor', width: 200 }, { label: 'Entity', width: 170 }, { label: 'Category', width: 100 }, { label: 'Frequency', width: 80 },
    ...opt.map(([, l]) => ({ label: l, width: 120 })),
    { label: 'Expected', num: true, width: 80 },
    ...shown.map((m) => ({ label: m, num: true, width: 70 })),
    { label: 'Total', num: true, width: 84 }, { label: 'Balance', num: true, width: 84 }, { label: 'Notes', width: 160 },
  ];
  const body = rows.map((r) => [
    r.line.vendorId, r.line.vendorName, `${r.line.entityName} (${r.line.entityCode})`, CATEGORY[r.line.category] || 'Other', frequencyLabel(r.line),
    ...opt.map(([k]) => optionalValue(r.line, k)),
    r.line.expectedAmount, ...r.months.slice(from, to + 1).map((c) => c.paid), spanFigures(r, span).paid, spanFigures(r, span).balance, r.line.notes || '',
  ]);
  const totals = ['Total Paid', '', '', '', '', ...opt.map(() => ''), null, ...shown.map((_m, k) => rows.reduce((s, r) => s + (r.months[from + k]?.paid || 0), 0)),
    rows.reduce((s, r) => s + spanFigures(r, span).paid, 0), rows.reduce((s, r) => s + spanFigures(r, span).balance, 0), ''];
  return {
    title: 'Expense Roll', period: periodLabel || String(year),
    subtitle: `${entityLabel} · ${periodLabel || year} · paid as posted to each line's expense accounts for its vendor`,
    columns, rows: body, totals,
  };
}

export default function MreTab({ canEdit = false, canDelete = false }) {
  const [prefs, setPrefs] = useAccountingPrefs();
  const customize = useCustomizePrefs(['density', 'pageSize', 'historicalEntities']);
  const density = customize.density;
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [period, setPeriod] = useState('year');
  const [custom, setCustom2] = useState([0, 11]);
  const [picked, setPicked] = useState([]);
  const [entities, setEntities] = useState([]);
  const [limited, setLimited] = useState(false);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [showZero, setShowZero] = useState(false);
  const [states, setStates] = useState([]);           // the legend's picks ([] = every line)
  const [endedOnly, setEndedOnly] = useState(false);  // the Possibly Ended count, clicked
  const [raw, setData] = useState(null);              // the grid as the server gave it
  // 12/02/2026: what was said about each month (note, reviewed, task), carried on its cell.
  const [monthNotes, setMonthNotes] = useState([]);
  const [notesError, setNotesError] = useState('');
  const data = useMemo(() => withMonthNotes(raw, monthNotes), [raw, monthNotes]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(null);       // a line (new or existing)
  const [sending, setSending] = useState(null);       // 'email' | 'egnyte'
  const [sent, setSent] = useState(null);
  const [busy, setBusy] = useState('');
  const [lines, setLines] = useState(null);           // { line, from, to, title, month?, back? } - the ledger lines behind a figure; `month` = one month, with its note
  const closeLines = useCallback(() => setLines(null), []);
  // 12/10/2026 (Neil: "It's critical we can drill down everything and see how
  // these numbers are calculated"): the worked-out figures open how they are
  // worked out (mreExplain.js), the posted ones their ledger lines.
  const [explainOpen, explainPanel, explainClose] = useExplainPanel({ widthsKey: 'mre' });
  const explain = useCallback((ex) => { setLines(null); explainOpen(ex); }, [explainOpen]);
  const openLines = useCallback((v) => { explainClose(); setLines(v); }, [explainClose]);
  const seq = useRef(0);
  const showEnded = !!prefs.mreShowEnded;
  const showInactive = !!prefs.mreShowInactive;
  const extra = OPTIONAL_COLUMNS.filter(([, , pref]) => prefs[pref]).map(([k]) => k);

  useEffect(() => {
    api.getAccountingLocations().then((d) => { setEntities(d?.entities || []); setLimited(!!d?.limited); }).catch(() => setEntities([]));
  }, []);
  const pickedKey = picked.join(',');
  const load = useCallback(() => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    return api.getMreGrid(year, pickedKey ? pickedKey.split(',') : [])
      .then((d) => { if (mine === seq.current) setData(d); })
      .catch((e) => { if (mine === seq.current) { setData((x) => x || { rows: [], totals: [], summary: {} }); setError(e?.message || 'Could not load the recurring expenses.'); } })
      .finally(() => { if (mine === seq.current) setLoading(false); });
  }, [year, pickedKey]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let alive = true;
    if (!api.getMreMonths) return undefined;
    api.getMreMonths(year, pickedKey ? pickedKey.split(',') : [])
      .then((d) => { if (alive) { setMonthNotes(d?.months || []); setNotesError(''); } })
      .catch(() => { if (alive) { setMonthNotes([]); setNotesError("Couldn't load the month notes. The list below is worked out without them."); } });
    return () => { alive = false; };
  }, [year, pickedKey]);
  useEffect(() => () => clearNoteDrafts(), []);
  // 10/23 meeting, item 13: Sync reads the grid again past the server's cache;
  // the rows, the filters, the sort and an open popup stay while it does.
  const ts = useTableSync(load);
  // 10/27 (Urmi): a new Possibly Ended setting re-checks every line on the
  // server; when it is done the grid is read again, so the flags, the count
  // and the export follow without a reload or a Sync.
  const recheck = useStaleRecheck(useCallback(() => withFreshReads(load), [load]));

  const span = periodMonths(period, year, custom);
  const [spanFrom, spanTo] = span;
  const statesKey = states.join(',');
  const visible = useMemo(() => visibleRows(data?.rows, { q, category, showEnded, showInactive, showZero, states, span: [spanFrom, spanTo], possiblyEnded: endedOnly }),
    [data, q, category, showEnded, showInactive, showZero, statesKey, spanFrom, spanTo, endedOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  const extraKey = extra.join(',');
  const filterColumns = useMemo(() => mreFilterColumns(extra, span), [extraKey, spanFrom, spanTo]); // eslint-disable-line react-hooks/exhaustive-deps
  // The filter boxes under the headings (columnFilters.jsx, shared with AMA).
  const { typed, setFilter: setTyped, clear: clearTyped, filtering, rows: boxed } = useColumnFilters(visible, filterColumns);
  // 10/23 meeting, item 01: the standard table view over what the boxes, the
  // search, the category and Customize leave. The header-click sort Urmi
  // asked for (10/22, prefs.mreSort) is the person's built-in default sort.
  const viewColumns = useMemo(() => mreViewColumns(extra, span), [extraKey, spanFrom, spanTo]); // eslint-disable-line react-hooks/exhaustive-deps
  const legacySort = prefs.mreSort?.key ? { col: prefs.mreSort.key, dir: prefs.mreSort.dir === 'desc' ? 'desc' : 'asc' } : null;
  const view = useTableView('mre', viewColumns, boxed, { sort: legacySort });
  const rows = view.rows;
  const fullYear = spanFrom === 0 && spanTo === 11;
  // The figures over the months shown; the full year is the server's summary
  // as it always was - until the view or the legend filters, then they follow
  // it (item 01; 10/27 call, item 07: "totals follow").
  const sum = view.count || states.length || endedOnly ? mreSummary(rows, [spanFrom, spanTo]) : fullYear ? data?.summary || {} : mreSummary(data?.rows || [], [spanFrom, spanTo]);
  // The lines the strip's figures add up (the same choice as `sum`).
  const sumRows = view.count || states.length || endedOnly ? rows : data?.rows || [];
  const stripOpen = (which) => () => explain(summaryExplain(sumRows, [spanFrom, spanTo], year, which, (r) => amountIn(r.line, thisMonthKey()).amount));
  const periodLabel = periodText(period, year, span);
  // Oct 22 (Urmi: "adding a manual expense is very slow"): a save updates its
  // own row - the line from the save at once, then its months from one ledger
  // read for just that line - instead of reading the ledger for every line.
  const savedLine = (res) => {
    setEditing(null);
    if (res?.deleted) { setData((d) => d && withRow(d, res.deleted, null)); return; }
    const line = res && res.id ? res : null;
    if (!line) { load(); return; }
    setData((d) => {
      if (!d) return d;
      const old = (d.rows || []).find((r) => r.line.id === line.id);
      return old ? withRow(d, line.id, { ...old, line }) : d;
    });
    const mine = seq.current;
    (api.getMreGridRows ? api.getMreGridRows(year, [line.id]) : Promise.reject(new Error('no single-row read')))
      .then((g) => {
        if (mine !== seq.current) return;
        const row = (g?.rows || []).find((r) => r.line.id === line.id);
        if (!row) { load(); return; }
        setData((d) => d && withRow(d, line.id, { ...row, vendorInactive: (d.rows || []).find((r) => r.line.id === line.id)?.vendorInactive ?? row.vendorInactive }));
      })
      .catch(() => load());
  };
  const entityLabel = !picked.length ? (limited ? 'All My Entities' : 'All Entities')
    : picked.length === 1 ? `${entities.find((e) => e.code === picked[0])?.name || picked[0]} (${picked[0]})` : `${picked.length} entities`;
  // Exactly what the view leaves: its rows, order and columns (item 01).
  const table = () => {
    const base = mreTable([], year, entityLabel, extra, span, fullYear ? '' : periodLabel);
    return viewTable(rows, view.columns, { title: base.title, period: base.period, subtitle: base.subtitle, totalLabel: 'Total Paid' });
  };
  const exportAs = async (format) => {
    if (busy) return;
    setBusy(format);
    try {
      const file = await linesFile(table(), format);
      downloadBlob(file.name, file);
    } catch (e) {
      setError(e?.message || 'Could not export.');
    } finally {
      setBusy('');
    }
  };
  const hidden = (data?.rows || []).length - rows.length;
  const possiblyEnded = rows.filter((r) => r.line.possiblyEnded).length;
  // The counts in the summary line, each from the lines on screen so a click
  // on one shows exactly that many (the server's full-year count also took in
  // lines the toolbar hides, such as an inactive vendor's).
  const overLines = rows.filter((r) => rowInStates(r, ['over'], [spanFrom, spanTo])).length;
  const missedLines = rows.filter((r) => rowInStates(r, ['missed'], [spanFrom, spanTo])).length;
  // 10/27 (Neil, item 07): the completeness check - gaps for the entities and
  // the period picked (not the search or the column filters); a click on one
  // shows its line, clearing the quick filters that hide it.
  const [completeOpen, setCompleteOpen] = useState(false);
  const [completeNote, setCompleteNote] = useState('');
  const [focus, setFocus] = useState(null);
  const gaps = useMemo(() => mreGaps(data?.rows), [data]);
  const pickGap = (g) => {
    setCompleteNote('');
    const r = (data?.rows || []).find((x) => x.line.id === g.id);
    if (r && !rows.some((x) => x.line.id === g.id)) {
      setQ('');
      setCategory('');
      setStates([]);
      setEndedOnly(false);
      clearTyped();
      if (!r.paidTotal && !r.expectedYear) setShowZero(true);
      if (r.vendorInactive && !showInactive) setPrefs({ mreShowInactive: true });
    }
    setFocus((f) => ({ id: g.id, n: (f?.n || 0) + 1 }));
  };

  // 12/02/2026 (Neil): Exceptions - the months that are off for the entities
  // and the period picked, sorted by what there is to do (mreExceptionsModel.js).
  // The count on the button is the months that need a person.
  const [excOpen, setExcOpen] = useState(false);
  const [excBusy, setExcBusy] = useState(false);
  const [excSaid, setExcSaid] = useState({ status: '', error: '' });
  const [tasking, setTasking] = useState(null);       // { entry, defaults } - New Task, filled in
  const asOf = data?.asOf || '';
  const exceptions = useMemo(() => buildExceptions(data?.rows, { span: [spanFrom, spanTo], asOf }), [data, spanFrom, spanTo, asOf]);
  const notesSummary = useMemo(() => summarizeNotes(data?.rows, { span: [spanFrom, spanTo], exceptions }), [data, spanFrom, spanTo, exceptions]);
  const keepNotes = (res) => setMonthNotes((list) => mergeMonthNotes(list, res));
  const said = (status = '', err = '') => setExcSaid({ status, error: err });
  const working = (work, done) => {
    setExcBusy(true);
    said();
    return work.then((res) => { said(done(res) || ''); return res; })
      .catch((e) => { said('', e?.message || 'Could not save.'); throw e; })
      .finally(() => setExcBusy(false));
  };
  const nameOf = (entry) => entry.line.vendorName || entry.line.vendorId;
  const saveNote = (lineId, body) => api.saveMreMonthNote(lineId, body).then(keepNotes);
  // Reads as reviewed at once and is saved behind; refused, the months are back as they were.
  const reviews = useRef(Promise.resolve());
  const reviewEntry = (entry, reviewed) => {
    const asked = entry.items.map((i) => i.month);
    const was = monthNotes.filter((n) => n.lineId === entry.id && asked.includes(n.month));
    const now = new Date().toISOString();
    keepNotes({ lineId: entry.id, asked, months: entry.items.map((i) => ({
      lineId: entry.id, month: i.month, reason: '', note: '', noteBy: '', noteAt: '', taskId: '', task: null, ...was.find((n) => n.month === i.month),
      ...(reviewed ? { reviewedBy: 'you', reviewedAt: now, reviewedPaid: i.posted } : { reviewedBy: '', reviewedAt: '', reviewedPaid: null }) })) });
    said(`${nameOf(entry)}: ${reviewed ? 'marked reviewed' : 'back to review'}.`);
    reviews.current = reviews.current.then(() => api.reviewMreMonths(entry.id, entry.items.map((i) => ({ month: i.month, paid: i.posted })), reviewed)).then(keepNotes)
      .catch((e) => { keepNotes({ lineId: entry.id, asked, months: was }); said('', `${nameOf(entry)}: ${e?.message || 'Could not save.'}`); });
    return reviews.current;
  };
  const fixEntry = (entry) => working(
    api.fixMreLine(entry.id, fixBody(entry.fix)).then((line) => { savedLine(line); return line; }),
    () => `${nameOf(entry)}: the line is updated. Its months are read again.`).catch(() => {});
  const startTask = (entry) => {
    setExcBusy(true);
    said();
    (api.getMreAssignees ? api.getMreAssignees(entry.id) : Promise.resolve({ emails: [] })).catch(() => ({ emails: [] }))
      .then((d) => setTasking({ entry, defaults: taskDefaults(entry, { assignees: d?.emails || [] }) }))
      .finally(() => setExcBusy(false));
  };
  const taskMade = (task) => {
    const entry = tasking?.entry;
    if (!entry || !task?.id) return;
    api.setMreMonthTask(entry.id, entry.items.map((i) => i.month), task.id).then(keepNotes)
      .then(() => said(`${nameOf(entry)}: the task is made and kept on the month.`))
      .catch((e) => said('', e?.message || 'The task was made, but it could not be kept on the month.'));
  };
  const openMonth = (entry, item) => {
    setExcOpen(false);
    setLines({ line: entry.line, ...monthRange(item.month), title: monthLabel(item.month), month: item.month, back: true });
  };
  const backToExceptions = () => { setLines(null); setExcOpen(true); };
  const exportExceptions = () => {
    if (busy) return;
    setBusy('exceptions');
    linesFile(exceptionsTable(exceptions, { title: 'Expense Roll Exceptions', period: periodLabel, subtitle: `${entityLabel} · ${periodLabel} · ${formatDate(asOf || iso(new Date()))}`, formatDate, frequencyLabel }), 'excel')
      .then((file) => downloadBlob(file.name, file))
      .catch((e) => said('', e?.message || 'Could not export.'))
      .finally(() => setBusy(''));
  };
  // The month open in the side panel, as the grid reads it now.
  const monthOpen = useMemo(() => {
    if (!lines?.month) return null;
    const row = (data?.rows || []).find((r) => r.line.id === lines.line.id);
    const cell = row?.months?.find((c) => c?.month === lines.month) || null;
    if (!row || !cell) return null;
    const items = lineItems(row, { span: [0, 11], thisMonth: (asOf || iso(new Date())).slice(0, 7) });
    const item = items.find((i) => i.month === lines.month) || null;
    return { row, cell, item, others: items.filter((i) => i.month !== lines.month && !i.reviewed) };
  }, [lines, data, asOf]);

  return (
    <AsyncSection loading={data === null} skeleton={<SkeletonBlocks count={4} />}>
      <div style={{ display: 'grid', gap: 10 }}>
        {/* Item 02, round 3 (UI test 10/24: two lines at 1366 / 1440 once View
            and Filters joined): the search is an icon until used, Category
            as wide as its choice; into More first Customize, Columns and
            Settings, then Category, then Refresh, then Entities. Export sits at the far right. */}
        <ControlBar style={{ ...card, padding: '8px 10px' }} trailing={(
          <ExportMenu disabled={!rows.length} items={[
              { key: 'excel', label: 'Excel', hint: 'Every line, months as columns, live totals', onPick: () => exportAs('excel'), busy: busy === 'excel' },
              { key: 'csv', label: 'CSV', hint: 'Plain values, one row per line', onPick: () => exportAs('csv'), busy: busy === 'csv' },
              { key: 'pdf', label: 'PDF', hint: 'Landscape, banded, page numbers', onPick: () => exportAs('pdf'), busy: busy === 'pdf' },
              { key: 'email', group: 'send', label: 'Email...', hint: 'From your own mailbox, the grid attached', Icon: Mail, onPick: () => setSending('email') },
              { key: 'egnyte', group: 'send', label: 'Save to Files...', hint: 'Into a folder in Files, named as you like', Icon: FolderUp, onPick: () => setSending('egnyte') },
            ]} />
        )}>
          {/* One order on every toolbar (step 2 of the 12/06 plan): the period, then the entities. */}
          <PeriodPicker year={year} onYear={setYear} period={period} onPeriod={setPeriod} custom={custom} onCustom={setCustom2} />
          <BarMore level={5} active={picked.length ? 1 : 0}>
          <EntitiesPicker entities={entities} value={picked} onChange={setPicked} limited={limited} showHistorical={customize.showHistorical} />
          </BarMore>
          <BarSearch value={q} onChange={setQ} label="Search a vendor" placeholder="Search a vendor" width={220} />
          <BarMore level={2} active={category ? 1 : 0}>
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category" title={CATEGORIES.find((c) => c.key === category)?.label || 'All Categories'}
            style={{ ...control, ...fitSelect(CATEGORIES.find((c) => c.key === category)?.label || 'All Categories', { max: 220, base: 'All Categories' }) }}>
            <option value="">All Categories</option>
            {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
          </BarMore>
          <TableViewBar view={view} />
          <div className="acct-bar-end">
            {/* Gaps are not a change: More's count is what the person changed (UI test 10/27: "More (1 changed)" from gaps alone). */}
            <BarMore level={3}>
            <ExceptionsButton count={exceptions.toReview} fix={exceptions.counts.fix} open={excOpen} onClick={() => { setExcOpen((o) => !o); setCompleteOpen(false); setLines(null); said(); }} />
            </BarMore>
            <BarMore level={3}>
            <CompletenessButton count={gapCount(gaps)} open={completeOpen} onClick={() => { setCompleteOpen((o) => !o); setExcOpen(false); }} />
            </BarMore>
            <BarMore level={4}>
            <SyncButton onSync={ts.sync} busy={loading && !!data} syncedAt={ts.syncedAt} />
            </BarMore>
            <BarMore level={1} active={showEnded || showInactive || extra.length ? 1 : 0}>
            <CustomizeButton {...customize} showZero={showZero} onShowZero={setShowZero} active={showEnded || showInactive || !!extra.length}>
              <Toggle checked={showEnded} onChange={(v) => setPrefs({ mreShowEnded: v })} title="Show Ended"
                hint="Recurring expenses that have stopped. They keep their history; nothing is deleted." />
              <Toggle checked={showInactive} onChange={(v) => setPrefs({ mreShowInactive: v })} title="Show Inactive Vendors"
                hint="Lines whose vendor Intacct marks inactive." />
              {OPTIONAL_COLUMNS.map(([k, l, pref]) => (
                <Toggle key={k} checked={!!prefs[pref]} onChange={(v) => setPrefs({ [pref]: v })} title={`Show ${l}`}
                  hint={k === 'variancePct' ? 'How far a paid month may be from expected and still count as Paid.' : `The ${l.toLowerCase()} kept on each line, as a column.`} />
              ))}
            </CustomizeButton>
            </BarMore>
            {canDelete && <BarMore level={1}><RecurringSettingsButton onChecked={load} recheck={recheck} /></BarMore>}
            {canEdit && (
              <AddMenu ariaLabel="New Recurring Expense" items={[
                { key: 'manual', label: 'Recurring Expense', hint: 'One vendor, accounts and amount by hand', Icon: Pencil, onPick: () => setEditing(blankLine(picked[0], entities)) },
              ]} />
            )}
          </div>
        </ControlBar>

        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 13, fontVariantNumeric: 'tabular-nums', padding: '0 4px' }}>
          <span style={{ color: 'var(--text-muted)' }}>{periodLabel}</span>
          <span>Expected to Date <strong><ExplainFigure label="Expected to Date" onOpen={stripOpen('expected')}><Amount value={sum.expectedToDate} /></ExplainFigure></strong></span>
          <span>Paid to Date <strong><ExplainFigure label="Paid to Date" onOpen={stripOpen('paid')}><Amount value={sum.paidToDate} /></ExplainFigure></strong></span>
          <span>Balance <strong style={{ color: sum.balance > 0.5 ? 'var(--bad-fg, #dc2626)' : undefined }}><ExplainFigure label="Balance" onOpen={stripOpen('balance')}><Amount value={sum.balance} /></ExplainFigure></strong></span>
          <CountFilters over={overLines} missed={missedLines} ended={possiblyEnded} states={states} endedOnly={endedOnly}
            onStates={setStates} onEnded={setEndedOnly} />
          <RecheckStatus recheck={recheck} />
          <Legend value={states} onChange={setStates} />
        </div>

        {error && <div style={bad}>{error}</div>}
        {data?.warning && (
          <div style={{ ...card, padding: '8px 12px', borderColor: 'var(--warn-fg)', display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, color: 'var(--warn-fg)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />{data.warning}
          </div>
        )}
        {sent && (
          <div role="status" style={{ ...card, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>
            <span style={{ flex: 1 }}>{sent.text}{sent.url && <> <a href={sent.url} target="_blank" rel="noreferrer">Open the File</a></>}</span>
            <button type="button" onClick={() => setSent(null)} aria-label="Dismiss" style={icon}><X size={14} /></button>
          </div>
        )}

        <UntrackedRecurring kind="mre" load={api.getMreCoverage} reloadKey={(data?.rows || []).length} canEdit={canEdit}
          onAdd={(r) => setEditing(untrackedLine(r, entities))} />

        {loading && !data?.rows?.length ? <SkeletonBlocks count={4} /> : !rows.length && !filtering && !view.count ? (
          <div style={{ ...card, padding: '18px 16px', fontSize: 14, color: 'var(--text-secondary)', display: 'grid', gap: 6 }}>
            <strong style={{ color: 'var(--text-primary)' }}>{(data?.rows || []).length ? 'Nothing matches these filters.' : 'No recurring expenses yet.'}</strong>
            <span>
              {(data?.rows || []).length
                ? `${hidden} ${hidden === 1 ? 'line is' : 'lines are'} hidden by the search, the category, the legend${states.length ? ` (${states.map((k) => STATUS[k].label).join(', ')})` : ''}${endedOnly ? ', Possibly Ended' : ''} or Customize (ended lines, inactive vendors, lines with nothing this year).`
                : canEdit ? 'Use + New to add one: the vendor, the expense accounts it posts to and the amount expected.' : 'Someone with edit access to Accounting adds them.'}
            </span>
          </div>
        ) : (
          <Grid view={view} filterColumns={filterColumns} typed={typed} onTyped={setTyped} onClearTyped={filtering ? clearTyped : null}
            rows={rows} totals={data?.totals || []} year={year} density={density} loading={loading} canEdit={canEdit} span={span}
            pageSize={customize.pageSize} pageKey={[year, picked, q, category, showEnded, showInactive, showZero, statesKey, period, spanFrom, spanTo, JSON.stringify(view.state), JSON.stringify(typed)]} onLines={openLines} onExplain={explain}
            focus={focus} onMissing={() => setCompleteNote("That line is hidden by the table view's filters. Clear them in the bar to see it.")}
            onEdit={(l) => setEditing(l)} onNotes={(id, notes) => api.setMreNotes(id, notes).then((line) => setData((d) => ({ ...d, rows: d.rows.map((r) => (r.line.id === id ? { ...r, line } : r)) })))} />
        )}
      </div>

      {editing && (
        <LineEditor line={editing} entities={entities} canDelete={canDelete} onClose={() => setEditing(null)}
          onSaved={savedLine} />
      )}
      {explainPanel}
      {lines && (
        <MreLines key={`${lines.line.id}|${lines.from}|${lines.to}`} {...lines} onClose={closeLines}>
          {monthOpen && (
            <MonthNotePanel line={lines.line} month={lines.month} cell={monthOpen.cell} note={monthOpen.cell.note || null} others={monthOpen.others}
              statusText={STATUS[monthOpen.cell.status] ? monthTitle(monthOpen.cell, STATUS[monthOpen.cell.status].label) : ''}
              canEdit={canEdit} canTask={!!monthOpen.item} onBack={lines.back ? backToExceptions : null}
              onSave={(body) => saveNote(lines.line.id, body)}
              onTask={() => startTask({ id: lines.line.id, line: lines.line, row: monthOpen.row, items: [monthOpen.item], insight: '' })} />
          )}
        </MreLines>
      )}
      {excOpen && (
        <ExceptionsPanel caption={`Expense Roll · ${entityLabel} · ${periodLabel}`} ex={exceptions} summary={notesSummary} canEdit={canEdit} busy={excBusy || busy === 'exceptions'}
          status={excSaid.status} error={excSaid.error} notesError={notesError}
          onMonth={openMonth} onShow={(e) => pickGap({ id: e.id })} onNote={(e, body) => saveNote(e.id, body)} onReview={reviewEntry} onTask={startTask}
          onFix={fixEntry} onEdit={(e) => setEditing(e.line)} onExport={exportExceptions} onClose={() => setExcOpen(false)} />
      )}
      {tasking && <TaskComposer defaults={tasking.defaults} onClose={() => setTasking(null)} onCreated={taskMade} />}
      {completeOpen && (
        <CompletenessPanel caption={`Expense Roll · ${entityLabel} · ${periodLabel}`} groups={gaps} note={completeNote} onPick={pickGap} onClose={() => setCompleteOpen(false)}
          rule="A gap is a line with no expected amount, or no frequency (a Custom frequency without its number of months runs every month until it is set). Ended lines are left out. A month that reads Missed is under Exceptions." />
      )}
      {sending && (
        <SendReportDialog mode={sending} title={`Expense Roll ${year}`} baseName={`Expense Roll - ${year}`} what="lines"
          makeFile={async (format, name) => linesFile(table(), format, name)}
          onClose={() => setSending(null)} onDone={(text, url) => { setSending(null); setSent({ text, url }); }} />
      )}
    </AsyncSection>
  );
}

function Toggle({ checked, onChange, title, hint }) {
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer' }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2 }} />
      <span>{title}<span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{hint}</span></span>
    </label>
  );
}

// The counts in the summary line are filters (Neil, 12/02/2026: "76 lines with
// a missed month ... 5 possibly ended these are not clickable or filter able
// needs to be easier and functional"). A click shows only those lines, a second
// click or Show All brings every line back. Over and Missed are the legend's
// own filter (one filter, two ways in - the chips follow); Possibly Ended is a
// flag on the line. A count at zero is not shown unless it is the one picked.
const countLink = (on, color) => ({ border: 'none', background: 'none', padding: 0, font: 'inherit', cursor: 'pointer', color: color || 'inherit',
  textDecoration: 'underline', textUnderlineOffset: 3, fontWeight: on ? 700 : 400 });
function CountFilters({ over, missed, ended, states, endedOnly, onStates, onEnded }) {
  const only = (k) => states.length === 1 && states[0] === k && !endedOnly;
  const pick = (k) => { onEnded(false); onStates(only(k) ? [] : [k]); };
  const lines = (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'line' : 'lines'}`;
  const endedOn = endedOnly && !states.length;
  return (
    <>
      {(over > 0 || only('over')) && (
        <button type="button" data-testid="over-count" aria-pressed={only('over')} onClick={() => pick('over')} style={countLink(only('over'), 'var(--bad-fg, #dc2626)')}
          title={only('over') ? 'Showing the lines with a month over - click to show every line again' : 'Show only the lines with a month over'}>{lines(over)} with a month over</button>
      )}
      {(missed > 0 || only('missed')) && (
        <button type="button" data-testid="missed-count" aria-pressed={only('missed')} onClick={() => pick('missed')} style={countLink(only('missed'))}
          title={only('missed') ? 'Showing the lines with a missed month - click to show every line again' : 'Show only the lines with a missed month'}>{lines(missed)} with a missed month</button>
      )}
      {(ended > 0 || endedOn) && (
        <button type="button" data-testid="possibly-ended-count" aria-pressed={endedOn} onClick={() => { onStates([]); onEnded(!endedOn); }} style={countLink(endedOn)}
          title={endedOn ? 'Showing the lines flagged Possibly Ended - click to show every line again' : 'Show only the lines flagged Possibly Ended'}>{ended.toLocaleString('en-US')} Possibly Ended</button>
      )}
      {(states.length > 0 || endedOnly) && (
        <button type="button" onClick={() => { onStates([]); onEnded(false); }} style={{ ...countLink(false, 'var(--text-muted)') }}>Show All</button>
      )}
    </>
  );
}

// The legend, each chip a toggle (10/27 call, item 07; MRI's StateFilter):
// several at once, Clear beside them once one is on.
function Legend({ value = [], onChange }) {
  const on = new Set(value);
  const toggle = (k) => { const n = new Set(on); if (n.has(k)) n.delete(k); else n.add(k); onChange(LEGEND.filter((x) => n.has(x))); };
  return (
    <span role="group" aria-label="Legend - show lines with a month that is" style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      {LEGEND.map((k) => {
        const picked = on.has(k);
        return (
          <button key={k} type="button" aria-pressed={picked} onClick={() => toggle(k)}
            title={picked ? `Showing lines with a ${STATUS[k].label} month - click to show every line again` : `Show only the lines with a ${STATUS[k].label} month in the months shown`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 3, font: 'inherit', fontSize: 11, fontWeight: 700, color: STATUS[k].fg, background: STATUS[k].bg, cursor: 'pointer', borderRadius: 999, padding: '0 8px', lineHeight: '18px',
              border: picked ? '1px solid var(--wk-brand, #2b45e1)' : k === 'upcoming' ? '1px dashed var(--border-color)' : '1px solid transparent', boxShadow: picked ? '0 0 0 1px var(--wk-brand, #2b45e1)' : 'none' }}>
            {picked && <Check size={11} aria-hidden="true" />}{STATUS[k].label}
          </button>
        );
      })}
      {value.length > 0 && (
        <button type="button" onClick={() => onChange([])} aria-label="Clear the legend filter"
          style={{ border: 'none', background: 'none', padding: '0 2px', font: 'inherit', fontSize: 12, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer' }}>Clear</button>
      )}
    </span>
  );
}

// The grid (Oct 7, item 32: resizable columns, saved per viewer). 10/23
// meeting, item 01: its headings are the standard view's - a click opens the
// menu (sort, filter, width, move, hide), the funnel a value list - and the
// columns, the filter boxes under them and the Total Paid line follow the
// view's order; the Vendor column stays pinned first.
function Grid({ view, filterColumns = [], typed = {}, onTyped = null, onClearTyped = null, rows, totals, year, density, loading, canEdit, onEdit, onNotes, pageSize = 0, pageKey = '', onLines = null, onExplain = null, span = [0, 11], focus = null, onMissing = null }) {
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);
  const [from, to] = span;
  const idx = MONTHS.map((_m, i) => i).slice(from, to + 1);
  const range = { from: `${year}-${String(from + 1).padStart(2, '0')}-01`, to: monthRange(`${year}-${String(to + 1).padStart(2, '0')}`).to };
  const py = DENSITIES.find((d) => d.key === density)?.py || '5px';
  // A width the person dragged, else the default (10/27 call, items 04 / 05).
  const w = (k) => view.manualWidth(k) || defaultWidth(k);
  const month = (k) => /^m\d+$/.test(k);
  // Rows per Page: this page's lines; the Total Paid row adds up every line.
  const paged = usePaged(rows, pageSize, pageKey);
  useJumpToRow(focus, rows, (r) => r.line.id, paged, pageSize, onMissing);
  const totalPaid = rows.reduce((s, r) => s + spanFigures(r, span).paid, 0);
  const totalBalance = rows.reduce((s, r) => s + spanFigures(r, span).balance, 0);
  const monthPaid = Object.fromEntries(idx.map((i) => [i, rows.reduce((s, r) => s + (r.months[i]?.paid || 0), 0)]));
  const head = (c) => {
    const num = c.type === 'amount';
    if (c.key === 'vendor') return <ViewHead key={c.key} view={view} col={c} aria-label={c.label} className="acct-label acct-head" style={headStyle(w(c.key), { position: 'sticky', left: 0 })} />;
    if (c.key === 'total') return <ViewHead key={c.key} view={view} col={c} aria-label={c.label} className="acct-num" title="Paid in the months shown" style={headStyle(w(c.key), { fontWeight: 800 })} />;
    if (c.key === 'balance') return <ViewHead key={c.key} view={view} col={c} aria-label={c.label} className="acct-num" title="Expected less paid, in the months shown that are over" style={headStyle(w(c.key))} />;
    if (c.key === 'notes') return <ViewHead key={c.key} view={view} col={c} aria-label={c.label} style={headStyle(w(c.key), { minWidth: w(c.key) || 180 })} />;
    return <ViewHead key={c.key} view={view} col={c} aria-label={c.label} className={[num ? 'acct-num' : '', month(c.key) ? 'mre-m' : c.key === 'expected' ? 'mre-x' : ''].filter(Boolean).join(' ') || undefined} style={headStyle(w(c.key))} />;
  };
  return (
    // 10/23 meeting, item 05: the grid scrolls inside a box that ends in the window.
    <div className="acct-report-wrap acct-scroll-box acct-fit" ref={setBox} data-testid="mre-box" style={{ opacity: loading ? 0.6 : 1, ...fit }}>
      <table className="acct-report mre-grid" style={{ '--acct-row-py': py }} aria-label={`Recurring expenses ${year}`}>
        {/* The headings and the filter boxes stick as one block (mre-grid in
            style.css); the Vendor heading also stays pinned on the left. */}
        <thead>
          <tr>{view.columns.map(head)}</tr>
          {onTyped && (
            <ColumnFilterRow columns={view.columns} filterColumns={filterColumns} typed={typed} onChange={onTyped}
              cellProps={(col) => ({ className: col.key === 'vendor' ? 'acct-head' : month(col.key) ? 'mre-m' : col.key === 'expected' ? 'mre-x' : undefined })} />
          )}
        </thead>
        <tbody>
          {!rows.length && <ColumnFiltersEmpty colSpan={view.columns.length} onClear={onClearTyped} />}
          {paged.rows.map((r) => {
            const f = spanFigures(r, span);
            const months = Object.fromEntries(idx.map((i) => {
              const c = r.months[i];
              // 12/02/2026: every month opens - its ledger lines when something posted, and its note either way.
              return [`m${i}`, c ? <MonthCell cell={c} width={w(`m${i}`)} canEdit={canEdit} onOpen={onLines ? () => onLines({ line: r.line, ...monthRange(c.month), title: monthLabel(c.month), month: c.month }) : null} /> : <td />];
            }));
            const optional = Object.fromEntries(OPTIONAL_COLUMNS.map(([k]) => [k, (
              <td className={k === 'variancePct' ? 'acct-num' : undefined} title={optionalValue(r.line, k)}
                style={w(k) ? cellStyle(w(k)) : { maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>{optionalValue(r.line, k)}</td>
            )]));
            return (
              <tr key={r.line.id} data-row-id={r.line.id}>
                {viewCells(view, {
                  // The name on the first line, the code and the chips underneath (10/27 call, item 04).
                  vendor: (
                    <td className="acct-label" style={cellStyle(w('vendor'), nameWrap)}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                        <VendorName id={r.line.vendorId} name={r.line.vendorName} />
                        {r.line.egnyteUrl && <a href={r.line.egnyteUrl} target="_blank" rel="noreferrer" aria-label={`Documents of ${r.line.vendorName} in Egnyte`} title={`Documents: ${r.line.egnyteFolder}`} style={{ display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }}><FolderOpen size={13} /></a>}
                        {canEdit && <button type="button" style={{ ...icon, padding: 2, flexShrink: 0 }} onClick={() => onEdit(r.line)} aria-label={`Edit ${r.line.vendorName}`} title="Edit"><Pencil size={12} /></button>}
                      </span>
                      <span className="mre-sub" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {r.line.vendorId && r.line.vendorId !== r.line.vendorName && <span data-testid="vendor-code">{r.line.vendorId}</span>}
                        {r.line.status === 'ended' && <Chip text="Ended" />}
                        {r.vendorInactive && <Chip text="Inactive" />}
                        <PossiblyEndedChip flag={r.line.possiblyEnded} kind="mre" />
                      </span>
                      <CoverCaption row={r} />
                      {driftText(r.drift) && (
                        <span data-testid="amount-drift" title={`The last ${r.drift.months} months each posted ${formatAmount(r.drift.amount)}; the line expects ${formatAmount(r.drift.expected)}.`}
                          style={{ display: 'block', fontSize: 11, fontWeight: 500, lineHeight: 1.35, color: 'var(--warn-fg)', whiteSpace: 'normal' }}>
                          {driftText(r.drift)}
                          {canEdit && <>{' '}<button type="button" onClick={() => onEdit(withDrift(r.line, r.drift))} aria-label={`Update the amount for ${r.line.vendorName}`}
                            style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 700, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', whiteSpace: 'nowrap' }}>Update Amount</button></>}
                        </span>
                      )}
                    </td>
                  ),
                  entity: (
                    <td title={`${r.line.entityName} (${r.line.entityCode})`} style={cellStyle(w('entity'))}>
                      <span className="mre-main">{r.line.entityName || r.line.entityCode}</span>
                      {r.line.entityCode && r.line.entityName && <span className="mre-sub" data-testid="entity-code">{r.line.entityCode}</span>}
                    </td>
                  ),
                  category: <td style={cellStyle(w('category'))} title={CATEGORY[r.line.category] || 'Other'}>{CATEGORY[r.line.category] || 'Other'}</td>,
                  ...optional,
                  expected: (
                    <td className="acct-num mre-x" style={cellStyle(w('expected'))} title={`${frequencyLabel(r.line)} from ${formatDate(r.line.startDate) || 'the start'}${r.line.endDate ? ` to ${formatDate(r.line.endDate)}` : ''}${r.line.variancePct ? `; paid within ${r.line.variancePct}% counts as Paid` : ''}`}>
                      {onExplain
                        ? <ExplainFigure label={`${r.line.vendorName} expected`} onOpen={() => onExplain(rowExpectedExplain(r, span, year, amountIn(r.line, thisMonthKey()).amount))}><Amount value={amountIn(r.line, thisMonthKey()).amount} /></ExplainFigure>
                        : <Amount value={amountIn(r.line, thisMonthKey()).amount} />}
                      <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{amountIn(r.line, thisMonthKey()).tenantPays ? 'Tenant Pays' : frequencyLabel(r.line)}</span>
                    </td>
                  ),
                  ...months,
                  total: (
                    <td className="acct-num" style={cellStyle(w('total'), { fontWeight: 700 })}>
                      {onLines && Math.abs(Number(f.paid) || 0) > 0.005
                        ? <button type="button" className="acct-drill" onClick={() => onLines({ line: r.line, ...range, title: from === 0 && to === 11 ? String(year) : `${MONTHS[from]}${to !== from ? ` - ${MONTHS[to]}` : ''} ${year}` })} aria-label={`Ledger lines behind ${r.line.vendorName}'s total for ${year}`} title="The ledger lines behind this total"><Amount value={f.paid} zero="dash" /></button>
                        : <Amount value={f.paid} zero="dash" />}
                    </td>
                  ),
                  balance: <td className="acct-num" style={cellStyle(w('balance'), { color: f.balance > 0.5 ? 'var(--bad-fg, #dc2626)' : undefined })} title="Expected less paid, to date">
                    {onExplain
                      ? <ExplainFigure label={`${r.line.vendorName} balance`} onOpen={() => onExplain(rowBalanceExplain(r, span, year))}><Amount value={f.balance} zero="dash" /></ExplainFigure>
                      : <Amount value={f.balance} zero="dash" />}
                  </td>,
                  notes: <td style={w('notes') ? cellStyle(w('notes'), { whiteSpace: 'normal' }) : { whiteSpace: 'normal', minWidth: 180 }}><NotesCell line={r.line} canEdit={canEdit} onSave={onNotes} /></td>,
                })}
              </tr>
            );
          })}
          <tr className="acct-grand">
            {viewCells(view, {
              vendor: <td className="acct-label">Total Paid</td>,
              ...Object.fromEntries(idx.map((i) => [`m${i}`, <td className="acct-num mre-m" style={cellStyle(w(`m${i}`))} title={`Paid ${formatAmount(monthPaid[i] || 0)}, expected ${formatAmount(totals[i]?.expected || 0)}`}>
                {onExplain ? <ExplainFigure label={`Total paid ${MONTHS[i]}`} lines onOpen={() => onExplain(monthPaidExplain(rows, i, year))}><Amount value={monthPaid[i]} zero="dash" /></ExplainFigure> : <Amount value={monthPaid[i]} zero="dash" />}
              </td>])),
              total: <td className="acct-num">{onExplain ? <ExplainFigure label="Total paid" lines onOpen={() => onExplain(totalPaidExplain(rows, span, year, (r) => spanFigures(r, span).paid))}><Amount value={totalPaid} zero="dash" /></ExplainFigure> : <Amount value={totalPaid} zero="dash" />}</td>,
              balance: <td className="acct-num">{onExplain ? <ExplainFigure label="Total balance" onOpen={() => onExplain(summaryExplain(rows, span, year, 'balance'))}><Amount value={totalBalance} zero="dash" /></ExplainFigure> : <Amount value={totalBalance} zero="dash" />}</td>,
            })}
          </tr>
        </tbody>
      </table>
      <Pager {...paged} />
    </div>
  );
}

/** The first and last day of a month key (YYYY-MM). */
function monthRange(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return { from: `${monthKey}-01`, to: `${monthKey}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
}

/** The ledger searches behind a line's figure: each expense account, for the vendor, in the entity. */
export function mreLinesQueries(line, from, to) {
  return (line.expenseAccounts || []).map((account) => ({ account, party_kind: 'vendor', party: line.vendorId, location: line.entityCode, from, to }));
}

// The ledger lines behind a paid month or a line's Total (Oct 7, item 33):
// what posted to the line's expense accounts for its vendor in the entity,
// each entry number opening the whole entry. Call of 10/27 (item 17): in the
// module's side panel with Open Full (LinesPanel, shared by the reports), the
// columns resizable, and Open in Reports for the same lines on the ledger.
function MreLines({ line, from, to, title, onClose, children = null }) {
  const queries = useMemo(() => mreLinesQueries(line, from, to), [line, from, to]);
  const accounts = line.expenseAccounts || [];
  return (
    <LinesPanel label={`${line.vendorName}, ${title}`} title={`${line.vendorName} - ${title}`} widthsKey="mre" queries={queries} onClose={onClose}
      caption={`Posted to ${accounts.join(', ')} for vendor ${line.vendorId} in ${line.entityName || line.entityCode}, ${formatDate(from)} - ${formatDate(to)}`}
      report={{ ...(accounts.length === 1 ? { account: accounts[0], accountName: '' } : {}), party: { kind: 'vendor', code: line.vendorId, name: line.vendorName }, from, to, entity: line.entityCode }}>
      {children}
    </LinesPanel>
  );
}

// "Covered May 2026 to Apr 2027" under the vendor (Neil, 12/02/2026): plain
// words in the row's own line, never a pill.
const COVER_TONE = { ok: 'var(--ok-fg, #15803d)', bad: 'var(--bad-fg, #dc2626)', muted: 'var(--text-muted)' };
function CoverCaption({ row }) {
  const cap = coverCaption(row);
  if (!cap) return null;
  return <span data-testid="cover-caption" title={cap.title} style={{ display: 'block', fontSize: 11, fontWeight: 500, lineHeight: 1.35, color: COVER_TONE[cap.tone], whiteSpace: 'normal' }}>{cap.text}</span>;
}

function Chip({ text }) {
  return <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: 999, padding: '0 6px', flexShrink: 0 }}>{text}</span>;
}

// A month with nothing posted still opens (its note); only a posted figure is
// underlined as a drill-down.
const plainOpen = { border: 'none', background: 'none', padding: 0, margin: 0, font: 'inherit', color: 'inherit', cursor: 'pointer' };
// The mark on a month that has a note (12/02/2026; 12/03/2026 Neil: "if anyone
// wants to see why something is higher or lower they can understand"): a
// folded corner at the cell's top right, the mark spreadsheet people already
// read as "there is a comment here" - in ink, not a status color, so it shows
// on a red, green or plain cell alike. Out of the flow on purpose - beside the
// figure it made the cell's contents wider than the column and the amount's
// end was cut off.
function NoteMark() {
  return <span data-testid="note-mark" className="mre-note-mark" aria-hidden="true" />;
}

// For an editor, a month with no note shows a small "add a note" glyph in the
// same corner while the pointer is on it (CSS: .mre-note-hint), so the cell
// says it can take one - no column added (Neil, 12/03/2026).
function NoteHint() {
  return <span data-testid="note-hint" className="mre-note-hint" aria-hidden="true"><MessageSquarePlus size={11} strokeWidth={2.25} /></span>;
}

// What was said about a month, on hover or focus: the reason, the words, who
// and when - so a reader understands the month without opening it.
function NoteCard({ anchor, open, setOpen, month, note, canEdit, onEnter, onLeave }) {
  const reason = note?.reason && REASON[note.reason] ? REASON[note.reason] : '';
  return (
    <PopoverPanel anchor={anchor} open={open} setOpen={setOpen} role="tooltip" aria-label={`Note on ${month}`} onMouseEnter={onEnter} onMouseLeave={onLeave}
      style={{ width: 280, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 12, display: 'grid', gap: 4, fontSize: 13, fontWeight: 400, fontStyle: 'normal', color: 'var(--text-primary)', textAlign: 'left', whiteSpace: 'normal' }}>
      <div style={{ fontWeight: 600 }}>Note on {month}</div>
      {reason && <div style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>{reason}</div>}
      {(note?.note || '').trim() && <div style={{ lineHeight: 1.45 }}>{note.note.trim()}</div>}
      {note?.noteBy && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{note.noteBy}{note.noteAt ? `, ${formatDate(note.noteAt)}` : ''}</div>}
      {canEdit && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Click the amount to change it.</div>}
    </PopoverPanel>
  );
}

function MonthCell({ cell, width, onOpen = null, canEdit = false }) {
  const st = STATUS[cell.status];
  const posted = Math.abs(Number(cell.paid) || 0) > 0.005;
  const said = noteLine(cell.note);
  const noted = said ? ` Note: ${said}` : '';
  const month = monthLabel(cell.month);
  const hint = canEdit && !!onOpen && !said;
  // A noted month's words are in its hover card, so the browser's own tooltip
  // does not repeat them; an editor's empty month says it takes a note.
  const tip = (text) => (said ? text : hint ? `${text} Click to add a note.` : text);
  const cs = (extra) => cellStyle(width, said || hint ? { ...extra, position: 'relative' } : extra);
  const ref = useRef(null);
  const timer = useRef(null);
  const [card, setCard] = useState(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  const showCard = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setCard(true), 250); };
  const hideCard = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setCard(false), 150); };
  const keepCard = () => clearTimeout(timer.current);
  const hover = said ? { ref, onMouseEnter: showCard, onMouseLeave: hideCard, onFocus: showCard, onBlur: hideCard } : {};
  const marks = <>{said && <NoteMark />}{hint && <NoteHint />}{said && <NoteCard anchor={ref} open={card} setOpen={setCard} month={month} note={cell.note} canEdit={canEdit && !!onOpen} onEnter={keepCard} onLeave={hideCard} />}</>;
  // What the cell shows, as the way into the month: its ledger lines when something posted, its note either way.
  const open = (shown, style = null) => (!onOpen ? <>{marks}{shown}</> : (
    <>{marks}<button type="button" className={posted ? 'acct-drill' : undefined} onClick={onOpen} aria-label={posted ? `Ledger lines for ${month}` : `Open ${month}`}
      style={posted ? style : { ...plainOpen, ...(style || {}) }}>{shown}</button></>
  ));
  if (cell.tenantPays && !posted) {
    // 11/18/2026 (Charmi): the tenant pays it this month - never expected, never Missed.
    return <td {...hover} className="acct-num mre-m" data-tenant-pays="true" title={tip(`${month}: the tenant pays this one.`)} aria-label={`${month}: the tenant pays this one.${noted}`} style={cs({ color: 'var(--text-muted)', fontSize: 11 })}>{open('Tenant Pays')}</td>;
  }
  if (!st) {
    // Not due this month; what was paid anyway still opens its lines.
    return (
      <td {...hover} className="acct-num mre-m" title={said || hint ? tip(`${month}.`) : undefined} aria-label={said ? `${month}.${noted}` : undefined} style={cs({ color: 'var(--text-muted)' })}>
        {open(<Amount value={cell.paid || 0} zero="dash" />)}
      </td>
    );
  }
  const title = tip(monthTitle(cell, st.label));
  const label = `${monthTitle(cell, st.label)}${noted}`;
  const nothingPosted = cell.status === 'missed' || (cell.status === 'covered' && !posted);
  if (cell.cover && cell.status === 'covered' && nothingPosted) {
    // Inside a covered period (12/02/2026): one quiet band across the months it
    // covers - lighter than a paid amount, no line between the months.
    return <td {...hover} className="acct-num mre-m" title={title} aria-label={label} data-status="covered" data-cover="true" style={cs({ background: 'rgba(21,128,61,0.07)', color: st.fg, fontWeight: 400, fontSize: 12 })}>{open('Covered')}</td>;
  }
  const over = cell.status === 'over';
  const shown = cell.status === 'missed' ? 'Missed' : nothingPosted ? 'Covered' : cell.status === 'upcoming' && !cell.paid ? <Amount value={cell.expected} zero="dash" />
    : over ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}><ArrowUp size={11} strokeWidth={2.75} aria-hidden="true" /><Amount value={cell.paid} zero="dash" /></span>
      : <Amount value={cell.paid} zero="dash" />;
  return (
    <td {...hover} className="acct-num mre-m" title={title} aria-label={label} data-status={cell.status}
      style={cs({ background: st.bg, color: st.fg, fontWeight: cell.status === 'paid' ? 500 : over ? 700 : 600, borderLeft: '1px solid var(--bg-card)', ...(cell.status === 'upcoming' ? { fontStyle: 'italic' } : {}) })}>
      {open(shown, { color: 'inherit', fontWeight: 'inherit', fontStyle: 'inherit' })}
    </td>
  );
}

function NotesCell({ line, canEdit, onSave }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(line.notes || '');
  const { value: shown, error, clear, put } = useRightAway(line.notes || '', { fail: 'Could not save the note.', what: `The note on ${line.vendorName || 'the line'}` });
  const open = useRef(false);                      // Enter closes the box, and the box closing is also a blur
  if (!canEdit) return <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{line.notes}</span>;
  if (!editing) {
    return (
      <button type="button" onClick={() => { open.current = true; setText(shown); setEditing(true); clear(); }} aria-label={`Notes for ${line.vendorName}`}
        style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 13, textAlign: 'left', cursor: 'text', color: shown ? 'var(--text-secondary)' : 'var(--text-muted)', width: '100%' }}>
        {shown || 'Add a Note'}
      </button>
    );
  }
  const save = () => {
    if (!open.current) return;
    open.current = false;
    setEditing(false);
    const next = (text || '').trim();
    if (next === shown) return;
    // Refused: the box is back with what was typed, and says why.
    put(next, () => onSave(line.id, next)).then((ok) => { if (!ok) { open.current = true; setEditing(true); } });
  };
  return (
    <div>
      <input type="text" value={text} autoFocus maxLength={1000} aria-label={`Notes for ${line.vendorName}`}
        onChange={(e) => setText(e.target.value)} onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') { open.current = false; setEditing(false); clear(); } }}
        style={{ ...control, width: '100%', height: 26 }} />
      {error && <div style={{ fontSize: 11, color: 'var(--bad-fg, #dc2626)' }}>{error}</div>}
    </div>
  );
}

// The vendor's card on hover or focus: name, phone, email, address - the
// records Accounting > Vendors & Customers reads. Read once per vendor.
const vendorCache = new Map();
function VendorName({ id, name }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(() => vendorCache.get(id) || null);
  const timer = useRef(null);
  const show = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setOpen(true);
      if (!vendorCache.has(id)) {
        const p = api.getMreVendor(id).then((d) => ({ loaded: true, ...d })).catch((e) => ({ loaded: true, error: e?.message || 'Could not read the vendor.' }));
        vendorCache.set(id, { loading: true });
        setState({ loading: true });
        p.then((d) => { vendorCache.set(id, d); setState(d); });
      } else {
        setState(vendorCache.get(id));
      }
    }, 250);
  };
  // A short grace period, so the pointer can travel onto the card (its email link).
  const hide = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(false), 150); };
  const keep = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  const v = state?.vendor;
  const addr = v ? [v.address?.line1, v.address?.line2, [v.address?.city, v.address?.state].filter(Boolean).join(', '), v.address?.zip].filter(Boolean).join(' ') : '';
  return (
    <span ref={ref} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} tabIndex={0}
      className="mre-name"
      style={{ minWidth: 0, fontWeight: 600, cursor: 'default', textDecoration: 'underline dotted var(--border-color)', textUnderlineOffset: 3 }}>
      {name || id}
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} role="tooltip" aria-label={`${name} contact`} onMouseEnter={keep} onMouseLeave={hide}
        style={{ width: 280, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 12, display: 'grid', gap: 6, fontSize: 13, fontWeight: 400, whiteSpace: 'normal' }}>
        <div style={{ fontWeight: 700 }}>{v?.displayName || v?.name || name}</div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Vendor {id}</div>
        {state?.loading && <SkeletonBlocks count={1} />}
        {state?.error && <div style={{ color: 'var(--bad-fg, #dc2626)' }}>{state.error}</div>}
        {state?.loaded && state.available === false && <div style={{ color: 'var(--text-muted)' }}>Contact details are not available yet - the accounting app needs its update.</div>}
        {state?.loaded && state.available !== false && !state.error && !v && <div style={{ color: 'var(--text-muted)' }}>No contact details on file for this vendor.</div>}
        {v && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><Phone size={12} style={{ color: 'var(--text-muted)' }} />{formatPhone(v.phone) || <span style={{ color: 'var(--text-muted)' }}>No phone</span>}</div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', wordBreak: 'break-all' }}><Mail size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />{v.email ? <a href={`mailto:${v.email}`}>{v.email}</a> : <span style={{ color: 'var(--text-muted)' }}>No email</span>}</div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}><MapPin size={12} style={{ color: 'var(--text-muted)', marginTop: 3, flexShrink: 0 }} />{addr || <span style={{ color: 'var(--text-muted)' }}>No address</span>}</div>
          </>
        )}
      </PopoverPanel>
    </span>
  );
}

/** A new line for an Untracked Recurring row, as the editor opens it: the
 *  vendor, entity and accounts the ledger shows, the typical month as the
 *  expected amount, from the first month it posted. Nothing is saved yet. */
export function untrackedLine(row, entities = []) {
  return { ...blankLine(row.entityCode, entities), entityName: row.entityName || '', vendorId: row.partyId, vendorName: row.partyName,
    expenseAccounts: (row.accounts || []).map((a) => a.accountNo), category: 'other', expectedAmount: Number(row.typical) || 0, startDate: `${row.firstMonth}-01` };
}

function blankLine(entityCode, entities) {
  const e = entities.find((x) => x.code === entityCode);
  return { id: '', entityCode: entityCode || '', entityName: e?.name || '', vendorId: '', vendorName: '', expenseAccounts: [], category: 'utilities', frequency: 'monthly',
    frequencyMonths: 0, variancePct: 0, accountNumber: '', accountDetails: '', contactInfo: '',
    expectedAmount: 0, startDate: `${iso(new Date()).slice(0, 7)}-01`, endDate: '', status: 'active', notes: '' };
}

// The vendor on a line (Oct 14, Priyanka: "Vendor list should have a drop
// down"): a searchable dropdown of the Intacct vendors, each with its number
// on the LEFT of the name. Typing filters the list; a pick fills number and
// name; anything typed that is not on the list is kept as it is (free text).
function VendorCombobox({ id, vendors, text, onText, onPick }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const [width, setWidth] = useState(0);
  const boxRef = useRef(null);
  const listRef = useRef(null);
  const shown = useMemo(() => matchVendors(vendors || [], text).slice(0, 200), [vendors, text]);
  const show = () => { setWidth(boxRef.current?.offsetWidth || 0); setOpen(true); };
  const pick = (v) => { onPick(v); setOpen(false); };
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, hi]);
  return (
    <div ref={boxRef} style={{ position: 'relative' }}>
      <input id={id} type="text" role="combobox" aria-expanded={open} aria-autocomplete="list" aria-controls={`${id}-list`} autoComplete="off"
        value={text} placeholder={vendors === null ? 'Loading vendors...' : 'Search a vendor by number or name'}
        onFocus={show} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => { onText(e.target.value); setHi(0); if (!open) show(); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) show(); else setHi((h) => Math.min(h + 1, Math.max(shown.length - 1, 0))); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter') { if (open && shown[hi]) { e.preventDefault(); pick(shown[hi]); } }
          else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
        }}
        style={{ ...control, width: '100%', paddingRight: 26 }} />
      <ChevronDown size={13} style={{ position: 'absolute', right: 9, top: 9, color: 'var(--text-muted)', pointerEvents: 'none' }} />
      <AnchoredMenu anchorRef={boxRef} open={open} onClose={() => setOpen(false)} role="listbox" id={`${id}-list`} aria-label="Vendors"
        style={{ width: Math.max(width, 300), maxHeight: 320, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 4 }}>
        <div ref={listRef}>
          {vendors === null ? <div style={{ padding: '7px 10px', fontSize: 13, color: 'var(--text-muted)' }}>Loading vendors...</div>
            : !shown.length ? <div style={{ padding: '7px 10px', fontSize: 13, color: 'var(--text-muted)' }}>{text.trim() ? 'No vendor matches - what you typed is kept as the vendor.' : 'No vendors on the ledger yet.'}</div>
              : shown.map((v, i) => (
                <button key={v.code} type="button" role="option" aria-selected={i === hi}
                  onMouseDown={(e) => { e.preventDefault(); pick(v); }} onMouseEnter={() => setHi(i)}
                  style={{ display: 'flex', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6, padding: '5px 8px', font: 'inherit', fontSize: 13, cursor: 'pointer', color: 'var(--text-primary)', background: i === hi ? 'var(--wk-brand-tint, #e8ecfd)' : 'none' }}>
                  <span className="acct-code" style={{ minWidth: 72, flexShrink: 0, marginRight: 0 }}>{v.code}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.name || v.code}</span>
                </button>
              ))}
        </div>
      </AnchoredMenu>
    </div>
  );
}

/** Amount Changes (Charmi, 11/18/2026: "a lot of times, mid year the contract
 *  and the rents can change, so we do not lose the previous history"): each
 *  change has the date it applies from; Paid by Tenant marks the months a
 *  tenant pays the bill (a rented property's tax) until the next amount. */
export function AmountChanges({ changes, onChange, label, control, hint }) {
  const [from, setFrom] = useState('');
  const [amount, setAmount] = useState(null);
  const [tenant, setTenant] = useState(false);
  const sorted = [...changes].sort((a, b) => (a.from || '').localeCompare(b.from || ''));
  const ok = !!from && (tenant || (amount != null && Number(amount) >= 0));
  const add = () => {
    if (!ok) return;
    const next = sorted.filter((c) => c.from !== from);
    next.push(tenant ? { from, tenantPays: true } : { from, amount: Number(amount) || 0 });
    onChange(next.sort((a, b) => a.from.localeCompare(b.from)));
    setFrom(''); setAmount(null); setTenant(false);
  };
  const link = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer' };
  return (
    <div data-testid="amount-changes">
      <span style={label}>Amount Changes</span>
      {sorted.length > 0 && (
        <div role="list" aria-label="Amount changes" style={{ display: 'grid', marginBottom: 6 }}>
          {sorted.map((c) => (
            <div key={c.from} role="listitem" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13 }}>
              <span style={{ flex: 1 }}>From {formatDate(c.from)}: {c.tenantPays ? 'Paid by Tenant' : <Amount value={c.amount} />}</span>
              <button type="button" style={link} onClick={() => onChange(sorted.filter((x) => x.from !== c.from))} aria-label={`Remove the change from ${formatDate(c.from)}`}>Remove</button>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ ...control, display: 'flex', alignItems: 'center', width: 150 }}><DateField value={from} onChange={(v) => setFrom(v || '')} placeholder="MM/DD/YYYY" title="Applies From" style={{ width: '100%' }} /></span>
        {!tenant && <AmountInput value={amount} onChange={(v) => setAmount(v)} aria-label="New amount" placeholder="New amount" style={{ ...control, width: 130, textAlign: 'left' }} />}
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={tenant} onChange={(e) => setTenant(e.target.checked)} /> Paid by Tenant
        </label>
        <button type="button" className="secondary-btn" disabled={!ok} onClick={add} style={{ fontSize: 12, height: 28, padding: '0 10px' }}>Add Change</button>
      </div>
      <span style={{ ...hint, display: 'block', marginTop: 4 }}>
        Months before the first change expect the Expected Amount above; a change applies from its month on. Paid by Tenant keeps the line on the sheet but never expects it or reads Missed, until the next amount change (when the tenant moves out).
      </span>
    </div>
  );
}

function LineEditor({ line, entities, canDelete, onClose, onSaved }) {
  const [l, setL] = useState(() => ({ ...line, accountsText: (line.expenseAccounts || []).join(', ') }));
  const [initial] = useState(() => JSON.stringify(l));
  const [vendors, setVendors] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (p) => setL((x) => ({ ...x, ...p }));
  // The MRI editors' rule (Neil, 10/14): Close or Escape with unsaved
  // changes asks Keep Editing / Discard Edits instead of losing the form.
  // Neil, 12/02/2026 ("if we click off the screen the window disappears I
  // don't want that happening"): a click outside never closes it - the window
  // nudges and its close button lights up (lib/usePopupNudge.js).
  const { nudge, popupClass, closeClass } = usePopupNudge();
  const dirty = JSON.stringify(l) !== initial;
  const [leaving, setLeaving] = useState(false);
  const live = useRef({ unsaved: false, leaving: false });
  useEffect(() => { live.current = { unsaved: dirty, leaving }; }, [dirty, leaving]);
  // isBypassing: the app-wide guard (lib/dialogGuard.js) already asked and this is its Discard.
  const tryClose = useCallback(() => { if (live.current.unsaved && !isBypassing()) setLeaving(true); else onClose(); }, [onClose]);
  useEffect(() => {
    api.getAccountingDimensionValues('vendor').then((d) => setVendors(d?.values || [])).catch(() => setVendors([]));
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key !== 'Escape') return; if (live.current.leaving) setLeaving(false); else tryClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tryClose]);
  const accounts = String(l.accountsText || '').split(',').map((x) => x.trim()).filter(Boolean);
  const customOk = l.frequency !== 'custom' || (Number(l.frequencyMonths) >= 1 && Number(l.frequencyMonths) <= CUSTOM_MAX_MONTHS);
  const missing = [!l.entityCode && 'Entity', !l.vendorId.trim() && 'Vendor', !accounts.length && 'Expense Accounts', !customOk && 'Every (Months)'].filter(Boolean);
  const ready = !missing.length;
  const body = () => ({
    entityCode: l.entityCode, entityName: entities.find((e) => e.code === l.entityCode)?.name || l.entityName || '', vendorId: l.vendorId.trim(), vendorName: l.vendorName.trim(),
    expenseAccounts: accounts, category: l.category, frequency: l.frequency, expectedAmount: Number(l.expectedAmount) || 0,
    frequencyMonths: l.frequency === 'custom' ? Math.floor(Number(l.frequencyMonths) || 0) : 0, variancePct: Number(l.variancePct) || 0,
    accountNumber: l.accountNumber || '', accountDetails: l.accountDetails || '', contactInfo: l.contactInfo || '',
    startDate: l.startDate || '', endDate: l.endDate || '', status: l.status, notes: l.notes || '',
    egnyteFolder: l.egnyteFolder || '',
    amountChanges: l.amountChanges || [],
  });
  const run = (work) => {
    setBusy(true);
    setError('');
    work.then((res) => onSaved(res)).catch((e) => { setError(e?.message || 'Could not save.'); setBusy(false); });
  };
  const save = () => { if (ready && !busy) run(l.id ? api.updateMreLine(l.id, body()) : api.createMreLine(body())); };
  // Oct 22 (Neil): Find Folder - the vendor's best-named Egnyte folders, to pick from.
  const [finding, setFinding] = useState(null);         // null | { busy } | { suggestions, root } | { error }
  const findFolder = () => {
    const name = (l.vendorName || l.vendorId || '').trim();
    if (!name) return;
    setFinding({ busy: true });
    // The line's entity (11/18): its own Vendors folder is looked in first.
    const entityName = entities.find((e) => e.code === l.entityCode)?.name || l.entityName || '';
    api.suggestMreEgnyteFolder(name, entityName.replace(/^\([A-Z]\)\s*/, ''))
      .then((d) => setFinding({ suggestions: d?.suggestions || [], root: d?.root || '' }))
      .catch((e) => setFinding({ error: e?.message || 'Could not search Egnyte.' }));
  };
  // Typed text: a vendor number or "number - name" on the list is that vendor; anything else is kept as typed.
  const typeVendor = (text) => {
    const t = text.trim().toLowerCase();
    const hit = t ? (vendors || []).find((v) => (v.code || '').toLowerCase() === t || vendorLabel(v.code, v.name).toLowerCase() === t) : null;
    set(hit ? { vendorText: text, vendorId: hit.code, vendorName: hit.name || hit.code } : { vendorText: text, vendorId: text.trim(), vendorName: '' });
  };
  const pickVendor = (v) => set({ vendorId: v.code, vendorName: v.name || v.code, vendorText: vendorLabel(v.code, v.name) });
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 };
  const hint = { fontSize: 11, color: 'var(--text-muted)' };
  const vendorText = l.vendorText ?? vendorLabel(l.vendorId, l.vendorName);
  const thisYear = Number((l.startDate || '').slice(0, 4)) > new Date().getFullYear() ? Number(l.startDate.slice(0, 4)) : new Date().getFullYear();
  const dueMonths = MONTHS.filter((_m, i) => dueInMonth({ ...l, status: 'active' }, thisYear, i + 1));
  return (
    <div className="modal-overlay" onClick={nudge} role="presentation">
      <div className={`modal-content nx-popup ${popupClass}`} role="dialog" aria-modal="true" aria-label={l.id ? 'Edit recurring expense' : 'Add recurring expense'} onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <h3 style={{ margin: 0 }}>{l.id ? 'Edit Recurring Expense' : 'Add Recurring Expense'}</h3>
          <button type="button" className={closeClass} onClick={tryClose} aria-label="Close" style={icon}><X size={18} /></button>
        </div>
        <div className="nx-fill" style={{ padding: '14px 24px 6px', display: 'grid', gap: 12, alignContent: 'start', overflowY: 'auto' }}>
          {error && <div style={bad}>{error}</div>}
          <div style={grid}>
            <div>
              <span style={label}>Entity</span>
              <EntityPicker entities={entities} value={l.entityCode || ''} onChange={(code) => set({ entityCode: code })} active={false} style={{ width: '100%', maxWidth: 'none' }} />
            </div>
            <div>
              <label style={label} htmlFor="mre-vendor">Vendor</label>
              <VendorCombobox id="mre-vendor" vendors={vendors} text={vendorText} onText={typeVendor} onPick={pickVendor} />
            </div>
          </div>
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-accounts">Expense Accounts</label>
              <input id="mre-accounts" type="text" value={l.accountsText} onChange={(e) => set({ accountsText: e.target.value })} placeholder="GL codes, e.g. 62100, 62110" style={{ ...control, width: '100%' }} />
            </div>
            <div>
              <label style={label} htmlFor="mre-category">Category</label>
              <select id="mre-category" value={l.category} onChange={(e) => set({ category: e.target.value })} style={{ ...control, width: '100%' }}>
                {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
          </div>
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-amount">Expected Amount</label>
              {/* Left in its box (10/27 call, item 08 - Charmi corrected herself: "move it to the left side"). */}
              <AmountInput id="mre-amount" value={l.expectedAmount} onChange={(v) => set({ expectedAmount: v ?? 0 })} style={{ ...control, width: '100%', textAlign: 'left' }} />
            </div>
            <div>
              <label style={label} htmlFor="mre-variance">Variance</label>
              <select id="mre-variance" value={Number(l.variancePct) || 0} onChange={(e) => set({ variancePct: Number(e.target.value) })} style={{ ...control, width: '100%' }}>
                {VARIANCES.map((v) => <option key={v} value={v}>{v}%</option>)}
              </select>
              <span style={hint}>A month paid within this much of expected counts as Paid.</span>
            </div>
          </div>
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-frequency">Frequency</label>
              <select id="mre-frequency" value={l.frequency} onChange={(e) => set({ frequency: e.target.value, ...(e.target.value === 'custom' && !(Number(l.frequencyMonths) >= 1) ? { frequencyMonths: 2 } : {}) })} style={{ ...control, width: '100%' }}>
                {Object.entries(FREQUENCY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              {PERIOD_HINT[l.frequency]
                ? <span style={hint}>{PERIOD_HINT[l.frequency]}</span>
                : l.frequency === 'custom' && customOk && stepMonths(l) >= 2
                  ? <span style={hint}>{customHint(stepMonths(l))}{l.startDate && dueMonths.length > 0 ? ` Until one posts, due in ${thisYear}: ${dueMonths.join(', ')}.` : ''}</span>
                  : l.startDate && dueMonths.length > 0 && dueMonths.length < 12 && <span style={hint}>Due in {thisYear}: {dueMonths.join(', ')}.</span>}
            </div>
            {l.frequency === 'custom' && (
              <div>
                <label style={label} htmlFor="mre-every">Every (Months)</label>
                <input id="mre-every" type="number" min={1} max={CUSTOM_MAX_MONTHS} step={1} value={l.frequencyMonths || ''} onChange={(e) => set({ frequencyMonths: e.target.value === '' ? '' : Math.floor(Number(e.target.value)) })}
                  style={{ ...control, width: '100%' }} />
                <span style={{ ...hint, color: customOk ? hint.color : 'var(--bad-fg, #dc2626)' }}>{customOk ? `Falls due every ${stepMonths(l)} ${stepMonths(l) === 1 ? 'month' : 'months'}.` : `Enter 1 to ${CUSTOM_MAX_MONTHS} months.`}</span>
              </div>
            )}
          </div>
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-start">Start</label>
              <span id="mre-start" style={{ ...control, width: '100%', display: 'flex', alignItems: 'center' }}><DateField value={l.startDate} onChange={(picked) => { const v = picked || ''; return set({ startDate: v }); }} placeholder="MM/DD/YYYY" title="Start" style={{ width: '100%' }} /></span>
              <span style={hint}>A bill that is not monthly is first due this month. After that, each payment sets when the next one is due.</span>
            </div>
            <div>
              <label style={label} htmlFor="mre-end">End</label>
              <span id="mre-end" style={{ ...control, width: '100%', display: 'flex', alignItems: 'center' }}><DateField value={l.endDate} onChange={(picked) => { const v = picked || ''; return set({ endDate: v }); }} placeholder="MM/DD/YYYY" title="End" style={{ width: '100%' }} /></span>
              <span style={hint}>Leave empty while it continues.</span>
            </div>
          </div>
          <AmountChanges changes={l.amountChanges || []} onChange={(amountChanges) => set({ amountChanges })} label={label} control={control} hint={hint} />
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-account-number">Account Number</label>
              <input id="mre-account-number" type="text" value={l.accountNumber || ''} maxLength={100} onChange={(e) => set({ accountNumber: e.target.value })} placeholder="Your account number with the vendor" style={{ ...control, width: '100%' }} />
            </div>
            <div>
              <label style={label} htmlFor="mre-status">Status</label>
              <select id="mre-status" value={l.status} onChange={(e) => set({ status: e.target.value })} style={{ ...control, width: '100%' }}>
                <option value="active">Active</option>
                <option value="ended">Ended</option>
              </select>
            </div>
          </div>
          <div style={grid}>
            <div>
              <label style={label} htmlFor="mre-account-details">Account Details</label>
              <textarea id="mre-account-details" value={l.accountDetails || ''} onChange={(e) => set({ accountDetails: e.target.value })} rows={2} maxLength={1000} placeholder="Service address, meter, plan, how it is paid" style={{ ...control, width: '100%', height: 'auto', padding: 8 }} />
            </div>
            <div>
              <label style={label} htmlFor="mre-contact">Contact Information</label>
              <textarea id="mre-contact" value={l.contactInfo || ''} onChange={(e) => set({ contactInfo: e.target.value })} rows={2} maxLength={1000} placeholder="Name, phone, email" style={{ ...control, width: '100%', height: 'auto', padding: 8 }} />
            </div>
          </div>
          <div>
            <EgnyteField id="mre-egnyte" labelText="Contract and Documents Folder (Egnyte)" value={l.egnyteFolder || ''} url={l.egnyteFolder && l.egnyteFolder === line.egnyteFolder ? line.egnyteUrl : null}
              onChange={(v) => set({ egnyteFolder: v })} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
              <button type="button" className="secondary-btn" onClick={findFolder} disabled={!(l.vendorName || l.vendorId) || finding?.busy}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, height: 28, padding: '0 10px' }}><FolderSearch size={13} /> {finding?.busy ? 'Finding...' : 'Find Folder'}</button>
              <span style={hint}>Looks for the vendor&apos;s folder by name{finding?.root ? ` under ${finding.root}` : ''} and in Egnyte&apos;s search. Pick one, or Browse, paste or Clear.</span>
            </div>
            {finding?.error && <div style={{ ...hint, color: 'var(--bad-fg, #dc2626)', marginTop: 4 }}>{finding.error}</div>}
            {finding?.suggestions && (finding.suggestions.length ? (
              <div role="list" aria-label="Suggested folders" style={{ display: 'grid', gap: 4, marginTop: 6 }}>
                {finding.suggestions.map((f) => (
                  <button key={f.path} type="button" role="listitem" onClick={() => { set({ egnyteFolder: f.path }); setFinding(null); }}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', border: '1px solid var(--border-color)', borderRadius: 8, padding: '5px 10px', background: 'var(--bg-card)', font: 'inherit', fontSize: 13, cursor: 'pointer', color: 'var(--text-primary)' }}>
                    <FolderOpen size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.path}>{f.path}</span>
                    <span style={{ ...hint, flexShrink: 0 }}>{f.score >= 1 ? 'Same Name' : f.score >= 0.85 ? 'Close Match' : 'Partial Match'}</span>
                  </button>
                ))}
              </div>
            ) : <div style={{ ...hint, marginTop: 4 }}>No folder named like this vendor was found. Browse for it, or set the vendor folders root in Settings.</div>)}
          </div>
          <div>
            <label style={label} htmlFor="mre-notes">Notes</label>
            <textarea id="mre-notes" value={l.notes} onChange={(e) => set({ notes: e.target.value })} rows={2} maxLength={1000} style={{ ...control, width: '100%', height: 'auto', padding: 8 }} />
          </div>
        </div>
        {leaving ? <LeaveConfirm onKeep={() => setLeaving(false)} onDiscard={onClose} /> : (
        <div className="modal-footer" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '10px 24px 16px' }}>
          {/* Press and hold (11/11/2026 Accounting pass, picture 10): one record, no second click. */}
          {l.id && canDelete && (
            <HoldButton size="sm" label="Delete" doneLabel="Deleted" disabled={busy} fallbackMessage="Delete this expense for good? A bill that stopped should be ended instead."
              onConfirm={() => api.deleteMreLine(l.id).then(() => onSaved({ deleted: l.id }))} />
          )}
          {l.id && l.status !== 'ended' && <button type="button" className="secondary-btn" disabled={busy} onClick={() => run(api.endMreLine(l.id, iso(new Date())))}>End Today</button>}
          <span style={{ flex: 1 }} />
          <StillNeeded missing={missing} />
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-btn" disabled={!ready || busy} onClick={save}>{busy ? 'Saving...' : 'Save'}</button>
        </div>
        )}
      </div>
    </div>
  );
}

// + Add -> From the Ledger: the scan runs on the server as a background job
// (polled every three seconds with "Reading the ledger... 40 of 253
// entities"), active leaf entities only - the picked ones, or every one the
// person may read.
//
// Oct 14: no longer on the + Add menu (Charmi: "Set up ledger option needs to
// be taken out from MRE"; Urmi: slow, and the count "keeps reducing back").
// Kept for the API and tests; its progress now never goes backward
// (steadyProgress) should it be reached again.
export function MreFromLedger({ entities = [], entityLabel = 'All Entities', onClose, onCreated, pollMs = POLL_MS }) {
  const [min, setMin] = useState(3);
  // The furthest progress seen per request; cleared by any final answer or error.
  const seen = useRef({});
  const steady = (key, work) => work
    .then((d) => { seen.current[key] = steadyProgress(seen.current[key], d); return seen.current[key]; })
    .catch((e) => { delete seen.current[key]; throw e; });
  const scan = useLedgerScan(() => steady(`${min}|${entities.join(',')}`, api.getMreProposals(min, entities)), [min, entities.join(',')], pollMs);
  const { progress, retry } = scan;
  // Oct 7 (Charmi: stuck at "133 of 142 entities" for 5+ minutes): the scan
  // has a time limit; what it could not read is listed with Retry for just those.
  const again = useScanRetry((codes) => steady(`retry|${min}|${codes.join(',')}`, api.getMreProposals(min, codes)), pollMs);
  const data = useMemo(() => mergeScans(scan.data, again.retries, (p) => `${p.entityCode}|${p.vendorId}`), [scan.data, again.retries]);
  const failed = data?.failed || [];
  const [error, setError] = useState(null);
  const [unticked, setUnticked] = useState(() => new Set());
  const [categories, setCategories] = useState({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const { nudge, popupClass, closeClass } = usePopupNudge();   // Neil, 12/02/2026: a click outside never closes it
  const shown = error || scan.error;
  const rows = data?.proposals || [];
  const cw = useColumnWidths('mre-from-ledger', {}, { min: 50 });
  const th = (key, label, style = null) => <th aria-label={label} style={headStyle(cw.width(key), style)}>{label}<ColumnResizer {...cw.resizer(key, label)} /></th>;
  const fresh = rows.filter((p) => p.status === 'new');
  const keyOf = (p) => `${p.entityCode}|${p.vendorId}`;
  const count = fresh.filter((p) => !unticked.has(keyOf(p))).length;
  const toggle = (k) => setUnticked((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const create = () => {
    const items = fresh.filter((p) => !unticked.has(keyOf(p))).map((p) => ({ entityCode: p.entityCode, vendorId: p.vendorId, category: categories[keyOf(p)] || p.category }));
    if (!items.length) return;
    setBusy(true);
    setError(null);
    api.createMreFromLedger({ items, min, entities: entities.join(',') || null })
      .then((r) => { setDone(r); setBusy(false); })
      .catch((e) => { setError(e); setBusy(false); });
  };
  return (
    <div className="modal-overlay" onClick={nudge} role="presentation">
      <div className={`modal-content nx-popup ${popupClass}`} role="dialog" aria-modal="true" aria-label="Add recurring expenses from the ledger" onClick={(e) => e.stopPropagation()} style={{ width: 'max(72vw, min(100%, 1080px))', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Add From the Ledger</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              Vendors who posted to an expense account at a stable amount in at least {min} of the last twelve months{data?.from ? ` (${monthLabel(data.from)} to ${monthLabel(data.to)})` : ''}, {entityLabel.toLowerCase().startsWith('all') ? 'every active entity you may read' : entityLabel}. The expected amount is the most common of the last three postings; debt service is left to Loans &amp; Financing.
            </div>
          </div>
          <button type="button" className={closeClass} onClick={onClose} aria-label="Close" style={icon}><X size={18} /></button>
        </div>
        <div className="nx-fill" style={{ padding: '14px 24px 6px', display: 'grid', gap: 12, alignContent: 'start', overflowY: 'auto' }}>
          {!done && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)' }}>
              At least
              <select value={min} onChange={(e) => { setMin(Number(e.target.value)); setUnticked(new Set()); again.reset(); }} aria-label="Minimum months at a stable amount" style={control}>
                {[2, 3, 4, 6, 9, 12].map((n) => <option key={n} value={n}>{n} months</option>)}
              </select>
              at a stable amount (within 10%)
            </label>
          )}
          {shown && (notAvailable(shown)
            ? <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}><strong style={{ color: 'var(--text-primary)' }}>Not available here.</strong> The accounting service is not connected on this environment, so there is no ledger to read. Use Manual.</div>
            : (
              <div style={{ ...bad, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ flex: 1 }}>{shown.message || 'Could not read the ledger.'}</span>
                {scan.error && <button type="button" className="secondary-btn" onClick={retry} style={{ fontSize: 12 }}>Try Again</button>}
              </div>
            ))}
          {data && !done && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {entitiesScannedText(data)}.
            </div>
          )}
          {data && !done && <ScanOutcome total={data.entitiesScanned ?? 0} failed={failed} onRetry={again.run} running={again.running} error={again.error} />}
          {progress ? <ScanProgress progress={progress} /> : scan.error ? null : data === null ? <SkeletonBlocks count={2} /> : done ? (
            <div style={{ fontSize: 14, display: 'grid', gap: 6 }}>
              <strong>{done.created.length} recurring {done.created.length === 1 ? 'expense' : 'expenses'} added{done.skipped.length ? `, ${done.skipped.length} skipped` : ''}.</strong>
              {done.created.map((p) => <div key={keyOf(p)}>{vendorLabel(p.vendorId, p.vendorName)} at {p.entityName} - <Amount value={p.expectedAmount} /> {FREQUENCY[p.frequency]?.toLowerCase()}</div>)}
              {done.skipped.map((p) => <div key={keyOf(p)} style={{ color: 'var(--text-muted)' }}>{p.vendorId} at {p.entityCode}: {p.why}</div>)}
            </div>
          ) : !rows.length ? (
            shown && notAvailable(shown) ? null : (
              <div style={{ fontSize: 14, color: 'var(--text-secondary)', display: 'grid', gap: 6 }}>
                <strong style={{ color: 'var(--text-primary)' }}>{failed.length ? 'No recurring vendor payments found in the entities that were read.' : 'No recurring vendor payments found.'}</strong>
                <span>Read {data.entitiesRead ?? 0} active {data.entitiesRead === 1 ? 'entity' : 'entities'}{failed.length ? ` (${failed.length} more could not be read - Retry them above before deciding)` : ''}; {data.entitiesWithExpenses ?? 0} had expense postings, but no vendor posted the same amount in at least {min} months. Lower the bar above, or add one with Manual.</span>
              </div>
            )
          ) : (
            <div className="req-table-wrapper" style={{ overflowX: 'auto' }}>
              <table className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
                <thead><tr><th style={{ width: 30 }} />{th('vendor', 'Vendor')}{th('entity', 'Entity')}{th('accounts', 'Expense Accounts')}{th('category', 'Category')}{th('frequency', 'Frequency')}{th('expected', 'Expected', num)}{th('months', 'Months Posted', num)}{th('paid', 'Paid (12 Mo)', num)}{th('status', 'Status')}</tr></thead>
                <tbody>
                  {rows.map((p) => {
                    const k = keyOf(p);
                    const isNew = p.status === 'new';
                    return (
                      <tr key={k} style={isNew ? undefined : { color: 'var(--text-muted)' }}>
                        <td>{isNew ? <input type="checkbox" checked={!unticked.has(k)} onChange={() => toggle(k)} aria-label={`Add ${p.vendorName} at ${p.entityName}`} /> : null}</td>
                        <td><span className="acct-code">{p.vendorId}</span>{p.vendorName}</td>
                        <td>{p.entityName}</td>
                        <td title={(p.accountTitles || []).join(', ')}>{(p.expenseAccounts || []).join(', ')}</td>
                        <td>
                          {isNew ? (
                            <select value={categories[k] || p.category} onChange={(e) => setCategories((c) => ({ ...c, [k]: e.target.value }))} aria-label={`Category for ${p.vendorName}`} style={{ ...control, height: 26 }}>
                              {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                            </select>
                          ) : CATEGORY[p.category]}
                        </td>
                        <td>{FREQUENCY[p.frequency]}</td>
                        <td style={num}><Amount value={p.expectedAmount} /></td>
                        <td style={num} title={`${p.stableMonths} at the expected amount; first ${monthLabel(p.firstMonth)}, last ${monthLabel(p.lastMonth)}`}>{p.postedMonths} ({p.stableMonths} Stable)</td>
                        <td style={num}><Amount value={p.paid12} /></td>
                        <td>{isNew
                          ? <span style={{ fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 999, color: 'var(--warn-fg)', background: 'var(--warn-bg)' }}>New</span>
                          : <span style={{ fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 999, color: 'var(--ok-fg, #15803d)', background: 'rgba(21,128,61,0.10)' }}>Set Up</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', padding: '10px 24px 16px' }}>
          <button data-nx-keeps="" type="button" className="secondary-btn" onClick={done ? onCreated : onClose}>{done ? 'Done' : 'Cancel'}</button>
          {!done && rows.length > 0 && <button type="button" className="primary-btn" disabled={busy || !count} onClick={create}>{busy ? 'Adding...' : `Add ${count} ${count === 1 ? 'Expense' : 'Expenses'}`}</button>}
        </div>
      </div>
    </div>
  );
}
