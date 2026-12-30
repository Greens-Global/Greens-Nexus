import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Building2, Download, List, Pencil, Search, X } from 'lucide-react';
import { api } from '../../api';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import { BarMore, ControlBar, CustomizeButton, ExportMenu, Pager, SyncButton, Toggle, control } from './reportControls';
import { downloadBlob, iso } from './reportModel';
import { parkDrillReturn, requestReportDrill, takeDrillReturn } from './drill';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { dialog } from '../../ui/dialog';
import LoadingButton from '../../ui/LoadingButton';
import NewButton from '../NewButton';
import PartnersCleanup from './PartnersCleanup';
import { useAccountingPrefs } from './prefs';
import { usePaged } from './tableHooks';
import { TableViewBar, ViewHead, useTableView, viewCells, viewTable } from './tableView';
import { cellStyle } from './columnStyles';
import { ColumnFilterRow, ColumnFiltersEmpty, useColumnFilters } from './columnFilters';
import { filterColumnsOf } from './viewFilterColumns';
import { useTableSync } from './tableSync';
import { linesFile } from './linesExport';
import SidePanel, { PanelSection } from './SidePanel';
import Amount from './Amount';
import { AvatarName } from '../../tasks/components';
import { StatusLabel } from '../StatusLabel';
import { WarnMark } from './warnMark';
import { pill } from './dashboard/Bits';
import { takePendingOpen } from '../../lib/pendingOpen';
import { VENDOR_OPEN_EVENT, VENDOR_OPEN_KIND } from '../../lib/recordKinds';
import { formatPhone } from '../../lib/phone';
const EntryDetail = lazy(() => import('./EntryDetail'));

// A vendor's papers (Construction Round Two item 7, 11/05/2026): the same form
// the job's Subs tab draws, on the vendor's own record - one row per VENDORID.
const VendorCompliance = lazy(() => import('../../construction/VendorCompliance'));
const VendorWork = lazy(() => import('./VendorWork'));

// Accounting > Vendors & Customers (Charmi and Neil, 10/01: "edit a vendor,
// change all the details and get pushed to manager for approval"). The
// records are Intacct's, read through the accounting app (contract V1);
// Nexus keeps the change requests. Editing a record does not change it: it
// files a request with the fields that differ, a manager approves or
// declines it from the Requests section (the requester gets a bell), and an
// approved change shows on the record as its current values with an
// "Awaiting Intacct" badge until it is keyed into Intacct from the CSV.
// Intacct stays the source of truth, one way.
//
// Until the accounting app ships the partners route (404 -> 501 from the
// backend) the Records section says so; Requests still works.
//
// Oct 14 (Neil: "activate Vendor and Customer, not working at all"): that
// route never reached production, so the screen only ever said "not
// available yet". The backend now falls back to the ledger's own vendor and
// customer codes (`source: 'ledger'`): number, name and how many ledger
// lines each has, read-only (no contact details to edit until the full
// Intacct record is served). Every row opens its ledger lines in Reports.
// Charmi (10/14): the number is the first column, before the name.
//
// Oct 22 (Charmi, 10/16: "drill down into a vendor - still can't"; "a
// Customize option that hides inactive"): a row opens the record - its
// fields, entity and status, its change history and its ledger activity
// (routers/accounting_partners.partner_record). Customize > Show Inactive,
// off by default, saved with the person's accounting preferences.
//
// Accounting call 10/23:
//   item 03  the record opens in a panel on the right (SidePanel), the list
//            still on screen; Details / Ledger Lines / Change History tabs
//            (Viral: "divide it into different tabs"). The edit is the
//            Details tab itself, its Send for Approval pinned at the bottom -
//            the same change request and approval as before.
//   item 06  every record is reachable by paging (no 300-row cap), the table
//            scrolls inside its own box with the headings pinned, search is
//            an icon that opens on click or Ctrl+F, Export (Excel / CSV) of
//            the list as filtered, banded rows.
//   item 07  View All Ledger Lines parks how this screen looked; Back on the
//            lines returns here with the same record, search, page and
//            scroll (drill.js parkDrillReturn).
//   items 02 / 13 (fixes 10/24) the shared one-line ControlBar and the
//            list's own Sync: it reads the list again past the server's
//            2-minute cache (Requests: the requests again); the open record,
//            the search, the page and the scroll stay.
//
// Chat triage 10/27 (item 15, Charmi: "we did an update to a vendor in
// Intacct and use the Sync option but it still did not update on Nexus"):
//   - an approved change closes itself once Intacct is seen holding it
//     ("In Intacct", the badge goes); a field someone changed in Intacct
//     since shows Intacct's value with a note ("Changed In Intacct");
//   - "Intacct data as of" beside Sync: when the accounting app's copy of the
//     vendors and customers last caught up with Intacct (every 30 minutes);
//   - Export Approved CSV on Vendors is Intacct's vendor import file.
//
// 12/29/2026 (Neil: "edit vendors directly in nexus and push it back to
// intacct"; "approvals ... just like editing intacct entries"): an approved
// change is WRITTEN to Intacct by Nexus (backend/partner_push.py). Whoever may
// push a journal entry (`mayPush`, said by the server) saves straight to
// Intacct and approves what everyone else, and any AI assistant, asks for.
// Items, classes and departments are here too (name and status), Clean Up
// finds what to fix (PartnersCleanup.jsx), + New adds a vendor or customer,
// and Put Back on a record's history undoes a change. While the push is
// switched off (`pushOn`) an approved change waits as before. Bank details are
// never here.

const KINDS = [{ key: 'vendor', label: 'Vendors', one: 'Vendor' }, { key: 'customer', label: 'Customers', one: 'Customer' },
  { key: 'item', label: 'Items', one: 'Item' }, { key: 'class', label: 'Classes', one: 'Class' }, { key: 'department', label: 'Departments', one: 'Department' }];
const nounOf = (kind) => KINDS.find((k) => k.key === kind)?.one || 'Record';
const manyOf = (kind) => (KINDS.find((k) => k.key === kind)?.label || 'Records').toLowerCase();
// Lists Intacct keeps for every entity: a name and a status, nothing else here.
const isParty = (kind) => kind === 'vendor' || kind === 'customer';
const SECTIONS = [{ key: 'records', label: 'Records' }, { key: 'cleanup', label: 'Clean Up' }, { key: 'requests', label: 'Requests' }];
const FIELDS = [
  ['displayName', 'Display Name'], ['name', 'Name'], ['email', 'Email'], ['phone', 'Phone'],
  ['address.line1', 'Address Line 1'], ['address.line2', 'Address Line 2'], ['address.city', 'City'], ['address.state', 'State'], ['address.zip', 'ZIP'], ['address.country', 'Country'],
  ['terms', 'Terms'], ['status', 'Status'], ['taxId', 'Tax ID (Last 4)'],
];
const FIELD_LABEL = Object.fromEntries(FIELDS);
// The Details tab's groups (item 04's rule for long forms: titled sections).
const GROUPS = [
  { title: 'Basic Details', caption: 'The name on checks and statements, and the status.', fields: ['displayName', 'name', 'status'] },
  { title: 'Contact', caption: 'How to reach them.', fields: ['email', 'phone'] },
  { title: 'Address', caption: 'Where mail and checks go.', fields: ['address.line1', 'address.line2', 'address.city', 'address.state', 'address.zip', 'address.country'] },
  { title: 'Billing', caption: 'Payment terms and tax ID.', fields: ['terms', 'taxId'] },
];
const PANEL_TABS = [{ key: 'details', label: 'Details' }, { key: 'lines', label: 'Ledger Lines' }, { key: 'history', label: 'Change History' }];
const VENDOR_TABS = [...PANEL_TABS, { key: 'compliance', label: 'Compliance' }, { key: 'work', label: 'Work' }];
const LIST_GROUPS = [{ title: 'Basic Details', caption: 'As every entry and report shows it.', fields: ['name', 'status'] }];
const DEFAULT_PAGE_SIZE = 100;
const STATUS = {
  pending: { label: 'Pending Approval', color: 'var(--info-fg)' },      // waiting, not live: never orange
  approved: { label: 'Approved - Awaiting Intacct', color: '#16a34a' },
  pushing: { label: 'Going to Intacct', color: 'var(--info-fg)' },
  check: { label: 'Check In Intacct', color: 'var(--warn-fg)', warn: true },
  failed: { label: 'Not Sent', color: '#dc2626' },
  in_intacct: { label: 'In Intacct', color: '#64748b' },
  intacct_changed: { label: 'Changed In Intacct', color: 'var(--warn-fg)', warn: true },
  declined: { label: 'Declined', color: '#dc2626' },
};
/** What a request found in Intacct when it closed (item 15), one line per field Intacct changed since. */
const seenNote = (r) => Object.entries(r.intacctCheck || {}).filter(([, v]) => v?.state === 'changed')
  .map(([f, v]) => `${FIELD_LABEL[f] || f}: Intacct has ${v.intacct || '(blank)'}`);
/** The fields Intacct changed after the approval, as the record's note says them. */
const changedInIntacctText =(changed = {}) => Object.entries(changed)
  .map(([f, v]) => `${FIELD_LABEL[f] || f} - Intacct has ${v.intacct || 'blank'} (Nexus approved ${v.approved || 'blank'}${v.approvedAt ? ` on ${formatDate(v.approvedAt)}` : ''})`).join('; ');
const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--border-color)' };
const td = { padding: '5px 8px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
// The house status label (11/11/2026 Accounting pass, picture 12).
const Chip = ({ s, label, title, style }) => <StatusLabel size="sm" color={s.color} label={s.warn ? <><WarnMark size={11} />{label ?? s.label}</> : (label ?? s.label)} title={title} style={style} />;
/** Inactive in Intacct ("inactive", "Inactive - do not use"). */
export const isInactive = (r) => /^\s*inactive/i.test(String(r?.status || ''));
const getField = (rec, f) => (f.startsWith('address.') ? rec.address?.[f.slice(8)] || '' : rec[f] || '');
/** The status choices: what it is now, and the others. */
const statusChoices = (now) => [now || 'active', ...['active', 'inactive'].filter((v) => v !== (now || 'active').trim().toLowerCase())];
const capital = (v) => (v ? v[0].toUpperCase() + v.slice(1) : '');
const setField = (rec, f, v) => (f.startsWith('address.') ? { ...rec, address: { ...(rec.address || {}), [f.slice(8)]: v } } : { ...rec, [f]: v });
const editable = (rec) => ({ ...rec, address: { ...(rec.address || {}) } });

/** The fields whose value differs, as the request carries them. */
export function diffPartner(before, after) {
  const out = {};
  FIELDS.forEach(([f]) => {
    const a = String(getField(before, f) ?? '').trim();
    const b = String(getField(after, f) ?? '').trim();
    if (a !== b) out[f] = { from: a, to: b };
  });
  return out;
}

/** The list as shown (filters applied, every page), for Export. */
export function partnersTable(rows, { kind, fromLedger, note = '' }) {
  const noun = nounOf(kind);
  const columns = fromLedger
    ? [{ label: `${noun} Number`, width: 110 }, { label: 'Name', width: 260 }, { label: 'Status', width: 90 }, { label: 'Ledger Lines', width: 90 }]
    : [{ label: `${noun} Number`, width: 110 }, { label: 'Name', width: 240 }, { label: 'Email', width: 200 }, { label: 'Phone', width: 120 }, { label: 'City', width: 120 }, { label: 'Terms', width: 90 }, { label: 'Status', width: 80 }, { label: 'Entity', width: 80 }];
  const body = rows.map((r) => (fromLedger
    ? [r.id, r.displayName || r.name || '', r.status || '', Number.isFinite(r.lines) ? r.lines.toLocaleString('en-US') : '']
    : [r.id, r.displayName || r.name || '', r.email || '', formatPhone(r.phone), r.address?.city || '', r.terms || '', r.status || '', r.entity || '']));
  const title = KINDS.find((k) => k.key === kind).label;
  return { title, subtitle: [`${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? noun.toLowerCase() : manyOf(kind)}`, note, `As of ${formatDate(iso(new Date()))}`].filter(Boolean).join(' · '), columns, rows: body, totals: null };
}

// The list's columns for the standard table view (10/23 meeting, item 01):
// filters, value lists and the menu on each heading, saved views. The last
// column holds the row's buttons and always stays where it is.
const OPEN_COLUMN = { key: 'open', label: 'Open', fixed: true, noFilter: true, noSort: true, exportAs: [], text: () => '' };
function partnerColumns(kind, fromLedger) {
  const noun = nounOf(kind);
  const id = { key: 'id', label: `${noun} Number`, width: 110, text: (r) => r.id || '' };
  const name = { key: 'name', label: 'Name', width: fromLedger ? 260 : 240, text: (r) => r.displayName || r.name || '' };
  const status = { key: 'status', label: 'Status', width: fromLedger ? 90 : 80, text: (r) => r.status || '' };
  if (!isParty(kind)) return [id, name, status, OPEN_COLUMN];
  if (fromLedger) {
    return [id, name, status, {
      key: 'lines', label: 'Ledger Lines', width: 90, type: 'number',
      value: (r) => (Number.isFinite(r.lines) ? r.lines : null), text: (r) => (Number.isFinite(r.lines) ? r.lines.toLocaleString('en-US') : ''),
    }, OPEN_COLUMN];
  }
  return [id, name,
    { key: 'email', label: 'Email', width: 200, text: (r) => r.email || '' },
    { key: 'phone', label: 'Phone', width: 150, text: (r) => formatPhone(r.phone) },   // Intacct's number, shown the one way; room for "+1 (949) 400-3330"
    { key: 'city', label: 'City', width: 120, text: (r) => r.address?.city || '' },
    { key: 'terms', label: 'Terms', width: 90, text: (r) => r.terms || '' },
    status,
    { key: 'entity', label: 'Entity', width: 80, text: (r) => r.entity || '' },
    OPEN_COLUMN];
}

/** Where a change came from: a Clean Up check, or what an AI assistant said it read. */
const sourceText = (s) => (!s ? '' : s.check ? `Clean Up: ${s.check}` : s.subject ? `Email from ${s.from}${s.date ? `, ${formatDate(s.date)}` : ''}: "${s.subject}"` : s.why || '');
/** A request's note, its reason and what stopped it. */
const About = ({ r }) => (
  <>
    {[r.note, ...seenNote(r)].filter(Boolean).join('\n')}
    {r.source && <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{sourceText(r.source)}{r.source.via && r.source.via !== 'clean-up' ? ` (through ${r.source.via})` : ''}</div>}
    {r.pushError && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}><WarnMark size={11} /> {r.pushError}</div>}
    {r.callFirst && ['pending', 'approved'].includes(r.status) && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}><WarnMark size={11} /> {CALL_FIRST}</div>}
  </>
);
const CALL_FIRST = 'The address changes. Call them first, on a number already on file.';

// The Requests list's filter boxes (item 14): what each cell reads, dates as MM/DD/YYYY.
const REQUEST_FILTERS = [
  { key: 'record', label: 'Record', text: (r) => `${r.partnerName || ''} ${r.partnerId || ''}` },
  { key: 'changes', label: 'Changes', text: (r) => Object.entries(r.changes || {}).map(([f, v]) => `${FIELD_LABEL[f] || f}: ${v.from || '(blank)'} -> ${v.to || '(blank)'}`).join(' ') },
  { key: 'requested', label: 'Requested', text: (r) => `${r.requestedByName || ''} ${formatDateTime(r.requestedAt)}`, placeholder: 'name or MM/DD/YYYY' },
  { key: 'status', label: 'Status', text: (r) => `${STATUS[r.status]?.label || r.status || ''} ${r.decidedByName || ''} ${r.decidedAt ? formatDateTime(r.decidedAt) : ''}` },
  { key: 'note', label: 'Note', text: (r) => [r.note, r.pushError, ...seenNote(r), sourceText(r.source)].filter(Boolean).join(' ') },
];

// Oct 22 (Neil): Records > Vendors / Customers open this screen on that list (`initialKind`).
export default function PartnersTab({ initialKind = 'vendor' }) {
  const startKind = KINDS.some((k) => k.key === initialKind) ? initialKind : 'vendor';
  // Back from the ledger lines (item 07): how the screen looked, taken once.
  const [restore] = useState(() => {
    const r = takeDrillReturn('partners');
    return r && r.kind === startKind ? r : null;
  });
  const [kind, setKind] = useState(startKind);
  const [section, setSection] = useState('records');
  const [q, setQ] = useState(() => restore?.q || '');
  const [searchOpen, setSearchOpen] = useState(() => !!restore?.q);
  const [records, setRecords] = useState(null);
  const [source, setSource] = useState('intacct');   // 'ledger': codes and names only, read-only
  const [asOf, setAsOf] = useState('');              // when the accounting app's copy last caught up with Intacct
  const [recState, setRecState] = useState({ loading: false, error: '', notReady: false });
  const [requests, setRequests] = useState(null);
  const [reqError, setReqError] = useState('');
  const [reqStatus, setReqStatus] = useState('pending');
  const [may, setMay] = useState({ push: false, on: false });     // what the server says this person may do
  const [pushing, setPushing] = useState(0);                      // on their way to Intacct
  const [adding, setAdding] = useState(false);
  const cleanDirty = useRef(false);
  const [picked, setPicked] = useState(() => new Set());          // the requests ticked
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [opened, setOpenedNow] = useState(null);    // the record open on the right
  const [panelTab, setPanelTab] = useState(() => restore?.panelTab || 'details');
  const panelDirty = useRef(false);
  const [prefs, setPrefs] = useAccountingPrefs();
  const showInactive = !!prefs.showInactivePartners;
  const pageSize = prefs.partnersPageSize === undefined ? DEFAULT_PAGE_SIZE : Math.max(0, Math.floor(Number(prefs.partnersPageSize) || 0));
  const seq = useRef(0);
  const loadedText = useRef('');                   // the server search the list was read with
  const boxRef = useRef(null);
  const searchRef = useRef(null);

  // Another record (a row click, Edit) replaces the open one; unsaved edits
  // are asked about first, never dropped quietly.
  const setOpened = useCallback(async (next, tab = 'details') => {
    if (panelDirty.current) {
      const ok = await dialog.confirm('The record open on the right has unsaved changes. Discard them?', { title: 'Unsaved Changes', confirmText: 'Discard Edits', cancelText: 'Keep Editing', danger: true });
      if (!ok) return;
    }
    panelDirty.current = false;
    setAdding(false);
    setOpenedNow(next);
    if (next) setPanelTab(tab);
  }, []);

  // Picked again from the Records menu while open: that list.
  const shownKind = useRef(startKind);
  useEffect(() => {
    if (shownKind.current === startKind) return;
    shownKind.current = startKind;
    setKind(startKind);
    setOpenedNow(null);
  }, [startKind]);

  const heard = useCallback((d) => { if (d && 'mayPush' in d) setMay({ push: !!d.mayPush, on: !!d.pushOn }); if (d && 'pushing' in d) setPushing(d.pushing); }, []);
  const loadRecords = useCallback((k, text) => {
    const mine = ++seq.current;
    loadedText.current = text;
    setRecState({ loading: true, error: '', notReady: false });
    return api.getAccountingPartners(k, text).then((d) => {
      if (mine !== seq.current) return;
      setRecords(d?.partners || []);
      heard(d);
      setSource(d?.source === 'ledger' ? 'ledger' : 'intacct');
      if (d?.intacctAsOf) setAsOf(d.intacctAsOf);
      setRecState({ loading: false, error: '', notReady: false });
    }).catch((e) => {
      if (mine !== seq.current) return;
      setRecords([]);
      setRecState({ loading: false, error: e?.status === 501 ? '' : (e?.message || 'Could not load the records.'), notReady: e?.status === 501 });
    });
  }, [heard]);
  const loadRequests = useCallback((status, k) => (
    api.getAccountingPartnerChanges(status, k).then((d) => { setReqError(''); setRequests(d?.changes || []); heard(d); if (d?.intacctAsOf) setAsOf(d.intacctAsOf); })
      .catch((e) => { setRequests([]); setReqError(e?.message || 'Could not load the requests.'); })
  ), [heard]);
  useEffect(() => { loadRecords(kind, ''); }, [kind, loadRecords]);
  useEffect(() => { setPicked(new Set()); loadRequests(reqStatus, kind); }, [reqStatus, kind, loadRequests]);
  // While changes are on their way the list is read again, so what did not go through shows by itself.
  useEffect(() => {
    if (!pushing || section !== 'requests') return undefined;
    const t = setTimeout(() => loadRequests(reqStatus, kind), 5000);
    return () => clearTimeout(t);
  }, [pushing, requests, section, reqStatus, kind, loadRequests]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (records || []).filter((r) => (showInactive || !isInactive(r))
      && (!s || [r.displayName, r.name, r.id, r.email, r.phone, r.entity].some((v) => String(v || '').toLowerCase().includes(s))));
  }, [records, q, showInactive]);
  const hiddenInactive = showInactive ? 0 : (records || []).filter(isInactive).length;

  // The list's own Sync (item 13): the rows stay on screen and are swapped in place.
  const syncLoad = useCallback(() => (section === 'requests' ? loadRequests(reqStatus, kind) : loadRecords(kind, loadedText.current)), [section, reqStatus, kind, loadRequests, loadRecords]);
  const ts = useTableSync(syncLoad);
  const [syncing, setSyncing] = useState(false);
  const onSync = () => { setSyncing(true); Promise.resolve(ts.sync()).finally(() => setSyncing(false)); };
  const syncButton = <SyncButton onSync={onSync} busy={syncing} syncedAt={ts.syncedAt} what={section === 'requests' ? 'Requests' : ''} ledger={section !== 'requests'} />;
  // Item 15: Sync reads the accounting app's copy; say how fresh that copy is.
  const asOfLine = asOf && source !== 'ledger' ? (
    <span data-testid="intacct-as-of" title="Vendor and customer details come from the accounting app's copy of Intacct, refreshed every 30 minutes. Refresh reads that copy again."
      style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>Intacct data as of {formatDateTime(asOf)}</span>
  ) : null;
  // Item 01: the standard view over the list the search and Customize leave.
  const fromLedger = source === 'ledger';
  const columns = useMemo(() => partnerColumns(kind, fromLedger), [kind, fromLedger]);
  // Item 14 (Charmi, 10/26: "There should be search option for all"): a box
  // under every heading; the view, the pages and Export take what they leave.
  const filterCols = useMemo(() => filterColumnsOf(columns), [columns]);
  const filters = useColumnFilters(shown, filterCols);
  const clearBoxes = filters.clear;
  useEffect(() => { clearBoxes(); }, [kind, clearBoxes]);
  const view = useTableView(`partners-${kind}`, columns, filters.rows);
  const listed = view.rows;
  const paged = usePaged(listed, pageSize, `${kind}|${q.trim().toLowerCase()}|${showInactive}|${JSON.stringify(view.state)}|${JSON.stringify(filters.typed)}`);
  const { setPage } = paged;

  // Item 07: once the list is back, the parked page, record and scroll.
  const restoring = useRef(restore);
  useLayoutEffect(() => {
    const r = restoring.current;
    if (!r || records === null) return;
    restoring.current = null;
    if (r.page > 1) setPage(r.page);
    const row = r.openedId ? records.find((x) => x.id === r.openedId) : null;
    if (row) setOpenedNow(row);
    requestAnimationFrame(() => {
      if (boxRef.current && r.scrollTop) boxRef.current.scrollTop = r.scrollTop;
      if (r.windowY) window.scrollTo(0, r.windowY);
    });
  }, [records, setPage]);

  // One Record Reference (12/05/2026): a vendor opened from somewhere else - a
  // [[ link, header search, a ticket - arrives as a note (this screen was still
  // loading) or an event (it was already open). The record opens once the
  // list is here; a vendor that is not on this person's list says so.
  const [wanted, setWanted] = useState(() => takePendingOpen(VENDOR_OPEN_KIND) || '');
  useEffect(() => {
    const onOpen = (e) => {
      takePendingOpen(VENDOR_OPEN_KIND);
      const id = String(e?.detail?.id || '');
      if (id) { setKind('vendor'); setSection('records'); setWanted(id); }
    };
    window.addEventListener(VENDOR_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(VENDOR_OPEN_EVENT, onOpen);
  }, []);
  useEffect(() => {
    if (!wanted || kind !== 'vendor' || records === null || recState.loading) return;
    const row = records.find((x) => String(x.id) === wanted);
    setWanted('');
    if (row) setOpened(row);
    else if (!recState.error && !recState.notReady) setNotice(`Vendor ${wanted} is not on the list you can open.`);
  }, [wanted, kind, records, recState, setOpened]);

  // Item 06 (Viral, 10/23: "if we write control F, it will open. Otherwise,
  // there is only one icon"): Ctrl+F opens the search on this list.
  useEffect(() => {
    if (section !== 'records') return undefined;
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [section]);

  // Many at once (Neil, 12/29/2026). Approving more than one is held, not clicked.
  const canDecide = (r) => r.status === 'pending' || (may.on && r.status === 'approved');      // approved while the push was off: it can go now
  const waiting = (requests || []).filter(canDecide);
  const chosen = waiting.filter((r) => picked.has(r.id));
  async function decideAll(decision, note = '') {
    const d = await api.decideAccountingPartnerChanges(chosen.map((r) => r.id), decision, note);
    setPicked(new Set());
    setNotice(decision === 'decline' ? `${d.decided} declined.` : d.status === 'pushing' ? `${d.decided} approved and on the way to Intacct. Any that does not go through comes back here with the reason.` : `${d.decided} approved, waiting for Intacct.`);
    loadRequests(reqStatus, kind);
    loadRecords(kind, loadedText.current);
  }
  async function approve() {
    const calls = chosen.filter((r) => r.callFirst).length;
    const words = `${chosen.length === 1 ? 'This change' : `These ${chosen.length} changes`} will be ${may.on ? 'written to Intacct' : 'approved, to be keyed into Intacct'}.${calls ? ` ${calls === 1 ? 'One changes' : `${calls} change`} an address: call them first, on a number already on file.` : ''}`;
    if (chosen.length > 1) { await dialog.confirm(words, { title: 'Approve Changes', confirmText: 'Approve', hold: true, onConfirm: () => decideAll('approve') }); return false; }
    if (calls && !(await dialog.confirm(words, { title: 'Approve Change', confirmText: 'Approve' }))) return false;
    return decideAll('approve').catch(async (e) => { await dialog.alert(e?.message || 'Could not record the decision.', { title: 'Change Request' }); throw e; });
  }
  async function decline() {
    const note = await dialog.prompt(`Decline ${chosen.length === 1 ? 'this change' : `these ${chosen.length} changes`}? Tell the requester why.`, { title: 'Decline', confirmText: 'Decline' });
    if (note === null) return;
    try { await decideAll('decline', note || ''); }
    catch (err) { await dialog.alert(err?.message || 'Could not record the decision.', { title: 'Change Request' }); }
  }
  async function checkAgain(r) {
    try { await api.checkAccountingPartnerChange(r.id); loadRequests(reqStatus, kind); }
    catch (err) { await dialog.alert(err?.message || 'Intacct could not be read.', { title: 'Check In Intacct' }); throw err; }
  }

  // Vendors: Intacct's vendor import file (item 15); customers: the change list until Intacct's customer template is set up.
  async function exportApproved() {
    setBusy('export');
    try { const { blob, filename } = await api.exportAccountingPartnerChanges('approved', kind, kind === 'vendor' ? 'intacct' : ''); downloadBlob(filename, blob); }
    catch (err) { await dialog.alert(err?.message || 'Could not export.', { title: 'Export' }); }
    setBusy('');
  }

  const kindLabel = nounOf(kind).toLowerCase();
  const kindMany = manyOf(kind);
  const reqFilters = useColumnFilters(requests, REQUEST_FILTERS);
  const pickableReqs = reqFilters.rows.filter(canDecide).slice(0, 500);      // one press takes 500

  async function exportList(format) {
    setBusy(`export-${format}`);
    try {
      // Exactly what the view leaves: its rows, order and columns (item 01).
      const about = partnersTable(listed, { kind, fromLedger, note: [q.trim() ? `matching "${q.trim()}"` : '', view.count || filters.filtering ? 'filtered' : '', showInactive ? 'inactive included' : 'active only'].filter(Boolean).join(', ') });
      const table = viewTable(listed, view.columns, { title: about.title, subtitle: about.subtitle, totals: false });
      const file = await linesFile(table, format, `${table.title} - ${formatDate(iso(new Date())).replace(/\//g, '-')}.${format === 'excel' ? 'xlsx' : 'csv'}`);
      downloadBlob(file.name, file);
    } catch (err) { await dialog.alert(err?.message || 'Could not export.', { title: 'Export' }); }
    setBusy('');
  }

  // The ledger lines of one vendor or customer, every date, in Reports - and
  // Back there returns here as it is now (item 07).
  const openLines = (r) => {
    parkDrillReturn('partners', { kind, q, page: paged.page, openedId: opened?.id || '', panelTab, scrollTop: boxRef.current?.scrollTop || 0, windowY: window.scrollY || 0 });
    requestReportDrill({ party: { kind, code: r.id, name: r.displayName || r.name || r.id }, from: '', to: iso(new Date()),
      back: { label: `Back to ${kind === 'vendor' ? 'Vendors' : 'Customers'}`, sub: kind === 'vendor' ? 'partners' : 'customers' } });
  };
  // Clean Up holds what was typed and picked: leaving it asks first.
  const leaveCleanUp = async () => !cleanDirty.current || dialog.confirm('What you typed or picked in Clean Up has not been sent. Discard it?', { title: 'Unsaved Changes', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true });
  const pickKind = async (k) => { if (k !== kind && await leaveCleanUp()) { setKind(k); setOpened(null); } };
  const pickSection = async (k) => { if (k !== section && await leaveCleanUp()) setSection(k); };
  // A row opens the record on the right (Charmi, 10/16; item 03); its buttons keep their own jobs.
  const rowOpen = (r) => ({
    onClick: () => setOpened(r), tabIndex: 0, style: { cursor: 'pointer' }, title: 'Open the record', className: opened?.id === r.id ? 'is-open' : undefined,
    onKeyDown: (e) => { if (e.key === 'Enter') setOpened(r); },
  });

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <ControlBar style={{ ...card, padding: '8px 10px' }} trailing={section === 'records' ? (
        <>
        <ExportMenu disabled={!listed.length} items={[
                { key: 'excel', label: 'Excel', hint: `The ${kindMany} listed, every page`, busy: busy === 'export-excel', onPick: () => exportList('excel') },
                { key: 'csv', label: 'CSV', hint: 'The same list as plain text', busy: busy === 'export-csv', onPick: () => exportList('csv') },
              ]} />
        {isParty(kind) && !fromLedger && <NewButton items={[{ key: kind, label: nounOf(kind), Icon: Building2 }]} onPick={() => { setOpened(null).then(() => { if (!panelDirty.current) setAdding(true); }); }} />}
        </>
      ) : null}>
        <div className="scroll-tabs" style={{ display: 'flex', gap: 4 }}>
          {KINDS.map((k) => (
            <button key={k.key} type="button" onClick={() => pickKind(k.key)} aria-pressed={kind === k.key}
              style={pill(kind === k.key)}>
              {k.label}
            </button>
          ))}
        </div>
        <div className="scroll-tabs" style={{ display: 'flex', gap: 4 }}>
          {SECTIONS.map((s) => (
            <button key={s.key} type="button" onClick={() => pickSection(s.key)} aria-pressed={section === s.key}
              style={pill(section === s.key)}>
              {s.label}{s.key === 'requests' && reqStatus === 'pending' && requests?.length ? ` (${requests.length})` : ''}
            </button>
          ))}
        </div>
        {section === 'records' ? (
          <>
            {/* Step 2 of the 12/06 plan: the list's own search is a box that says what it searches, never a second magnifier beside the ledger search. */}
            <form className="acct-bar-find" onSubmit={(e) => { e.preventDefault(); loadRecords(kind, q.trim()); }} style={{ position: 'relative', flex: '0 1 200px', minWidth: 130 }}>
              <Search size={13} aria-hidden="true" style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-muted)', pointerEvents: 'none' }} />
              <input ref={searchRef} type="text" value={q} onChange={(e) => setQ(e.target.value)} autoFocus={searchOpen && !restore}
                onKeyDown={(e) => { if (e.key === 'Escape' && q) setQ(''); }}
                placeholder={`Find a ${kindLabel}`} title={`Search ${kindMany} by number, name${isParty(kind) ? ', email' : ''} (Ctrl+F)`} aria-label={`Search ${kindMany}`} style={{ ...control, width: '100%', paddingLeft: 28, textOverflow: 'ellipsis' }} />
            </form>
            <TableViewBar view={view} />
            {/* Round 3 (item 02): on a short row Customize goes into More with Columns, Sync fourth, Export fifth. */}
            <div className="acct-bar-end">
              {asOfLine && <BarMore level={2}>{asOfLine}</BarMore>}
              <BarMore level={4}>{syncButton}</BarMore>
              <BarMore level={1} active={showInactive ? 1 : 0}>
              <CustomizeButton active={showInactive} pageSize={pageSize} onPageSize={(n) => setPrefs({ partnersPageSize: Math.max(0, Math.floor(Number(n) || 0)) })}>
                <Toggle checked={showInactive} onChange={(v) => setPrefs({ showInactivePartners: !!v })} label="Show Inactive"
                  hint="Records marked inactive in Intacct are hidden until this is on." />
              </CustomizeButton>
              </BarMore>
            </div>
          </>
        ) : section === 'cleanup' ? <div className="acct-bar-end">{asOfLine}</div> : (
          <>
            <select value={reqStatus} onChange={(e) => setReqStatus(e.target.value)} aria-label="Request status" style={control}>
              <option value="pending">Pending Approval</option>
              <option value="approved">Approved - Awaiting Intacct</option>
              <option value="in_intacct">In Intacct</option>
              <option value="pushing">Going to Intacct</option>
              <option value="failed">Not Sent</option>
              <option value="intacct_changed">Changed In Intacct</option>
              <option value="declined">Declined</option>
              <option value="">All</option>
            </select>
            <div className="acct-bar-end">
              {asOfLine}
              <BarMore level={4}>{syncButton}</BarMore>
              {pushing > 0 && <span role="status" style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{pushing} going to Intacct</span>}
              {may.push && waiting.length > 0 && (
                <>
                  <button type="button" className="secondary-btn" disabled={!chosen.length} onClick={decline} style={{ fontSize: 13 }}>Decline</button>
                  <LoadingButton disabled={!chosen.length} onClick={approve} busyLabel="Approving…" doneLabel="Approved" style={{ fontSize: 13 }}>{`${may.on ? 'Approve and Push' : 'Approve'}${chosen.length ? ` ${chosen.length}` : ''}`}</LoadingButton>
                </>
              )}
              {!may.on && isParty(kind) && <button type="button" className="secondary-btn" disabled={busy === 'export'} onClick={exportApproved} aria-label="Export Approved CSV"
                title={kind === 'vendor' ? "Intacct's vendor import file: one row per vendor with its approved changes. Import it in Intacct under Accounts Payable > Vendors > Import; each change shows In Intacct after the next sync." : 'The approved changes, one row per field'} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Download size={13} /> <span className="acct-bar-label">Export Approved CSV</span></button>}
            </div>
          </>
        )}
      </ControlBar>

      {notice && (
        <div role="status" style={{ ...card, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>
          <span style={{ flex: 1 }}>{notice}</span>
          <button type="button" onClick={() => setNotice('')} aria-label="Dismiss" style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex', padding: 2 }}><X size={14} /></button>
        </div>
      )}

      {section === 'records' && (recState.notReady ? (
        <div style={{ ...card, padding: 24, textAlign: 'center' }}>
          <h3 style={{ margin: '0 0 6px', fontSize: 15 }}>Vendors & Customers</h3>
          <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 14 }}>Not available yet - the accounting app needs its update. Once it serves the vendor and customer master, the records list here and edits go to a bookkeeper for approval.</p>
        </div>
      ) : (
        <AsyncSection loading={records === null} error={!!recState.error} errorMessage={recState.error} onRetry={() => loadRecords(kind, q.trim())} skeleton={<SkeletonBlocks count={2} />}>
          {fromLedger && (
            <p role="note" style={{ margin: '0 0 8px', fontSize: 13, color: 'var(--text-secondary)' }}>
              The {kindLabel} numbers and names on the ledger. Contact details and edits open once the accounting app serves the full Intacct record.
            </p>
          )}
          {hiddenInactive > 0 && (
            <p style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--text-muted)' }}>
              {hiddenInactive.toLocaleString('en-US')} inactive {hiddenInactive === 1 ? kindLabel : `${kindMany}`} hidden - Customize &gt; Show Inactive lists them.
            </p>
          )}
          <div style={card}>
            <div ref={boxRef} className="acct-partners-box" data-testid="partners-box">
              {!listed.length && !filters.filtering ? (
                <p style={{ margin: 0, padding: 24, color: 'var(--text-secondary)', fontSize: 14, textAlign: 'center' }}>
                  {shown.length ? `No ${kindMany} pass the filters. Clear a filter to see more.` : `No ${hiddenInactive && !q ? `active ${kindMany}` : kindMany}${q ? ' match' : ' came back from the ledger'}.`}
                </p>
              ) : (
                <table className="acct-partners acct-sticky-head">
                  <thead>
                    <tr>
                      {view.columns.map((c) => (c.key === 'open' ? <th key={c.key} style={th} aria-label="Actions" /> : (
                        <ViewHead key={c.key} view={view} col={c} aria-label={c.label} style={{ ...th, position: 'relative', ...(c.type === 'number' ? { textAlign: 'right' } : null), ...cellStyle(view.manualWidth(c.key), { overflow: 'visible' }) }} />
                      )))}
                    </tr>
                    <ColumnFilterRow columns={view.columns} filterColumns={filterCols} typed={filters.typed} onChange={filters.setFilter} />
                  </thead>
                  <tbody>
                    {!listed.length && (
                      <ColumnFiltersEmpty colSpan={view.columns.length} onClear={clearBoxes} style={{ ...td, padding: 14, color: 'var(--text-secondary)' }} />
                    )}
                    {paged.rows.map((r) => {
                      const cell = (k, extra = null) => ({ ...td, ...(extra || {}), ...cellStyle(view.manualWidth(k)) });
                      return (
                        <tr key={r.id} {...rowOpen(r)}>
                          {viewCells(view, fromLedger ? {
                            id: <td style={cell('id', { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' })}>{r.id}</td>,
                            name: <td style={cell('name')}><strong>{r.displayName || r.name}</strong></td>,
                            status: <td style={cell('status')}>{r.status || <span style={{ color: 'var(--text-muted)' }} title="The status is on the Intacct record">-</span>}</td>,
                            lines: <td style={cell('lines', { textAlign: 'right', fontVariantNumeric: 'tabular-nums' })}>{Number.isFinite(r.lines) ? r.lines.toLocaleString('en-US') : ''}</td>,
                            open: (
                              <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                                <button type="button" className="secondary-btn" onClick={(e) => { e.stopPropagation(); openLines(r); }} aria-label={`Ledger lines of ${r.displayName || r.name || r.id}`}
                                  style={{ fontSize: 12, padding: '2px 8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}><List size={12} /> View Lines</button>
                              </td>
                            ),
                          } : {
                            id: <td style={cell('id', { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' })}>{r.id}</td>,
                            name: (
                              <td style={cell('name')}>
                                <strong>{r.displayName || r.name}</strong>
                                {r.awaitingIntacct && <Chip s={STATUS.approved} label="Awaiting Intacct" style={{ marginLeft: 6 }} title={`Approved changes not yet keyed into Intacct: ${Object.keys(r.intacctValues || {}).map((f) => FIELD_LABEL[f] || f).join(', ')}`} />}
                                {r.pendingChange && <Chip s={STATUS[r.openStatus] || STATUS.pending} style={{ marginLeft: 6 }} />}
                                {Object.keys(r.intacctChanged || {}).length > 0 && <Chip s={STATUS.intacct_changed} style={{ marginLeft: 6 }} title={`Changed in Intacct after the approval: ${changedInIntacctText(r.intacctChanged)}`} />}
                              </td>
                            ),
                            email: <td style={cell('email')}>{r.email}</td>,
                            phone: <td style={cell('phone')}>{formatPhone(r.phone)}</td>,
                            city: <td style={cell('city')}>{r.address?.city}</td>,
                            terms: <td style={cell('terms')}>{r.terms}</td>,
                            status: <td style={cell('status')}>{r.status}</td>,
                            entity: <td style={cell('entity')}>{r.entity}</td>,
                            open: (
                              <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {isParty(kind) && <button type="button" aria-label={`Ledger lines of ${r.displayName || r.name || r.id}`} title="Ledger lines" onClick={(e) => { e.stopPropagation(); openLines(r); }}
                                  style={{ border: 'none', background: 'none', padding: 4, cursor: 'pointer', display: 'inline-flex', color: 'var(--text-muted)' }}><List size={14} /></button>}
                                <button type="button" aria-label={`Edit ${r.displayName || r.name}`} disabled={r.pendingChange} title={r.pendingChange ? 'A change is already waiting for approval' : may.push ? 'Edit' : 'Edit - the change goes to a bookkeeper for approval'}
                                  onClick={(e) => { e.stopPropagation(); setOpened(r, 'details'); }}
                                  style={{ border: 'none', background: 'none', padding: 4, cursor: r.pendingChange ? 'default' : 'pointer', display: 'inline-flex', color: 'var(--text-muted)' }}><Pencil size={14} /></button>
                              </td>
                            ),
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <Pager {...paged} style={{ borderTop: '1px solid var(--border-color)', padding: '8px 0' }} />
          </div>
        </AsyncSection>
      ))}

      {section === 'cleanup' && (
        <PartnersCleanup key={kind} kind={kind} noun={nounOf(kind)} mayPush={may.push && may.on} card={card} onOpen={(r) => setOpened((records || []).find((x) => x.id === r.id) || r)}
          onDirty={(d) => { cleanDirty.current = d; }} onFiled={(words) => { setNotice(words); loadRecords(kind, ''); loadRequests(reqStatus, kind); }} />
      )}

      {section === 'requests' && (
        <AsyncSection loading={requests === null} error={!!reqError} errorMessage={reqError} onRetry={() => loadRequests(reqStatus, kind)} skeleton={<SkeletonBlocks count={2} />}>
          <div className="acct-partners-box" style={card}>
            {!requests?.length ? (
              <p style={{ margin: 0, padding: 24, color: 'var(--text-secondary)', fontSize: 14, textAlign: 'center' }}>No {reqStatus ? STATUS[reqStatus]?.label.toLowerCase() : ''} requests for {kindMany}.</p>
            ) : (
              <table className="acct-sticky-head" style={{ borderCollapse: 'separate', borderSpacing: 0, width: '100%' }}>
                <thead>
                  <tr>{REQUEST_FILTERS.map((c) => (
                    <th key={c.key} style={{ ...th, background: 'var(--bg-secondary)' }}>
                      {c.key === 'record' && may.push && waiting.length > 0 && <input type="checkbox" aria-label="Pick every pending request listed" checked={pickableReqs.length > 0 && pickableReqs.every((r) => picked.has(r.id))}
                        onChange={(e) => setPicked(e.target.checked ? new Set(pickableReqs.map((r) => r.id)) : new Set())} style={{ margin: '0 10px 0 0', verticalAlign: 'middle' }} />}
                      {c.label}
                    </th>
                  ))}</tr>
                  <ColumnFilterRow columns={REQUEST_FILTERS} filterColumns={REQUEST_FILTERS} typed={reqFilters.typed} onChange={reqFilters.setFilter} />
                </thead>
                <tbody>
                  {!reqFilters.rows.length && <ColumnFiltersEmpty colSpan={REQUEST_FILTERS.length} onClear={reqFilters.clear} style={{ ...td, padding: 14, color: 'var(--text-secondary)' }} />}
                  {reqFilters.rows.map((r) => (
                    <tr key={r.id} className={may.push && r.status === 'pending' ? 'nx-needs-you--row' : undefined}>
                      <td style={td}>{may.push && canDecide(r) && <input type="checkbox" aria-label={`Pick ${r.partnerName}`} checked={picked.has(r.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (!n.delete(r.id)) n.add(r.id); return n; })} style={{ float: 'left', margin: '3px 10px 0 0' }} />}<strong>{r.partnerName || r.partnerId}</strong><div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{r.partnerId || `New ${nounOf(r.kind)}`}</div></td>
                      <td style={td}>
                        {Object.entries(r.changes || {}).map(([f, v]) => (
                          <div key={f}><span style={{ color: 'var(--text-secondary)' }}>{FIELD_LABEL[f] || f}:</span> <s style={{ color: 'var(--text-muted)' }}>{v.from || '(blank)'}</s> {'->'} <strong>{v.to || '(blank)'}</strong></div>
                        ))}
                      </td>
                      <td style={td}><AvatarName email={r.requestedBy} name={r.requestedByName} size={20} /><div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{formatDateTime(r.requestedAt)}</div></td>
                      <td style={td}><Chip s={STATUS[r.status] || STATUS.pending} label={STATUS[r.status]?.label || r.status} />{r.decidedByName && <div style={{ color: 'var(--text-muted)', fontSize: 12 }}><AvatarName email={r.decidedBy} name={r.decidedByName} size={16} /> · {formatDateTime(r.decidedAt)}</div>}
                        {r.intacctSeenAt && <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>Seen in Intacct {formatDateTime(r.intacctSeenAt)}</div>}
                        {may.push && r.status === 'check' && <div style={{ marginTop: 4 }}><LoadingButton className="secondary-btn" onClick={() => checkAgain(r)} busyLabel="Checking…" doneLabel="Checked" style={{ fontSize: 12 }}>Check Again</LoadingButton></div>}</td>
                      <td style={{ ...td, whiteSpace: 'pre-wrap' }}><About r={r} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </AsyncSection>
      )}

      {(opened || adding) && (
        <PartnerPanel key={`${kind}|${opened?.id || 'new'}`} may={may} kind={kind} row={opened || { id: '', name: '', address: {} }} create={!opened} tab={panelTab} onTab={setPanelTab} canEdit={!fromLedger}
          onDirty={(d) => { panelDirty.current = d; }} onClose={() => { panelDirty.current = false; setOpenedNow(null); setAdding(false); }} onLines={() => openLines(opened)}
          onSent={(name, d) => {
            panelDirty.current = false; setOpenedNow(null); setAdding(false); loadRecords(kind, ''); loadRequests(reqStatus, kind);
            setNotice(d?.status === 'in_intacct' ? `Saved in Intacct: ${name}${d.partnerId ? ` (${d.partnerId})` : ''}.` : d?.status === 'approved' ? `Approved: ${name}. It waits for Intacct.` : `Sent for approval: ${name}. It shows under Requests until a bookkeeper decides.`);
          }} />
      )}
    </div>
  );
}

// ── One record, on the right (Charmi, 10/16; Accounting call 10/23) ─────────
const CHANGED = { borderColor: 'var(--wk-brand, #2b45e1)', background: 'var(--wk-brand-tint, #e8ecfd)' };
const WAITS = { pending: 'A change is already waiting for approval.', pushing: 'The last change is on its way to Intacct.', check: 'The last change still has to be checked in Intacct - see Requests.' };
const factLabel = { color: 'var(--text-muted)', fontSize: 12 };
const addressText = (a = {}) => [a.line1, a.line2, [a.city, a.state].filter(Boolean).join(', '), a.zip, a.country].filter(Boolean).join(' · ');
const Facts = ({ items }) => (
  <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '8px 16px' }}>
    {items.map(([k, v]) => (
      <div key={k}><dt style={factLabel}>{k}</dt><dd style={{ margin: 0, fontSize: 13, overflowWrap: 'anywhere' }}>{v || <span style={{ color: 'var(--text-muted)' }}>-</span>}</dd></div>
    ))}
  </dl>
);

export function PartnerPanel({ may = { push: false, on: false }, create = false, kind, row, tab, onTab, canEdit, onDirty, onClose, onLines, onSent }) {
  const [state, setState] = useState({ data: null, error: '' });
  const [draft, setDraft] = useState(null);
  const [refused, setRefused] = useState('');     // why the last save did not go through
  // Ledger Activity (Neil, 12/10/2026): an entry opens its transaction beside
  // the record; the Debits and Credits totals open every line in Reports.
  const [openEntry, setOpenEntry] = useState(null);
  useEffect(() => {
    if (create) return undefined;
    let alive = true;
    api.getAccountingPartnerRecord(kind, row.id)
      .then((d) => { if (alive) setState({ data: d, error: '' }); })
      .catch((e) => { if (alive) setState({ data: null, error: e?.message || 'Could not open the record.' }); });
    return () => { alive = false; };
  }, [kind, row.id, create]);
  const d = state.data;
  const rec = d?.record || row;
  const noun = nounOf(kind);
  const straight = may.push && may.on;              // saves to Intacct, nobody else needed
  const fromLedger = (d?.source || '') === 'ledger';
  // The Details tab is the edit (item 03): open once the record is read, not
  // for ledger-only records or one with a change already waiting.
  const canChange = create || (canEdit && !!d && !fromLedger && !rec.pendingChange);
  const form = draft || editable(rec);
  const changes = canChange ? diffPartner(rec, form) : {};
  const dirty = Object.keys(changes).length > 0;
  useEffect(() => { onDirty?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = useRef(false);
  useEffect(() => { live.current = dirty; }, [dirty]);
  const tryClose = useCallback(async () => {
    if (live.current) {
      const ok = await dialog.confirm('Discard the changes you made to this record?', { title: 'Unsaved Changes', confirmText: 'Discard Edits', cancelText: 'Keep Editing', danger: true });
      if (!ok) return;
    }
    onClose();
  }, [onClose]);
  useEffect(() => {
    // A popup open over the panel takes its own Escape.
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.modal-overlay')) tryClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tryClose]);

  // What came of it: closed when Intacct has it or someone will decide; a refusal stays on the form.
  async function file(body, name) {
    setRefused('');
    const out = await api.createAccountingPartnerChange({ kind, partnerId: rec.id, partnerName: name, ...body });
    if (['failed', 'check'].includes(out?.status) || (straight && out?.status === 'pending')) { setRefused(out.pushError || 'Intacct did not take the change.'); return false; }
    return () => onSent(name, out);
  }
  async function send(extra = {}) {
    if (!dirty) return false;
    let note = '';
    if (!may.push) {
      note = await dialog.prompt('A note for the approver (optional):', { title: 'Send for Approval', confirmText: 'Send' });
      if (note === null) return false;
    }
    try {
      return await file({ changes, note: note || '', ...(create ? { op: 'create' } : {}), ...extra }, create ? form.name.trim() : rec.displayName || rec.name || rec.id);
    } catch (err) {
      if (create && !extra.duplicateOk && err?.status === 409 && /^Already on the list/.test(err.message || '')) {
        return (await dialog.confirm(`${err.message} Add another one anyway?`, { title: `New ${noun}`, confirmText: 'Add Anyway' })) ? send({ duplicateOk: true }) : false;
      }
      setRefused(err?.message || 'Could not send the change.');
      throw err;
    }
  }
  // Put Back (Neil's plan, 12/29/2026): the values from before a change, as a change of its own.
  const backTo = (h) => Object.fromEntries(Object.entries(h.changes || {}).map(([f, v]) => [f, { from: getField(rec, f), to: v.from || '' }]).filter(([, v]) => v.from.trim() !== v.to.trim()));
  const canPutBack = (h) => canChange && !dirty && h.op !== 'create' && ['in_intacct', 'intacct_changed'].includes(h.status) && !h.changes?.taxId && !('name' in (h.changes || {}) && !h.changes.name.from) && Object.keys(backTo(h)).length > 0;
  async function putBack(h) {
    const back = backTo(h);
    const ok = await dialog.confirm(`${Object.entries(back).map(([f, v]) => `${FIELD_LABEL[f] || f}: ${v.from || 'blank'} to ${v.to || 'blank'}`).join('; ')}.${straight ? '' : ' A bookkeeper approves it first.'}`, { title: 'Put Back', confirmText: 'Put Back' });
    if (!ok) return false;
    return file({ changes: back, note: `Put back the change of ${formatDate(h.requestedAt)}` }, rec.displayName || rec.name || rec.id).catch((err) => { setRefused(err?.message || 'Could not put it back.'); throw err; });
  }

  const a = d?.activity;
  const readOnlyFacts = [['Entity', rec.entity], ['Updated In Intacct', rec.updatedAt ? formatDate(rec.updatedAt) : ''], ['Ledger Lines', Number.isFinite(rec.lines) ? rec.lines.toLocaleString('en-US') : a ? a.total.toLocaleString('en-US') : '']];
  const badges = (
    <>
      {rec.status && <Chip s={{ color: isInactive(rec) ? 'var(--dk-red-ink, #dc2626)' : 'var(--dk-green-ink, #16a34a)' }} label={isInactive(rec) ? 'Inactive' : rec.status[0].toUpperCase() + rec.status.slice(1)} />}
      {rec.awaitingIntacct && <Chip s={STATUS.approved} label="Awaiting Intacct" />}
      {rec.pendingChange && <Chip s={STATUS[rec.openStatus] || STATUS.pending} />}
      {Object.keys(rec.intacctChanged || {}).length > 0 && <Chip s={STATUS.intacct_changed} />}
    </>
  );
  return (
    <SidePanel label={create ? `New ${noun}` : `${noun} ${rec.id}`} title={create ? `New ${noun}` : `${noun} ${rec.id} - ${rec.displayName || rec.name || rec.id}`} badges={badges}
      caption={!canChange ? '' : `${straight ? 'Save writes to Intacct and reads it back.' : may.push ? 'A saved change waits as Approved until it is keyed into Intacct.' : 'Changes go to a bookkeeper for approval, then to Intacct.'}${isParty(kind) ? ' Bank details are never changed here.' : ''}`}
      tabs={create ? null : kind === 'vendor' ? VENDOR_TABS : isParty(kind) ? PANEL_TABS : PANEL_TABS.filter((t) => t.key !== 'lines')} tab={tab} onTab={onTab} onClose={tryClose}
      footer={(
        <div className="modal-footer" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {create || !isParty(kind) ? <span /> : <button type="button" className="secondary-btn" onClick={onLines} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><List size={13} /> View All Ledger Lines</button>}
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
            {!canChange && d && (
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {rec.pendingChange ? WAITS[rec.openStatus] || WAITS.pending : fromLedger || !canEdit ? 'Edits open once the full Intacct record is served.' : ''}
              </span>
            )}
            {canChange && dirty && <button type="button" className="secondary-btn" onClick={() => { setDraft(null); setRefused(''); }}>Undo Changes</button>}
            {canChange && <LoadingButton onClick={() => send()} disabled={!dirty || (create && !form.name.trim())} busyLabel={may.push ? 'Saving…' : 'Sending…'} doneLabel={may.push ? 'Saved' : 'Sent'}>{straight ? 'Save to Intacct' : may.push ? 'Save' : 'Send for Approval'}</LoadingButton>}
          </span>
        </div>
      )}>
      {state.error && <div role="alert" style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>{state.error}</div>}
      {refused && <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{refused}</p>}
      {canChange && !create && kind === 'vendor' && Object.keys(changes).some((f) => f.startsWith('address.')) && <p role="note" style={{ margin: 0, fontSize: 13, color: 'var(--warn-fg)' }}><WarnMark /> {CALL_FIRST}</p>}

      {(create || tab === 'details') && (
        <>
          {(isParty(kind) ? GROUPS : LIST_GROUPS).map((g) => (
            <PanelSection key={g.title} title={g.title} caption={g.caption}>
              {canChange ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                  {g.fields.filter((f) => !(create && f === 'status')).map((f) => (
                    <div key={f}>
                      <label htmlFor={`pf-${f}`} style={label}>{FIELD_LABEL[f]}</label>
                      {f === 'status' ? (
                        <select id={`pf-${f}`} value={getField(form, f) || 'active'} onChange={(e) => setDraft(setField(form, f, e.target.value))} style={{ ...control, width: '100%', ...(changes[f] ? CHANGED : {}) }}>
                          {statusChoices(getField(rec, f)).map((v) => <option key={v} value={v}>{capital(v)}</option>)}
                        </select>
                      ) : <input id={`pf-${f}`} type="text" title={f === 'taxId' ? 'Type all nine digits to change it' : undefined} value={getField(form, f)} onChange={(e) => setDraft(setField(form, f, e.target.value))}
                        style={{ ...control, width: '100%', ...(changes[f] ? CHANGED : {}) }} />}
                    </div>
                  ))}
                </div>
              ) : (
                <Facts items={g.title === 'Address' ? [['Address', addressText(rec.address)]] : g.fields.map((f) => [FIELD_LABEL[f], getField(rec, f)])} />
              )}
              {g.title === 'Basic Details' && !create && (
                <div style={{ marginTop: 12 }}><Facts items={[[`${noun} Number`, rec.id], ...(isParty(kind) ? readOnlyFacts : [])]} /></div>
              )}
            </PanelSection>
          ))}
          {rec.awaitingIntacct && (
            <p style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)' }}>
              Approved changes not yet keyed into Intacct: {Object.entries(rec.intacctValues || {}).map(([f, v]) => `${FIELD_LABEL[f] || f} (Intacct has ${v || 'blank'})`).join(', ')}.
            </p>
          )}
          {Object.keys(rec.intacctChanged || {}).length > 0 && (
            <p role="note" style={{ margin: 0, fontSize: 12, color: 'var(--warn-fg)' }}>
              <WarnMark />
              Changed in Intacct after the approval, so Intacct&apos;s value is shown: {changedInIntacctText(rec.intacctChanged)}.
            </p>
          )}
          {fromLedger && <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>Contact details show once the accounting app serves the full Intacct record.</p>}
        </>
      )}

      {!create && isParty(kind) && tab === 'lines' && (
        <PanelSection title="Ledger Activity" caption="The latest lines on the ledger; View All Ledger Lines opens every one.">
          {!d && !state.error ? <SkeletonBlocks count={2} /> : d?.activityError ? (
            <p style={{ margin: 0, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>The ledger could not be read: {d.activityError}</p>
          ) : a && (
            <>
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 13, marginBottom: 8 }}>
                <span><span style={factLabel}>Lines </span><strong>{a.total.toLocaleString('en-US')}</strong></span>
                <span><span style={factLabel}>Debits </span><strong>{onLines ? <button type="button" className="acct-drill" onClick={onLines} aria-label="Every ledger line behind the debits" title="View All Ledger Lines"><Amount value={a.debit} /></button> : <Amount value={a.debit} />}</strong></span>
                <span><span style={factLabel}>Credits </span><strong>{onLines ? <button type="button" className="acct-drill" onClick={onLines} aria-label="Every ledger line behind the credits" title="View All Ledger Lines"><Amount value={a.credit} /></button> : <Amount value={a.credit} />}</strong></span>
                {a.entities?.length > 0 && <span><span style={factLabel}>Entities </span>{a.entities.map((e) => e.name ? `${e.code} ${e.name}` : e.code).join(', ')}</span>}
              </div>
              {a.lines?.length ? (
                <div style={{ overflowX: 'auto' }}>
                  <table className="acct-partners">
                    <thead><tr><th style={th}>Date</th><th style={th}>Entry</th><th style={th}>Entity</th><th style={th}>Account</th><th style={th}>Memo</th><th style={{ ...th, textAlign: 'right' }}>Debit</th><th style={{ ...th, textAlign: 'right' }}>Credit</th></tr></thead>
                    <tbody>
                      {a.lines.map((l) => (
                        <tr key={l.lineId || `${l.entryNo}-${l.date}-${l.debit}-${l.credit}`}>
                          <td style={{ ...td, whiteSpace: 'nowrap' }}>{formatDate(l.date)}</td>
                          <td style={{ ...td, whiteSpace: 'nowrap' }}>{l.entryId
                            ? <button type="button" className="acct-drill" onClick={() => setOpenEntry({ id: l.entryId, no: l.entryNo })} aria-label={`Open entry ${l.entryNo || l.entryId}`}>{l.entryNo || 'Open'}</button>
                            : l.entryNo}</td>
                          <td style={{ ...td, whiteSpace: 'nowrap' }}>{l.entity}</td>
                          <td style={td}>{l.account} {l.accountName}</td>
                          <td style={td}>{l.memo}</td>
                          <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}><Amount value={l.debit} zero="blank" /></td>
                          <td style={{ ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}><Amount value={l.credit} zero="blank" /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {a.total > a.lines.length && <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>The latest {a.lines.length} of {a.total.toLocaleString('en-US')} lines - View All Ledger Lines opens every one in Reports.</p>}
                  {openEntry && <Suspense fallback={null}><EntryDetail key={openEntry.id} entryId={openEntry.id} entryNo={openEntry.no} onClose={() => setOpenEntry(null)} panel /></Suspense>}
                </div>
              ) : <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>No lines on the ledger you can read.</p>}
            </>
          )}
        </PanelSection>
      )}

      {!create && tab === 'compliance' && kind === 'vendor' && (
        <PanelSection title="Compliance" caption="Insurance, workers comp, license and W-9 - kept once here and on the job's Subs tab in Construction. Nothing goes to Intacct.">
          <Suspense fallback={<SkeletonBlocks count={1} />}><VendorCompliance vendorId={rec.id} /></Suspense>
        </PanelSection>
      )}

      {!create && tab === 'work' && kind === 'vendor' && (
        <PanelSection title="Work" caption="The tickets, jobs and properties this vendor is on in Nexus - only the ones you can open.">
          <Suspense fallback={<SkeletonBlocks count={2} />}><VendorWork vendorId={rec.id} /></Suspense>
        </PanelSection>
      )}

      {!create && tab === 'history' && (
        <PanelSection title="Change History" caption="Every change requested in Nexus, and what was decided.">
          {!d && !state.error ? <SkeletonBlocks count={1} /> : !d?.history?.length ? (
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>No change has been requested for this {noun.toLowerCase()} in Nexus.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="acct-partners">
                <thead><tr><th style={th}>Requested</th><th style={th}>Changes</th><th style={th}>Status</th><th style={th}>Note</th></tr></thead>
                <tbody>
                  {d.history.map((h) => (
                    <tr key={h.id}>
                      <td style={td}><AvatarName email={h.requestedBy} name={h.requestedByName} size={20} /><div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{formatDateTime(h.requestedAt)}</div></td>
                      <td style={td}>
                        {Object.entries(h.changes || {}).map(([f, v]) => (
                          <div key={f}><span style={{ color: 'var(--text-secondary)' }}>{FIELD_LABEL[f] || f}:</span> <s style={{ color: 'var(--text-muted)' }}>{v.from || '(blank)'}</s> {'->'} <strong>{v.to || '(blank)'}</strong></div>
                        ))}
                      </td>
                      <td style={td}><Chip s={STATUS[h.status] || STATUS.pending} label={STATUS[h.status]?.label || h.status} />{h.decidedByName && <div style={{ color: 'var(--text-muted)', fontSize: 12 }}><AvatarName email={h.decidedBy} name={h.decidedByName} size={16} /> · {formatDateTime(h.decidedAt)}</div>}
                        {h.intacctSeenAt && <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>Seen in Intacct {formatDateTime(h.intacctSeenAt)}</div>}</td>
                      <td style={{ ...td, whiteSpace: 'pre-wrap' }}><About r={h} />{canPutBack(h) && <div style={{ marginTop: 4 }}><LoadingButton className="secondary-btn" onClick={() => putBack(h)} busyLabel="Putting Back…" doneLabel="Put Back" style={{ fontSize: 12 }}>Put Back</LoadingButton></div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelSection>
      )}
    </SidePanel>
  );
}
