// Dashboard > Approvals (Pranshu, Oct 30 2026): the Approvals screen rebuilt
// as a Dashboard tab. Everything waiting on the signed-in person's decision,
// across modules (Neil, Oct 27 2026 - the one-screen rule), in two parts:
//
//   Approvals     other people's requests the person RULES on (scope "decide")
//   Yours To Do   the person's own items (scope "act": sign, accept, a swap)
//
// The rows come from GET /approvals/inbox (backend/approvals_inbox.py, the
// registry the sidebar counts read). Each inline action calls the module's
// EXISTING endpoint (lib/approvalActions.js); a row that needs more than one
// click opens the item in its module. Nothing here is a second approval path.
// A decision the module accepted is then recorded (POST /approvals/decided)
// so the person has a History and the health strip can say "decided today".
//
// What is new here (vs the Oct 27 screen): a health strip (waiting, urgent,
// over 3 days, decided this week) whose tiles filter the list; a rail that
// counts by kind, by department and by company (HR and administrators see
// every department - Pranshu: group it so they can check it); group-by
// sections; a detail panel beside the list on a wide screen (a popup on a
// phone); a History tab; keyboard triage (J / K move, A approve, R reject,
// Enter review, O open). Undo, bulk approve and the Review facts carry over.
//
// On a phone (under 760px; Neil, 11/02/2026) the same state renders
// approvals/ApprovalsPhone.jsx instead - one card per request, two big
// decisions, the Filter sheet. Every decision still comes back through
// `decide` below; nothing bulk-approves there.
import FilterSelect from '../components/filters/FilterSelect';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronRight, ArrowUpRight, Users, Search, Inbox, History, ListChecks, Building2, Layers, UserRound, Keyboard, X, SlidersHorizontal, RotateCcw } from 'lucide-react';
import { PrioritySignal, StatusLabel } from '../components/StatusLabel';
import { RecommendationChip, recommendationReasons } from '../components/RecommendationChip';
import { useTableValue } from '../tasks/tableCols';
import AnchoredMenu from '../components/AnchoredMenu';
import { api } from '../api';
import AsyncSection, { SkeletonBlocks, CountSkeleton } from '../components/AsyncState';
import { ForChip } from '../components/DelegateApprovals';
import { NAV } from '../components/Sidebar';
import { Modal } from '../tasks/components';
import { dialog } from '../ui/dialog';
import { formatDate, formatDateTime } from '../lib/datetime';
import { openNotificationTarget } from '../lib/openTarget';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { useIsMobile } from '../lib/useIsMobile';
import { UNDO_MS, bulkAction, doneWord, preflight, runApproval, runsInline, waited } from '../lib/approvalActions';
import ApprovalsPhone from './ApprovalsPhone';
import ScheduleContext from './ScheduleContext';
import ShiftsAlso from './ShiftsAlso';
import { takeApprovalFocus, takePunchFocus } from './focus';
import { NO_KEYS, NOTE_ASK, PersonMark, daysWaiting, fullName, sectionize } from './shared';

const actClass = (a) => (a.tone === 'primary' ? 'primary-btn apv-btn apv-yes'
  : NO_KEYS.has(a.key) ? 'apv-btn apv-no' : 'secondary-btn apv-btn');
const POLL_MS = 60000;
const BULK_MAX = 50;   // one Approve Selected at a time (Workday caps at 100, Kore at 50) - a slip never clears a hundred

const DEFAULT_GROUPS = [
  { key: 'timeoff', label: 'Time Off' }, { key: 'timesheets', label: 'Time Sheets' },
  { key: 'shifts', label: 'Shifts' }, { key: 'money', label: 'Money' },
  { key: 'hiring', label: 'Hiring' }, { key: 'signatures', label: 'Signatures' },
  { key: 'people', label: 'People' }, { key: 'work', label: 'Work' }, { key: 'equipment', label: 'Equipment' },
  { key: 'access', label: 'Access' }, { key: 'workflows', label: 'Workflows' },
];
export function go(link) {
  if (!link?.view) return;
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: link.view, sub: link.sub ?? null } }));
  openNotificationTarget(link);
}

// The Type an approver may change on a clock-in someone asked for (moved here
// from the Action Log, Neil 12/30/2026): "Please use sick time" in a note
// changes nothing, this does. One choice, whichever panel it is made in.
const PunchType = createContext({ types: {}, setType: () => {} });
const PUNCH_TYPES = ['Regular', 'Sick', 'Vacation', 'Personal'];
const PUNCH_KINDS = new Set(['punch_fix', 'punch_edit']);

const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3 };
const SORTS = [
  { key: 'oldest', label: 'Oldest First' }, { key: 'newest', label: 'Newest First' },
  { key: 'priority', label: 'Priority' }, { key: 'person', label: 'Name (A-Z)' }, { key: 'kind', label: 'Kind' },
];
const PRIORITY_FILTERS = [
  { key: 'all', label: 'All Priorities' }, { key: 'urgent', label: 'Urgent' },
  { key: 'high', label: 'High And Up' }, { key: 'medium', label: 'Medium' }, { key: 'low', label: 'Low' },
];
// How the list is sectioned (Pranshu, 10/30/2026: HR and Super Administrators see
// everything, so let them see it by department).
const GROUP_BYS = [
  { key: 'kind', label: 'Kind', Icon: Layers }, { key: 'department', label: 'Department', Icon: Users },
  { key: 'company', label: 'Company', Icon: Building2 }, { key: 'person', label: 'Person', Icon: UserRound },
  { key: 'none', label: 'No Grouping', Icon: ListChecks },
];
const when = (r) => r.createdAt || '9999';
const SORTERS = {
  oldest: (a, b) => when(a).localeCompare(when(b)),
  newest: (a, b) => when(b).localeCompare(when(a)),
  priority: (a, b) => ((PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2)) || when(a).localeCompare(when(b)),
  person: (a, b) => (a.person?.name || '~').localeCompare(b.person?.name || '~') || when(a).localeCompare(when(b)),
  kind: (a, b) => (a.group || '').localeCompare(b.group || '') || when(a).localeCompare(when(b)),
};
const matchesPriority = (r, f) => f === 'all' || (f === 'high' ? (PRIORITY_RANK[r.priority] ?? 2) <= 1 : (r.priority || 'medium') === f);
const moduleName = (link) => NAV.find((n) => n.view === link?.view)?.label || '';
const ACTION_WORD = { approve: 'Approved', approve_remove: 'Approved', reject: 'Rejected', decline: 'Declined', accept: 'Accepted', send_back: 'Sent Back',
  yes: 'Voted Yes', no: 'Voted No', deny: 'Denied', changes: 'Changes Requested' };
// The Undo toast's first word, Title Case (doneWord's own copy is sentence
// case for the other screens that use it).
const doneTitle = (key) => ACTION_WORD[key] || doneWord(key).replace(/\b\w/g, (c) => c.toUpperCase());
const ACTION_COLOR = { approve: '#16a34a', approve_remove: '#16a34a', accept: '#16a34a', yes: '#16a34a', reject: '#dc2626', decline: '#dc2626', deny: '#dc2626', no: '#dc2626' };

// `activeSub` is the Dashboard sub after "approvals": '' | '<group>' | 'history'.
export default function ApprovalsCenter({ activeSub = '', onSubChange }) {
  const phone = useIsMobile('(max-width: 760px)');
  const wide = !useIsMobile('(max-width: 1180px)');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [hidden, setHidden] = useState(() => new Set());
  const [toast, setToast] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [reviewing, setReviewing] = useState(null);
  const [sortKey, setSortKey] = useTableValue('approvals-inbox', 'sort', 'oldest');
  const [groupBy, setGroupBy] = useTableValue('approvals-inbox', 'groupBy', '');
  // Customize (Neil, 11/03/2026): how the list is laid out - Group By, Sort
  // and whether groups start open or folded - is each person's own, kept in
  // their profile (the same on every computer and on the phone). '' means
  // "the default": Kind, Oldest First, and groups open except Department's.
  const [groupsStartPref, setGroupsStart] = useTableValue('approvals-inbox', 'groupsStart', '');
  const [customizing, setCustomizing] = useState(false);
  const customizeBtn = useRef(null);
  const [prioFilter, setPrioFilter] = useState('all');
  const [ageFilter, setAgeFilter] = useState(0);              // 0 | 3 | 7 days waiting at least
  const [query, setQuery] = useState('');
  const [dept, setDept] = useState('');                        // rail: one department
  const [company, setCompany] = useState('');                  // rail: one company
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [focusKey, setFocusKey] = useState('');                // keyboard cursor
  const [history, setHistory] = useState(null);
  const [showKeys, setShowKeys] = useState(false);
  const [types, setTypes] = useState({});                      // row key -> the Type picked for a clock-in
  const punchType = useMemo(() => ({ types, setType: (key, v) => setTypes((m) => ({ ...m, [key]: v })) }), [types]);
  const punchLine = useRef(Promise.resolve());
  const pending = useRef(new Map());
  const settled = useRef(new Map());
  const toastTimer = useRef(null);
  const toastSeq = useRef(0);
  const reloadTimer = useRef(null);
  const mounted = useRef(true);
  const listRef = useRef(null);

  const tab = activeSub === 'history' ? 'history' : 'waiting';
  const groupLabels = data?.groupLabels?.length ? data.groupLabels : DEFAULT_GROUPS;
  const kind = groupLabels.some((g) => g.key === activeSub) ? activeSub : 'all';
  const setKind = (k) => onSubChange?.(k === 'all' ? '' : k);
  const setTab = (t) => onSubChange?.(t === 'history' ? 'history' : '');

  const load = useCallback(() => {
    const began = Date.now();
    return api.approvalsInbox()
      .then((d) => {
        if (!mounted.current) return;
        setData(d || {});
        setError(false);
        const done = [...settled.current].filter(([, at]) => at <= began).map(([k]) => k);
        if (done.length) {
          done.forEach((k) => settled.current.delete(k));
          setHidden((h) => { const n = new Set(h); done.forEach((k) => { if (!pending.current.has(k)) n.delete(k); }); return n; });
        }
      })
      .catch(() => { if (mounted.current) setError(true); })
      .finally(() => { if (mounted.current) setLoading(false); });
  }, []);
  const loadHistory = useCallback(() => api.approvalsHistory(30).then((h) => { if (mounted.current) setHistory(h || { rows: [] }); }).catch(() => { if (mounted.current) setHistory({ rows: [], failed: true }); }), []);

  useEffect(() => { load(); loadHistory(); return pollWhileVisible(load, POLL_MS); }, [load, loadHistory]);

  // Each toast carries an id, so a toast refreshed in place (an Undo toast
  // losing a decision that has since been sent) keeps its own timer.
  const say = useCallback((t) => {
    clearTimeout(toastTimer.current);
    if (!t) { setToast(null); return; }
    const id = ++toastSeq.current;
    setToast({ ...t, id });
    toastTimer.current = setTimeout(() => setToast((cur) => (cur?.id === id ? null : cur)), t.kind === 'undo' ? UNDO_MS : t.kind === 'error' || t.act ? 9000 : 4500);
  }, []);
  // The Undo toast speaks for EVERY decision still inside its window, not
  // just the last one: tap-tap-tap down the list and Undo still brings them
  // all back (each to its own place - the rows are only hidden). One reads
  // "Approved - Ana Diaz, Time Off"; several the same way "Approved 3
  // Requests"; a mix "3 Decisions".
  const undoText = (keys) => {
    const ps = keys.map((k) => pending.current.get(k)).filter(Boolean);
    if (ps.length === 1) {
      const { row, action, label } = ps[0];
      return `${doneTitle(action.key)} - ${[fullName(row.person), label || row.title].filter(Boolean).join(', ')}`;
    }
    const words = new Set(ps.map((p) => doneTitle(p.action.key)));
    return words.size === 1 ? `${[...words][0]} ${ps.length} Requests` : `${ps.length} Decisions`;
  };
  const sayUndo = () => { const keys = [...pending.current.keys()]; say({ kind: 'undo', keys, msg: undoText(keys) }); };
  const hide = (key, on) => setHidden((h) => { const n = new Set(h); if (on) n.add(key); else n.delete(key); return n; });
  const [alsoTick, setAlsoTick] = useState(0);   // ShiftsAlso re-reads after a decision
  const reloadSoon = () => { clearTimeout(reloadTimer.current); reloadTimer.current = setTimeout(() => { load(); loadHistory(); setAlsoTick((n) => n + 1); }, 900); };
  // A request opened from elsewhere (the Shift Planner's strip, focus.js):
  // once the list has it, it is the row under review.
  useEffect(() => {
    if (!data?.rows) return;
    const key = takeApprovalFocus((k) => data.rows.some((r) => r.key === k));
    const r = key && data.rows.find((x) => x.key === key);
    if (r) { setFocusKey(r.key); setReviewing(r); }
    // A punch fix named by a bell or the briefing (focus.js openPunchFix).
    const fix = takePunchFocus(data.rows);
    if (fix?.row) { setFocusKey(fix.row.key); setReviewing(fix.row); }
    else if (fix?.gone) say({ kind: 'ok', msg: 'That punch fix has already been decided.' });
  }, [data, say]);
  useEffect(() => {
    const onOpen = () => load();        // already on screen: a fresh list, then the row above
    window.addEventListener('nexus:open-punch-request', onOpen);
    return () => window.removeEventListener('nexus:open-punch-request', onOpen);
  }, [load]);

  const commit = useCallback(async (key) => {
    const p = pending.current.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    pending.current.delete(key);
    // Sent: it can no longer be undone, so the Undo toast stops counting it.
    if (mounted.current) {
      setToast((cur) => {
        if (cur?.kind !== 'undo' || !cur.keys?.includes(key)) return cur;
        const rest = cur.keys.filter((k) => pending.current.has(k));
        return rest.length ? { ...cur, keys: rest, msg: undoText(rest) } : null;
      });
    }
    let opts = {};
    for (;;) {
      try {
        const send = () => runApproval(p.row, p.action.key, p.note, opts);
        let res;
        if (PUNCH_KINDS.has(p.row.kind)) {
          // One at a time, in the order they were queued: a clock-in and its
          // clock-out sent together would each be checked without the other.
          const turn = punchLine.current.then(send, send);
          punchLine.current = turn.catch(() => {});
          res = await turn;
        } else res = await send();
        settled.current.set(key, Date.now());
        // The decider's own record of what they did here - never the module's truth.
        api.approvalsDecided?.({ kind: p.row.kind, id: p.row.id, group: p.row.group, action: p.action.key, note: p.note || '', title: p.row.title,
          personEmail: p.row.person?.email || '', personName: p.row.person?.name || '', department: p.row.department || '',
          company: p.row.company || '', createdAt: p.row.createdAt || '', forEmail: p.row.forEmail || '' })?.catch?.(() => {});
        // What the time-off decision did (Team > Requests' outcomes, moved
        // here 11/04/2026): sent on to HR; approved with the shifts inside it
        // marked for removal; or approved with shared shifts still standing,
        // which one click on the toast removes.
        if (p.row.kind === 'punch_fix' && p.action.key === 'approve' && mounted.current) {
          if (res?.status === 'rejected') say({ kind: 'ok', msg: 'That punch is already on the time sheet - closed as a duplicate.' });
          else if (/Replaced|Also added/.test(res?.decisionNote || '')) say({ kind: 'ok', msg: `Approved. ${res.decisionNote}` });
        }
        if (p.row.kind === 'time_off' && mounted.current && (p.action.key === 'approve' || p.action.key === 'approve_remove')) {
          const left = p.action.key === 'approve' ? (res?.conflicts || []).length : 0;
          if (res?.awaitingHr) say({ kind: 'ok', msg: 'Approved - it now waits for HR approval. The shifts inside it stay until HR approves.' });
          else if (p.action.key === 'approve_remove') say({ kind: 'ok', msg: 'Time off approved and the shifts inside it marked for removal. Share the schedule to send that.', link: { view: 'shifts', sub: 'schedule' } });
          else if (left) {
            say({ kind: 'ok', msg: `Time off approved. ${left} shared shift${left === 1 ? '' : 's'} inside it still stand${left === 1 ? 's' : ''}.`,
              act: { label: 'Remove Those Shifts', run: () => api.timeOffDecide(p.row.id, { status: 'approved', note: '', remove_shifts: true })
                .then(() => say({ kind: 'ok', msg: 'The shifts inside the leave are marked for removal. Share the schedule to send that.', link: { view: 'shifts', sub: 'schedule' } }))
                .catch((e) => say({ kind: 'error', msg: e?.message || 'Could not remove the shifts.' })) } });
          }
        }
      } catch (e) {
        if (mounted.current && p.row.kind === 'shift_request' && p.action.key === 'approve' && e?.status === 409 && !opts.force) {
          const ok = await dialog.confirm(`${e.message} Approve anyway?`, { title: 'Approve With A Conflict', confirmText: 'Approve Anyway' });
          if (ok) { opts = { force: true }; continue; }
          hide(key, false);
        } else if (mounted.current) {
          hide(key, false);
          say({ kind: 'error', msg: e?.message || "Couldn't save that decision. Try again, or open it in its module.", link: p.row.link });
        }
      }
      break;
    }
    if (mounted.current) reloadSoon();
  }, [say]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    mounted.current = true;
    const flush = () => { [...pending.current.keys()].forEach((k) => commit(k)); };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      mounted.current = false;
      clearTimeout(toastTimer.current);
      clearTimeout(reloadTimer.current);
      flush();
    };
  }, [commit]);

  function queue(asked, action, note) {
    const row = types[asked.key] && types[asked.key] !== asked.punchType ? { ...asked, typeChosen: types[asked.key] } : asked;
    hide(row.key, true);
    const timer = setTimeout(() => commit(row.key), UNDO_MS);
    pending.current.set(row.key, { row, action, note, timer, label: labelOf(row.group) });
  }

  // `givenNote`: the phone's NoteSheet has already asked (ApprovalsPhone);
  // undefined means ask here, the desktop way.
  async function decide(row, action, givenNote) {
    if (action.key === 'open' || !runsInline(row, action.key)) { go(row.link); return; }
    // A step the decision needs first (a login request's code - lib/approvalActions.js PREFLIGHT).
    const pre = preflight(row, action.key);
    if (pre && !(await pre(row).catch(() => false))) return;
    let note = '';
    const required = action.note === 'required';
    if (typeof givenNote === 'string') {
      note = givenNote.trim();
      if (required && !note) return;
    } else if (action.note && action.note !== 'none') {
      const ask = NOTE_ASK[action.key] || { title: action.label, message: '', placeholder: 'Note' };
      const v = await dialog.prompt(required && row.kind !== 'vacation_waiver' ? 'Tell them why. They see this note with the decision.' : ask.message, { title: `${ask.title}: ${row.title}`, placeholder: required ? ask.placeholder.replace(' (optional)', '') : ask.placeholder, confirmText: action.label, required, multiline: true, danger: action.key.startsWith('reject') });
      if (v === null || v === undefined) return;
      note = String(v).trim();
      if (required && !note) return;
    }
    queue(row, action, note);
    setReviewing((cur) => (cur?.key === row.key ? null : cur));
    setSelected((s) => { if (!s.has(row.key)) return s; const n = new Set(s); n.delete(row.key); return n; });
    sayUndo();
  }

  async function decideSelected() {
    const batch = picked.slice(0, BULK_MAX);
    if (!batch.length) return;
    if (batch.length > 1) {
      const ok = await dialog.confirm(`Approve ${batch.length} requests together? Each goes to its module as your decision; you have ${Math.round(UNDO_MS / 1000)} seconds to undo.`, { title: 'Approve Selected', confirmText: `Approve ${batch.length}` });
      if (!ok) return;
    }
    // Punch fixes in the order of the day, the clock-in before its clock-out.
    const at = (r) => (PUNCH_KINDS.has(r.kind) ? r.punchAt || '' : '');
    [...batch].sort((a, b) => at(a).localeCompare(at(b))).forEach((r) => queue(r, bulkAction(r), ''));
    setSelected(new Set());
    sayUndo();
  }

  function undo(keys) {
    let any = false;
    (keys || []).forEach((key) => {
      const p = pending.current.get(key);
      if (!p) return;
      clearTimeout(p.timer);
      pending.current.delete(key);
      hide(key, false);
      any = true;
    });
    if (any) say(null);
  }

  // ── the lists ────────────────────────────────────────────────────────────
  const rows = useMemo(() => (data?.rows || []).filter((r) => !hidden.has(r.key)), [data, hidden]);
  const decideRows = useMemo(() => rows.filter((r) => r.scope !== 'act'), [rows]);
  const actRows = useMemo(() => rows.filter((r) => r.scope === 'act'), [rows]);
  const who = data?.who || {};
  const seesAll = !!(who.isHr || who.isAdmin);
  // Kind for everyone by default (Neil, 11/03/2026 - HR and administrators
  // used to default to Department; it is one pick away under Customize).
  const effectiveGroupBy = groupBy || 'kind';
  // All in the rail with the list by department: every department starts
  // folded, like the Schedule's All Teams; a click opens one (Pranshu, Oct 31
  // 2026) - now the default of Customize's Groups Start, which a person may
  // change for any grouping. `collapsed` then holds the groups opened instead.
  const groupsStart = groupsStartPref || (effectiveGroupBy === 'department' ? 'folded' : 'open');
  const foldAll = kind === 'all' && effectiveGroupBy !== 'none' && groupsStart === 'folded';
  const customized = !!groupBy || sortKey !== 'oldest' || !!groupsStartPref;
  const resetView = () => { setGroupBy(''); setSortKey('oldest'); setGroupsStart(''); };
  const isOpen = (key) => (foldAll ? collapsed.has(key) : !collapsed.has(key));
  useEffect(() => { setCollapsed(new Set()); }, [kind, effectiveGroupBy, groupsStart]);
  const counts = useMemo(() => {
    const c = { all: 0 };
    decideRows.forEach((r) => { const n = r.count || 1; c.all += n; c[r.group] = (c[r.group] || 0) + n; });
    return c;
  }, [decideRows]);
  const deptCounts = useMemo(() => tally(decideRows, (r) => r.department || 'No Department'), [decideRows]);
  const companyCounts = useMemo(() => tally(decideRows, (r) => r.companyName || 'No Company'), [decideRows]);
  const q = query.trim().toLowerCase();
  const passesBesidesKind = (r) => matchesPriority(r, prioFilter)
    && (!ageFilter || daysWaiting(r) >= ageFilter)
    && (!dept || (r.department || 'No Department') === dept)
    && (!company || (r.companyName || 'No Company') === company)
    && (!q || [r.person?.name, r.title, r.detail, r.forName, r.department].some((s) => (s || '').toLowerCase().includes(q)));
  const passes = (r) => (kind === 'all' || r.group === kind) && passesBesidesKind(r);
  const shown = useMemo(() => decideRows.filter(passes).sort(SORTERS[sortKey] || SORTERS.oldest), [decideRows, kind, prioFilter, ageFilter, dept, company, q, sortKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  const passesAct = (r) => matchesPriority(r, prioFilter) && (!q || [r.person?.name, r.title, r.detail].some((s) => (s || '').toLowerCase().includes(q)));
  const shownAct = useMemo(() => actRows.filter(passesAct).sort(SORTERS[sortKey] || SORTERS.oldest), [actRows, prioFilter, q, sortKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The phone surface keeps a decided row's card for one beat after it is
  // hidden, so it is handed the lists WITH the hidden rows and the keys.
  const phoneRows = useMemo(() => (phone ? (data?.rows || []).filter((r) => r.scope !== 'act' && passes(r)).sort(SORTERS[sortKey] || SORTERS.oldest) : []), [phone, data, kind, prioFilter, ageFilter, dept, company, q, sortKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  const phoneOwn = useMemo(() => (phone ? (data?.rows || []).filter((r) => r.scope === 'act' && passesAct(r)).sort(SORTERS[sortKey] || SORTERS.oldest) : []), [phone, data, prioFilter, q, sortKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The phone's kind chips count what each chip would show: every filter
  // but the kind itself (priority, waiting, search, department, company).
  const chipCounts = useMemo(() => {
    const c = { all: 0 };
    if (phone) decideRows.filter(passesBesidesKind).forEach((r) => { const n = r.count || 1; c.all += n; c[r.group] = (c[r.group] || 0) + n; });
    return c;
  }, [phone, decideRows, prioFilter, ageFilter, dept, company, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const sections = useMemo(() => sectionize(shown, effectiveGroupBy, groupLabels), [shown, effectiveGroupBy, groupLabels]);
  const filtering = prioFilter !== 'all' || !!q || !!ageFilter || !!dept || !!company;
  const clearFilters = () => { setPrioFilter('all'); setQuery(''); setAgeFilter(0); setDept(''); setCompany(''); };
  const labelOf = (g) => groupLabels.find((x) => x.key === g)?.label || '';
  const bulkable = shown.filter((r) => bulkAction(r));
  const picked = bulkable.filter((r) => selected.has(r.key));
  const allPicked = bulkable.length > 0 && picked.length === bulkable.length;
  const toggle = (key) => setSelected((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const toggleAll = () => setSelected(allPicked ? new Set() : new Set(bulkable.map((r) => r.key)));
  const errors = data?.errors || [];
  const aging = data?.aging || {};
  const urgent = decideRows.filter((r) => r.priority === 'urgent').reduce((t, r) => t + (r.count || 1), 0);
  const ordered = useMemo(() => [...sections.flatMap((s) => (isOpen(s.key) ? s.rows : [])), ...shownAct], [sections, collapsed, shownAct]);   // eslint-disable-line react-hooks/exhaustive-deps
  const focused = ordered.find((r) => r.key === focusKey) || null;
  const detailRow = reviewing || (wide ? focused : null);

  // ── keyboard triage (J / K move, A approve, R reject, Enter review, O open, ? keys) ──
  useEffect(() => {
    const onKey = (e) => {
      if (phone || tab !== 'waiting' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (document.querySelector('[role=dialog]') && !reviewing) return;
      const i = ordered.findIndex((r) => r.key === focusKey);
      const move = (d) => { const n = ordered[Math.min(ordered.length - 1, Math.max(0, (i < 0 ? (d > 0 ? -1 : 0) : i) + d))]; if (n) { setFocusKey(n.key); listRef.current?.querySelector(`[data-key="${CSS.escape(n.key)}"]`)?.scrollIntoView({ block: 'nearest' }); } };
      const cur = ordered[i];
      const key = e.key.toLowerCase();
      if (key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (key === '?') { setShowKeys((v) => !v); }
      else if (!cur) return;
      else if (key === 'a') { const a = (cur.actions || []).find((x) => x.tone === 'primary' && runsInline(cur, x.key)); if (a) { e.preventDefault(); decide(cur, a); } }
      else if (key === 'r') { const a = (cur.actions || []).find((x) => NO_KEYS.has(x.key) && runsInline(cur, x.key)); if (a) { e.preventDefault(); decide(cur, a); } }
      else if (key === 'o') { e.preventDefault(); go(cur.link); }
      else if (e.key === 'Enter') { e.preventDefault(); setReviewing(cur); }
      else if (e.key === 'Escape') { setReviewing(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const toastEl = toast && (
    <div role="status" aria-live="polite" className={`apv-toast${toast.kind === 'error' ? ' is-error' : ''}`}>
      <span>{toast.msg}</span>
      {toast.kind === 'undo' && <button type="button" className="apv-toast-undo" onClick={() => undo(toast.keys)}>Undo</button>}
      {toast.act && <button type="button" className="apv-toast-undo" onClick={() => { const run = toast.act.run; say(null); run(); }}>{toast.act.label}</button>}
      {toast.kind !== 'undo' && toast.link?.view && <button type="button" className="apv-toast-open" onClick={() => { go(toast.link); say(null); }}>Open</button>}
    </div>
  );

  if (phone) {
    const setFilter = (patch) => {
      if ('query' in patch) setQuery(patch.query);
      if ('prioFilter' in patch) setPrioFilter(patch.prioFilter);
      if ('ageFilter' in patch) setAgeFilter(patch.ageFilter);
      if ('dept' in patch) setDept(patch.dept);
      if ('company' in patch) setCompany(patch.company);
    };
    return (
      <PunchType.Provider value={punchType}><div className="apv-center apv-phone-root" data-group-by={effectiveGroupBy}>
        <ApprovalsPhone tab={tab} setTab={setTab}
          rows={phoneRows} ownRows={phoneOwn} hiddenKeys={hidden} groupLabels={groupLabels} counts={counts} chipCounts={chipCounts} kind={kind} setKind={setKind}
          filters={{ query, prioFilter, ageFilter, dept, company }} setFilters={setFilter} clearFilters={clearFilters} filtering={filtering}
          groupBy={effectiveGroupBy} setGroupBy={setGroupBy} sortKey={sortKey} setSortKey={setSortKey}
          deptCounts={deptCounts} companyCounts={companyCounts} seesAll={seesAll}
          onAct={decide} loading={loading && !data} error={error && !data} onRetry={() => { setLoading(true); load(); }} errors={errors} onReload={() => load()}
          canApprove={!!who.canApprove}
          footer={kind === 'shifts' ? <ShiftsAlso tick={alsoTick} /> : null}
          DetailView={Detail}
          history={<HistoryList history={history} onReload={loadHistory} />} />
        {toastEl}
      </div></PunchType.Provider>
    );
  }

  // One quiet sentence beside Waiting / History (12/09/2026, the 11/17 rule:
  // numbers as words, never stat tiles). Each phrase is still the button the
  // tile was; the one in force reads in the brand's ink.
  const Phrase = ({ label, n, on, onClick, hint }) => (
    <button type="button" className={`apv-sum-p${on ? ' is-on' : ''}`} onClick={onClick} aria-pressed={on} title={hint}>
      <span className="apv-sum-n">{n ?? <CountSkeleton />}</span> <span className="apv-sum-l">{label}</span>
    </button>
  );

  const header = (
    <div className="apv-head">
      <div className="apv-tabs" role="tablist" aria-label="Approvals views">
        <button type="button" role="tab" aria-selected={tab === 'waiting'} className={tab === 'waiting' ? 'is-on' : ''} onClick={() => setTab('waiting')}><Inbox size={14} /> Waiting{data ? <b>{counts.all + shownAct.reduce((t, r) => t + (r.count || 1), 0)}</b> : null}</button>
        <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'is-on' : ''} onClick={() => setTab('history')}><History size={14} /> History</button>
      </div>
      <div className="apv-sum" role="group" aria-label="Approvals summary">
        {/* null = still loading: a placeholder, never "0 waiting on you". */}
        <Phrase label="waiting on you" n={data ? counts.all : null} on={!ageFilter && prioFilter === 'all' && tab === 'waiting'} onClick={() => { setTab('waiting'); clearFilters(); }} hint="Everything you decide" />
        <span className="apv-sum-sep" aria-hidden="true">-</span>
        <Phrase label="urgent" n={data ? urgent : null} on={prioFilter === 'urgent'} onClick={() => { setTab('waiting'); setPrioFilter(prioFilter === 'urgent' ? 'all' : 'urgent'); }} hint="Due tomorrow or sooner, or the module says urgent" />
        <span className="apv-sum-sep" aria-hidden="true">-</span>
        <Phrase label="over 3 days" n={data ? (aging.over3 || 0) : null} on={ageFilter === 3} onClick={() => { setTab('waiting'); setAgeFilter(ageFilter === 3 ? 0 : 3); }} hint="Waiting three days or more - first come, first served" />
        <span className="apv-sum-sep" aria-hidden="true">-</span>
        <Phrase label="decided this week" n={history ? (history.decidedWeek || 0) : null} on={tab === 'history'} onClick={() => setTab('history')} hint="What you decided here in the last 7 days" />
      </div>
    </div>
  );

  if (tab === 'history') {
    return (
      <div className="apv-center">
        {header}
        <HistoryList history={history} onReload={loadHistory} />
      </div>
    );
  }

  const rail = (
    <aside className="apv-rail" aria-label="Approval filters">
      <RailGroup title="By Kind">
        <RailItem on={kind === 'all'} n={counts.all} onClick={() => setKind('all')}>All</RailItem>
        {groupLabels.filter((g) => counts[g.key] || g.key === kind).map((g) => (
          <RailItem key={g.key} on={kind === g.key} n={counts[g.key] || 0} onClick={() => setKind(kind === g.key ? 'all' : g.key)}>{g.label}</RailItem>
        ))}
      </RailGroup>
      {(seesAll || deptCounts.length > 1) && (
        <RailGroup title="By Department">
          {deptCounts.map(([name, n]) => <RailItem key={name} on={dept === name} n={n} onClick={() => setDept(dept === name ? '' : name)}>{name}</RailItem>)}
        </RailGroup>
      )}
      {companyCounts.length > 1 && (
        <RailGroup title="By Company">
          {companyCounts.map(([name, n]) => <RailItem key={name} on={company === name} n={n} onClick={() => setCompany(company === name ? '' : name)}>{name}</RailItem>)}
        </RailGroup>
      )}
    </aside>
  );

  const list = (
    <div className="apv-main" ref={listRef}>
      <div className="apv-tools">
        <div className="apv-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" className="form-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, request, detail or department" aria-label="Search approvals" />
        </div>
        <label>Priority
          <FilterSelect className="form-select" value={prioFilter} onChange={setPrioFilter} allValue="all" label="Priority" aria-label="Filter by priority">
            {PRIORITY_FILTERS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </FilterSelect>
        </label>
        <button type="button" ref={customizeBtn} className={`apv-customize${customizing ? ' is-open' : ''}`} onClick={() => setCustomizing((v) => !v)}
          aria-haspopup="dialog" aria-expanded={customizing} aria-label={`Customize - grouped by ${GROUP_BYS.find((g) => g.key === effectiveGroupBy)?.label || 'Kind'}`}>
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span>Customize</span>
          <span className="apv-customize-now">{effectiveGroupBy === 'none' ? 'No Grouping' : `By ${GROUP_BYS.find((g) => g.key === effectiveGroupBy)?.label || 'Kind'}`}</span>
        </button>
        <AnchoredMenu anchorRef={customizeBtn} open={customizing} onClose={() => setCustomizing(false)} align="end" role="dialog"
          aria-label="Customize your approvals" className="apv-customize-panel" minWidth={300}>
          <div className="apv-cz-head">
            <strong>Customize Your List</strong>
            <span>Saved for you - the same on every computer and on your phone.</span>
          </div>
          <label className="apv-cz-row">Group By
            <select className="form-select" value={effectiveGroupBy} onChange={(e) => setGroupBy(e.target.value)} aria-label="Group approvals by">
              {GROUP_BYS.map((g) => <option key={g.key} value={g.key}>{g.label}{g.key === 'kind' ? ' (Default)' : ''}</option>)}
            </select>
          </label>
          <label className="apv-cz-row">Sort
            <select className="form-select" value={sortKey} onChange={(e) => setSortKey(e.target.value)} aria-label="Sort approvals">
              {SORTS.map((o) => <option key={o.key} value={o.key}>{o.label}{o.key === 'oldest' ? ' (Default)' : ''}</option>)}
            </select>
          </label>
          {effectiveGroupBy !== 'none' && (
            <div className="apv-cz-row" role="group" aria-label="Groups start">
              <span>Groups Start</span>
              <span className="apv-cz-seg">
                {[['open', 'Open'], ['folded', 'Folded']].map(([k, label]) => (
                  <button key={k} type="button" aria-pressed={groupsStart === k} onClick={() => setGroupsStart(k)}>{label}</button>
                ))}
              </span>
            </div>
          )}
          <div className="apv-cz-foot">
            <button type="button" className="apv-link" onClick={resetView} disabled={!customized}>
              <RotateCcw size={13} aria-hidden="true" /> Reset to Default
            </button>
            <button type="button" className="secondary-btn" onClick={() => setCustomizing(false)}>Done</button>
          </div>
        </AnchoredMenu>
        {!phone && <button type="button" className="apv-keys-btn" onClick={() => setShowKeys(true)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"><Keyboard size={15} /></button>}
      </div>
      {(dept || company || ageFilter > 0) && (
        <div className="apv-active-filters">
          {dept && <StatusLabel label={`Department: ${dept}`} color="#2563eb" size="sm" />}
          {company && <StatusLabel label={`Company: ${company}`} color="#7c3aed" size="sm" />}
          {ageFilter > 0 && <StatusLabel label={`Waiting ${ageFilter}+ days`} color="#d97706" size="sm" />}
          <button type="button" className="apv-link" onClick={clearFilters}>Clear</button>
        </div>
      )}
      {errors.length > 0 && (
        <div role="status" className="apv-errors">
          {errors.map((e) => <span key={e.source}>{`Couldn't load ${e.label}.`}</span>)}
          <button type="button" className="apv-link" onClick={() => load()}>Try Again</button>
        </div>
      )}
      <AsyncSection loading={loading && !data} error={error && !data} onRetry={() => { setLoading(true); load(); }}
        errorMessage="Your approvals couldn't be loaded right now - please try again."
        isEmpty={!shown.length && !shownAct.length}
        skeleton={<SkeletonBlocks count={4} height={64} borderRadius={10} />}
        emptyContent={
          <div className="apv-empty">
            <CheckCircle2 size={30} style={{ color: 'hsl(var(--color-green))' }} />
            <div className="apv-empty-t">{filtering ? 'No approvals match your filters' : kind === 'all' ? 'Nothing waiting on you' : `Nothing in ${labelOf(kind)} waiting on you`}</div>
            <div className="apv-empty-d">{filtering ? 'Clear the search or the filters to see everything waiting on you.' : who.canApprove ? 'Every approval in Nexus that needs your decision shows up here - time off, time sheets, money, tasks, tickets, equipment, hiring and documents.' : 'Anything that needs your signature or acceptance will show up here.'}</div>
            {filtering && <button type="button" className="secondary-btn" onClick={clearFilters} style={{ marginTop: 14 }}>Clear Filters</button>}
          </div>
        }>
        {shown.length > 0 && (
          <section className="apv-card" aria-label="Approvals">
            {bulkable.length > 0 && (
              <div className="apv-bar">
                <input type="checkbox" checked={allPicked} aria-label="Select every request that can be approved in one click"
                  ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allPicked; }} onChange={toggleAll} />
                <span>{picked.length ? `${picked.length} selected${picked.length > BULK_MAX ? ` - ${BULK_MAX} at a time` : ''}` : 'Select requests to approve them together.'}</span>
                <button type="button" className="primary-btn" disabled={!picked.length} onClick={decideSelected}>Approve Selected{picked.length ? ` (${Math.min(picked.length, BULK_MAX)})` : ''}</button>
              </div>
            )}
            {sections.map((s) => (
              <div key={s.key} className="apv-section">
                {effectiveGroupBy !== 'none' && (
                  <button type="button" className="apv-section-h" onClick={() => setCollapsed((c) => { const n = new Set(c); if (n.has(s.key)) n.delete(s.key); else n.add(s.key); return n; })} aria-expanded={isOpen(s.key)}>
                    <ChevronRight size={14} className={`apv-chev${isOpen(s.key) ? ' is-open' : ''}`} />
                    <span>{s.label}</span>
                    <b>{s.rows.reduce((t, r) => t + (r.count || 1), 0)}</b>
                    {s.oldest >= 3 && <StatusLabel label={`Oldest ${s.oldest}d`} color={s.oldest >= 7 ? '#dc2626' : '#d97706'} size="sm" />}
                  </button>
                )}
                {isOpen(s.key) && s.rows.map((r) => (
                  <Row key={r.key} row={r} onAct={decide} onReview={() => setReviewing(r)} focused={focusKey === r.key} onFocus={() => setFocusKey(r.key)}
                    selectable={!!bulkAction(r)} selected={selected.has(r.key)} onToggle={() => toggle(r.key)} showDept={effectiveGroupBy !== 'department' && seesAll} />
                ))}
              </div>
            ))}
          </section>
        )}
        {shownAct.length > 0 && (
          <section className="apv-card apv-own" aria-label="Yours To Do">
            <div className="apv-section-h is-static"><ListChecks size={14} /><span>Yours To Do</span><b>{shownAct.reduce((t, r) => t + (r.count || 1), 0)}</b><em>Things only you can do - sign, accept, answer.</em></div>
            {shownAct.map((r) => (
              <Row key={r.key} row={r} onAct={decide} onReview={() => setReviewing(r)} focused={focusKey === r.key} onFocus={() => setFocusKey(r.key)} selectable={false} selected={false} onToggle={() => {}} own />
            ))}
          </section>
        )}
      </AsyncSection>
      {kind === 'shifts' && <ShiftsAlso tick={alsoTick} />}
    </div>
  );

  return (
    <PunchType.Provider value={punchType}><div className="apv-center" data-group-by={effectiveGroupBy}>
      {header}
      <div className={`apv-body${wide ? ' is-wide' : ''}`}>
        {!phone && rail}
        {list}
        {wide && (
          <aside className="apv-detail-col" aria-label="Request details">
            {detailRow ? (
              <Detail row={detailRow} kindLabel={labelOf(detailRow.group)} onClose={() => { setReviewing(null); setFocusKey(''); }}
                onAct={(a) => { if (a.key === 'open' || !runsInline(detailRow, a.key)) setReviewing(null); decide(detailRow, a); }} />
            ) : (
              <div className="apv-detail-empty"><Inbox size={22} /><div>Pick a request to read it here.</div><small>J / K move, A approve, R reject, Enter review, O open in its module.</small></div>
            )}
          </aside>
        )}
      </div>
      {reviewing && !wide && (
        <Modal title={reviewing.title} onClose={() => setReviewing(null)}>
          <Detail row={reviewing} kindLabel={labelOf(reviewing.group)} inModal onClose={() => setReviewing(null)}
            onAct={(a) => { if (a.key === 'open' || !runsInline(reviewing, a.key)) setReviewing(null); decide(reviewing, a); }} />
        </Modal>
      )}
      {showKeys && (
        <Modal title="Keyboard Shortcuts" onClose={() => setShowKeys(false)} minHeight="auto" footer={<button type="button" className="secondary-btn" onClick={() => setShowKeys(false)}>Close</button>}>
          <div className="apv-keys">
            {[['J', 'Next request'], ['K', 'Previous request'], ['A', 'Approve the focused request'], ['R', 'Reject or decline it'], ['Enter', 'Review it'], ['O', 'Open it in its module'], ['Esc', 'Close the review'], ['?', 'This list']].map(([k, d]) => (
              <div key={k}><kbd>{k}</kbd><span>{d}</span></div>
            ))}
            <p>Shortcuts pause while you type in a box.</p>
          </div>
        </Modal>
      )}
      {toastEl}
    </div></PunchType.Provider>
  );
}

function tally(rows, keyOf) {
  const m = new Map();
  rows.forEach((r) => m.set(keyOf(r), (m.get(keyOf(r)) || 0) + (r.count || 1)));
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function RailGroup({ title, children }) {
  return <div className="apv-rail-g"><div className="apv-rail-t">{title}</div>{children}</div>;
}
function RailItem({ on, n, onClick, children }) {
  return <button type="button" role="tab" aria-selected={on} className={`apv-rail-i${on ? ' is-on' : ''}`} onClick={onClick}><span>{children}</span><b>{n}</b></button>;
}

function Row({ row, onAct, onReview, selectable, selected, onToggle, focused, onFocus, showDept, own }) {
  const who = fullName(row.person);
  const inline = (row.actions || []).filter((a) => a.key !== 'open' && runsInline(row, a.key));
  const days = daysWaiting(row);
  return (
    <div className={`apv-row nx-row-hover${focused ? ' is-focused' : ''}`} data-key={row.key} data-kind={row.kind} data-priority={row.priority || undefined} onMouseDown={onFocus}>
      <div className="apv-pick">{selectable && <input type="checkbox" checked={selected} onChange={onToggle} aria-label={`Select ${row.title}${who ? ` (${who})` : ''}`} />}</div>
      <div className="apv-who" title={row.person?.name || ''}>
        <PersonMark person={row.person} size={32} />
        <span className="apv-who-t">
          <span className="apv-name">{who || (own ? 'You' : '-')}</span>
          {(showDept && row.department) || row.personTitle ? <span className="apv-sub">{[row.personTitle, showDept ? row.department : ''].filter(Boolean).join(' · ')}</span> : null}
        </span>
      </div>
      <div className="apv-what">
        <button type="button" className="apv-title" onClick={onReview} title="Review the details">
          <span title={row.title}>{row.title}</span><ChevronRight size={13} />
        </button>
        {(row.detail || row.forName || row.hint) && (
          <div className="apv-detail">
            {row.detail}{row.forName && <ForChip name={row.forName} />}
            {/* Time-off recommendation (Neil, 11/02/2026): a hint with its reasons as the title; the buttons on the right are unchanged. */}
            {row.hint && <RecommendationChip hint={row.hint} style={{ marginLeft: row.detail || row.forName ? 8 : 0, verticalAlign: 'middle' }} />}
          </div>
        )}
      </div>
      <div className="apv-prio">{row.priority && <PrioritySignal priority={row.priority} />}</div>
      <div className={`apv-age${days >= 7 ? ' is-late' : days >= 3 ? ' is-slow' : ''}`} title={row.createdAt ? formatDateTime(row.createdAt) : ''}>{waited(row.createdAt)}</div>
      <div className="apv-act">
        <button type="button" className="apv-btn apv-review" onClick={onReview} aria-label={`Review: ${row.title}${who ? ` (${who})` : ''}`}>Review</button>
        {inline.map((a) => <button key={a.key} type="button" className={actClass(a)} aria-label={`${a.label}: ${row.title}${who ? ` (${who})` : ''}`} onClick={() => onAct(row, a)}>{a.label}</button>)}
      </div>
    </div>
  );
}

// The whole request: who, every fact the module gave, how long it waited, the
// decision buttons, and the way to the item in its module. Lives in the side
// column on a wide screen and in the Modal otherwise.
export function Detail({ row, kindLabel, onClose, onAct, inModal = false }) {
  const { types, setType } = useContext(PunchType);
  const person = row.person || {};
  const mod = moduleName(row.link);
  const inline = (row.actions || []).filter((a) => a.key !== 'open' && runsInline(row, a.key));
  const step = (row.actions || []).find((a) => a.key === 'open' || !runsInline(row, a.key));
  const openLabel = step && step.label && !/^(open|review)$/i.test(step.label) ? step.label : mod ? `Open In ${mod}` : 'Open It In Its Module';
  const facts = row.facts || [];
  const days = daysWaiting(row);
  return (
    <div className={`apv-detail-card${inModal ? ' in-modal' : ''}`}>
      {!inModal && (
        <div className="apv-detail-top">
          <span className="apv-detail-kind">{kindLabel || 'Request'}{row.scope === 'act' ? ' · Yours To Do' : ''}</span>
          <button type="button" className="apv-x" onClick={onClose} aria-label="Close details"><X size={15} /></button>
        </div>
      )}
      <div className="apv-detail-who">
        <PersonMark person={person} size={46} />
        <div>
          <div className="apv-detail-name">{person.name || 'Your Team'}{row.forName && <ForChip name={row.forName} />}</div>
          <div className="apv-detail-meta">{[row.personTitle, row.department && row.department !== 'No Department' ? row.department : '', row.companyName && row.companyName !== 'No Company' ? row.companyName : ''].filter(Boolean).join(' · ') || person.email}</div>
        </div>
      </div>
      {!inModal && <h3 className="apv-detail-title">{row.title}</h3>}
      <div className="apv-detail-wait">
        {row.priority && <PrioritySignal priority={row.priority} />}
        {row.createdAt && <span title={formatDateTime(row.createdAt)}>Waiting {waited(row.createdAt)}{days >= 3 ? ` (${days} days)` : ''}</span>}
        {row.due && <span>Matters by {formatDate(row.due)}</span>}
        {row.hint && <RecommendationChip hint={row.hint} size="md" />}
      </div>
      {row.detail && <p className="apv-detail-text">{row.detail}</p>}
      {row.hint && recommendationReasons(row.hint) && <p className="apv-detail-text" style={{ fontSize: 13, color: 'var(--muted)' }}>{recommendationReasons(row.hint)}</p>}
      {row.context && <ScheduleContext row={row} />}
      {facts.length > 0 ? (
        <div className="apv-facts nx-fill">{facts.map((f) => [<div key={`${f.label}:l`}>{f.label}</div>, <div key={`${f.label}:v`}>{f.value}</div>])}</div>
      ) : !row.detail ? <div className="apv-detail-text nx-fill" style={{ color: 'var(--muted)' }}>{mod ? `The full request is in ${mod}.` : 'The full request is in its module.'}</div> : <div className="nx-fill" />}
      {row.punchType && (
        <label className="apv-ptype">Type
          <select className="form-input" value={types[row.key] || row.punchType} onChange={(e) => setType(row.key, e.target.value)}>
            {[...PUNCH_TYPES, ...(PUNCH_TYPES.includes(row.punchType) ? [] : [row.punchType])].map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <span>How it is paid once you approve it.</span>
        </label>
      )}
      <div className="apv-foot">
        {row.link?.view && <button type="button" className={`${inline.length ? 'apv-btn apv-review' : 'primary-btn'} apv-open`} onClick={() => { onClose?.(); go(row.link); }}>{openLabel} <ArrowUpRight size={14} /></button>}
        <span style={{ flex: 1 }} />
        {inline.slice().reverse().map((a) => <button key={a.key} type="button" className={actClass(a)} onClick={() => onAct(a)}>{a.label}</button>)}
      </div>
    </div>
  );
}

function HistoryList({ history, onReload }) {
  if (!history) return <SkeletonBlocks count={4} height={56} borderRadius={10} />;
  const rows = history.rows || [];
  return (
    <section className="apv-card apv-history" aria-label="Decisions you made here">
      <div className="apv-section-h is-static"><History size={14} /><span>Decided Here - Last {history.days || 30} Days</span><b>{rows.length}</b>
        <em>{history.avgWaitDays ? `Requests had waited ${history.avgWaitDays} days on average when you decided.` : ''}</em>
        <button type="button" className="apv-link" onClick={onReload}>Refresh</button>
      </div>
      {history.failed && <div className="apv-errors"><span>Your history could not be loaded.</span></div>}
      {!rows.length && !history.failed && <div className="apv-empty"><History size={26} style={{ color: 'var(--muted)' }} /><div className="apv-empty-t">Nothing decided here yet</div><div className="apv-empty-d">Decisions you make from this screen are listed here with when and how long they had waited. Each module keeps its own record too.</div></div>}
      {rows.map((r) => (
        <div key={r.id} className="apv-hrow">
          <PersonMark person={r.person} size={30} />
          <div className="apv-hwhat">
            <div className="apv-htitle">{r.title || r.kind}</div>
            <div className="apv-detail">{[fullName(r.person), r.groupLabel, r.department].filter(Boolean).join(' · ')}{r.note ? ` - "${r.note}"` : ''}</div>
          </div>
          <StatusLabel label={ACTION_WORD[r.action] || r.action} color={ACTION_COLOR[r.action] || '#64748b'} size="sm" />
          <div className="apv-hwhen" title={formatDateTime(r.decidedAt)}>{formatDateTime(r.decidedAt)}<span>{r.waitedDays ? ` · waited ${r.waitedDays}d` : ''}</span></div>
        </div>
      ))}
    </section>
  );
}
