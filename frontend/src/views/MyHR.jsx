import { useState, useEffect, useRef, useMemo } from 'react';
import { crisisCheck } from '../lib/crisisSupport';
import {
  User, Phone, Mail, Heart, CalendarDays, Network,
  FileText, Download, Pencil, Check, X,
  Banknote, MessageSquarePlus, Package, ArrowRight,
  HardDrive, Folder, FolderOpen, ChevronRight, ChevronLeft, Eye,
  FileSignature, CircleHelp, MessageSquare, UserPen, Award,
} from 'lucide-react';
import OtherPhones from '../people/OtherPhones';
import PhoneField from '../components/PhoneField';
import { formatPhone, profileCountry } from '../lib/phone';
import { api } from '../api';
import EmployeeHandbookRow, { NexusHandbookRow } from '../components/EmployeeHandbookRow';
import { SkeletonBlocks, Spinner, CountSkeleton, LoadFailed } from '../components/AsyncState';
import { formatDate, formatDateLong } from '../lib/datetime';
import { approvedLeaveDays, fmtDays } from '../lib/workdayStats';
import { LeaveBalanceCard } from '../components/LeaveBalances';
import EgnytePreview from '../egnyte/EgnytePreview';
import { canPreview } from '../egnyte/lib';
import MyShifts from '../components/MyShifts';
import ReimbursementsTile from '../components/Reimbursements';
import { usePopupNudge } from '../lib/usePopupNudge';
import { SHEET_SHADOW, SHEET_EDGE } from '../lib/sheetStack';
import { useIsMobile } from '../lib/useIsMobile';
import { PurchaseRequestTile } from '../components/PurchaseRequests';
import { MyMoreDetails } from '../components/EmployeeCustomFields';
import { useHrLetters, LetterRequestForm, MyLetterRow, HrLetterQueue, letterIsOpen, letterMark } from '../components/HrLetters';
import { StatusLabel } from '../components/StatusLabel';
import { TICKET_STATUS_META, CLOSED_STATES } from '../tickets/ticketMeta';
import { uploadTicketEvidence } from '../tickets/evidenceUpload';
import { filesFromPaste } from '../tasks/lib';
import { setPendingOpen } from '../lib/pendingOpen';
import FormsTile from '../forms/FormsTile';
import { useRole } from '../contexts/RoleContext';
import { offlineRead } from '../lib/offline/read';
import MyWorkTile, { useMyMaintenanceWork } from '../maintenance/MyWorkTile';
import { openFile } from '../lib/openFile';
import { usePanelBack } from '../lib/usePanelBack';

// My HR - employee self-service. Shows ONLY the signed-in person's own record:
// profile (with self-service contact edits), hours graph, equipment, sealed
// e-sign documents, paystubs, and an "Ask HR" request channel. The HR module
// remains the HR team's admin console; this screen is baseline.
//
// Rendered as the "Overview" tab of Workday (TimeClock.jsx). Since Oct 2
// (Neil, Oct 1: "is there a need for the clock to be its own screen? ...
// it should be a widget and it should have the entire time clock in it")
// the Time Clock is the first thing on this page - TimeClock.jsx owns the
// punch state and hands the widget in as `clock` (a function of the first
// name, for its greeting). The hours - today, this week, the pay period -
// sit in that widget. Time-off
// REQUESTING and its full history live on the Time Off tab; the year's figure
// is on My Schedule's week line. Paystubs are a folder inside My
// Documents (Neil, Oct 1: "keep everything in my documents").
// Cleanup (Neil, 11/08/2026 - the phone page was 2,297px tall): the Hours,
// Time Off and Time With Us tiles and the profile card went; the actions are
// one row of pills under the clock; an empty widget is one line.
// Order (Neil, 12/16/2026): the face card leads the left column with Time Off
// under it, then My Equipment; My Documents sits under My Schedule in the
// main column. A phone's order is TimeClock.jsx's and did not change.
const STATUS_META = {
  pending:   { label: 'Pending',   bg: 'hsla(var(--color-orange),0.12)', fg: 'hsl(var(--color-orange))' },
  approved:  { label: 'Approved',  bg: 'hsla(var(--color-green),0.12)',  fg: 'hsl(var(--color-green))' },
  rejected:  { label: 'Rejected',  bg: 'hsla(var(--color-red),0.12)',    fg: 'hsl(var(--color-red))' },
  cancelled: { label: 'Cancelled', bg: 'var(--mist)',                    fg: 'var(--muted)' },
  open:      { label: 'Open',      bg: 'hsla(var(--color-blue),0.12)',   fg: 'hsl(var(--color-blue))' },
  resolved:  { label: 'Resolved',  bg: 'hsla(var(--color-green),0.12)',  fg: 'hsl(var(--color-green))' },
};
const ASK_TYPES = [
  ['document', 'Update a document'], ['profile', 'Profile change'],
  ['question', 'Question for HR'], ['other', 'Something else'],
];
// What New Request offers (Neil, Oct 28 2026: HR letters joined Ask HR). A
// pick shows its form: "letter" is an HR Letters request (only when the
// company offers letters), the rest file a confidential HR ticket.
const ASK_CHOICES = [
  { key: 'letter', label: 'Request a Letter', hint: 'Employment verification, salary, visa and more', Icon: FileSignature },
  { key: 'document', label: 'Update a Document', hint: 'A renewed ID, visa or certificate', Icon: FileText },
  { key: 'profile', label: 'Profile Change', hint: 'Name, job, department or bank details', Icon: UserPen },
  { key: 'question', label: 'Question for HR', hint: 'Policies, pay, benefits or leave', Icon: CircleHelp },
  { key: 'other', label: 'Something Else', hint: 'Anything else for HR', Icon: MessageSquare },
];
// The server's limit (backend/hr_tickets.py MESSAGE_MAX). Said before sending,
// never a maxLength: that cuts a pasted letter without a word.
const ASK_MAX = 20000;
// What each kind is called on the ticket (hr_tickets.KIND_LABEL) - the row title.
const ASK_KIND_LABEL = { document: 'Document Update', profile: 'Profile Change', question: 'HR Question', other: 'Other HR Request' };

// Ask HR runs through Tickets (Neil, Oct 27 2026): a request is a confidential
// HR ticket - only the person, the people they add and HR see it. My Requests
// lists those tickets (`source: 'ticket'`) and opens one in the ticket drawer
// on Support; requests answered before the move are Earlier Requests
// (`source: 'earlier'`), read-only.
const askIsTicket = (a) => a.source === 'ticket';
const askIsOpen = (a) => (askIsTicket(a) ? !CLOSED_STATES.includes(a.status) : a.status === 'open');
const openAskTicket = (id) => {
  setPendingOpen('ticket', id);
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'support' } }));
  window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } }));
};

// Ask HR updates (Pranshu, Oct 15 2026): a request HR has acted on - answered,
// resolved, or otherwise moved off Open - wears a dot on the Ask HR button
// until the person opens the panel. The mark changes when HR acts again, so
// a second answer is a new dot.
// shortcut: "seen" lives in this browser's localStorage, so a reply read on
// the phone still shows a dot on the laptop - move it to a column on the
// request row if that ever matters.
const ASK_SEEN_KEY = 'nexus:askhr-seen';
// A ticket starts In Progress the moment HR's contact takes it, so only a
// reply or a finished request counts as news there.
const askMark = (a) => (askIsTicket(a)
  ? ((a.response || CLOSED_STATES.includes(a.status)) ? `${a.status || ''}|${a.responseAt || ''}|${a.response || ''}` : '')
  : (a.response || a.resolvedAt || (a.status && a.status !== 'open'))
    ? `${a.status || ''}|${a.resolvedAt || ''}|${a.response || ''}` : '');
function readAskSeen() {
  try { return JSON.parse(localStorage.getItem(ASK_SEEN_KEY) || '{}') || {}; } catch { return {}; }
}
function writeAskSeen(m) {
  try { localStorage.setItem(ASK_SEEN_KEY, JSON.stringify(m)); } catch { /* storage unavailable - the dot just comes back */ }
}

const fmtD = (iso) => formatDateLong(iso, '-');

function Row({ Icon, label, value }) {
  if (!value) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
      <Icon size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
      <span style={{ fontSize: 13, color: 'var(--muted)', width: 118, flexShrink: 0 }}>{label}</span>
      <span style={{ fontSize: 13, color: 'var(--ink)', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }} title={typeof value === 'string' ? value : undefined}>{value}</span>
    </div>
  );
}

export function MyHROverview({ onOpenTimeOff, onOpenPurchase, clock = null, focusConfirm = '', openReimbursements = false, askFocus = null, leaveBalance = null, openForm = null }) {
  // A "confirm your schedule" bell or email (Shifts Phase 3a) lands here:
  // My Schedule shows that share's banner - bring the card into view.
  useEffect(() => {
    if (!focusConfirm) return undefined;
    const t = setTimeout(() => document.getElementById('myhr-schedule')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 400);
    return () => clearTimeout(t);
  }, [focusConfirm]);
  // Pay, documents and Ask HR are not opened through Act As (Neil, 12/29/2026):
  // say so, instead of "none yet".
  const acting = !!useRole()?.actingAs;
  const [profile, setProfile] = useState(null);
  const [profErr, setProfErr] = useState('');
  const [kudos, setKudos] = useState(null);   // { thisYear, latestFrom } - the one Kudos row (Neil, 11/08/2026)
  const [docs, setDocs] = useState(null);     // null = loading, false = failed
  const [leave, setLeave] = useState(null);   // null = loading, false = failed
  const [stubs, setStubs] = useState(null);   // null = loading, false = failed
  const [assets, setAssets] = useState(null);
  const [asks, setAsks] = useState([]);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({});
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState({});
  const [askForm, setAskForm] = useState({ type: '', message: '' });   // type '' = nothing picked yet
  const [askFile, setAskFile] = useState(null);
  const askFileRef = useRef(null);
  const [askBusy, setAskBusy] = useState(false);

  // ── Card filters ──
  const [docQuery, setDocQuery] = useState('');
  const [openDocSections, setOpenDocSections] = useState({});   // { [sectionKey]: true } - collapsed by default, click a folder to list its files
  const [docPage, setDocPage] = useState({});                   // { [sectionKey]: pageNumber } - a folder with >10 files paginates
  const [previewFile, setPreviewFile] = useState(null);         // file object for the in-app viewer, or null
  // { rootFiles, folders: [{ name, files }] } - my own Egnyte person folder,
  // in the SAME folder shape as Egnyte (Neil/Visesh, Sep 10: "I want the
  // folder also same they are in Egnyte"), minus subfolders wired as hidden
  // (people.my-documents-excluded-subfolder-names, e.g. Confidential). null =
  // loading, false = failed, {} = not available (no wiring / no folder / Egnyte off).
  const [egnyteDocs, setEgnyteDocs] = useState(null);
  const [handbook, setHandbook] = useState(null);   // null = none | { files } | { failed: true }
  useEffect(() => {
    if (!profile?.handbookFolder) return undefined;
    let on = true;
    api.myHrHandbook()
      .then(d => { if (on) setHandbook(d?.available ? { files: d.files || [] } : { failed: true }); })
      .catch(() => { if (on) setHandbook({ failed: true }); });
    return () => { on = false; };
  }, [profile?.handbookFolder]);
  // The handbook kept in Nexus (Pranshu, 12/31/2026); a failed load leaves the row out - its bell and the yellow bar still lead there.
  const [nexusBook, setNexusBook] = useState(null);
  useEffect(() => {
    let on = true;
    api.kbHandbook().then(d => { if (on) setNexusBook(d); }).catch(() => {});
    return () => { on = false; };
  }, []);
  const [assetFilter, setAssetFilter] = useState('all');
  const [askFilter, setAskFilter] = useState('all');
  const [askOpen, setAskOpen] = useState(false);
  // The Ask HR panel (top-right button) and what was new when it opened.
  const [askPanel, setAskPanel] = useState(false);
  // A click outside nudges instead of closing (lib/usePopupNudge.js).
  const { nudge: nudgeAsk, reset: resetAskNudge, popupClass: askPopupClass, closeClass: askCloseClass } = usePopupNudge();
  const phone = useIsMobile('(max-width: 640px)');
  useEffect(() => { if (!askPanel) resetAskNudge(); }, [askPanel, resetAskNudge]);
  const askRef = useRef(null);
  usePanelBack(askPanel && phone, askRef, () => { setAskPanel(false); setAskOpen(false); });
  const [askSeen, setAskSeen] = useState(readAskSeen);
  const [askFresh, setAskFresh] = useState(() => new Set());
  // HR letters live in Ask HR (Neil, Oct 28 2026): mine are in My Requests
  // beside the tickets (seen-marks keyed `l:<id>`), and the ones waiting on
  // me as HR head the panel - `letterOpen` is the one under review.
  const letters = useHrLetters();
  const [letterOpen, setLetterOpen] = useState('');
  const isAskUnseen = (a) => { const m = askMark(a); return !!m && askSeen[a.id] !== m; };
  const isLetterUnseen = (r) => { const m = letterMark(r); return !!m && askSeen[`l:${r.id}`] !== m; };
  const askUnseen = asks.filter(isAskUnseen).length + letters.rows.filter(isLetterUnseen).length;
  const askOpenCount = asks.filter(askIsOpen).length + letters.rows.filter(letterIsOpen).length;
  const letterQueue = letters.queue.length;
  const openAskPanel = () => {
    setAskFresh(new Set([...asks.filter(isAskUnseen).map((a) => a.id), ...letters.rows.filter(isLetterUnseen).map((r) => `l:${r.id}`)]));
    const next = { ...askSeen };
    asks.forEach((a) => { const m = askMark(a); if (m) next[a.id] = m; });
    letters.rows.forEach((r) => { const m = letterMark(r); if (m) next[`l:${r.id}`] = m; });
    setAskSeen(next);
    writeAskSeen(next);
    setAskPanel(true);
  };
  // An Ask HR link (a letter bell, an Approvals row) opens the panel; one
  // naming a letter request opens it for review on top.
  useEffect(() => {
    if (!askFocus?.n) return;
    openAskPanel();
    if (askFocus.letter) setLetterOpen(askFocus.letter);
    if (askFocus.compose) setAskOpen(true);   // "ask-hr:new" - on New Request
  }, [askFocus?.n]);   // eslint-disable-line react-hooks/exhaustive-deps
  // What arrives while the panel is open (a link opens it before the lists
  // load) is marked and seen there too, so the dot does not come back.
  useEffect(() => {
    if (!askPanel) return;
    const newAsks = asks.filter(isAskUnseen);
    const newLetters = letters.rows.filter(isLetterUnseen);
    if (!newAsks.length && !newLetters.length) return;
    setAskFresh((f) => new Set([...f, ...newAsks.map((a) => a.id), ...newLetters.map((r) => `l:${r.id}`)]));
    const next = { ...askSeen };
    newAsks.forEach((a) => { next[a.id] = askMark(a); });
    newLetters.forEach((r) => { next[`l:${r.id}`] = letterMark(r); });
    setAskSeen(next);
    writeAskSeen(next);
  }, [askPanel, asks, letters.rows]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!askPanel) return undefined;
    // Escape inside the letter review closes the review, not the panel.
    const onKey = (e) => { if (e.key === 'Escape' && !letterOpen) { setAskPanel(false); setAskOpen(false); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [askPanel, letterOpen]);
  const flash = (t, ok = true) => { setToast({ t, ok }); setTimeout(() => setToast(null), 4000); };

  // My Documents: three reads, one card. Each failure is kept apart from "none"
  // (an employee with the API down read "No documents yet."); Try Again asks
  // only for what failed.
  const loadDocs = (only = null) => {
    if (!only || only.docs) { setDocs(null); api.myHrDocs().then(d => setDocs(Array.isArray(d) ? d : [])).catch(() => setDocs(false)); }
    if (!only || only.stubs) { setStubs(null); api.myPaystubs().then(r => setStubs(Array.isArray(r) ? r : [])).catch(() => setStubs(false)); }
    if (!only || only.egnyte) { setEgnyteDocs(null); api.myhrEgnyteDocs().then(d => setEgnyteDocs(d?.available ? { rootFiles: d.rootFiles || [], folders: d.folders || [] } : {})).catch(() => setEgnyteDocs(false)); }
  };
  const docsFailed = { docs: docs === false, stubs: stubs === false, egnyte: egnyteDocs === false };
  const anyDocsFailed = !acting && Object.values(docsFailed).some(Boolean);   // Act As is refused on purpose, not a failure
  const docsLoading = docs === null || stubs === null || egnyteDocs === null;
  const docsRetry = (
    <LoadFailed onRetry={() => loadDocs(docsFailed)}
      text={`${[docsFailed.docs && 'Signed documents', docsFailed.stubs && 'Paystubs', docsFailed.egnyte && 'Your HR folder'].filter(Boolean).join(', ')} could not be loaded.`} />
  );

  useEffect(() => {
    // Through the phone (field offline, Neil 11/03/2026): with no signal the
    // tiles - Fill a Form among them - still draw from the last copy kept.
    offlineRead('myhr:profile', () => api.myHrProfile()).then(setProfile).catch(e => setProfErr(e?.message || 'Could not load your profile'));
    api.perfKudosSummary().then(setKudos).catch(() => {});
    loadDocs();
    api.timeOffMine().then(l => setLeave(Array.isArray(l) ? l : [])).catch(() => setLeave(false));
    // Normalized: Overview now carries the Time Clock, so a malformed answer
    // here must never take the punch buttons down with it.
    api.myAssets().then(a => setAssets({ assignments: a?.assignments || [], checkouts: a?.checkouts || [] }))
      .catch(() => setAssets({ assignments: [], checkouts: [] }));
    api.myHrRequests().then(r => setAsks(Array.isArray(r) ? r : [])).catch(() => {});
  }, []);

  const startEdit = () => {
    const em = profile?.personal?.emergency || {};
    setForm({
      personal_email: profile?.personalEmail || '', phone: profile?.phone || '', other_phones: profile?.otherPhones || [],
      emergency_name: em.name || '', emergency_relationship: em.relationship || '', emergency_phone: em.phone || '',
    });
    setEditing(true);
  };
  const saveEdit = async () => {
    setSaving(true);
    try { setProfile(await api.myHrProfileSave(form)); setEditing(false); flash('Profile updated'); }
    catch (e) { flash(e?.message || 'Could not save', false); }
    finally { setSaving(false); }
  };
  const openUrl = (key, fn) => async (id) => {
    setBusy(p => ({ ...p, [key + id]: true }));
    try { await openFile(() => fn(id)); }
    catch (e) { flash(e?.message || 'Could not download', false); }
    finally { setBusy(p => ({ ...p, [key + id]: false })); }
  };
  const download = openUrl('doc', api.myHrDocDownload);
  const downloadStub = openUrl('stub', api.myPaystubDownload);
  // Egnyte files stream through /myhr (server checks the path is in MY wired
  // folder), so this saves the blob rather than opening a signed URL.
  const downloadEgnyte = async (f) => {
    setBusy(p => ({ ...p, ['egn' + f.path]: true }));
    try {
      const { blob } = await api.myhrEgnyteFile(f.path);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = f.name || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) { flash(e?.message || 'Could not download', false); }
    finally { setBusy(p => ({ ...p, ['egn' + f.path]: false })); }
  };

  // My HR's own-folder-only endpoint, not the general-purpose /egnyte/file -
  // passed into EgnytePreview so View/Download stay behind the SAME
  // authorization check (own folder, hidden subfolders excluded) as the row's
  // regular download button.
  const myhrFetchPreview = async (path) => (await api.myhrEgnyteFilePreview(path)).blob;
  const myhrDownloadFile = async (path, name) => {
    const { blob } = await api.myhrEgnyteFile(path);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name || 'download';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const egnyteFileRow = (f) => ({
    key: 'g:' + f.path, kind: 'egnyte', title: f.name, file: f,
    meta: f.size ? `${Math.max(1, Math.round(f.size / 1024))} KB` : 'File', sortKey: f.lastModified || '',
    busyKey: 'egn' + f.path, onDownload: () => downloadEgnyte(f),
  });

  // Sealed e-sign PDFs, newest first - always its own section. Kept separate
  // from the Egnyte groups below since it isn't part of the Egnyte tree.
  const esignRows = useMemo(() => (docs || []).map(d => ({
    key: 'e:' + d.requestId, kind: 'esign', title: d.title,
    meta: `Completed ${fmtD(d.completedAt?.slice(0, 10))}`, sortKey: d.completedAt || '',
    busyKey: 'doc' + d.requestId, onDownload: () => download(d.requestId),
  })).sort((a, b) => (b.sortKey || '').localeCompare(a.sortKey || '')), [docs]);

  // One section per real Egnyte subfolder, in Egnyte's own order, plus a
  // trailing "Other files" section for anything sitting loose at the root of
  // the person folder - mirrors the actual Egnyte tree instead of a single
  // flattened list (Pranshu, Sep 10).
  const egnyteSections = useMemo(() => {
    if (!egnyteDocs) return [];
    const sections = (egnyteDocs.folders || [])
      .filter(g => (g.files || []).length)
      .map(g => ({ key: 'f:' + g.name, name: g.name, rows: g.files.map(egnyteFileRow) }));
    if ((egnyteDocs.rootFiles || []).length) {
      sections.push({ key: 'f:root', name: 'Other files', rows: egnyteDocs.rootFiles.map(egnyteFileRow) });
    }
    return sections;
  }, [egnyteDocs]);

  // Paystubs HR uploads (Neil, Oct 1: no separate My Paystubs card - "keep
  // everything in my documents"), newest first, as their own folder.
  const stubRows = useMemo(() => (stubs || []).map(s => ({
    key: 's:' + s.id, kind: 'stub', title: s.name,
    meta: `Added ${fmtD(s.createdAt?.slice(0, 10))}`, sortKey: s.createdAt || '',
    busyKey: 'stub' + s.id, onDownload: () => downloadStub(s.id),
  })).sort((a, b) => (b.sortKey || '').localeCompare(a.sortKey || '')), [stubs]);

  // The Employee Handbook's folder (Neil, 12/02/2026): California employees
  // only - the server lists it for nobody else. Its files open like every
  // other document here (View / Download), through the same file route.
  const handbookRows = useMemo(() => (handbook?.files || []).map(egnyteFileRow), [handbook]);

  const docSections = useMemo(() => {
    const sections = [];
    if (handbookRows.length) sections.push({ key: 'handbook', name: 'Employee Handbook', rows: handbookRows });
    if (esignRows.length) sections.push({ key: 'esign', name: 'Signed Documents', rows: esignRows });
    if (stubRows.length) sections.push({ key: 'stubs', name: 'Paystubs', rows: stubRows });
    sections.push(...egnyteSections);
    return sections;
  }, [handbookRows, esignRows, stubRows, egnyteSections]);
  const totalDocCount = docSections.reduce((n, s) => n + s.rows.length, 0);

  const DOCS_PAGE_SIZE = 10;

  const docFileRow = (d) => (
    <div key={d.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line)' }}>
      {d.kind === 'egnyte'
        ? <HardDrive size={15} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />
        : d.kind === 'stub'
          ? <Banknote size={15} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />
          : <FileText size={15} style={{ color: 'hsl(var(--color-blue))', flexShrink: 0 }} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</div>
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{d.meta}</div>
      </div>
      {d.kind === 'egnyte' && canPreview(d.file) && (
        <button className="secondary-btn" onClick={() => setPreviewFile(d.file)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 12px', flexShrink: 0 }}>
          <Eye size={12} /> View
        </button>
      )}
      <button className="secondary-btn" onClick={d.onDownload} disabled={!!busy[d.busyKey]}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 12px', flexShrink: 0 }}>
        {busy[d.busyKey] ? <Spinner size={12} /> : <Download size={12} />} {d.kind === 'egnyte' ? 'Download' : 'PDF'}
      </button>
    </div>
  );

  // A folder's rows for the CURRENT page - >10 files paginates instead of one
  // long scroll (Pranshu, Sep 10). Page resets implicitly whenever the
  // filtered row count shrinks below the stored page (e.g. a new search).
  const docPageFor = (s) => {
    const totalPages = Math.max(1, Math.ceil(s.rows.length / DOCS_PAGE_SIZE));
    const page = Math.min(docPage[s.key] || 1, totalPages);
    return { page, totalPages, rows: s.rows.slice((page - 1) * DOCS_PAGE_SIZE, page * DOCS_PAGE_SIZE) };
  };

  const DocPager = ({ sectionKey, page, totalPages }) => totalPages <= 1 ? null : (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '10px 0 4px' }}>
      <button type="button" className="secondary-btn" disabled={page <= 1}
        onClick={() => setDocPage(p => ({ ...p, [sectionKey]: page - 1 }))}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 12, padding: '4px 9px' }}>
        <ChevronLeft size={12} /> Prev
      </button>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>Page {page} of {totalPages}</span>
      <button type="button" className="secondary-btn" disabled={page >= totalPages}
        onClick={() => setDocPage(p => ({ ...p, [sectionKey]: page + 1 }))}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 12, padding: '4px 9px' }}>
        Next <ChevronRight size={12} />
      </button>
    </div>
  );

  const askOver = askForm.message.trim().length > ASK_MAX;
  const submitAsk = async () => {
    if (!askForm.message.trim() || askOver) return;
    // Crisis support (11/02/2026): resources card first when the message
    // expresses suicidal intent or self-harm; the request is still sent.
    await crisisCheck(askForm.message);
    setAskBusy(true);
    try {
      // Filed as an HR ticket; the file goes on it through the ticket upload
      // path (the private ticket-evidence bucket), like any ticket attachment.
      const created = await api.myHrRequestCreate({ type: askForm.type, message: askForm.message });
      let fileNote = '';
      if (askFile) {
        try {
          const url = await uploadTicketEvidence(askFile, 'ask-hr');
          await api.addTicketAttachment(created.id, { name: askFile.name, size: String(askFile.size || ''),
            kind: askFile.type?.startsWith('image/') ? 'image' : 'doc', url });
          created.attachmentName = askFile.name;
        } catch { fileNote = ' - the file did not upload, add it on the request'; }
      }
      setAsks(a => [created, ...a]);
      setAskForm({ type: '', message: '' });
      setAskFile(null);
      if (askFileRef.current) askFileRef.current.value = '';
      setAskOpen(false);
      flash(`Sent to HR - you’ll hear back here${fileNote}`, !fileNote);
    } catch (e) { flash(e?.message || 'Could not send', false); }
    finally { setAskBusy(false); }
  };

  const goInventory = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'inventory', sub: 'checkouts' } }));

  // ── Derived stats ──
  // Leave = approved WORKING days (Mon-Fri) inside this calendar year, a
  // partial day as its share of 8 hours (lib/workdayStats.js). The old count
  // added calendar days incl. weekends and whole days for 2-hour requests.
  const yr = new Date().getFullYear();
  const leaveDaysThisYear = Array.isArray(leave) ? approvedLeaveDays(leave, yr) : null;
  const leaveLabel = leave === null ? <CountSkeleton /> : leaveDaysThisYear == null ? '-' : `${fmtDays(leaveDaysThisYear)}d`;

  const em = profile?.personal?.emergency || {};
  // Where a number with no country code of its own belongs: the person's country (Neil, 12/29/2026).
  const phoneCountry = profileCountry(profile);
  const initials = profile ? `${(profile.firstName || ' ')[0]}${(profile.lastName || ' ')[0]}`.trim().toUpperCase() : '';
  const input = { width: '100%' };
  const lbl = { fontSize: 12, fontWeight: 700, color: 'var(--muted)', display: 'block', margin: '10px 0 4px' };
  // My Schedule's week picker stands on the title's line on a phone (Neil,
  // 12/12/2026: "so it doesn't waste another line") - MyShifts draws it here.
  const [weekSlot, setWeekSlot] = useState(null);
  const cardHead = (title, sub, action) => (
    <div className="dash-card-head">
      <div>
        <div className="dash-card-title">{title}</div>
        {sub && <div className="dash-card-sub">{sub}</div>}
      </div>
      {action}
    </div>
  );

  // The status chip on an Earlier Request in the Ask HR panel (the pre-ticket
  // requests; ticket rows use StatusLabel).
  const chip = (s) => { const m = STATUS_META[s] || STATUS_META.pending; return <span style={{ padding: '2px 10px', borderRadius: 14, fontSize: 11, fontWeight: 700, background: m.bg, color: m.fg, flexShrink: 0 }}>{m.label}</span>; };
  const pendingCount = Array.isArray(leave) ? leave.filter(r => r.status === 'pending').length : 0;
  // The year's time off rides My Schedule's week line (Neil, 11/08/2026 - the
  // Time Off This Year tile went): the figure opens the Time Off tab, the
  // pending count follows it. The balances are their own section (Neil,
  // 12/01/2026), under My Profile.
  const timeOffTrail = (
    <>
      Time off this year:{' '}
      <button type="button" className="wd-trail-link" onClick={onOpenTimeOff}
        title={`Approved time off in ${yr}, counted in working days (Mon-Fri). A partial day counts as its share of an 8-hour day. Opens Time Off.`}>
        {leaveLabel}
      </button>
      {pendingCount ? ` · ${pendingCount} pending` : ''}
    </>
  );
  const clockParts = typeof clock === 'function' ? clock() : null;
  const myWork = useMyMaintenanceWork();

  return (
    <div className="wd-overview" style={{ animation: 'fadeIn var(--transition-normal) ease-in-out', fontFamily: 'var(--wk-font)' }}>
      {toast && (
        <div style={{ padding: '9px 14px', borderRadius: 10, marginBottom: 14, fontSize: 13, fontWeight: 600,
          background: toast.ok ? 'hsla(var(--color-green),0.1)' : 'rgba(220,38,38,0.08)',
          color: toast.ok ? 'hsl(var(--color-green))' : 'var(--dk-red-ink, #b91c1c)' }}>{toast.t}</div>
      )}

      {/* Top of the page: the Workday actions, then the clock card with its
          Today / This Week / Pay Period summary (Neil, 11/10/2026: the actions
          lead) - neither waits on the HR profile. */}
      {/* The actions (Neil, 11/08/2026): ONE row of pill tiles over the clock
          card - My Tickets when there is work (first - Neil), Ask HR,
          Reimbursements, Purchase Request, Fill a Form when there is one -
          equal widths, 2 x 2 on a narrow window, a stack on a phone
          (wd-actions in TimeClock.jsx's Workday styles). The Hours tile went
          (the summary beside the punch card already says This Week), so did
          Time Off This Year (on My Schedule's week line) and Time With Us
          (now a line on Workday > Performance). */}
      <div className="wd-actions">
            {/* My Tickets (Neil, 11/04/2026): shows only when there is work - and always, at 0, for someone on a maintenance team. Leads the row (Neil, 11/08/2026). */}
            <MyWorkTile {...myWork} />
            {/* Ask HR (Pranshu, Oct 15 2026): a button, not a card at the
                bottom. It opens the panel with New Request and every request
                sent; a dot says HR did something you have not looked at yet. */}
            <button type="button" className="dk-stat wd-stat wd-askhr" onClick={openAskPanel}
              aria-label={askUnseen ? `Ask HR, ${askUnseen} update${askUnseen === 1 ? '' : 's'} from HR`
                : letterQueue ? `Ask HR, ${letterQueue} letter${letterQueue === 1 ? '' : 's'} to prepare` : 'Ask HR'}>
              <span className="wd-askhr-badge" aria-hidden="true">
                <MessageSquarePlus size={18} />
                {(askUnseen > 0 || letterQueue > 0) && <span data-askhr-dot className="wd-askhr-dot" />}
              </span>
              <span className="wd-stat-text">
                <span className="wd-askhr-title">Ask HR</span>
                <span className={`wd-askhr-sub${askUnseen || letterQueue ? ' wd-askhr-sub--new' : ''}`}>
                  {askUnseen ? `${askUnseen} update${askUnseen === 1 ? '' : 's'} from HR`
                    : letterQueue ? `${letterQueue} letter${letterQueue === 1 ? '' : 's'} to prepare`
                      : askOpenCount ? `${askOpenCount} open request${askOpenCount === 1 ? '' : 's'}`
                        : letters.types.length ? 'Letters and questions' : 'Documents and questions'}
                </span>
              </span>
              <span className="wd-askhr-cta" aria-hidden="true">{askUnseen ? 'View' : letterQueue ? 'Review' : 'Ask a Question'} <ArrowRight size={13} /></span>
              <ArrowRight className="wd-askhr-go" size={15} aria-hidden="true" />
            </button>
            {/* Reimbursements (Neil, Oct 18 2026): beside Ask HR, a panel - not a new tab. */}
            <ReimbursementsTile autoOpen={openReimbursements} flash={flash} />
            {/* Purchase Request (Neil, Oct 22 2026): moved here from Item Management - opens the Purchase Requests popup (Sagar, Oct 27), like Reimbursements. */}
            <PurchaseRequestTile onOpen={onOpenPurchase || (() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'myhr', sub: 'purchase' } })))} />
            {/* Fill a Form (Forms & Checklists, Neil 11/02/2026): the forms this person may fill, in the fill sheet. Shows only when there is one. `openForm` is the "form:<id>" / "form:pick" deep link. */}
            <FormsTile autoOpen={openForm} flash={flash} />
      </div>
      {clockParts ? clockParts.card : clock}
      {/* No checklist steps on Workday (Oct 28 2026): an owner's steps are
          subtasks on their My Tasks. */}
      {/* No salary advance card on Workday (Neil, Oct 29 2026): an advance is
          asked for someone from their Time Sheet (TimeSheetAdvances). */}
      {/* Delegate My Approvals moved to the Time Off tab (Neil, Oct 20). */}

      {profErr ? (
        <div className="dash-card" style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: 40 }}>{profErr}</div>
      ) : !profile ? (
        <SkeletonBlocks count={3} height={110} />
      ) : (
        <>
          <div className="myhr-grid">

            {/* ── Left rail: the face card, time off, equipment ── (minWidth 0: a long line
                must wrap, not widen the column past a phone) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
              {/* My Profile, compact (Neil, 11/08/2026, after seeing the
                  cleanup): the header row, Reports to and Start date, then
                  Contact & Emergency as the old card had it - the one thing
                  edited here. No work email or employment rows. It leads
                  the column (Neil, 12/16/2026). */}
              <div className="dash-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 10 }}>
                  {profile.photoUrl
                    ? <img src={profile.photoUrl} alt="" style={{ width: 54, height: 54, borderRadius: '50%', objectFit: 'cover' }} />
                    : <div style={{ width: 54, height: 54, borderRadius: '50%', background: 'var(--mist)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 18, color: 'var(--muted)' }}>{initials || <User size={22} />}</div>}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ink)' }}>{profile.firstName} {profile.lastName}</div>
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>{[profile.jobTitle, profile.department].filter(Boolean).join(' · ')}</div>
                  </div>
                </div>
                {/* No employee code here (Neil, Oct 1): it is only used for
                    Intacct reporting, so it stays in People for HR and
                    accounting and means nothing to the employee. */}
                <Row Icon={Network} label="Reports to" value={profile.manager} />
                <Row Icon={CalendarDays} label="Start date" value={formatDate(profile.startDate)} />
                {/* Kudos (Neil, 11/08/2026): this year's count and the latest sender, to Workday > Performance; nothing when zero. */}
                {kudos?.thisYear > 0 && (
                  <Row Icon={Award} label="Kudos" value={(
                    <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'myhr', sub: 'performance' } }))}
                      style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textAlign: 'left', display: 'block', width: '100%', whiteSpace: 'normal', lineHeight: 1.35 }}>
                      {kudos.thisYear} this year{kudos.latestFrom ? ` · latest from ${kudos.latestFrom}` : ''}
                    </button>
                  )} />
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '16px 0 2px' }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', flex: 1 }}>Contact & Emergency</span>
                  {!editing && (
                    <button className="secondary-btn" onClick={startEdit} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px' }}>
                      <Pencil size={12} /> Edit
                    </button>
                  )}
                </div>

                {!editing ? (
                  <div>
                    <Row Icon={Mail} label="Personal email" value={profile.personalEmail} />
                    <Row Icon={Phone} label="Mobile phone" value={formatPhone(profile.phone, phoneCountry)} />
                    {(profile.otherPhones || []).map(p => <Row key={p.number} Icon={Phone} label={p.kind} value={p.hrOnly ? `${formatPhone(p.number, phoneCountry)} (HR only)` : formatPhone(p.number, phoneCountry)} />)}
                    <Row Icon={Heart} label="Emergency" value={em.name ? [em.name, em.relationship && `(${em.relationship})`, formatPhone(em.phone, phoneCountry)].filter(Boolean).join(' · ') : ''} />
                    {!profile.personalEmail && !profile.phone && !em.name && (
                      <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>Nothing here yet - add your contact details so HR can reach you.</div>
                    )}
                  </div>
                ) : (
                  <div>
                    <label style={lbl}>Personal email</label>
                    <input className="form-input" style={input} value={form.personal_email} onChange={e => setForm(f => ({ ...f, personal_email: e.target.value }))} />
                    <label style={lbl} htmlFor="myhr-phone">Mobile phone</label>
                    <PhoneField id="myhr-phone" value={form.phone} onChange={v => setForm(f => ({ ...f, phone: v }))} defaultCountry={phoneCountry} ariaLabel="Mobile Phone" />
                    <label style={lbl}>Other numbers</label>
                    <OtherPhones value={form.other_phones} onChange={v => setForm(f => ({ ...f, other_phones: v }))} defaultCountry={phoneCountry} />
                    <label style={lbl}>Emergency contact name</label>
                    <input className="form-input" style={input} value={form.emergency_name} onChange={e => setForm(f => ({ ...f, emergency_name: e.target.value }))} />
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                      <div>
                        <label style={lbl}>Relationship</label>
                        <input className="form-input" style={input} value={form.emergency_relationship} onChange={e => setForm(f => ({ ...f, emergency_relationship: e.target.value }))} />
                      </div>
                      <div>
                        <label style={lbl} htmlFor="myhr-em-phone">Their phone</label>
                        <PhoneField id="myhr-em-phone" value={form.emergency_phone} onChange={v => setForm(f => ({ ...f, emergency_phone: v }))} defaultCountry={phoneCountry} ariaLabel="Emergency Contact Phone" compact />
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
                      <button className="secondary-btn" onClick={() => setEditing(false)} disabled={saving}><X size={13} /> Cancel</button>
                      <button className="primary-btn" onClick={saveEdit} disabled={saving}>
                        {saving ? <><Spinner size={13} /> Saving…</> : <><Check size={13} /> Save</>}
                      </button>
                    </div>
                    <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 10 }}>
                      Name, job, department or bank changes go through HR - use "Ask HR" for those.
                    </p>
                  </div>
                )}
              </div>

              {/* Time Off (Neil, 12/01/2026): what vacation and sick time is
                  left to take - the Time Off tab's own rows (LeaveBalanceCard,
                  the same payload TimeClock hands both tabs). Nothing until
                  HR turns balances on. Under the face card (Neil,
                  12/16/2026: "put the face card in the top left where Time
                  Off is"); a phone still reads it right after My Schedule. */}
              <LeaveBalanceCard balance={leaveBalance} requests={Array.isArray(leave) ? leave : null}
                onRequest={onOpenTimeOff} className="dash-card" />

              {/* More Details (Oct 27 2026): the fields HR shares with employees -
                  nothing at all until there is one. */}
              <MyMoreDetails />

              {/* ── My Equipment ── one line while nothing is checked out
                  (Neil, 11/08/2026), the card as before once there is. */}
              {!assets || assets.assignments.length + assets.checkouts.length === 0 ? (
                <div className="dash-card wd-oneline">
                  <span className="dash-card-title">My Equipment</span>
                  <span className="wd-oneline-text">{assets ? 'Nothing checked out right now.' : <CountSkeleton />}</span>
                  <Package size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                </div>
              ) : (
              <div className="dash-card">
                {cardHead('My Equipment', 'Assigned to you or checked out',
                  assets.assignments.length > 0 && assets.checkouts.length > 0 ? (
                    <select className="form-input" value={assetFilter} onChange={e => setAssetFilter(e.target.value)} aria-label="Filter my equipment"
                      style={{ fontSize: 12, fontWeight: 600, padding: '5px 24px 5px 9px', height: 'auto' }}>
                      <option value="all">All</option>
                      <option value="assigned">Assigned</option>
                      <option value="checkouts">Checkouts</option>
                    </select>
                  ) : <Package size={15} style={{ color: 'var(--muted)' }} />)}
                {(
                  <div>
                    {(assetFilter === 'checkouts' ? [] : assets.assignments).map((a, i) => (
                      <div key={`a${i}`} onClick={goInventory} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', cursor: 'pointer' }}>
                        <Package size={14} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{a.item}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{a.since ? `since ${fmtD(a.since)}` : 'Permanent'}</span>
                      </div>
                    ))}
                    {(assetFilter === 'assigned' ? [] : assets.checkouts).map((c, i) => (
                      <div key={`c${i}`} onClick={goInventory} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', cursor: 'pointer' }}>
                        <Package size={14} style={{ color: 'hsl(var(--color-blue))', flexShrink: 0 }} />
                        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{c.item}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{c.due ? `due ${fmtD(c.due)}` : c.status.replace('_', ' ')}</span>
                      </div>
                    ))}
                    <button className="link-btn" onClick={goInventory}>Open Item Management <ArrowRight size={12} /></button>
                  </div>
                )}
              </div>
              )}
            </div>

            {/* ── Main column: My Schedule, then My Documents (12/16/2026) ── */}
            <div className="myhr-main">
              {/* My Schedule (Pranshu, Oct 15 2026): your own shifts, in
                  Workday as Neil asked (Oct 13), as a full-width card - the
                  week's day cards, a My Week | Team switch for your group's
                  week, swap/offer requests and availability. Beside (never
                  above) your details column, so the clock stays where it is. */}
              <div className="dash-card myhr-span2" id="myhr-schedule" style={{ scrollMarginTop: 80 }}>
                {cardHead('My Schedule', null, <div ref={setWeekSlot} style={{ alignSelf: 'center', display: 'flex' }} />)}
                <MyShifts embedded focusConfirm={focusConfirm} trail={timeOffTrail} pickerInto={weekSlot} />
              </div>

              {/* My Documents (Neil, 12/16/2026: "Move My Documents under My
                  Schedule" - it was under My Equipment in the left column
                  since 11/08/2026). One line while there is no document. */}
              {totalDocCount === 0 && !profile?.handbookUrl && !handbook?.failed && !nexusBook?.available ? (
                <div className="dash-card wd-oneline myhr-span2">
                  <span className="dash-card-title">My Documents</span>
                  <span className="wd-oneline-text">{acting ? 'Pay stubs and documents are not shown while acting as someone.'
                    : docsLoading ? <CountSkeleton width="9em" /> : anyDocsFailed ? docsRetry : 'No documents yet.'}</span>
                  <FileText size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                </div>
              ) : (
              <div className="dash-card myhr-span2">
                {cardHead('My Documents', 'Signed copies, files HR filed for you and your paystubs',
                  totalDocCount > 3 ? (
                    <input className="form-input" placeholder="Search…" aria-label="Search my documents" value={docQuery} onChange={e => setDocQuery(e.target.value)}
                      style={{ fontSize: 12, padding: '5px 10px', height: 'auto', width: 130 }} />
                  ) : <FileText size={15} style={{ color: 'var(--muted)' }} />)}
                {/* California employees only - the server sends no link to anyone else (Neil, 12/02/2026). */}
                <NexusHandbookRow book={nexusBook} />
                <EmployeeHandbookRow url={profile?.handbookUrl} />
                {handbook?.failed && (
                  <div style={{ fontSize: 12, color: 'var(--muted)', padding: '9px 0', borderBottom: '1px solid var(--line)' }}>
                    Couldn&apos;t load the Employee Handbook. Try again in a moment.
                  </div>
                )}
                {!docsLoading && anyDocsFailed && <div style={{ padding: '9px 0' }}>{docsRetry}</div>}
                {totalDocCount > 0 && (() => {
                  const q = docQuery.trim().toLowerCase();
                  const searching = !!q;
                  const filtered = docSections
                    .map(s => ({ ...s, rows: searching ? s.rows.filter(d => (d.title || '').toLowerCase().includes(q)) : s.rows }))
                    .filter(s => s.rows.length);
                  if (!filtered.length) {
                    return <div style={{ fontSize: 13, color: 'var(--muted)', padding: '14px 0', textAlign: 'center' }}>No documents match your search.</div>;
                  }
                  // ONE section and no Egnyte folder data (not wired/connected, or
                  // nothing filed there yet) - nothing to browse by folder: list
                  // flat. NOT the same as "exactly one Egnyte folder" - an employee
                  // whose real Egnyte folder isn't broken into subfolders still
                  // gets ONE labeled, collapsible section rather than being
                  // silently flattened (Pranshu, Sep 11: dev's test tenant has 5
                  // subfolders, prod's real one had 1).
                  if (egnyteSections.length === 0 && filtered.length === 1 && filtered[0].key !== 'handbook') {
                    const { page, totalPages, rows } = docPageFor(filtered[0]);
                    return (
                      <>
                        {rows.map(d => docFileRow(d))}
                        <DocPager sectionKey={filtered[0].key} page={page} totalPages={totalPages} />
                      </>
                    );
                  }
                  return filtered.map(s => {
                    // While searching, every section with a match stays expanded so results are visible;
                    // otherwise it follows whatever the employee last clicked (collapsed by default).
                    const open = searching || !!openDocSections[s.key];
                    const { page, totalPages, rows } = docPageFor(s);
                    return (
                      <div key={s.key}>
                        <button type="button" onClick={() => setOpenDocSections(p => ({ ...p, [s.key]: !p[s.key] }))}
                          disabled={searching} aria-expanded={open}
                          style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '10px 0', margin: 0,
                            border: 'none', background: 'none', cursor: searching ? 'default' : 'pointer', width: '100%', textAlign: 'left' }}>
                          <ChevronRight size={13} style={{ color: 'var(--muted)', flexShrink: 0,
                            transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }} />
                          {s.key === 'esign'
                            ? <FileText size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                            : s.key === 'stubs'
                              ? <Banknote size={13} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />
                              : open
                                ? <FolderOpen size={13} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />
                                : <Folder size={13} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />}
                          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{s.name}</span>
                          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{s.rows.length}</span>
                        </button>
                        {open && (
                          <div style={{ paddingLeft: 19 }}>
                            {rows.map(d => docFileRow(d))}
                            <DocPager sectionKey={s.key} page={page} totalPages={totalPages} />
                          </div>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
              )}

              {previewFile && (
                <EgnytePreview file={previewFile} onClose={() => setPreviewFile(null)}
                  fetchPreview={myhrFetchPreview} downloadFile={myhrDownloadFile} />
              )}

            </div>
          </div>
        </>
      )}
      {/* Ask HR panel (Pranshu, Oct 15 2026): opened from the Ask HR button at
          the end of the top row. New Request, then every request sent with
          HR's answer; what HR changed since the last look is marked. */}
      {askPanel && (
        <div ref={askRef} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 2000, display: 'flex', alignItems: phone ? 'center' : 'stretch', justifyContent: phone ? 'center' : 'flex-end', padding: 0 }}
          onClick={nudgeAsk}>
          {/* 85%, like Reimbursements and Purchase Requests - the Workday panels' exception in CLAUDE.md (Sagar, Oct 27).
              A phone gets the whole screen, like theirs (phone pass, Oct 29 2026). */}
          <div role="dialog" aria-label="Ask HR" className={`${askPopupClass}${phone ? ' nx-sheet' : ' nx-sheet-right'}`} onClick={(e) => e.stopPropagation()}
            style={phone
              ? { background: 'var(--card)', width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }
              : { background: 'var(--card)', borderRadius: '16px 0 0 16px', width: '85vw', minWidth: 'min(420px, 100%)', maxWidth: '100%', height: '100%', maxHeight: '100%', display: 'flex', flexDirection: 'column', boxShadow: SHEET_SHADOW, borderLeft: SHEET_EDGE }}>
            <div style={{ padding: '16px 18px 12px', display: 'flex', alignItems: 'center', gap: 10, borderBottom: '1px solid var(--line)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--ink)' }}>Ask HR</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{acting ? 'Not available while acting as someone' : letters.types.length ? 'A letter, a document update, a profile change or anything else' : 'A document update, a profile change or anything else'}</div>
              </div>
              {!askOpen && !acting && (
                <button className="primary-btn" aria-label="New Request" onClick={() => setAskOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '6px 12px' }}>
                  <MessageSquarePlus size={13} /> New
                </button>
              )}
              <button type="button" className={askCloseClass} onClick={() => { setAskPanel(false); setAskOpen(false); }} aria-label="Close"
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex' }}><X size={16} /></button>
            </div>
            {/* The page's message, said INSIDE the panel while it is open
                (11/17/2026): in the page it is drawn under this overlay, so a
                failed Send to HR looked like nothing happened. */}
            {toast && (
              <div role={toast.ok ? 'status' : 'alert'} style={{ padding: '8px 18px', borderBottom: '1px solid var(--line)', fontSize: 13, fontWeight: 600,
                color: toast.ok ? 'hsl(var(--color-green))' : 'hsl(var(--color-red))' }}>{toast.t}</div>
            )}
            <div style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '14px 18px 18px', display: 'flex', flexDirection: 'column' }}>
                    <div className="nx-fill" style={{ gap: 16 }}>
                      <HrLetterQueue queue={letters.queue} openId={letterOpen} onOpen={setLetterOpen} onChanged={letters.reloadQueue} flash={flash} />
                      {askOpen && (
                      <div>
                        <span id="ask-what" style={{ ...lbl, marginTop: 0 }}>What Do You Need?</span>
                        <div role="radiogroup" aria-labelledby="ask-what" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 8 }}>
                          {ASK_CHOICES.filter(c => c.key !== 'letter' || letters.types.length > 0).map(({ key, label, hint, Icon }) => {
                            const on = askForm.type === key;
                            return (
                              <button key={key} type="button" role="radio" aria-checked={on} onClick={() => setAskForm(f => ({ ...f, type: key }))}
                                style={{ display: 'flex', alignItems: 'flex-start', gap: 10, textAlign: 'left', padding: '10px 12px', borderRadius: 10, cursor: 'pointer', font: 'inherit',
                                  background: 'var(--card)', border: '1px solid', borderColor: on ? 'hsl(var(--color-blue))' : 'var(--line)',
                                  boxShadow: on ? 'inset 0 0 0 1px hsl(var(--color-blue))' : 'none' }}>
                                <Icon size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1, color: on ? 'hsl(var(--color-blue))' : 'var(--muted)' }} />
                                <span style={{ minWidth: 0 }}>
                                  <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{label}</span>
                                  <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.35 }}>{hint}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                        {!askForm.type && (
                          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                            <button className="secondary-btn" onClick={() => setAskOpen(false)}>Cancel</button>
                          </div>
                        )}
                        {askForm.type === 'letter' && (
                          <LetterRequestForm types={letters.types} onCancel={() => setAskOpen(false)}
                            onCreated={(r) => {
                              letters.add(r);
                              setAskForm(f => ({ ...f, type: '' }));
                              setAskOpen(false);
                              flash('Sent to HR - you will hear back here when your letter is ready');
                            }} />
                        )}
                      </div>
                      )}
                      {askOpen && askForm.type && askForm.type !== 'letter' && (
                      <div style={{ marginTop: -4 }}>
                        <label style={lbl}>Details</label>
                        <textarea className="form-input" rows={3} style={{ ...input, resize: 'vertical' }} value={askForm.message} autoFocus
                          placeholder='e.g. "My visa was renewed - please update my right-to-work document."'
                          onPaste={e => { const [f] = filesFromPaste(e); if (f) { e.preventDefault(); setAskFile(f); } }}
                          aria-invalid={askOver || undefined} aria-describedby={askOver ? 'ask-hr-too-long' : undefined}
                          onChange={e => setAskForm(f => ({ ...f, message: e.target.value }))} />
                        {askOver && (
                          <div id="ask-hr-too-long" role="alert" style={{ fontSize: 12, color: 'hsl(var(--color-red))', marginTop: 4 }}>
                            Your message is {askForm.message.trim().length.toLocaleString('en-US')} characters - keep it to {ASK_MAX.toLocaleString('en-US')}, or attach it as a document.
                          </div>
                        )}
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                          Only you, HR and anyone you add can see this request. Attach a document, or press Ctrl+V to paste a screenshot.
                        </div>
                        {/* Optional attachment - the new/updated document itself */}
                        <input ref={askFileRef} type="file" style={{ display: 'none' }}
                          onChange={e => setAskFile(e.target.files?.[0] || null)} />
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                          <button className="secondary-btn" onClick={() => askFileRef.current?.click()}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '6px 12px' }}>
                            <FileText size={13} /> {askFile ? 'Change File' : 'Attach Document'}
                          </button>
                          {askFile && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink)', background: 'var(--mist)', borderRadius: 8, padding: '4px 10px', maxWidth: 220 }}>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{askFile.name}</span>
                              <X size={12} style={{ cursor: 'pointer', flexShrink: 0 }} onClick={() => { setAskFile(null); if (askFileRef.current) askFileRef.current.value = ''; }} />
                            </span>
                          )}
                          <div style={{ flex: 1 }} />
                          <button className="secondary-btn" onClick={() => setAskOpen(false)} disabled={askBusy}>Cancel</button>
                          <button className="primary-btn" onClick={submitAsk} disabled={askBusy || askOver || !askForm.message.trim()}>
                            {askBusy ? <><Spinner size={13} /> Sending…</> : 'Send to HR'}
                          </button>
                        </div>
                      </div>
                      )}

                      <div className="nx-fill">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                          <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>My Requests</span>
                          {(asks.some(askIsTicket) || letters.rows.length > 0) && (
                            <select className="form-input" value={askFilter} onChange={e => setAskFilter(e.target.value)} aria-label="Filter my requests"
                              style={{ fontSize: 12, fontWeight: 600, padding: '4px 28px 4px 10px', height: 'auto', width: 'auto', flex: 'none' }}>
                              <option value="all">All</option>
                              <option value="open">Open</option>
                              <option value="resolved">Resolved</option>
                            </select>
                          )}
                        </div>
                        {!asks.some(askIsTicket) && letters.rows.length === 0 && (
                          <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0 4px' }}>Nothing sent yet - HR answers here.</div>
                        )}
                        {/* Tickets and letters in one list, newest first. */}
                        {[...asks.filter(askIsTicket).map(a => ({ at: a.createdAt, a })), ...letters.rows.map(r => ({ at: r.createdAt, r }))]
                          .sort((x, y) => (Date.parse(y.at || '') || 0) - (Date.parse(x.at || '') || 0))
                          .filter(({ a, r }) => askFilter === 'all' || (askFilter === 'open') === (a ? askIsOpen(a) : letterIsOpen(r)))
                          .map(({ a, r }) => r ? <MyLetterRow key={`l:${r.id}`} r={r} fresh={askFresh.has(`l:${r.id}`)} flash={flash} /> : (
                          <button type="button" key={a.id} data-ask-fresh={askFresh.has(a.id) || undefined} onClick={() => openAskTicket(a.id)}
                            title="Open the request - the whole conversation with HR"
                            style={{ display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer', font: 'inherit', border: 'none', borderBottom: '1px solid var(--line)',
                              padding: askFresh.has(a.id) ? '8px 10px' : '8px 0', borderRadius: askFresh.has(a.id) ? 8 : 0,
                              background: askFresh.has(a.id) ? 'hsla(var(--color-blue),0.06)' : 'transparent' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              {askFresh.has(a.id) && <span title="Updated by HR" style={{ width: 8, height: 8, borderRadius: '50%', background: 'hsl(var(--color-red-solid))', flexShrink: 0 }} />}
                              <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
                                {ASK_KIND_LABEL[a.type] || 'HR Request'}{a.code ? ` · #${a.code}` : ''} · {fmtD(a.createdAt?.slice(0, 10))}
                              </span>
                              {askFresh.has(a.id) && <span style={{ fontSize: 11, fontWeight: 700, color: 'hsl(var(--color-red))' }}>Updated by HR</span>}
                              <StatusLabel size="sm" label={TICKET_STATUS_META[a.status]?.label || a.status}
                                color={TICKET_STATUS_META[a.status]?.color || '#64748b'} />
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{a.message}</div>
                            {a.attachmentName && (
                              <div style={{ fontSize: 12, color: 'hsl(var(--color-blue))', marginTop: 3, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <FileText size={11} /> {a.attachmentName}
                              </div>
                            )}
                            {a.response && (
                              <div style={{ fontSize: 12, color: 'var(--ink)', marginTop: 5, padding: '7px 10px', background: 'var(--mist)', borderRadius: 8 }}>
                                <strong>HR:</strong> {a.response}
                              </div>
                            )}
                          </button>
                        ))}
                        {asks.some(a => !askIsTicket(a)) && (
                          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '16px 0 4px' }}>Earlier Requests</div>
                        )}
                        {asks.filter(a => !askIsTicket(a)).map(a => (
                          <div key={a.id} data-ask-fresh={askFresh.has(a.id) || undefined} style={{ padding: askFresh.has(a.id) ? '8px 10px' : '8px 0', borderBottom: '1px solid var(--line)',
                            background: askFresh.has(a.id) ? 'hsla(var(--color-blue),0.06)' : undefined, borderRadius: askFresh.has(a.id) ? 8 : undefined }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              {askFresh.has(a.id) && <span title="Updated by HR" style={{ width: 8, height: 8, borderRadius: '50%', background: 'hsl(var(--color-red-solid))', flexShrink: 0 }} />}
                              <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
                                {(ASK_TYPES.find(([v]) => v === a.type)?.[1]) || a.type} · {fmtD(a.createdAt?.slice(0, 10))}
                              </span>
                              {askFresh.has(a.id) && <span style={{ fontSize: 11, fontWeight: 700, color: 'hsl(var(--color-red))' }}>Updated by HR</span>}
                              {chip(a.status)}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{a.message}</div>
                            {a.attachmentName && (
                              <div style={{ fontSize: 12, color: 'hsl(var(--color-blue))', marginTop: 3, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <FileText size={11} /> {a.attachmentName}
                              </div>
                            )}
                            {a.response && (
                              <div style={{ fontSize: 12, color: 'var(--ink)', marginTop: 5, padding: '7px 10px', background: 'var(--mist)', borderRadius: 8 }}>
                                <strong>HR:</strong> {a.response}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
