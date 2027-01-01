// TicketDrawer - the open ticket. Split out of TicketsView.jsx (Oct 2026).
//
// On a COMPUTER (the popup and the desk's side pane) it is the ticket screen
// Neil approved 12/05/2026: the conversation on the left with ONE reply box
// (Reply / Internal Note / Resolve - TicketComposer.jsx), the details in a
// column on the right, every field saving the moment it changes. No tab
// strip, no footer row, no Done: the rest of the old footer lives in the
// header's "..." menu.
// On a PHONE it is TicketPhoneCard.jsx, exactly as before: edits are held and
// go out as one save (Send / Save Changes / Done).
// This file holds every permission and every save for both.
import { crisisCheck, textOf } from '../lib/crisisSupport';
import { useMemo, useEffect, useRef, useState } from 'react';
import { Pencil, CheckCircle2, ArrowUp, MousePointer2, Lock, X, ChevronLeft, ChevronRight, MoreHorizontal, Link2, Check, PanelRight, UserPlus, LifeBuoy } from 'lucide-react';
import { api } from '../api';
import { useTasks } from '../tasks/TasksContext';
import { useRole } from '../contexts/RoleContext';
import LiveView from '../components/LiveView';
import { externalizeInlineImages } from '../tasks/lib';
import RichDescription from '../tasks/RichDescription';
import { setOpenTicketId, clearOpenTicketId } from './recordingDraft';
import { useTicketReplyDraft, draftOwner, noteHeld, clearHeld, leaveQuestion, toLane, addToLane, afterSent, hasParked } from './ticketDrafts';
import { NX, FONT, chip, btn, input as inputStyle, PRIORITY_META } from '../tasks/theme';
import TaskDetailDrawer, { MenuSelect } from '../tasks/TaskDetailDrawer';
import { Prop, PeopleCell } from '../tasks/taskSheet/TaskFields';
import { PriorityMark } from '../components/StatusLabel';
import { Avatar, Modal, PersonMultiSelect, DateField, usePeople, useIsMobile, RECORD_SHEET_WIDTH } from '../tasks/components';
import PersonActions from '../components/PersonActions';
import AwayHint from '../components/AwayHint';
import DiscussInTeams from '../components/DiscussInTeams';
import AnchoredMenu from '../components/AnchoredMenu';
import HoldButton from '../ui/HoldButton';
import { formatDate } from '../lib/datetime';
import { dialog as appDialog } from '../ui/dialog';
import {
  fmtDate, TICKET_TYPE_META, TICKET_TYPE_ORDER, TYPE_FIELDS,
  TICKET_RESOLUTION, TICKET_STATUS_META, CLOSED_STATES,
  slaState, fmtDueAt, isBlankFieldValue, nextClock,
  commentStale, COMMENT_STALE_META, COMMENT_STALE_HOURS,
  label, field, resolutionLabel,
  ticketNo,
  SERVICE_FIELDS, serviceAreaLabel, withDynamicOptions,
  topicQuestionDefs, allTopicQuestionDefs, labelFromKey,
  helpGroupFor,
} from './ticketMeta';
// The help topic's optional "Which one?" level (Neil, Oct 1 2026).
import { HELP_SUBTOPIC_KEY, helpWithLabel } from './ticketMeta';
import {
  TypeFieldInput, SlaBadge, FirstResponseIndicator, TicketSelect,
} from './TicketAtoms';
import TicketOpening, { TicketNotFound } from './TicketOpening';
import { PropertySelect } from './PropertySelect';
import { TicketPropertyDetail, alsoOpenHere } from './TicketPropertyFields';
import { TicketMapSpotCard } from './TicketMapSpot';
import { uploadTicketEvidence } from './evidenceUpload';
import { groupTakesProperty } from './propertyMeta';
import { useTicketAccess } from './ticketAccess';
import { TicketEquipment } from './TicketEquipment';
import { TicketAiSummary, DrawerSuggestedTopic } from './TicketAi';
import {
  useTicketSites, offeredAtIntake, withHelpSubtopic, listedTopic,
  statusOptions, priorityOptions, typeIntakeOptions,
  serviceAreaOptions,
  attachFailed, hasRichText, useCollaboratorExtras, collaboratorPeople,
  needsResolution, readOnlyFieldValue, textToHtml,
} from './ticketViewShared';
import { HelpTopicField } from './HelpTopicField';
import { ApprovalPanel } from './TicketApproval';
import { TicketActionDialog } from './TicketActionDialog';
import { TicketTasks, TicketLinks, SatisfactionCard, CsatWidget } from './TicketDrawerCards';
import { TicketConversation } from './TicketConversation';
import { openTicketById, useTicketHome } from './ticketHome';
import AssignPicker from './AssignPicker';
import { TicketAttachments } from './TicketAttachments';
import { TicketActivity } from './TicketActivity';
import TicketJobAction from './TicketJobAction';
import TicketWarranties from './TicketWarranties';
import TicketKudos, { kudosOffered } from './TicketKudos';
import TicketBuildAction from './TicketBuildAction';
import TicketPhoneCard from './TicketPhoneCard';
import { TicketThread } from './TicketThread';
import { TicketComposer } from './TicketComposer';
import { TicketSentence, useMinuteClock } from './TicketHeaderLine';
import {
  ReadCell, DueBlock, RequesterBlock, SolvedBefore, MoreToggle, useTicketContext,
  followUpDay, followUpIso, followUpWords,
} from './TicketDetails';
import './ticketScreen.css';
import MentionedIn from '../components/MentionedIn';
import RecordForms from '../components/RecordForms';

// The drawer's Help With field: a pick saves at once, a typed "Other" answer
// saves when the field loses focus - never one save per keystroke (each save
// is an audit row and a requester notification).
//
// `subValue` / `onCommitSub` (optional): the topic's "Which one?" answer
// (typeFields.svc_helpSubtopic), saved the moment it is picked. A picked
// topic commits as onCommit(name, '') - its old sub-option no longer applies.
function DrawerHelpTopic({ value, deptName, onCommit, subValue = '', onCommitSub = null }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const group = helpGroupFor(deptName);
  return (
    <div onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget) && v.trim()) onCommit(v.trim()); }}>
      <HelpTopicField deptName={deptName} value={v} subValue={subValue}
        onSubChange={onCommitSub ? (s) => { if (s !== subValue) onCommitSub(s); } : null}
        onChange={(n) => {
          setV(n);
          if (listedTopic(group, n)) onCommit(n, '');
        }} />
    </div>
  );
}

// The computer's frame (12/05/2026). As a popup it is the shared Modal - the
// 72% sheet from the right - with the ticket's own header in the Modal's
// header slot; as a pane (`inline`, the desk's side pane) it is the same
// header and body as a plain column that fills whatever the caller gives it:
// no overlay, no Escape layer of its own (the desk owns Escape there), no
// dialog role. `header(titleId, requestClose)` draws the header; `rootRef`
// is measured to know when the screen is too narrow for two columns.
function DeskShell({ inline, header, onClose, rootRef, className, children }) {
  if (!inline) {
    return (
      <Modal title="Ticket" asks onClose={onClose} header={header} width={RECORD_SHEET_WIDTH} bodyStyle={{ padding: 0, overflow: 'hidden' }}>
        <div ref={rootRef} className={className} data-testid="ticket-screen">{children}</div>
      </Modal>
    );
  }
  return (
    <div ref={rootRef} className={className} data-testid="ticket-drawer" data-layout="desk">
      {header(undefined, onClose)}
      {children}
    </div>
  );
}

const lower = (s) => String(s || '').trim().toLowerCase();
const firstNameOf = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const sameValue = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
// The reply box's modes; `initialMode` 'wait' is Reply with the cursor in it.
const startMode = (m) => (m === 'note' || m === 'resolve' ? m : 'reply');

// Exported so the Support page (requester-facing, no module grant needed -
// see views/Support.jsx) can mount this exact drawer directly, the same way
// it already mounts CreateTicketModal for "Submit a Ticket" - rather than
// routing through the Tickets module's own view, which is grant-gated to
// supervisor+ (App.jsx VIEW_MIN_ROLES) and would 403 a plain employee. The
// drawer's own permission model (isRequester/privileged/etc. below) already
// scopes what a non-desk person can see/do, same as it would inside the
// module for someone without the desk grant.
// `startEditing` opens straight into the title/description editor - the
// Support list's pencil (Neil, Sep 30) lands here.
// `inline` (Oct 31 2026): the desk's side pane - see DeskShell. `onPrev` /
// `onNext`: when either is given (null = nothing to step to) the header shows
// Previous / Next, and the [ and ] keys step while nobody is typing; the
// caller decides the order (the list's) and asks about unsaved edits first.
// `navPosition` ({ index, total }, optional, index counted from 1): where this ticket sits in the
// caller's order - "3 of 12" beside Previous / Next.
// `initialTab`: 'conversation' is the thread (where a computer always opens);
// 'attachments' / 'activity' open More Details and bring that part into view.
// `initialMode` ('reply' | 'note' | 'resolve' | 'wait', optional): the reply
// box starts in that mode with the cursor in it ('wait' = Reply; nothing is
// sent by itself). Ignored when the person may not do that.
// `nextTicket` ({ id, subject } | null) and `onOpenNext(id)` (optional): the
// next ticket in the caller's Your Move - the "Next in Your Move" line after
// Send and Wait / Resolve, and the ] key when no `onNext` is given.
// On a phone (and not the pane) the drawer is drawn by TicketPhoneCard.jsx:
// the same rules, values and saves below, a layout made for a thumb.
export function TicketDrawer({ ticketId, onClose, startEditing = false, initialTab = null, dirtyRef = null,
  inline = false, onPrev = undefined, onNext = undefined, navPosition = null,
  initialMode = null, nextTicket = null, onOpenNext = undefined }) {
  const { tickets, ticketsLoaded, tasks, projects = [], loading: tasksLoading,
    addTicketLink, removeTicketLink, escalateTicket, createTaskFromTicket, myEmail, nameOf, updateTicket, deleteTicket,
    reloadTickets, markTicketSeen, undoTicketAssign } = useTasks();
  // An approval decision changes status/resolution server-side, so pull the
  // ticket list rather than patching one field locally - the tickets only,
  // not the whole task workspace.
  const onDecided = () => reloadTickets?.();
  // Everyone names the requester, who may be external; `people` is the staff
  // every picker here offers.
  const everyone = usePeople(true);
  const people = useMemo(() => everyone.filter((p) => !p.external), [everyone]);
  const personById = useMemo(() => new Map(everyone.map((p) => [(p.email || '').toLowerCase(), p])), [everyone]);
  const collabExtras = useCollaboratorExtras();
  const sites = useTicketSites();
  const isMobile = useIsMobile();
  const { myLevel, canAccessModule, realEmail, actingAs, can, myGrantedModules } = useRole();
  useTicketHome({ can, myGrantedModules });   // a recording that ends elsewhere comes back to the right screen
  // The desk role the server gives this person (ticket_roles.py) - internal
  // notes and deleting follow it, not the raw module grants.
  const deskAccess = useTicketAccess();
  // initialTab: the list's Latest Comment cell lands on the Conversation.
  // A phone opens on the Conversation - what the requester and the agent
  // came for (11/03/2026); Overview is its Details tab there.
  const phone = isMobile && !inline;
  // The reply being written on Conversation. A kept draft (ticketDrafts.js,
  // 11/13/2026): one per ticket and person, it survives a reload, another
  // screen and the drawer closing, and goes when it is sent (commit below).
  const [reply, setReply] = useTicketReplyDraft(ticketId, draftOwner({ myEmail, realEmail, actingAs }));
  // A reply left unsent on an earlier visit opens the ticket on it: Done
  // sends whatever is held, so the words are in front of the person first.
  const [tab, setTab] = useState(initialTab || (phone || hasRichText(reply.body) ? 'conversation' : 'overview'));
  // The phone card sends a reply without closing; this re-reads the thread.
  const [threadKey, setThreadKey] = useState(0);
  // In the side pane the drawer stays mounted while the SAME ticket's Latest
  // Comment cell is clicked again: the caller changes initialTab, and that
  // must still land on the Conversation (Neil, Oct 1) without a remount that
  // would throw held edits away. Adjusted during render (React's "storing
  // information from previous renders" pattern), not in an effect.
  const [seenInitialTab, setSeenInitialTab] = useState(initialTab);
  // On a computer there are no tabs: 'attachments' / 'activity' open More
  // Details at that part, 'conversation' is the thread.
  const [moreOpen, setMoreOpen] = useState(initialTab === 'attachments' || initialTab === 'activity');
  const [moreGoto, setMoreGoto] = useState(initialTab === 'attachments' || initialTab === 'activity' ? initialTab : '');
  // A pane too narrow for two columns keeps the details under a toggle.
  const [showDetails, setShowDetails] = useState(initialTab === 'attachments' || initialTab === 'activity');
  if (initialTab !== seenInitialTab) {
    setSeenInitialTab(initialTab);
    if (initialTab) setTab(initialTab);
    if (initialTab === 'attachments' || initialTab === 'activity') { setMoreOpen(true); setMoreGoto(initialTab); setShowDetails(true); }
    else if (initialTab === 'conversation') setShowDetails(false);
  }
  // The reply box's mode (Reply / Internal Note / Resolve). A kept draft that
  // was an internal note opens as one; `initialMode` wins, and takes the
  // cursor. Which modes this person may use is decided below, where the
  // permissions are - a mode they may not use falls back to Reply.
  const [modeState, setModeState] = useState(() => (initialMode ? startMode(initialMode) : reply.internal && hasRichText(reply.body) ? 'note' : 'reply'));
  const [focusAsk, setFocusAsk] = useState(initialMode ? 1 : 0);
  const [seenInitialMode, setSeenInitialMode] = useState(initialMode);
  if (initialMode !== seenInitialMode) {
    setSeenInitialMode(initialMode);
    if (initialMode) { setModeState(startMode(initialMode)); setFocusAsk((n) => n + 1); setShowDetails(false); }
  }
  // Resolve mode's target (Resolved, or Closed when that was picked in Status).
  const [resolveTarget, setResolveTarget] = useState('resolved');
  // A computer saves each field the moment it changes: what is on its way
  // shows at once and is taken back if the save fails.
  const [optimistic, setOptimistic] = useState({});
  // The Assignee field's picker (a computer).
  const [assigning, setAssigning] = useState(false);
  const assignBtn = useRef(null);
  // A reply, a note or a resolution on its way (the reply box's buttons wait).
  const [busy, setBusy] = useState(false);
  // The quiet line under the thread after Send and Wait / Resolve.
  const [sentNote, setSentNote] = useState(null);   // { kind: 'wait' | 'resolved', changing }
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const menuBtn = useRef(null);
  const rootRef = useRef(null);
  const detRef = useRef(null);
  const composerApi = useRef(null);
  const [narrow, setNarrow] = useState(false);
  // The satisfaction rating being given on a computer (saved by its button).
  const [csat, setCsat] = useState({ rating: 0, comment: '' });
  const nowTick = useMinuteClock();
  // What the requester has open and what solved a ticket like this before
  // (GET /task-tickets/{id}/context) - a computer's details column only.
  const context = useTicketContext(phone ? '' : ticketId);
  // Up here with the other hooks, and NOT next to canRequestControl where it is
  // used, because `if (!t) return null` sits between the two: a hook after that
  // return runs on some renders and not others, which is the one thing React
  // does not allow. The drawer's first render always takes the early path when
  // it is opened from Support (Support.jsx lazy-mounts its own TasksProvider,
  // so the tickets are still being fetched), and the render after the fetch
  // landed then ran one hook more than the render before it - "Rendered more
  // hooks than during the previous render", caught by ViewErrorBoundary as
  // "This section hit a snag". Inside the Tickets module the store is already
  // warm, `t` exists on the first render, and the fault never shows.
  const [requestingControl, setRequestingControl] = useState(false);
  // A linked task opened in place, over the ticket - so working on it does not
  // mean closing the ticket and hunting for the task in the Task module.
  const [openTaskId, setOpenTaskId] = useState(null);
  // A task opened from this ticket closes back onto the ticket's Overview,
  // where its Tasks list is (Sagar, Oct 14 2026).
  const closeTask = () => { setOpenTaskId(null); setTab('overview'); };
  // Title/description editor, and the resolve/confirm/reopen dialog - up
  // here with the other hooks for the same reason as requestingControl.
  const [editing, setEditing] = useState(startEditing);
  const [draft, setDraft] = useState(null);   // { subject, description } while editing
  const [dialog, setDialog] = useState(null); // { mode, targetStatus }
  // What the requester had last seen before THIS open - new replies since
  // then get the dot on the Conversation tab and a "New" tag in the thread
  // (Neil, Sep 30: "there's a comment I've added on conversation, but I'm
  // not able to see that there's a new item").
  // Previous / Next by keyboard: [ and ] while no field has the keys and no
  // overlay (a linked task, the Resolve dialog, LiveView) is open on top.
  // Read through a ref so the one listener never goes stale.
  const hasNav = onPrev !== undefined || onNext !== undefined;
  // ] with no `onNext` goes to the caller's next ticket in Your Move.
  const stepNext = onNext || (nextTicket?.id && onOpenNext ? () => onOpenNext(nextTicket.id) : undefined);
  // R / N / E on a computer: Reply, Internal Note, Resolve - set below, once
  // the permissions say which of them this person has.
  const modeKeyRef = useRef(null);
  const navRef = useRef({ onPrev, onNext: stepNext });
  useEffect(() => { navRef.current = { onPrev, onNext: stepNext }; });
  const navBlocked = !!openTaskId || !!dialog || requestingControl;
  const keysOn = hasNav || !!stepNext || !phone;
  useEffect(() => {
    if (!keysOn || navBlocked) return undefined;
    const onKey = (e) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      // A desk modal over the pane (Create, Save View, bulk Resolve) keeps
      // its keys: in the pane this drawer is not a dialog, so any dialog the
      // key came from is one on top of it.
      if (inline && e.target?.closest?.('[role="dialog"]')) return;
      if (e.key === ']' && navRef.current.onNext) { e.preventDefault(); navRef.current.onNext(); }
      else if (e.key === '[' && navRef.current.onPrev) { e.preventDefault(); navRef.current.onPrev(); }
      else if (!e.shiftKey && modeKeyRef.current) {
        const m = { r: 'reply', n: 'note', e: 'resolve' }[String(e.key || '').toLowerCase()];
        if (m && modeKeyRef.current(m)) e.preventDefault();
      }
    };
    // Before the list's own letter keys (R / N / E on the highlighted row,
    // TicketsView): with a ticket open in the pane the key belongs to the
    // ticket, once - the list sees it already handled and leaves it.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [keysOn, navBlocked, inline]);
  const [seenBefore, setSeenBefore] = useState(undefined);
  // When THIS person last looked, as it stood before this open - the thread's
  // "New since you last looked" line. undefined = not known.
  const [seenAtOpen, setSeenAtOpen] = useState(undefined);
  const [seenTaken, setSeenTaken] = useState(false);
  const [newReplies, setNewReplies] = useState(0);
  const [companies, setCompanies] = useState([]);
  const [allDepts, setAllDepts] = useState([]);
  // ON A PHONE nothing saves on its own (a computer saves each field as it
  // changes - `saveField` below). Every field edit, and the reply being
  // written on Conversation, is held until Done - then goes out as ONE save,
  // so the requester gets one email and one Teams message for the whole visit
  // instead of one per field (Pranshu, Oct 1: "till the time I click on Done
  // it should not update the ticket, nor post the mail or message").
  const [pending, setPending] = useState({});
  const [saving, setSaving] = useState(false);
  // A voice note recording under the reply: Done waits for Stop (the clip
  // would be lost with the drawer).
  const [voiceRec, setVoiceRec] = useState(false);
  useEffect(() => {
    api.getTicketCompanies().then(setCompanies).catch(() => setCompanies([]));
    // Every company's departments, not just the viewer's own: a ticket is
    // filed under the REQUESTER's company, and filtering by the viewer's
    // left the Department field blank for anyone looking at a ticket from
    // another company - "the department didn't get selected" on Neil's
    // walkthrough (Sep 30), though it had saved. Filtered to the ticket's
    // company below.
    api.getTicketDepartments().then(setAllDepts).catch(() => setAllDepts([]));
  }, []);
  // Lets a recording started from this drawer's Attachments tab know, on
  // Stop, whether it should bring the app back here - see setOpenTicketId in
  // recordingDraft.js. The functional clear only drops the id if it still
  // names THIS ticket, so switching straight from drawer A to drawer B (B's
  // mount effect can run before A's unmount cleanup) can't have A's cleanup
  // clobber B's id.
  useEffect(() => {
    setOpenTicketId(ticketId);
    return () => clearOpenTicketId(ticketId);
  }, [ticketId]);
  const t = tickets.find((x) => x.id === ticketId);
  // The ticket as it was when this visit started (or at the last save), so
  // Done can tell whether someone else changed a field underneath the edits
  // held here (Oct 2026 review) - see changedUnderneath below.
  const baseRef = useRef(null);
  useEffect(() => { if (t && !baseRef.current) baseRef.current = t; }, [t]);
  // On a computer only the title and description are held (their editor has
  // Save); this is the ticket as it was when that editor opened.
  const editBaseRef = useRef(null);
  useEffect(() => {
    if (!editing) editBaseRef.current = null;
    else if (t && !editBaseRef.current) editBaseRef.current = t;
  }, [editing, t]);
  // Pasted images already stored by a Done whose save then failed - filed
  // under Attachments by the save that lands (see commit).
  const storedImagesRef = useRef([]);
  const fieldSave = useRef(null);   // the field save on its way (saveField)
  // Not in the list that has landed: the list may simply predate the ticket
  // (a bell click on a ticket raised seconds ago - the background refresh is
  // once a minute), so pull the tickets once more before saying it is gone.
  const [refetch, setRefetch] = useState('idle');   // idle | loading | done
  useEffect(() => {
    if (t || !ticketsLoaded || refetch !== 'idle' || !reloadTickets) return;
    setRefetch('loading');
    Promise.resolve(reloadTickets()).catch(() => {}).finally(() => setRefetch('done'));
  }, [t, ticketsLoaded, refetch, reloadTickets]);
  // Tells the screen that opened this drawer whether closing it now would
  // throw edits away (a bell click opening another ticket asks first).
  // On a computer a field saves as it changes, so the only edit that can be
  // held is a title or description still open in its editor.
  const editDirty = !phone && editing && !!draft && !!t
    && ((draft.subject ?? t.subject ?? '') !== (t.subject || '') || (draft.description ?? t.description ?? '') !== (t.description || ''));
  const heldEdits = Object.keys(pending).length > 0 || editDirty;
  const heldReply = hasRichText(reply.body);
  const dirtyNow = heldEdits || heldReply || voiceRec;
  useEffect(() => {
    if (!dirtyRef) return undefined;
    dirtyRef.current = dirtyNow;
    return () => { dirtyRef.current = false; };
  }, [dirtyRef, dirtyNow]);
  // ...and what it would be: field edits are discarded, the reply is a
  // draft that stays with the ticket (drawerGuard words its question from this).
  useEffect(() => {
    noteHeld(ticketId, heldEdits, heldReply, voiceRec);
    return () => clearHeld(ticketId);
  }, [ticketId, heldEdits, heldReply, voiceRec]);
  const meIsRequester = !!t && (t.requesterId || '').toLowerCase() === (myEmail || '').toLowerCase();
  useEffect(() => {
    if (!t || !meIsRequester || seenBefore !== undefined) return;
    const before = t.requesterSeenAt || '';
    setSeenBefore(before);
    if (t.requesterUpdateAt && t.requesterUpdateAt > before) {
      api.getTicketComments(t.id).then((rows) => {
        const me = (myEmail || '').toLowerCase();
        setNewReplies((rows || []).filter((c) => (c.authorId || '').toLowerCase() !== me && (c.createdAt || '') > before).length);
      }).catch(() => {});
    }
  }, [t, meIsRequester, seenBefore, myEmail]);
  // What this person had seen before this open, taken once: the server's
  // `seenAt` where the API has it, the requester's own stamp where it does not.
  useEffect(() => {
    if (!t || seenTaken) return;
    setSeenTaken(true);
    setSeenAtOpen('seenAt' in t ? (t.seenAt || '') : meIsRequester ? (t.requesterSeenAt || '') : undefined);
  }, [t, seenTaken, meIsRequester]);
  // Seen: once on open, and again when a comment arrives while it is open
  // (the row is live, so lastCommentAt moves). Never under Act As - what
  // somebody has seen is their own.
  const liveId = t?.id || '';
  const lastCommentAt = t?.lastCommentAt || '';
  useEffect(() => {
    // Through the shared ticket state where it offers the call, so the
    // list's unread dot clears with the same answer.
    const mark = typeof markTicketSeen === 'function' ? markTicketSeen : api.markTicketSeen;
    if (!liveId || actingAs || typeof mark !== 'function') return;
    Promise.resolve().then(() => mark(liveId)).catch(() => { /* an older server: nothing to mark */ });
  }, [liveId, lastCommentAt, actingAs, markTicketSeen]);
  // The cursor goes to the reply box when the caller asked for a mode.
  const hasTicket = !!t;
  useEffect(() => {
    if (!focusAsk || !hasTicket || phone) return undefined;
    const id = setTimeout(() => composerApi.current?.focus?.(), 0);
    return () => clearTimeout(id);
  }, [focusAsk, hasTicket, phone]);
  // Two columns need room: under ~720px the details go under their toggle.
  useEffect(() => {
    const el = rootRef.current;
    if (phone || !hasTicket || !el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width || 0;
      if (w > 0) setNarrow(w < 720);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [phone, hasTicket]);
  // More Details opened at Attachments or Activity: bring that part into view.
  useEffect(() => {
    if (!moreGoto || !moreOpen || !hasTicket || phone) return;
    const el = detRef.current?.querySelector?.(`[data-more="${moreGoto}"]`);
    if (el?.scrollIntoView) el.scrollIntoView({ block: 'start' });
    setMoreGoto('');
  }, [moreGoto, moreOpen, hasTicket, phone]);
  // "Link Copied" goes back to "Copy Link" after a moment.
  useEffect(() => {
    if (!copied) return undefined;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);
  // Live fields always; a retired one only when this ticket actually holds an
  // answer for it. Rendering retired fields unconditionally would give new
  // tickets permanently empty rows for questions nobody was asked.
  const shownTypeFields = (TYPE_FIELDS[t?.type] || []).filter(
    (f) => !f.retired || !isBlankFieldValue(t?.typeFields?.[f.key]));
  // Service answers follow the same rule, and are shown for the area AND type
  // the ticket was FILED under - the same pair that decided which questions it
  // was asked. Re-classifying an app, or re-typing the ticket, must not hide an
  // answer it already holds: anything with a stored value renders regardless,
  // matched by key across the whole map, so a question that no longer applies
  // still shows what was said the first time.
  const shownSvcFields = (() => {
    const area = t?.serviceArea || '';
    const answered = (f) => !isBlankFieldValue(t?.typeFields?.[f.key]);
    // Only what was answered: new tickets are asked none of these (Oct 1),
    // older ones keep showing what they said.
    const own = topicQuestionDefs(t?.application, area).filter(answered);
    const ownKeys = new Set(own.map((f) => f.key));
    const orphans = [...allTopicQuestionDefs(), ...Object.values(SERVICE_FIELDS).flat()]
      .filter((f) => !ownKeys.has(f.key) && answered(f));
    // An answer whose question an admin has since removed still shows,
    // under a label read off its key.
    const known = new Set([...own, ...orphans].map((f) => f.key));
    const loose = Object.keys(t?.typeFields || {})
      .filter((k) => k.startsWith('svc_') && k !== HELP_SUBTOPIC_KEY && !known.has(k) && !isBlankFieldValue(t.typeFields[k]))
      .map((k) => ({ key: k, label: labelFromKey(k), type: 'text' }));
    const seen = new Set();
    return [...own, ...orphans, ...loose].filter((f) => (seen.has(f.key) ? false : seen.add(f.key)));
  })();
  // Opened from an email link before the ticket list has landed: show the
  // "Opening your ticket" screen rather than nothing (Oct 1 - it read as the
  // link not working). Once the list is in, a ticket that still is not there
  // (deleted, or not yours to see) says so with a way out - it used to render
  // nothing at all, which read as a dead click (Oct 2026 review: a ticket
  // raised on someone's behalf, opened from Support).
  if (!t) {
    const gone = ticketsLoaded && (refetch === 'done' || !reloadTickets);
    if (inline) {
      // The pane has no room for a popup: the same two messages, in place.
      return (
        <div data-testid="ticket-drawer" role={gone ? 'alert' : 'status'} aria-busy={gone ? undefined : 'true'}
          style={{ padding: 24, fontSize: 13, color: NX.dim, fontFamily: FONT }}>
          {gone ? 'This ticket is not in your list any more - it may have been deleted, or you may no longer have access to it.' : 'Opening your ticket…'}
        </div>
      );
    }
    return gone ? <TicketNotFound onClose={onClose} /> : <TicketOpening onClose={onClose} />;
  }

  // Before a ticket is "in_progress" (with an assignee), the requester has
  // full edit access and anyone else can triage/self-assign it (working
  // fields only). Once it's in_progress and assigned, it becomes the
  // assignee's to work - everyone else, including the requester, is locked
  // out until it moves to another status. Manager+ is unrestricted throughout.
  // Mirrors _ticket_edit_scope in
  // backend/routers/tickets.py, which enforces the same split server-side (this
  // is UI convenience, not the security boundary - that's the backend check).
  const isRequester = (t.requesterId || '').toLowerCase() === (myEmail || '').toLowerCase();
  const isAssignee = (t.assigneeId || '').toLowerCase() === (myEmail || '').toLowerCase();
  // A confidential Ask HR ticket (Oct 27 2026, ticket_confidential.py) is
  // HR's to work: the server says per ticket whether this viewer is HR for it
  // or its assignee (hrCanWork) - a manager or a desk role is not.
  const confidential = !!t.confidentialDesk;
  // Who the server lets change this ticket at all (_may_patch_ticket): the
  // desk, who asked, who has it. Anyone else on it - a collaborator, whoever
  // filed it for a colleague, an approver - reads it and replies.
  const mayWork = confidential ? !!t.hrCanWork || isRequester : deskAccess.canWorkQueue || isRequester || isAssignee;
  const privileged = mayWork && (confidential ? !!t.hrCanWork : (myLevel >= 3 || deskAccess.privileged));   // + Super Administrators (server's _ticket_privileged)
  // Request Control: LiveView's `assist` mode (components/LiveView.jsx) -
  // consent-first, NOT the Workforce Analytics roster's disclosed-monitoring
  // model. Nothing is visible until the requester accepts a control prompt
  // shown the instant it's sent, and the whole session closes the moment
  // control ends - never falls back to a passive view (Pranshu, Sep 9: "we
  // should not be able to watch the requester screen"). Visible only to the
  // assignee - the requester's own screen isn't something anyone else
  // working the ticket gets to reach for - and gated at the SAME level the
  // backend requires for an assist request (administrator, or a "full"
  // employee-tracking grant - live_request in routers/timeclock.py), not
  // the looser "viewer grant or supervisor role" that plain watching would
  // use, since an assist request effectively asks for control from the
  // start. LiveView/timeclock.py still independently enforce this
  // server-side, same as every other caller of that component - this only
  // decides whether the button is worth showing.
  const canRequestControl = isAssignee && !!t.requesterId && !isRequester
    && canAccessModule('employee-tracking', 'administrator', 'full');
  // Separate from the in_progress/assignee lock above: the moment a ticket
  // moves off its just-raised "open" status - triaged, worked, resolved,
  // whatever comes next - the person who raised it goes read-only on every
  // Overview field (Pranshu, Sept 8 2026: a requester editing type/priority/
  // department out from under whoever is already acting on it is exactly the
  // confusion this closes off). Conversation and Attachments stay theirs to
  // use regardless - see the tab bodies below, neither reads this flag.
  // Manager+ is never subject to it, same as every other restriction here.
  // Not when they are also the assignee - it is theirs to work (backend parity).
  const requesterLocked = isRequester && !isAssignee && !privileged && t.status !== 'open';
  const locked = t.status === 'in_progress' && !!t.assigneeId;
  // (The assignee keeps it while the ticket waits, too.)
  const fullAccess = privileged || (isAssignee && mayWork) || (!requesterLocked && !locked && isRequester);
  // The always-open "working fields" (type/status/priority/assignee/department/
  // resolution) - open to whoever works tickets pre-lock, restricted to the assignee once locked.
  const canWorking = privileged || (mayWork && !requesterLocked && (locked ? isAssignee : true));
  // Status is carved out of canWorking for the requester specifically (Pranshu,
  // Sep 10 2026): letting them set it straight from the dropdown - even while
  // pre-lock, when canWorking otherwise hands them the rest of the ticket - let
  // a ticket read "In Progress" or "Resolved" with nobody actually working it,
  // and skipped the Mark Resolved/Reopen flows that capture a resolution or a
  // reason. Their whole workflow once it IS resolved is exactly those two
  // footer buttons (Confirm Resolution / Reopen, both unconditional on role
  // below) - never the raw field. Someone who is ALSO the assignee (or
  // privileged) keeps normal dropdown access; this only takes it away from a
  // requester who isn't.
  const canEditStatus = canWorking && !(isRequester && !privileged && !isAssignee);
  // The person it was raised by and for, who is not working it - whatever
  // their role. They get the requester's own Mark Resolved and are the one
  // asked how satisfied they are (a manager's own ticket included).
  const ownRequester = isRequester && !isAssignee;
  // Company is carved out of fullAccess: the assignee can work everything else
  // about a locked ticket, but never reassign which company it belongs to -
  // that stays with the requester (pre-lock) or a manager. Mirrors the
  // company_id carve-out in _ticket_edit_scope.
  // Never on an HR request: it stays on its company's HR desk.
  const canEditCompany = !confidential && (privileged || (!requesterLocked && !locked && isRequester));
  // Assign To and SLA Due Date are desk decisions, not the requester's to make
  // even in the pre-lock window where fullAccess/canWorking otherwise hand
  // them the rest of the ticket - who works it and by when isn't theirs to
  // pick for themselves (Pranshu, Sept 8 2026). Hidden outright rather than
  // disabled while the ticket is still Open (nothing to show yet, and an
  // editable-looking control they can't use is worse than no control); once
  // it moves past Open, requesterLocked already takes the whole Overview tab
  // read-only, which is exactly where these two belong showing up again.
  const canSeeAssignSla = privileged || !isRequester || t.status !== 'open';
  // Delete stays with whoever raised it or owns the queue - never just the
  // assignee, and not affected by the in_progress lock, but IS affected by
  // the requester lock: once someone else is acting on a ticket, its own
  // requester deleting it out from under them is exactly the kind of change
  // this lock exists to prevent.
  // And only for a desk supervisor - the server's delete route requires one
  // (ticket_roles.can_delete), so offering it to anybody else is a dead button.
  const canDelete = !confidential && deskAccess.canDelete && (privileged || (!requesterLocked && isRequester));
  // Collaborators (Oct 14 2026): whoever may edit the ticket at all - its
  // requester or the desk - may add or remove them, whatever its state. They
  // are not the ticket's content, so neither lock above applies (mirrors
  // _COLLABORATOR_FIELDS in routers/tickets.py).
  const canEditCollaborators = mayWork;
  // Escalate is a distress flare, not a priority bump: it mails the ticket's
  // department head that it needs instant care. The assignee or a manager -
  // whoever is actually working it - can raise it any time it's open,
  // unaffected by requesterLocked (that governs editing the ticket's fields,
  // not asking for help on it) and not just whoever's working the queue.
  // The requester is different: showing them a distress flare while the
  // ticket is still comfortably within its SLA reads as "escalate whenever
  // you feel like it," which is not what the button is for - so it stays
  // hidden for them until the SLA is actually missed (Pranshu, Sep 10 2026).
  // Mirrors the server check in escalate_ticket (backend/routers/tickets.py).
  const slaBreached = slaState(t) === 'breached';
  const canEscalate = !CLOSED_STATES.includes(t.status)
    && ((isRequester && slaBreached) || isAssignee || privileged);
  // Saves at once - kept for the links and tasks below, which are their own
  // records and never mail the requester.
  // This visit's own saves move the base along too, so they never read as
  // "changed by someone else" when Done goes out.
  const patch = (p) => updateTicket(t.id, p)
    .then((r) => {
      if (baseRef.current && r?.id) {
        baseRef.current = { ...baseRef.current, ...Object.fromEntries(Object.keys(p).map((k) => [k, r[k]])), modifiedAt: r.modifiedAt };
      }
      return r;
    })
    .catch((e) => appDialog.alert(`Could not update ticket: ${e.message || e}`));
  // The ticket as it will be once Done is clicked: what is saved, with the
  // held edits on top. Permissions above still read the SAVED ticket - that
  // is what the server checks the save against.
  // On a computer nothing is held: it is what is saved, with a save that is
  // on its way on top.
  const v = phone ? { ...t, ...pending } : { ...t, ...optimistic };
  // Hold an edit for Done. Putting a field back the way it was drops it, so
  // Done with nothing really changed saves (and sends) nothing.
  const stage = (p) => setPending((cur) => {
    const next = { ...cur, ...p };
    for (const k of Object.keys(p)) {
      if (JSON.stringify(next[k] ?? '') === JSON.stringify(t[k] ?? '')) delete next[k];
    }
    return next;
  });
  // A computer: the change saves at once. What was picked shows straight
  // away; a save the server refuses puts the old value back and says why.
  // `undo` (Status, Priority, Assignee): the words for the Undo toast.
  // Resolves true when it saved (or there was nothing to save).
  // `undoWith`: the Undo's own call (Assignee), instead of saving the old value.
  // Measured against what is on SCREEN (`v`), and sent one after another: a
  // field put straight back while its first save is on its way is a change too,
  // and the last pick is the one that stays.
  const saveField = async (p, { undo = '', undoWith = null } = {}) => {
    const changed = Object.fromEntries(Object.entries(p).filter(([k, val]) => !sameValue(val, v[k])));
    const keys = Object.keys(changed);
    if (!keys.length) return true;
    const before = Object.fromEntries(keys.map((k) => [k, v[k] ?? (Array.isArray(changed[k]) ? [] : '')]));
    setOptimistic((o) => ({ ...o, ...changed }));
    const send = () => sendField(changed, keys, before, undo, undoWith);
    const mine = fieldSave.current ? fieldSave.current.then(send) : send();
    fieldSave.current = mine;
    const ok = await mine;
    if (fieldSave.current === mine) fieldSave.current = null;
    return ok;
  };
  const sendField = async (changed, keys, before, undo, undoWith) => {
    let ok = true;
    try {
      const r = await updateTicket(t.id, changed);
      if (baseRef.current && r?.id) baseRef.current = { ...baseRef.current, ...Object.fromEntries(keys.map((k) => [k, r[k]])), modifiedAt: r.modifiedAt };
      if (undo) {
        appDialog.undo(undo, () => (undoWith ? undoWith() : updateTicket(t.id, before))
          .catch((e) => appDialog.alert(`Could not undo that: ${e.message || e}`, { title: 'Not Undone' })));
      }
    } catch (e) {
      ok = false;
      appDialog.alert(`That change was not saved, so it has been put back: ${e.message || e}`, { title: 'Not Saved' });
    }
    // The saved row is the store's now (or the old one, after a refusal).
    setOptimistic((o) => {
      const next = { ...o };
      for (const k of keys) if (sameValue(next[k], changed[k])) delete next[k];
      return next;
    });
    return ok;
  };
  // A field edit: held for Send / Done on a phone, saved at once on a computer.
  const edit = phone ? stage : saveField;
  // The public-reply / internal-note switch is the desk's. The person
  // who raised the ticket just replies (Neil, Sep 30: "they should
  // not see public reply versus an internal note").
  const canInternal = confidential ? (!!t.hrCanWork && !isRequester) : ((privileged || isAssignee || !isRequester) && deskAccess.canReadInternal);
  const hasReply = hasRichText(reply.body);
  // A note kept from when this person worked the desk: it stays readable, and
  // it is never sent - the server refuses it (403), and it must not go out as
  // a reply. The reason waits until the desk role is known.
  const noteBlocked = canInternal ? '' : deskAccess.loaded === false ? 'Checking what you may do on this ticket…'
    : 'You can no longer add internal notes on this ticket, so this one was not sent. Copy what you need, or clear it.';
  const sendable = hasReply && !(reply.internal && !canInternal);
  const dirty = Object.keys(pending).length > 0 || sendable;
  // A screenshot pasted into a reply or the description is stored in the
  // private ticket-evidence bucket before it goes out (see commit).
  // `internal`: it was pasted into a note, so the file is the desk's too.
  const uploadPasted = (internal) => async (f) => {
    const url = await uploadTicketEvidence(f, 'image');
    storedImagesRef.current.push({ name: f.name, size: `${Math.max(1, Math.round(f.size / 1024))} KB`, kind: 'image', url, ...(internal ? { internal: true } : null) });
    return { url };
  };
  const fileStoredImages = () => {
    const files = storedImagesRef.current;
    storedImagesRef.current = [];
    return Promise.all(files.map((a) => api.addTicketAttachment(t.id, a).catch(attachFailed(a.name))));
  };
  // The phone's one save (Send / Save Changes / Done): everything held, plus the reply. `extra` is a dialog's
  // own change (Confirm / Reopen) that goes out with the rest.
  // Returns false when nothing went out because the person chose not to
  // overwrite someone else's change.
  const commit = async (extra = {}) => {
    if (!Object.keys(pending).length && !sendable && !Object.keys(extra).length) return true;
    // Someone else saved this ticket while these edits were held, and a field
    // being sent is one they changed: ask before overwriting their change.
    const clashes = changedUnderneath(Object.keys(pending));
    if (clashes.length && !(await appDialog.confirm(
      'This ticket was changed by someone else while you were editing. Save anyway?',
      { title: 'Ticket Changed', confirmText: 'Save Anyway', cancelText: 'Keep Editing' }))) return false;
    // Crisis support (11/02/2026): resources card first when a reply
    // expresses suicidal intent or self-harm; the reply still goes out.
    if (sendable) await crisisCheck(textOf(reply.body));
    // A screenshot pasted into the reply or the description is held inline
    // (a data: URL) while typing. Before it goes out it is stored in the
    // private ticket-evidence bucket and the HTML points at that copy, the
    // way the create form does it - so the ticket, its activity and its
    // emails never carry a megabyte of base64. Each one is also filed under
    // Attachments once the save lands. A failed upload keeps the inline copy
    // - never worse. The stored copy goes straight back into the held edit,
    // so a save that fails and is retried does not upload the same images
    // again.
    let replyBody = reply.body;
    if (sendable) {
      replyBody = await externalizeInlineImages(reply.body, uploadPasted(!!reply.internal));
      if (replyBody !== reply.body) setReply((r) => r.body === reply.body ? { ...r, body: replyBody } : r);
    }
    let description = pending.description;
    if (description) {
      description = await externalizeInlineImages(description, uploadPasted(false));
      if (description !== pending.description) setPending((p) => ({ ...p, description }));
    }
    const body = { ...pending, ...(description !== undefined ? { description } : {}), ...extra };
    if (sendable) {
      // A reply being written AND a dialog's own comment (Mark Resolved's
      // "What fixed it?") go out as one reply, the dialog's line last.
      body.comment = extra.comment ? `${replyBody}${extra.comment}` : replyBody;
      body.comment_internal = reply.internal;
    }
    // What this save carries - only that is cleared once it lands. An edit
    // made while it was on its way (the phone card stays open and editable
    // during a save) is still held afterwards, not wiped.
    const sentPending = { ...pending, ...(description !== undefined ? { description } : {}) };
    const sentBodies = new Set(sendable ? [reply.body, replyBody] : []);
    const saved = await updateTicket(t.id, body);
    fileStoredImages();
    baseRef.current = saved && saved.id ? saved : null;
    const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
    setPending((cur) => {
      const next = { ...cur };
      for (const k of Object.keys(sentPending)) {
        if (same(cur[k], sentPending[k]) || (k === 'description' && same(cur[k], pending.description))) delete next[k];
      }
      return next;
    });
    setReply((r) => (sentBodies.has(r.body) || !hasRichText(r.body) ? afterSent(r) : r));
    return true;
  };
  // The held fields someone else changed since this visit started (or since
  // its last save). Nothing when the live ticket has not moved on.
  const changedUnderneath = (keys) => {
    const base = baseRef.current;
    if (!base || base === t || (base.modifiedAt || '') === (t.modifiedAt || '')) return [];
    return keys.filter((k) => JSON.stringify(base[k] ?? '') !== JSON.stringify(t[k] ?? ''));
  };
  // The requester's Confirm Resolution is held like any other edit; Done is
  // where it is asked how satisfied they are (Oct 1) - the survey saves the
  // rating with everything else and closes the ticket.
  const confirmingClose = ownRequester && t.status === 'resolved' && pending.status === 'closed';
  const done = async () => {
    if (saving || voiceRec) return;
    if (confirmingClose) { setDialog({ mode: 'confirm', viaDone: true }); return; }
    if (!dirty) { onClose(); return; }
    setSaving(true);
    try {
      if (await commit()) { onClose(); return; }
      setSaving(false);
    } catch (e) { appDialog.alert(`Could not update ticket: ${e.message || e}`); setSaving(false); }
  };
  // Closing. On a phone held field edits are discarded (asked first). On a
  // computer the fields are already saved, so the only edit there is to ask
  // about is a title or description still open in its editor. The reply is
  // never lost - it is a draft that stays with the ticket, and the question
  // says so.
  const closeDrawer = async () => {
    const q = leaveQuestion({ edits: heldEdits, reply: hasReply, voice: voiceRec }, 'Close');
    if (q && !(await appDialog.confirm(q.message, q.opts))) return;
    onClose();
  };
  // A move into Resolved/Closed goes through the Resolve dialog (it needs a
  // written resolution); every other status move is held like any other edit.
  // Moving back out of a held Resolved drops the resolution written for it
  // (staging the saved values un-holds them).
  const setStatus = (val) => (needsResolution(t, val) ? setDialog({ mode: 'resolve', targetStatus: val })
    : stage({ status: val, ...(CLOSED_STATES.includes(val) ? {} : { resolution: t.resolution, resolutionNote: t.resolutionNote }) }));
  // Title and description are the requester's while the ticket is still Open
  // (and the desk's always) - the same rule as every other Overview field.
  const canEditText = fullAccess;
  const startEdit = () => { setDraft({ subject: v.subject || '', description: v.description || '' }); setEditing(true); setShowDetails(false); };
  // A computer's Save on the title / description editor: it goes out at once.
  // Pasted pictures are stored first and filed under Attachments once the
  // save lands; a save that fails keeps the stored copies in the editor, so
  // trying again uploads nothing twice.
  const saveEditNow = async () => {
    if (busy) return;
    const d = { subject: t.subject || '', description: t.description || '', ...(draft || {}) };
    if (!(d.subject || '').trim()) { appDialog.alert('The title cannot be empty.'); return; }
    const p = {};
    if (d.subject.trim() !== (t.subject || '')) p.subject = d.subject.trim();
    if ((d.description || '') !== (t.description || '')) p.description = d.description || '';
    if (!Object.keys(p).length) { setEditing(false); setDraft(null); return; }
    // Someone else changed the same words while this editor was open.
    const base = editBaseRef.current;
    if (base && Object.keys(p).some((k) => !sameValue(base[k], t[k])) && !(await appDialog.confirm(
      'This ticket was changed by someone else while you were editing. Save anyway?',
      { title: 'Ticket Changed', confirmText: 'Save Anyway', cancelText: 'Keep Editing' }))) return;
    setBusy(true);
    try {
      if (p.description) {
        const stored = await externalizeInlineImages(p.description, uploadPasted(false));
        if (stored !== p.description) {
          p.description = stored;
          setDraft((cur) => ({ subject: d.subject, ...(cur || {}), description: stored }));
        }
      }
      await updateTicket(t.id, p);
      fileStoredImages();
      setEditing(false); setDraft(null);
    } catch (e) { appDialog.alert(`Could not update ticket: ${e.message || e}`); }
    setBusy(false);
  };
  const saveEdit = () => {
    const d = draft || {};
    if (!(d.subject || '').trim()) { appDialog.alert('The title cannot be empty.'); return; }
    stage({ subject: d.subject.trim(), description: d.description || '' });
    setEditing(false); setDraft(null);
  };
  const escalate = async () => {
    if (!(await appDialog.confirm('Escalate this ticket? The department head will get an email that it needs urgent attention.',
      { title: 'Escalate Ticket', confirmText: 'Escalate' }))) return;
    escalateTicket(t.id)
      .then(() => appDialog.alert('Escalated - the department head has been notified.', { title: 'Escalated' }))
      .catch((e) => appDialog.alert(`Could not escalate: ${e.message || e}`));
  };
  // Same "ask a reason" pattern as the approval-reject flow - the Outlook
  // reopened-ticket email includes it, so the assignee/dept lead knows why.
  const reopen = () => setDialog({ mode: 'reopen' });
  // ticket → many tasks: union of the spawned list + the legacy single linkedTaskId
  const taskIds = [...(t.taskIds || []), ...(t.linkedTaskId && !(t.taskIds || []).includes(t.linkedTaskId) ? [t.linkedTaskId] : [])];
  // One server call links both sides (Oct 14 2026) - it used to create the
  // task, then PATCH the ticket, and a failed second save left a task nobody
  // could trace back. The new task opens straight away; closing it comes back
  // here, to the Overview.
  const spawnTask = async () => {
    try {
      const { task } = await createTaskFromTicket(t.id);
      setOpenTaskId(task.id);
    } catch (e) { appDialog.alert(`Could not create task: ${e.message || e}`); }
  };
  const linkTask = (taskId) => { if (taskId && !taskIds.includes(taskId)) patch({ taskIds: [...(t.taskIds || []), taskId] }); };
  const unlinkTask = (taskId) => {
    const p = { taskIds: (t.taskIds || []).filter((id) => id !== taskId) };
    if (t.linkedTaskId === taskId) p.linkedTaskId = '';
    patch(p);
  };
  const overdue = slaBreached && !CLOSED_STATES.includes(t.status);

  // The phone card's Send / Save Changes: the same one save as Done, but the
  // ticket stays open so the reply lands in the thread in front of you. A
  // requester confirming a resolution still goes through the rating first.
  const send = async () => {
    if (saving || voiceRec) return;
    if (confirmingClose) { setDialog({ mode: 'confirm', viaDone: true }); return; }
    if (!dirty) return;
    setSaving(true);
    try {
      if (await commit()) setThreadKey((k) => k + 1);
    } catch (e) { appDialog.alert(`Could not update ticket: ${e.message || e}`); }
    setSaving(false);
  };

  const sel = { ...inputStyle, appearance: 'auto', cursor: 'pointer' };
  // The title / description editor: a computer draws it in the request's own
  // place in the thread (Save goes out at once), the phone card in its title
  // spot (Apply holds it for Send / Done).
  const editorBlock = (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input autoFocus value={(draft ?? { subject: v.subject }).subject ?? ''} placeholder="Title"
              onChange={(e) => setDraft((d) => ({ ...(d || { description: v.description || '' }), subject: e.target.value }))}
              style={{ ...inputStyle, fontSize: 15, fontWeight: 700 }} />
            {/* The same rich editor the Create a Ticket form uses (Oct 1) - a
                plain-text description written before then opens as one paragraph. */}
            <RichDescription value={(draft ?? { description: v.description }).description ?? ''} minHeight={90}
              placeholder="Describe the issue"
              onChange={(html) => setDraft((d) => ({ ...(d || { subject: v.subject || '' }), description: html }))} />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button style={btn('outline')} onClick={() => { setEditing(false); setDraft(null); }}>Cancel</button>
              {phone
                ? <button style={btn('primary')} onClick={saveEdit} title="Saved with everything else when you send or tap Done">Apply</button>
                : <button style={{ ...btn('primary'), opacity: busy ? 0.6 : 1 }} onClick={saveEditNow} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>}
            </div>
          </div>
  );
  // What the ticket is about. fullAccess, NOT canWorking: `application`
  // is not one of the backend's _WORKING_FIELDS, so a triaging third
  // party offered this control would get a 403 they cannot act on.
  // Re-pointing a mis-filed ticket is the requester's, the assignee's
  // or a manager's to do - which is exactly what fullAccess is.
  const helpWith = (<>
          {fullAccess && !confidential ? (
            <DrawerHelpTopic key={`${t.id}:${v.hrDepartmentId || ''}`} value={v.application || ''}
              deptName={allDepts.find((d) => d.id === v.hrDepartmentId)?.name || ''}
              subValue={v.typeFields?.[HELP_SUBTOPIC_KEY] || ''}
              onCommitSub={(sub) => edit({ typeFields: withHelpSubtopic(v.typeFields, sub) })}
              onCommit={(name) => {
                if (name === (v.application || '')) return;
                // A different topic: its old "which one" no longer applies.
                edit(v.typeFields?.[HELP_SUBTOPIC_KEY]
                  ? { application: name, typeFields: withHelpSubtopic(v.typeFields, '') }
                  : { application: name });
              }} />
          ) : (
            <div style={{ fontSize: 13, color: NX.ink, minHeight: 34, display: 'flex', alignItems: 'center' }}>{helpWithLabel(v) || '-'}</div>
          )}
          {/* Suggested Help Topic for a ticket filed without one (TicketAi.jsx); held for Done like any edit. Hidden while a department change is held - its topics are another list. */}
          {fullAccess && !confidential && !('hrDepartmentId' in pending) && (
            <DrawerSuggestedTopic ticketId={t.id} hasTopic={!!(v.application || '').trim()} canWorkQueue={deskAccess.canWorkQueue}
              onApply={(name) => edit({ application: name })} />
          )}
  </>);
  // The rest of the ticket's fields. `onPhone`: the phone card's Details
  // tab, which leaves out what its header already shows. Otherwise it is a
  // computer's More Details, which leaves out what the details column shows
  // above it (Status, Priority, Assignee, Due, the requester, Help With,
  // Type, Collaborators) and the satisfaction lines (they end the thread).
  const overviewBody = (onPhone) => (<>
      {onPhone && <TicketMapSpotCard ticketId={t.id} propertyId={t.propertyAssetId} onOpenMap={onClose} />}
      {onPhone && (t.csatRating || 0) > 0 && <SatisfactionCard ticket={t} nameOf={nameOf} />}
      {/* Kudos for whoever worked it (11/12/2026): the requester's own quiet line after a 4-5 star rating. */}
      {onPhone && kudosOffered({ ticket: t, rating: t.csatRating, myEmail, assigneeExternal: !!personById.get((t.assigneeId || '').toLowerCase())?.external }) && (
        <div style={{ marginTop: -8, marginBottom: 14 }}>
          <TicketKudos ticket={t} rating={t.csatRating} myEmail={myEmail} nameOf={nameOf}
            assigneeExternal={!!personById.get((t.assigneeId || '').toLowerCase())?.external} />
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 12 }}>
        {/* Type, Status, Priority, Requester and Assign To are the phone
            card's chips and people rows, and a computer's details column. */}
        {t.assignedById && (
          <div style={field}>
            <label style={label}>Assigned By</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 34 }}>
              <Avatar email={t.assignedById} name={nameOf(t.assignedById)} size={22} />
              <span style={{ fontSize: 13, color: NX.ink }}>{nameOf(t.assignedById)}</span>
            </div>
          </div>
        )}
        {/* Collaborators, as on a task (Sagar, Oct 14 2026): the people
            pulled in to help. They are the ticket's watchers - they can open
            it, reply and hear about every change, and each one added gets a
            bell. Saved with the rest on Done. */}
        {onPhone && (
        <div style={{ ...field, gridColumn: '1 / -1' }}>
          <label style={label}>Collaborators</label>
          {canEditCollaborators ? (
            <PersonMultiSelect value={v.watcherIds || []} onChange={(list) => edit({ watcherIds: list })} {...collabExtras}
              people={collaboratorPeople(people, v.watcherIds, t.requesterId, nameOf)}
              placeholder="No collaborators" addTitle="Add collaborator" ariaLabel="Collaborators" />
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minHeight: 34 }}>
              {(v.watcherIds || []).length ? (v.watcherIds || []).map((em) => (
                <span key={em} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.ink }}>
                  <Avatar email={em} name={nameOf(em)} size={22} />{nameOf(em)}
                </span>
              )) : <span style={{ fontSize: 13, color: NX.faint }}>-</span>}
            </div>
          )}
          <div style={{ fontSize: 12, color: NX.faint, marginTop: 4 }}>They can open this ticket, reply and get its updates.</div>
        </div>
        )}
        <div style={field}>
          <label style={label}>Company</label>
          {canEditCompany ? (
            <TicketSelect value={v.companyId || ''} onChange={(val) => edit({ companyId: val, hrDepartmentId: '' })}
              style={sel} placeholder="Select company" searchPlaceholder="Search companies…"
              options={[['', 'Select company'], ...companies.map((c) => [c.id, c.name])]} />
          ) : (
            <div style={{ fontSize: 13, color: NX.ink, minHeight: 34, display: 'flex', alignItems: 'center' }}>
              {companies.find((c) => c.id === v.companyId)?.name || '-'}
            </div>
          )}
        </div>
        <div style={field}>
          <label style={label}>Department</label>
          <TicketSelect value={v.hrDepartmentId || ''} onChange={(val) => edit({ hrDepartmentId: val })} style={sel}
            disabled={!v.companyId || !canWorking || confidential} searchPlaceholder="Search departments…"
            placeholder={v.companyId ? 'Select department' : 'Select a company first'}
            options={[['', v.companyId ? 'Select department' : 'Select a company first'],
              // Turned off for tickets / deleted globally: not offered, but the
              // one this ticket is already filed under still shows its name.
              ...allDepts.filter((d) => d.companyId === v.companyId
                && (offeredAtIntake(d) || d.id === v.hrDepartmentId)).map((d) => [d.id, d.name]),
              // Filed against a department since removed from the desk list -
              // still show what it was filed under rather than a blank.
              ...(v.hrDepartmentId && allDepts.length && !allDepts.some((d) => d.id === v.hrDepartmentId)
                ? [[v.hrDepartmentId, 'Removed department']] : [])]} />
        </div>
        {onPhone && <div style={field}><label style={label}>Help With</label>{helpWith}</div>}
        {/* Property Tickets (Neil, 10/05). Same edit rule as Help With: the
            backend leaves property_asset_id out of _WORKING_FIELDS. A
            Resolved/Closed ticket is that property's maintenance record, so
            it moves only after a reopen (the server refuses it too). */}
        {!confidential && (v.propertyAssetId || (fullAccess && groupTakesProperty(helpGroupFor(allDepts.find((d) => d.id === v.hrDepartmentId)?.name || '')))) && (
          <div style={field}>
            <label style={label}>Property</label>
            {fullAccess && !v.propertyLocked ? (<>
              <PropertySelect value={v.propertyAssetId || ''} fallbackName={v.propertyName || ''}
                disabled={['resolved', 'closed'].includes(v.status)}
                onChange={(id) => { if (id !== (v.propertyAssetId || '')) edit({ propertyAssetId: id }); }} />
              {['resolved', 'closed'].includes(v.status) && v.propertyAssetId && (
                <div style={{ fontSize: 12, color: NX.faint, marginTop: 4 }}>Part of this property's maintenance history - reopen the ticket to change it.</div>
              )}
            </>) : (<>
              <div style={{ fontSize: 13, color: NX.ink, minHeight: 34, display: 'flex', alignItems: 'center' }}>{v.propertyName || '-'}</div>
              {v.propertyLocked && (
                <div style={{ fontSize: 12, color: NX.faint, marginTop: 2 }}>Raised from this property in Asset Management - it can't be changed.</div>
              )}
            </>)}
          </div>
        )}
        {/* Unit + View Property (Ops review, Oct 20) - TicketPropertyFields.jsx. */}
        {!confidential && <TicketPropertyDetail v={v} canEdit={fullAccess} stage={edit} style={sel}
          others={alsoOpenHere(v, tickets)} onOpenTicket={openTicketById} />}
        {/* Derived from the application by the server, and re-derived whenever
            it changes. A manager can still override it here for an app the
            directory has mapped wrongly - correcting the mapping itself is a
            job for the External Links screen. */}
        <div style={field}>
          <label style={label}>Service Area</label>
          {fullAccess && !confidential ? (
            <TicketSelect value={v.serviceArea || ''} onChange={(val) => edit({ serviceArea: val })} style={sel}
              placeholder="Not Set" options={[['', 'Not Set'], ...serviceAreaOptions()]} />
          ) : (
            <div style={{ fontSize: 13, color: NX.ink, minHeight: 34, display: 'flex', alignItems: 'center' }}>{serviceAreaLabel(v.serviceArea) || '-'}</div>
          )}
        </div>
        {/* NOT gated on canSeeAssignSla (Pranshu, Sep 17 2026: "I want SLA due
            date for all type of tickets") - that gate exists to keep Assign
            To a desk decision, not the requester's to make or see while a
            ticket is still Open, but the due date itself is informational
            for everyone regardless of who's viewing or what state it's in. */}
        {onPhone && nextClock(t).kind === 'none' && (
        <div style={field}>
          <label style={label}>SLA Due Date</label>
          {/* Read-only always (Pranshu, Sep 17 2026) - it follows Priority
              automatically (ticket_sla.recompute in update_ticket), and a
              manual DateField editor here let it drift out of step with the
              priority it's supposed to track. Change Priority to move it.
              A moment, not a day (Honest SLA, Oct 2026): date and time, and
              Paused while the ticket waits on the requester. */}
          <div data-testid="ticket-sla-due" style={{ fontSize: 13, color: overdue ? NX.redInk : NX.ink, fontWeight: overdue ? 700 : 400, minHeight: 34, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {fmtDueAt(t)}
            {slaState(t) === 'paused' && <SlaBadge t={t} />}
          </div>
          <FirstResponseIndicator t={t} />
          {/* "Needs a comment" - a signal separate from the due date above:
              nobody has said anything in longer than this priority's
              check-in cadence, whether or not the due date has passed. */}
          {commentStale(t) && (
            <div title={`No comment in over ${COMMENT_STALE_HOURS[t.priority] ?? 24}h`}
              style={{ ...chip(COMMENT_STALE_META.color, COMMENT_STALE_META.tint), display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, padding: '2px 8px', marginTop: 6 }}>
              <COMMENT_STALE_META.Icon size={12} />{COMMENT_STALE_META.label}
            </div>
          )}
        </div>
        )}
        {CLOSED_STATES.includes(v.status) && (
          <div style={field}>
            <label style={label}>Resolution</label>
            <TicketSelect value={v.resolution || ''} onChange={(val) => edit({ resolution: val })} style={sel}
              disabled={!canWorking} placeholder="Select One"
              options={[['', 'Select One'], ...TICKET_RESOLUTION.map((r) => [r.key, r.label])]} />
          </div>
        )}
      </div>

      {shownTypeFields.length > 0 && (
        <div style={field}>
          <label style={label}>{TICKET_TYPE_META[t.type]?.label} Details</label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 12 }}>
            {shownTypeFields.map((f) => (
              <div key={f.key} style={{ gridColumn: (f.full || f.type === 'textarea' || f.type === 'checklist') ? '1 / -1' : 'auto' }}>
                <div style={{ ...label, fontSize: 11 }}>{f.label}</div>
                {fullAccess ? (
                  <TypeFieldInput field={f} value={v.typeFields?.[f.key]} onChange={(val) => edit({ typeFields: { ...(v.typeFields || {}), [f.key]: val } })} people={people} projects={projects} />
                ) : (
                  <div style={{ fontSize: 13, color: NX.ink, whiteSpace: f.type === 'textarea' ? 'pre-wrap' : 'normal' }}>{readOnlyFieldValue(f, v.typeFields?.[f.key], nameOf)}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {shownSvcFields.length > 0 && (
        <div style={field}>
          <label style={label}>{serviceAreaLabel(t.serviceArea) || 'Help Topic'} Details</label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 12 }}>
            {withDynamicOptions(shownSvcFields, { sites }).map((f) => (
              <div key={f.key} style={{ gridColumn: (f.full || f.type === 'textarea') ? '1 / -1' : 'auto' }}>
                <div style={{ ...label, fontSize: 11 }}>{f.label}</div>
                {fullAccess ? (
                  <TypeFieldInput field={f} value={v.typeFields?.[f.key]} onChange={(val) => edit({ typeFields: { ...(v.typeFields || {}), [f.key]: val } })} people={people} projects={projects} />
                ) : (
                  <div style={{ fontSize: 13, color: NX.ink }}>{readOnlyFieldValue(f, v.typeFields?.[f.key], nameOf)}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tasks, linked tickets and equipment would carry an HR request to
          people outside HR - an HR ticket has none (the server refuses them). */}
      {!confidential && (<>
      <div style={field}>
        <label style={label}>Tasks</label>
        <TicketTasks taskIds={taskIds} tasks={tasks} tasksLoading={tasksLoading} onOpen={setOpenTaskId} onSpawn={spawnTask} onLink={linkTask} onUnlink={unlinkTask} readOnly={!fullAccess} />
      </div>

      <div style={field}>
        <label style={label}>Linked Tickets</label>
        <TicketLinks ticket={t} tickets={tickets} onAdd={(target, type) => addTicketLink(t.id, target, type).catch((e) => appDialog.alert(`Could not link the ticket: ${e.message || e}`))}
          onRemove={(target) => removeTicketLink(t.id, target).catch((e) => appDialog.alert(`Could not remove the link: ${e.message || e}`))} readOnly={!fullAccess || !deskAccess.canWorkQueue} />
      </div>

      <div style={field}>
        <label style={label}>Equipment</label>
        <TicketEquipment ticketId={t.id} />
      </div>

      {/* Live warranties at the ticket's property or machine (12/04/2026). */}
      <TicketWarranties ticket={t} />
      </>)}

      {onPhone && ownRequester && CLOSED_STATES.includes(t.status) && !(t.csatRating > 0) && (
        <div style={field}>
          <label style={label}>Satisfaction</label>
          <CsatWidget ticket={v} onRate={(rating) => edit({ csatRating: rating })}
            onComment={(comment) => edit({ csatComment: comment })} />
          <TicketKudos ticket={t} rating={v.csatRating} myEmail={myEmail} nameOf={nameOf}
            assigneeExternal={!!personById.get((t.assigneeId || '').toLowerCase())?.external} />
        </div>
      )}

      {/* Record links (11/07/2026): the notes, tasks and tickets that link here with [[. */}
      <MentionedIn refKey={`ticket:${t.id}`} nameOf={nameOf}
        frame={(title, body) => <div style={field}><label style={label}>{title}</label>{body}</div>} />
      {/* The form entries this ticket was made from or linked to (12/05/2026) - never on an Ask HR ticket. */}
      {!confidential && (
        <RecordForms refKey={`ticket:${t.id}`}
          frame={(title, body) => <div style={field}><label style={label}>{title}</label>{body}</div>} />
      )}
  </>);
  // Saved Replies are the desk's (Oct 2026) - never the requester view.
  const canSavedReplies = deskAccess.canWorkQueue && (privileged || isAssignee || !isRequester);
  // Removing a comment or a file: a desk supervisor, and then only their own
  // unless they are a manager (the server's rule on both routes).
  const canRemove = (x) => deskAccess.canDelete && !confidential && (privileged || lower(x?.authorId || x?.addedBy) === lower(myEmail));
  const attachmentsBody = <TicketAttachments key={t.id} ticketId={t.id} ticketType={t.type} canDelete={canRemove} onVoiceRecordingChange={setVoiceRec}
    markupSource={{ kind: 'ticket', id: t.id, label: [ticketNo(t.code), t.subject].filter(Boolean).join(' ').slice(0, 200) || 'Ticket', url: `/tickets?ticket=${encodeURIComponent(t.id)}` }} />;
  const activityBody = <TicketActivity ticketId={t.id} reloadKey={`${threadKey}:${t.modifiedAt || ''}:${t.lastCommentAt || ''}`} nameOf={nameOf} companies={companies} allDepts={allDepts} plain={!phone} />;

  // The requester's other tickets of the last year, newest first, from the
  // list this person already holds - never an Ask HR ticket. (Plain work, no
  // hook: `if (!t) return` sits above.)
  const requesterYear = (() => {
    const who = String(t.requesterId || '').trim().toLowerCase();
    if (!who || phone) return [];
    const cutoff = Date.now() - 365 * 86400000;
    return (tickets || [])
      .filter((x) => x.id !== t.id && !x.confidentialDesk && String(x.requesterId || '').trim().toLowerCase() === who
        && new Date(x.createdAt || 0).getTime() >= cutoff)
      .sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
  })();

  // ── The reply box's saves ────────────────────────────────────────────────
  const closedNow = CLOSED_STATES.includes(t.status);
  const requesterName = t.requesterId ? (nameOf(t.requesterId) || t.requesterId) : '';
  const requesterFirst = requesterName.includes('@') ? '' : firstNameOf(requesterName);
  // Resolve is the desk's written resolution; the requester's own "a colleague
  // helped me" stays its small dialog (Mark Resolved, below).
  const canResolveMode = canEditStatus && !ownRequester && !closedNow;
  // Confirm and Reopen: the desk's, and the requester's while it is Resolved.
  const canFinish = canEditStatus || isRequester;
  // The server puts the last person AND the status back, and tells nobody.
  const undoAssign = undoTicketAssign ? () => undoTicketAssign(t.id) : null;
  // Waiting for User is a status move, and never the requester's own.
  const canSendAndWait = canEditStatus && !closedNow && !meIsRequester;
  // A kept draft that was written as an internal note stays a note until the
  // person turns it into something else: never a public reply because the
  // desk's access had not loaded yet, or because the ticket was opened with
  // another mode asked for. (The server decides who may post one, as before.)
  const keptNote = !!reply.internal && hasReply;
  // A note waiting on the other side of the switch keeps Internal Note on offer.
  const noteWaiting = keptNote || (!reply.internal && hasParked(reply));
  const modes = ['reply', ...(canInternal || noteWaiting ? ['note'] : []), ...(canResolveMode ? ['resolve'] : [])];
  const mode = keptNote ? 'note' : modes.includes(modeState) ? modeState : 'reply';
  const focusComposer = () => setTimeout(() => composerApi.current?.focus?.(), 0);
  const setMode = (m) => {
    if (!modes.includes(m)) return false;
    setModeState(m);
    if (m !== 'resolve') setResolveTarget('resolved');
    // A note's words and a reply's words are two drafts (ticketDrafts.toLane):
    // the switch swaps them and never carries a note across, so what was
    // written for the desk cannot go out to the requester. Reply and Resolve
    // share theirs - both are read by the requester.
    setReply((r) => toLane(r, m === 'note'));
    setShowDetails(false);
    return true;
  };
  // The box shows its own side of the draft, and whatever writes into the
  // box writes that side.
  const noteMode = mode === 'note';
  const shown = toLane(reply, noteMode);
  const setComposerReply = (u) => setReply((r) => {
    const v = toLane(r, noteMode);
    return { ...v, ...(typeof u === 'function' ? u(v) : u), internal: noteMode };
  });
  // One comment: the words in the box, public or internal. Returns once it
  // is posted; throws when it is not (the words stay in the box).
  const postComment = async (internal) => {
    // Crisis support (11/02/2026): the resources card first; the reply still goes out.
    // Only ever the side on screen: a note button never posts the reply's
    // words, and Send never posts the note's.
    if (!!internal !== noteMode) throw new Error('the reply box changed while this was being sent. Check the words and send again.');
    const words = shown.body;
    await crisisCheck(textOf(words));
    const body = await externalizeInlineImages(words, uploadPasted(!!internal));
    if (body !== words) setComposerReply((r) => r.body === words ? { ...r, body } : r);
    const sent = new Set([words, body]);
    await updateTicket(t.id, { comment: body, comment_internal: !!internal });
    fileStoredImages();
    // Sent: nothing left on this side (the box keeps its mode through
    // `modeState`); words waiting on the other side stay where they are.
    setReply((r) => { const v = toLane(r, noteMode); return sent.has(v.body) || !hasRichText(v.body) ? afterSent(v) : r; });
    setThreadKey((k) => k + 1);
  };
  const runBusy = async (fn) => {
    if (busy || voiceRec) return;
    setBusy(true);
    try { await fn(); } catch (e) { appDialog.alert(`Could not update ticket: ${e.message || e}`); }
    setBusy(false);
  };
  // Send: the reply goes out and the ticket STAYS OPEN, the reply in front of you.
  const sendReply = () => runBusy(async () => { await postComment(false); setSentNote(null); });
  // Send and Wait: the reply, THEN Waiting for User - one action, two saves
  // in that order (the server picks the day it comes back).
  const sendAndWait = () => runBusy(async () => {
    await postComment(false);
    try {
      await updateTicket(t.id, { status: 'waiting_user' });
      setSentNote({ kind: 'wait', changing: false });
    } catch (e) {
      setSentNote(null);
      appDialog.alert(`Your reply was sent, but the ticket could not be set to Waiting for User: ${e.message || e}`, { title: 'Reply Sent' });
    }
  });
  const addNote = () => runBusy(async () => { await postComment(true); });
  // Resolve: the note, the outcome and the status in ONE save.
  // Its pictures are stored and filed under Attachments FIRST: the resolution
  // itself is plain words, and a preventive ticket is refused without a photo.
  const resolveNow = (p) => runBusy(async () => {
    const words = shown.body;
    const body = await externalizeInlineImages(words, uploadPasted(false));
    if (body !== words) setComposerReply((r) => r.body === words ? { ...r, body } : r);
    if (/<img\b[^>]*\bsrc="data:/i.test(body)) throw new Error('a picture could not be stored. Try again, or take it out.');
    await fileStoredImages();
    await updateTicket(t.id, p);
    const sent = new Set([words, body]);
    setReply((r) => { const cur = toLane(r, false); return sent.has(cur.body) ? afterSent(cur) : r; });
    setModeState('reply'); setResolveTarget('resolved');
    setSentNote({ kind: 'resolved' });
    setThreadKey((k) => k + 1);
  });
  // The phone's Send and Wait: its one save (held edits and the reply), then
  // Waiting for User.
  const phoneSendAndWait = async () => {
    if (saving || voiceRec || !sendable) return;
    setSaving(true);
    try {
      if (await commit()) {
        setThreadKey((k) => k + 1);
        // The reply is out: a status that fails now is said as just that.
        await updateTicket(t.id, { status: 'waiting_user' }).catch((e) => appDialog.alert(
          `Your reply was sent, but the ticket could not be set to Waiting for User: ${e.message || e}`, { title: 'Reply Sent' }));
      }
    } catch (e) { appDialog.alert(`Could not update ticket: ${e.message || e}`); }
    setSaving(false);
  };
  // Status on a computer. A move into Resolved / Closed needs its written
  // resolution: the reply box turns to Resolve (no popup). Reopening asks for
  // its reason. Everything else saves at once, with Undo.
  const pickStatus = (val) => {
    if (val === t.status) return;
    if (needsResolution(t, val)) {
      if (canResolveMode) { setMode('resolve'); setResolveTarget(val); focusComposer(); }
      else setDialog({ mode: 'resolve', targetStatus: val });
      return;
    }
    if (val === 'reopened' && closedNow) { reopen(); return; }
    saveField({ status: val }, { undo: `Status set to ${TICKET_STATUS_META[val]?.label || val}.` });
  };
  const overlays = (<>
    {openTaskId && <TaskDetailDrawer taskId={openTaskId} onClose={closeTask} onBackToTicket={closeTask} zIndex={4100} />}
    {dialog && (
      <TicketActionDialog mode={dialog.mode} targetStatus={dialog.targetStatus} ticket={v}
        // On a phone, resolving is a status change like any other - held for
        // Send / Done; Confirm, Reopen and the requester's own Mark Resolved
        // are finishing moves and save (with anything else held) right away,
        // and the satisfaction survey raised by Done closes the card once saved.
        // On a computer every one of them saves at once and the ticket stays open.
        onSubmit={phone
          ? (p) => (dialog.mode === 'resolve' ? stage(p)
            : dialog.viaDone ? commit(p).then((ok) => { if (ok) onClose(); return ok; }) : commit(p))
          : (p) => updateTicket(t.id, p).then(() => {
            setThreadKey((k) => k + 1);
            if (CLOSED_STATES.includes(p.status) && !closedNow) setSentNote({ kind: 'resolved' });
            return true;
          })}
        onClose={() => setDialog(null)} />
    )}
    {requestingControl && (
      <LiveView assist email={t.requesterId} name={nameOf(t.requesterId) || t.requesterId} onClose={() => setRequestingControl(false)} />
    )}
  </>);
  if (phone) {
    return (
      <>
        <TicketPhoneCard
          t={t} v={v} nameOf={nameOf} myEmail={myEmail} personById={personById} people={people}
          hasNav={hasNav} onPrev={onPrev} onNext={onNext} navPosition={navPosition}
          onRequestClose={() => (openTaskId ? closeTask() : closeDrawer())}
          titleBlock={editorBlock} editing={editing && canEditText} canEditText={canEditText} startEdit={startEdit} confidential={confidential}
          overviewBody={overviewBody(true)} attachmentsBody={attachmentsBody} activityBody={activityBody}
          conversationProps={{ canInternal, noteBlocked, savedReplies: canSavedReplies,
            render: ({ lead }) => <TicketConversation key={t.id} ticketId={t.id} ticket={t} nameOf={nameOf} canDelete={canRemove}
              newSince={meIsRequester ? seenBefore : undefined} lead={lead} reloadKey={threadKey} /> }}
          approvalPanel={<ApprovalPanel ticket={t} myEmail={myEmail} myLevel={myLevel} nameOf={nameOf} onDecided={onDecided} />}
          aiSummary={<TicketAiSummary ticketId={t.id} canWorkQueue={deskAccess.canWorkQueue && !confidential} />}
          tab={tab} setTab={setTab} newReplies={newReplies} clearNewReplies={() => setNewReplies(0)}
          canWorking={canWorking} canEditStatus={canEditStatus} canFinish={canFinish} canSeeAssignSla={canSeeAssignSla} ownRequester={ownRequester}
          canEscalate={canEscalate} canDelete={canDelete} canRequestControl={canRequestControl}
          stage={stage} setStatus={setStatus} statusOpts={statusOptions()} priorityOpts={priorityOptions()}
          typeOpts={TICKET_TYPE_ORDER.includes(v.type) ? typeIntakeOptions() : [...typeIntakeOptions(), { id: v.type, label: TICKET_TYPE_META[v.type]?.label || v.type }]}
          pending={pending} reply={reply} setReply={setReply} hasReply={sendable} saving={saving}
          voiceRec={voiceRec} setVoiceRec={setVoiceRec} send={send} done={done}
          // The two phone lines of the 12/05/2026 screen: the sentence that
          // goes under the subject, and Send and Wait for the pinned reply box
          // (null when this person may not set Waiting for User).
          sentence={<TicketSentence ticket={t} me={myEmail} nameOf={nameOf} avatar={false} />}
          sendAndWait={canSendAndWait ? phoneSendAndWait : null}
          openResolve={() => setDialog({ mode: ownRequester ? 'self_resolve' : 'resolve', targetStatus: 'resolved' })}
          openConfirm={() => setDialog({ mode: 'confirm', viaDone: true })}
          reopen={reopen} escalate={escalate} requestControl={() => setRequestingControl(true)}
          // Delete is a hold on the phone (ui/HoldButton): the hold IS the
          // confirmation, so no second question. It closes the drawer itself,
          // as the computer's Delete does: once the store drops the ticket the
          // card is gone, and the HoldButton with it (its onDone never runs).
          removeTicket={() => deleteTicket(t.id).then(() => onClose())} />
        {overlays}
      </>
    );
  }

  // ── A computer: the thread, the reply box, the details column ────────────
  const requestClose = () => (openTaskId ? closeTask() : closeDrawer());
  const typeLabel = TICKET_TYPE_META[v.type]?.label || v.type || 'Request';
  const statusMeta = TICKET_STATUS_META[v.status] || { label: v.status, color: NX.dim };
  const priorityMark = (k) => <PriorityMark priority={k} color={PRIORITY_META[k]?.color} />;
  const typeMark = (k) => { const m = TICKET_TYPE_META[k] || TICKET_TYPE_META.request; return <m.icon size={15} strokeWidth={1.8} />; };
  const assigneeExternal = !!personById.get(lower(t.assigneeId))?.external;
  const watcherNames = (v.watcherIds || []).filter((em) => lower(em) !== lower(myEmail) && lower(em) !== lower(t.requesterId)).map((em) => nameOf(em) || em);
  // Who a public reply reaches: the requester and the collaborators (never yourself).
  const recipients = [...(t.requesterId && !meIsRequester ? [requesterName] : []), ...watcherNames].slice(0, 4);
  const copyLink = () => {
    // The same /support?ticket= link the ticket's emails carry.
    const link = `${window.location.origin}/support?ticket=${t.id}`;
    Promise.resolve().then(() => navigator.clipboard.writeText(link)).then(() => setCopied(true))
      .catch(() => appDialog.alert(link, { title: 'Copy This Link' }));
  };
  const menuRow = { width: '100%', display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', border: 0, borderRadius: 7, background: 'transparent',
    color: NX.ink, fontFamily: FONT, fontSize: 13, fontWeight: 500, textAlign: 'left', cursor: 'pointer', justifyContent: 'flex-start' };

  const header = (titleId, close) => (
    <div className="tks-head">
      <div className="tks-meta">
        <span className="tks-meta-words">
          <b>{ticketNo(t.code) || 'Ticket'}</b> · {typeLabel}{t.createdAt ? ` · Opened ${formatDate(t.createdAt)}` : ''}
          {/* Raised by email (ticket_inbound.py) - a quiet note, not a chip. */}
          {t.source === 'email' && <span title="Raised by an email to the support mailbox"> · Via Email</span>}
        </span>
        {navPosition && navPosition.total > 0 && <span className="tks-pos">{navPosition.index} of {navPosition.total}</span>}
        {hasNav && (<>
          <button type="button" className="tks-ico" aria-label="Previous" title="Previous ticket - press [" disabled={!onPrev} onClick={() => onPrev?.()}><ChevronLeft size={18} aria-hidden="true" /></button>
          <button type="button" className="tks-ico" aria-label="Next" title="Next ticket - press ]" disabled={!onNext} onClick={() => onNext?.()}><ChevronRight size={18} aria-hidden="true" /></button>
        </>)}
        {narrow && (
          <button type="button" className="tks-ico" aria-label="Details" title={showDetails ? 'Back to the conversation' : 'Details'} aria-pressed={showDetails}
            onClick={() => setShowDetails((o) => !o)}><PanelRight size={17} aria-hidden="true" /></button>
        )}
        <button ref={menuBtn} type="button" className="tks-ico" aria-label="More Actions" title="More Actions" aria-haspopup="menu" aria-expanded={menuOpen}
          onClick={() => setMenuOpen((o) => !o)}><MoreHorizontal size={18} aria-hidden="true" /></button>
        <AnchoredMenu anchorRef={menuBtn} open={menuOpen} onClose={() => setMenuOpen(false)} align="end" className="tks-menu">
          {canEditText && !editing && (
            <button type="button" role="menuitem" className="tks-menu-row" onClick={() => { setMenuOpen(false); startEdit(); }}>
              <Pencil size={15} aria-hidden="true" /> Edit Title and Description
            </button>
          )}
          <button type="button" role="menuitem" className="tks-menu-row" onClick={copyLink}>
            {copied ? <Check size={15} aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />} {copied ? 'Link Copied' : 'Copy Link'}
          </button>
          {/* Discuss in Teams (Neil, 12/05/2026): one Teams chat with the
              people on the ticket - whoever asked, whoever has it and its
              collaborators - named after the ticket, its link already typed.
              Never on Ask HR: a confidential request stays out of Teams. */}
          {!confidential && (
            <DiscussInTeams role="menuitem" className="tks-menu-row" iconSize={15} personById={personById} myEmail={myEmail} nameOf={nameOf}
              emails={[t.requesterId, v.assigneeId, ...(v.watcherIds || [])]}
              topic={[ticketNo(t.code), v.subject].filter(Boolean).join(' ')} link={`${window.location.origin}/support?ticket=${t.id}`}
              onOpen={() => setMenuOpen(false)} />
          )}
          {canEscalate && (
            <button type="button" role="menuitem" className="tks-menu-row" title="Alert the department head this ticket needs instant care"
              onClick={() => { setMenuOpen(false); escalate(); }}>
              <ArrowUp size={15} aria-hidden="true" /> Escalate
            </button>
          )}
          {/* Start Job / Open Job (Neil, 11/03/2026): a ticket that needs a crew,
              materials or more than a day gets a construction Job. Never on Ask HR. */}
          {!confidential && <TicketJobAction ticketId={t.id} style={menuRow} iconSize={15} onOpen={inline ? () => setMenuOpen(false) : requestClose} />}
          {/* Send To Claude Code (Neil, 11/12/2026): Build Mode grant holders only; never on Ask HR. */}
          {!confidential && <TicketBuildAction ticketId={t.id} style={menuRow} iconSize={15} onOpen={inline ? () => setMenuOpen(false) : requestClose} />}
          {canDelete && (<>
            <div className="tks-menu-sep" role="separator" />
            {/* Hold to confirm (ui/HoldButton): the hold IS the confirmation.
                Once the store drops the ticket this screen is gone with it. */}
            <div style={{ padding: '4px 6px 6px' }}>
              <HoldButton label="Delete" size="sm" onConfirm={() => deleteTicket(t.id).then(() => onClose())}
                fallbackMessage={`Delete ${ticketNo(t.code) || 'this ticket'}? Its history is kept and a manager can restore it.`} />
            </div>
          </>)}
        </AnchoredMenu>
        <button type="button" className="tks-ico" aria-label="Close" title="Close" onClick={close}><X size={18} aria-hidden="true" /></button>
      </div>
      <h2 id={titleId} className="tks-title">{v.subject}</h2>
      <TicketSentence ticket={v} me={myEmail} nameOf={nameOf} now={nowTick} />
      {confidential && (
        <p className="tks-quiet" role="note">
          <Lock size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span><b>Confidential HR Request.</b> Only the person who asked, the people on it and HR can see it.</span>
        </p>
      )}
    </div>
  );

  // Above the first message: what blocks the work (the approval), the AI
  // summary (hidden while AI is off) and where it is on the map.
  const lead = (<>
    <ApprovalPanel ticket={t} myEmail={myEmail} myLevel={myLevel} nameOf={nameOf} onDecided={onDecided} />
    <TicketAiSummary ticketId={t.id} canWorkQueue={deskAccess.canWorkQueue && !confidential} />
    <TicketMapSpotCard ticketId={t.id} propertyId={t.propertyAssetId} onOpenMap={onClose} />
  </>);
  const requestExtra = canEditText && !editing ? (
    <div style={{ marginTop: 6 }}>
      <button type="button" className="tks-textlink is-quiet" onClick={startEdit} aria-label="Edit title and description">
        {hasRichText(v.description) ? 'Edit' : 'Add a Description'}
      </button>
    </div>
  ) : null;
  const nextLine = nextTicket?.id && onOpenNext ? (
    <div className="tks-sent-next">
      Next in Your Move <span className="tks-kbd" aria-hidden="true">]</span>
      <button type="button" onClick={() => onOpenNext(nextTicket.id)}>{nextTicket.subject || 'Open the Next Ticket'}</button>
    </div>
  ) : null;
  // After Send and Wait: one quiet line under the new message.
  const sentLine = sentNote?.kind === 'wait' && t.status === 'waiting_user' ? (
    <div className="tks-sent" role="status" data-testid="ticket-sent-line">
      <div>
        <Check size={15} aria-hidden="true" /><b>Sent. Waiting for {requesterFirst || 'the requester'}.</b>{' '}
        {t.followUpAt ? `If there is no answer by ${followUpWords(t.followUpAt)}, this comes back to Your Move. ` : ''}
        {'followUpAt' in t && canWorking && !sentNote.changing && (
          <button type="button" className="tks-textlink" onClick={() => setSentNote((n) => ({ ...n, changing: true }))}>Change</button>
        )}
      </div>
      {sentNote.changing && (
        <div style={{ maxWidth: 220, margin: '6px 0' }}>
          <DateField value={followUpDay(t.followUpAt)} noPast placeholder="Pick a Day"
            onChange={(day) => {
              if (day) saveField({ followUpAt: followUpIso(day, t.followUpAt) });
              setSentNote((n) => (n ? { ...n, changing: false } : n));
            }} />
        </div>
      )}
      {nextLine}
    </div>
  ) : null;
  // A finished ticket ends with its resolution: when, the outcome, the note,
  // how the requester rated it, and the two ways on (Confirm / Reopen).
  const resolutionTail = closedNow ? (
    <div className="tks-res" data-testid="ticket-resolution">
      <div className="tks-res-head">
        <CheckCircle2 size={15} aria-hidden="true" />
        {t.status === 'closed' ? 'Closed' : 'Resolved'}{t.resolvedAt ? ` ${fmtDate(t.resolvedAt)}` : ''}{t.resolution ? ` · ${resolutionLabel(t.resolution)}` : ''}
      </div>
      {t.resolutionNote && <p className="tks-res-note">{t.resolutionNote}</p>}
      {(t.csatRating || 0) > 0 && <div style={{ marginTop: 10 }}><SatisfactionCard ticket={t} nameOf={nameOf} /></div>}
      {/* Kudos for whoever worked it (11/12/2026): the requester's own quiet line after a 4-5 star rating. */}
      {kudosOffered({ ticket: t, rating: t.csatRating, myEmail, assigneeExternal }) && (
        <TicketKudos ticket={t} rating={t.csatRating} myEmail={myEmail} nameOf={nameOf} assigneeExternal={assigneeExternal} />
      )}
      {!(t.csatRating > 0) && ownRequester && t.status === 'closed' && (
        <div style={{ marginTop: 10, maxWidth: 420 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: NX.ink, marginBottom: 6 }}>How Satisfied Are You?</div>
          <CsatWidget ticket={{ ...t, csatRating: csat.rating, csatComment: csat.comment }}
            onRate={(rating) => setCsat((c) => ({ ...c, rating }))} onComment={(comment) => setCsat((c) => ({ ...c, comment }))} />
          <div className="tks-res-acts">
            <button type="button" className="tks-btn" disabled={!csat.rating}
              onClick={() => saveField({ csatRating: csat.rating, ...(csat.comment.trim() ? { csatComment: csat.comment.trim() } : {}) })}>Submit Rating</button>
          </div>
        </div>
      )}
      <div className="tks-res-acts">
        {/* The requester confirms with a rating; the desk just closes it out
            (the resolution was written when it was resolved). */}
        {t.status === 'resolved' && canFinish && (
          <button type="button" className="tks-btn" title="Close this ticket now instead of waiting for it to auto-close"
            onClick={() => (ownRequester ? setDialog({ mode: 'confirm' }) : saveField({ status: 'closed' }))}>
            <CheckCircle2 size={15} aria-hidden="true" /> Confirm Resolution
          </button>
        )}
        {/* Reopen while it is Resolved (Oct 1). A closed ticket is closed for
            the requester - the desk can still reopen one. */}
        {(t.status === 'resolved' ? canFinish : canEditStatus)
          ? <button type="button" className="tks-btn" onClick={reopen}>Reopen</button>
          : t.status === 'closed' && <span>Closed - if the problem is back, submit a new ticket.</span>}
      </div>
      {sentNote?.kind === 'resolved' && nextLine}
    </div>
  ) : null;

  const details = (
    <aside className="tks-det nx-scroll" ref={detRef} aria-label="Details" data-testid="ticket-details">
      {canSeeAssignSla && (
        <Prop label="Assignee">
          {/* Locked until the request is approved - the backend refuses it
              anyway. The list's Assign picker, here too: who is carrying what,
              who is away, and one optional note for the person taking it.
              Message / Call on Teams sit right of the name (11/02/2026). */}
          <div className="nx-cell-line">
            <button ref={assignBtn} type="button" className="nx-cell" aria-haspopup="dialog" aria-expanded={assigning}
              aria-label={v.assigneeId ? `Assignee: ${nameOf(v.assigneeId) || v.assigneeId}. Change` : 'Assign this ticket'}
              disabled={!canWorking || t.approvalStatus === 'pending'} onClick={() => setAssigning((o) => !o)}>
              <span className="nx-cell-ic">{v.assigneeId ? <Avatar email={v.assigneeId} name={nameOf(v.assigneeId) || v.assigneeId} size={20} card={false} /> : <UserPlus size={15} strokeWidth={1.8} />}</span>
              <span className={`nx-cell-tx${v.assigneeId ? '' : ' is-empty'}`}>{v.assigneeId ? (nameOf(v.assigneeId) || v.assigneeId) : t.approvalStatus === 'pending' ? 'Awaiting approval' : 'Unassigned'}</span>
            </button>
            <AssignPicker anchorRef={assignBtn} open={assigning} onClose={() => setAssigning(false)} people={people} me={myEmail}
              ticketId={t.id} current={v.assigneeId || ''}
              onPick={(email, note) => saveField({ assigneeId: email, ...(note ? { handoffNote: note } : {}) }, { undo: `Assigned to ${nameOf(email) || email}.`, undoWith: undoAssign })}
              onUnassign={() => saveField({ assigneeId: '' }, { undo: 'Unassigned.', undoWith: undoAssign })} />
            {v.assigneeId && (
              <PersonActions email={v.assigneeId} name={nameOf(v.assigneeId)} known={personById.has(lower(v.assigneeId))}
                external={!!personById.get(lower(v.assigneeId))?.external} myEmail={myEmail} size="sm" />
            )}
          </div>
        </Prop>
      )}
      {/* "Priya is away through 12/12" - approved time off, the dates only, never a block (12/05/2026). */}
      {canSeeAssignSla && canWorking && v.assigneeId && !['resolved', 'closed'].includes(v.status) && (
        <div className="tks-hint-line"><AwayHint emails={v.assigneeId} me={myEmail} nameOf={nameOf} /></div>
      )}
      {/* The note left when the ticket was handed over - desk-side only (the
          server sends it to nobody else), until the next hand-off replaces it. */}
      {canSeeAssignSla && t.handoffNote && (
        <div className="tks-dl tks-hint-line" data-testid="ticket-handoff-note">
          <b>Hand-off note{t.handoffById ? ` from ${firstNameOf(nameOf(t.handoffById) || '') || nameOf(t.handoffById) || t.handoffById}` : ''}{t.handoffAt ? `, ${formatDate(t.handoffAt)}` : ''}:</b>{' '}
          {t.handoffNote}
        </div>
      )}
      <DueBlock t={v} now={nowTick} canSetFollowUp={canWorking} onFollowUp={(iso) => saveField({ followUpAt: iso })} />
      {/* "Needs a comment": nobody has said anything in longer than this
          priority's check-in cadence - words, in the Due block's own column. */}
      {commentStale(t) && !closedNow && (
        <div className="tks-due-cap tks-hint-line" title={`No comment in over ${COMMENT_STALE_HOURS[t.priority] ?? 24}h`}>{COMMENT_STALE_META.label}</div>
      )}
      <Prop label="Priority">
        {canWorking ? (
          <MenuSelect cell ariaLabel="Priority" label={PRIORITY_META[v.priority]?.label || v.priority || '-'} current={v.priority}
            options={priorityOptions().map(([key, text]) => ({ key, label: text }))} mark={priorityMark}
            onPick={(val) => saveField({ priority: val }, { undo: `Priority set to ${PRIORITY_META[val]?.label || val}.` })} />
        ) : <ReadCell mark={priorityMark(v.priority)}>{PRIORITY_META[v.priority]?.label || v.priority || '-'}</ReadCell>}
      </Prop>
      <Prop label="Status">
        {canEditStatus ? (
          <MenuSelect cell ariaLabel="Status" label={statusMeta.label} color={statusMeta.color} current={v.status} onPick={pickStatus}
            options={statusOptions().map(([key, text]) => ({ key, label: text, color: TICKET_STATUS_META[key]?.color }))} />
        ) : <ReadCell mark={<span style={{ width: 9, height: 9, borderRadius: '50%', background: statusMeta.color }} />}>{statusMeta.label}</ReadCell>}
      </Prop>
      {/* Collaborators, the task sheet's own cell and menu (Neil, 12/31/2026):
          the people pulled in to help. They can open the ticket, reply and hear
          about every change. */}
      <Prop label="Collaborators" tall={(v.watcherIds || []).length > 1}>
        {canEditCollaborators ? (
          <PeopleCell list={v.watcherIds || []} nameOf={nameOf} label="Collaborators" empty="Add People" canRemove
            people={collaboratorPeople(people, v.watcherIds, t.requesterId, nameOf)} onChange={(list) => saveField({ watcherIds: list })} />
        ) : (v.watcherIds || []).length ? (v.watcherIds || []).map((em) => (
          <ReadCell key={em} mark={<Avatar email={em} name={nameOf(em)} size={20} />}>{nameOf(em)}</ReadCell>
        )) : <ReadCell icon={UserPlus}>-</ReadCell>}
      </Prop>

      <div className="tks-sep" role="separator" />
      <RequesterBlock t={t} nameOf={nameOf} personById={personById} myEmail={myEmail} context={context} onOpenTicket={openTicketById} history={requesterYear}
        extra={canRequestControl ? (
          <button type="button" className="tks-textlink is-quiet" style={{ marginTop: 8, display: 'inline-flex', alignItems: 'center', gap: 5 }}
            onClick={() => setRequestingControl(true)}
            title={`Ask ${requesterName || 'them'} for permission to view and control their screen - nothing is visible until they accept`}>
            <MousePointer2 size={13} aria-hidden="true" /> Request Control
          </button>
        ) : null} />

      <div className="tks-sep" role="separator" />
      <Prop label="Help With">
        <div className="tks-help"><span className="nx-cell-ic" aria-hidden="true"><LifeBuoy size={15} strokeWidth={1.8} /></span>{helpWith}</div>
      </Prop>
      <Prop label="Type">
        {canWorking && !confidential ? (
          <MenuSelect cell ariaLabel="Type" label={typeLabel} current={v.type || 'request'} mark={typeMark}
            options={(TICKET_TYPE_ORDER.includes(v.type) ? typeIntakeOptions() : [...typeIntakeOptions(), { id: v.type || 'request', label: typeLabel }]).map((o) => ({ key: o.id, label: o.label, desc: o.desc }))}
            width={300} onPick={(val) => saveField({ type: val })} />
        ) : <ReadCell mark={typeMark(v.type)}>{typeLabel}</ReadCell>}
      </Prop>
      <MoreToggle open={moreOpen} onToggle={() => setMoreOpen((o) => !o)} controls={`tks-more-${t.id}`} />
      {moreOpen && (
        <div className="tks-morebody" id={`tks-more-${t.id}`} data-testid="ticket-more">
          {overviewBody(false)}
          <h3 className="tks-h" data-more="attachments">Attachments</h3>
          {attachmentsBody}
          <h3 className="tks-h" data-more="activity">Activity</h3>
          {activityBody}
        </div>
      )}

      {context?.solvedBefore?.id && !closedNow && (<>
        <div className="tks-sep" role="separator" />
        <SolvedBefore solved={context.solvedBefore} nameOf={nameOf} onOpenTicket={openTicketById}
          onUse={canResolveMode ? (note) => {
            // Into the reply box, in Resolve mode, after whatever is already
            // written there, to be edited - never sent.
            setReply((r) => addToLane(toLane(r, false), false, textToHtml(note)));
            setModeState('resolve'); setShowDetails(false); focusComposer();
          } : null} />
      </>)}
    </aside>
  );

  return (
    <>
    {/* The standard record sheet's width, the same as a task's (Neil,
        12/11/2026). While a linked task is open on top, Escape (which Modal
        also listens for) closes the task first rather than the ticket
        underneath it. */}
    <DeskShell inline={inline} header={header} onClose={requestClose} rootRef={rootRef}
      className={`tks${inline ? ' is-pane' : ''}${narrow ? ' is-narrow' : ''}${narrow && showDetails ? ' show-details' : ''}`}>
      <ModeKeys target={modeKeyRef} run={(m) => { if (!setMode(m)) return false; focusComposer(); return true; }} />
      <div className="tks-body">
        <div className="tks-thread">
          <TicketThread key={t.id} ticket={t} description={v.description} nameOf={nameOf} myEmail={myEmail}
            canDelete={canRemove} seenAt={seenAtOpen} reloadKey={threadKey}
            lead={lead} requestExtra={requestExtra} after={sentLine} tail={resolutionTail}>
            {editing && canEditText ? editorBlock : null}
          </TicketThread>
          <TicketComposer ticket={t} nameOf={nameOf} myEmail={myEmail}
            modes={modes} mode={mode} onMode={setMode}
            reply={shown} onReplyChange={setComposerReply} parked={hasParked(shown) ? (noteMode ? 'reply' : 'note') : ''}
            busy={busy} voiceRec={voiceRec} onVoiceRecordingChange={setVoiceRec}
            onSend={sendReply} onSendAndWait={canSendAndWait ? sendAndWait : null} onAddNote={addNote} onResolve={resolveNow}
            noteBlocked={noteBlocked} onAttached={(html, note) => setReply((r) => addToLane(r, note, html))}
            resolveTarget={resolveTarget} recipients={recipients} requesterFirst={meIsRequester ? '' : requesterFirst}
            savedReplies={canSavedReplies} apiRef={composerApi}
            extraActions={ownRequester && !closedNow ? (
              // The requester may mark their own ticket Resolved (Neil, Oct 1:
              // "a colleague helped me") with an optional comment.
              <button type="button" className="tks-btn" onClick={() => setDialog({ mode: 'self_resolve', targetStatus: 'resolved' })}>
                <CheckCircle2 size={15} aria-hidden="true" /> Mark Resolved
              </button>
            ) : null} />
        </div>
        {details}
      </div>
    </DeskShell>
    {overlays}
    </>
  );
}

// R / N / E reach the reply box through the drawer's one key listener, which
// is set up before the permissions are known: this hands it the current
// "switch to that mode" (false when the person does not have it).
function ModeKeys({ target, run }) {
  useEffect(() => {
    target.current = run;
    return () => { target.current = null; };
  });
  return null;
}
