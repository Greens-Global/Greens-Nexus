import { useState, useRef, useEffect, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { Bell, CheckCircle, XCircle, Package, ShoppingCart, RotateCcw, Check, X, Trash2, AlertCircle, User, Clock, HelpCircle, Lock, Megaphone, AlertTriangle, ChevronDown, ChevronRight, Sparkles, ArrowRight, Flag, Award, PenLine, Users, BookOpen, Unlock, Camera } from 'lucide-react';
import { useNotifications } from '../contexts/NotificationContext';
import { useInventory }      from '../contexts/InventoryContext';
import { useRequisitions }   from '../contexts/RequisitionContext';
import { useMsal }           from '@azure/msal-react';
import { useRole }           from '../contexts/RoleContext';
import { api }               from '../api';
import { setPendingOpen }    from '../lib/pendingOpen';
import { Spinner } from './AsyncState';
import { openNotificationTarget } from '../lib/openTarget';
import { saveFacility } from '../operations/facilityChoice';
import { RaiseNotice } from './PriorityBar';
import { bellLists } from '../lib/notificationCounts';
import { useIsMobile } from '../lib/useIsMobile';
import { useBackToClose } from '../lib/useBackToClose';
import SwipeAway from './SwipeAway';

// The Items handover sheet (photo, then the handover) - lazy, so the bell
// never pulls the Items module into the first paint (Items redesign, Neil
// green-lit editing Visesh's Items files, 11/02/2026).
const HandOverSheet = lazy(() => import('../inventory/checkout/HandOverSheet'));

// Resolved dynamically from MSAL account - see myName below

// Bodies may carry **bold** markers (names, item lists, totals) - render them
// as <strong> while everything else stays plain text. No other markup.
export function renderNotifBody(text) {
  if (!text || !text.includes('**')) return text;
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={i} style={{ color: 'var(--ink)', fontWeight: 700 }}>{part.slice(2, -2)}</strong>
      : part
  );
}

function timeAgo(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1)  return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

const TYPE_META = {
  inv_request:      { icon: Package,      label: 'Inventory request',    color: 'var(--color-blue)'   },
  req_pending:      { icon: ShoppingCart, label: 'Purchase requisition', color: 'var(--color-orange)' },
  checkout_pending: { icon: ShoppingCart, label: 'Checkout request',     color: 'var(--color-orange)' },
  item_returned:    { icon: RotateCcw,    label: 'Item returned',        color: 'var(--color-green)'  },
  allocate_request: { icon: Package,      label: 'Allocation needed',    color: 'var(--color-orange)' },
  // Offboarding took the allocator away from an approved checkout (Nov 2026).
  allocator_needed: { icon: User,         label: 'Pick a New Allocator', color: 'var(--color-orange)' },
  allocated:        { icon: CheckCircle,  label: 'Item allocated',       color: 'var(--color-green)'  },
  approved:         { icon: CheckCircle,  label: 'Request approved',     color: 'var(--color-green)'  },
  rejected:         { icon: XCircle,      label: 'Request rejected',     color: 'var(--color-red)'    },
  cancelled:        { icon: XCircle,      label: 'Checkout cancelled',   color: 'var(--color-red)'    },
  custom_alert:     { icon: AlertCircle,  label: 'Alert',                color: 'var(--color-orange)' },
  extension_pending:  { icon: Clock,        label: 'Extension request',    color: 'var(--color-blue)'   },
  extension_resolved: { icon: CheckCircle,  label: 'Extension update',     color: 'var(--color-green)'  },
  extension_approved: { icon: CheckCircle,  label: 'Extension approved',   color: 'var(--color-green)'  },
  extension_declined: { icon: XCircle,      label: 'Extension declined',   color: 'var(--color-red)'    },
  req_update:         { icon: ShoppingCart, label: 'Requisition update',   color: 'var(--color-blue)'   },
  req_approved:       { icon: CheckCircle,  label: 'Requisition approved', color: 'var(--color-green)'  },
  req_rejected:       { icon: XCircle,      label: 'Requisition rejected', color: 'var(--color-red)'    },
  req_fulfill:        { icon: ShoppingCart, label: 'Purchase to fulfill',  color: 'var(--color-purple)' },
  perm_assign:        { icon: User,         label: 'Item assignment',      color: 'var(--color-blue)'   },
  perm_update:        { icon: CheckCircle,  label: 'Assignment update',    color: 'var(--color-green)'  },
  perm_return:        { icon: RotateCcw,    label: 'Assignment return',    color: 'var(--color-orange)' },
  kb_review_request:    { icon: Clock,       label: 'SOP review',           color: 'var(--color-orange)' },
  kb_approved:          { icon: CheckCircle, label: 'SOP approved',         color: 'var(--color-green)'  },
  kb_changes_requested: { icon: AlertCircle, label: 'Changes requested',    color: 'var(--color-orange)' },
  kb_comment:           { icon: User,        label: 'SOP comment',          color: 'var(--color-blue)'   },
  kb_course_assigned:   { icon: HelpCircle,  label: 'Training assigned',    color: 'var(--color-blue)'   },
  kb_course_overdue:    { icon: AlertCircle, label: 'Training overdue',      color: 'var(--color-red)'    },
  kb_course_recert:     { icon: RotateCcw,   label: 'Recertification due',   color: 'var(--color-orange)' },
  // The rest of the Knowledge Base's bells (WP 1.7, Oct 29 2026; Visesh agreed).
  kb_sign_required:     { icon: PenLine,     label: 'Policy To Sign',         color: 'var(--color-orange)' },
  kb_training_reminder: { icon: Clock,       label: 'Training Reminder',      color: 'var(--color-orange)' },
  // A Time Sheet due / overdue for the approver's decision (12/02/2026, timesheet_approve_due.py).
  timesheet_approve_due:     { icon: Clock,       label: 'Approval Due',     color: 'var(--color-blue)' },
  timesheet_approve_overdue: { icon: AlertCircle, label: 'Approval Overdue', color: 'var(--color-red)'  },
  kb_team_training:     { icon: Users,       label: 'Team Training Behind',   color: 'var(--color-orange)' },
  kb_course_complete:   { icon: Award,       label: 'Course Completed',       color: 'var(--color-green)'  },
  kb_plan_assigned:     { icon: BookOpen,    label: 'Training Plan Assigned', color: 'var(--color-blue)'   },
  kb_quiz_locked:       { icon: Lock,        label: 'Out of Quiz Tries',      color: 'var(--color-orange)' },
  kb_quiz_unlocked:     { icon: Unlock,      label: 'Quiz Unlocked',          color: 'var(--color-blue)'   },
  kb_flag:              { icon: Flag,        label: 'Page Reported',          color: 'var(--color-red)'    },
  kb_flag_resolved:     { icon: CheckCircle, label: 'Page Fixed',             color: 'var(--color-green)'  },
  kb_owner_digest:      { icon: BookOpen,    label: 'Pages Need You',         color: 'var(--color-orange)' },
  kb_page_request:      { icon: HelpCircle,  label: 'Page Requested',         color: 'var(--color-blue)'   },
  kb_request_done:      { icon: CheckCircle, label: 'Page Request Done',      color: 'var(--color-green)'  },
  kb_sign_declined:     { icon: XCircle,     label: 'Policy Signature Declined', color: 'var(--color-red)'  },
  kb_session_invite:    { icon: Users,       label: 'Training Session',       color: 'var(--color-blue)'   },
  kb_photo_review:      { icon: Camera,      label: 'Photo to Review',        color: 'var(--color-orange)' },
  time_missed_out:      { icon: Clock,       label: 'Missing clock-out',    color: 'var(--color-orange)' },
  time_overtime:        { icon: Clock,       label: 'Overtime',             color: 'var(--color-orange)' },
  // The week's What's New, kept here for anyone who dismissed the bar (Oct 12).
  whats_new:            { icon: Sparkles,    label: "What's New",           color: 'var(--color-green)'  },
};

// Short stage labels/colors for chips on cards and the lifecycle "trail" strip
// that collapses Approved → Allocated → Returned into one evolving card.
const STAGE_META = {
  inv_request:      { label: 'Requested',  color: 'var(--color-blue)'   },
  req_pending:      { label: 'Requested',  color: 'var(--color-orange)' },
  checkout_pending: { label: 'Pending',    color: 'var(--color-orange)' },
  approved:         { label: 'Approved',   color: 'var(--color-green)'  },
  allocate_request: { label: 'Allocating', color: 'var(--color-orange)' },
  allocated:        { label: 'In use',     color: 'var(--color-green)'  },
  item_returned:    { label: 'Returned',   color: 'var(--color-blue)'   },
  rejected:         { label: 'Rejected',   color: 'var(--color-red)'    },
};

// Collapses notifications that share a refId (the same request moving through
// Approved → Allocated → Returned) into one card: the latest stage is shown in
// full, earlier stages become a compact progression strip above it.
function groupByRequest(list) {
  const groups = new Map();
  const order  = [];
  for (const n of list) {
    const key = n.refId || n.id;
    if (!groups.has(key)) { groups.set(key, []); order.push(key); }
    groups.get(key).push(n);
  }
  return order.map(key => {
    const items = groups.get(key).slice().sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    return { key, primary: items[items.length - 1], trail: items.slice(0, -1) };
  });
}

// Where each notification type lives in the app - clicking a bell card (or a
// toast) marks it read and takes you there. Exported so NotificationToasts can
// reuse the same map: server notifications write action="" and would otherwise
// navigate nowhere.
export function destinationFor(n) {
  switch (n.type) {
    // Item Management (Items redesign, 11/02/2026): the new tabs and queues -
    // inventory/model/routes.js (the old subs still land there too).
    case 'allocate_request':
      // The allocator's (or a manager's) handover queue.
      return ['inventory', 'requests:handover'];
    case 'allocator_needed':
      // The checkout whose allocator left: its item opens over the queue.
      return ['inventory', n.refId ? `requests:handover@co:${n.refId}` : 'requests:handover'];
    case 'checkout_pending':
    case 'extension_pending':
      return ['inventory', 'requests:approve'];   // manager work queue
    case 'item_returned':
      return ['inventory', 'requests:done'];
    case 'approved':
    case 'rejected':
    case 'cancelled':
    case 'allocated':
    case 'extension_resolved':
    case 'extension_approved':
    case 'extension_declined':
    case 'perm_assign':
    case 'perm_update':
      // The person's own items, checkouts and assignments together.
      return ['inventory', 'mystuff'];
    case 'perm_return':
      // The manager accepts the return under Requests > Returns.
      return ['inventory', 'requests:returns'];
    case 'req_fulfill':      // allocator's To Fulfill queue
    case 'req_pending':      // approver's queue
    case 'req_update':
    case 'req_approved':
    case 'req_rejected':
      // Purchase Requisition lives in Workday > Purchase Requests (Neil,
      // Oct 22 2026): approvers land on Approvals, everyone else on My
      // Requests - never the blank New Request form (Jun 16).
      return ['myhr', 'purchase'];
    case 'time_missed_out':
    case 'time_overtime':
      // Straight to the punch card so a missed clock-out can be fixed (or the
      // week reviewed) right away - explicit rather than relying on n.action,
      // which older rows sent before this case existed may not carry.
      return ['timeclock', null];
    case 'announcement':
      // Announcements live on Home (12/05/2026: this bell opened nothing) - the
      // same place its Approvals row opens.
      return ['dashboard', null];
    case 'ir_capital_call_issued':
      return ['investor-relations', 'investor-capital-calls'];
    default:
      // A distribution's bell names its new state in the type (ir_distribution_<state>).
      if (String(n.type || '').startsWith('ir_distribution_')) return ['investor-relations', 'investor-distributions'];
      return n.action?.view ? [n.action.view, n.action.sub] : null;
  }
}

export default function NotificationBell({ onNavigate }) {
  const { notifications: allNotifications, markRead, markAllRead, dismiss, restore, markActioned, pendingApprovalId, clearPendingApproval, openPanelSignal } = useNotifications();
  const { approveRequest, requests: invRequests, requestsLoading: invRequestsLoading, refreshRequests: refreshInvRequests } = useInventory();
  const { approveRequisition, rejectRequisition }   = useRequisitions();
  const { accounts } = useMsal();
  const { can, myGrantedModules, myEmail: roleEmail, actingAs } = useRole();
  const myName  = accounts[0]?.name     ?? '';
  const myEmail = (accounts[0]?.username ?? '').toLowerCase();
  // Whose bell this is. Under Act As the server sends the acted-as person's
  // rows, so the lists key on that person (RoleContext myEmail / actingAs) -
  // on the real account they filtered every addressed row out.
  const bellEmail = (roleEmail || myEmail).toLowerCase();
  const bellName  = actingAs ? (actingAs.targetName || '') : myName;
  // Closed (Neil, 10/01): clearing keeps the row for 30 days under Closed,
  // so an accidental clear can be undone. The lists below see only the open ones.
  const notifications = (allNotifications || []).filter(n => !n.closed);
  const closedRows = (allNotifications || []).filter(n => n.closed && (!n.recipient || n.recipient === bellEmail || n.recipient === bellName));

  const [open,           setOpen]           = useState(false);
  const [showClosed,     setShowClosed]     = useState(false);
  const [raising,        setRaising]        = useState(false);
  const [rejectingId,    setRejectingId]    = useState(null);
  const [rejectReason,   setRejectReason]   = useState('');
  const [approvingId,    setApprovingId]    = useState(null);
  const [pickedAllocator,setPickedAllocator]= useState('');
  const [approvingBusy,  setApprovingBusy]  = useState(false);
  const [allocators,     setAllocators]     = useState([]);
  // Tracks "Needs Action" cards that just got approved/rejected - they show a
  // brief confirmation (checkmark + message) then collapse out of the list,
  // instead of vanishing instantly. { [notifId]: { kind, collapsing } }
  const [resolvedIds,    setResolvedIds]    = useState({});
  // Per-notification approve/reject failure messages - surfaced inline so a
  // failed action doesn't just silently snap back to the idle form with no
  // explanation (e.g. someone else already resolved the request first).
  const [actionError,    setActionError]    = useState({});
  const dismissTimers = useRef({});
  const resolveTimers = useRef({});

  // Phone pass (11/15/2026): on a touch screen the panel is the whole screen,
  // so the phone's Back closes it (it used to leave the page underneath), and
  // a row swipes sideways to clear. A mouse-driven computer is unchanged.
  const isPhone = useIsMobile();
  const coarse = useIsMobile('(pointer: coarse)');
  const touchUi = isPhone || coarse;
  useBackToClose(open && touchUi, () => setOpen(false));

  // Slide-over drawer (matches Access Manager / My Requests): close on ESC,
  // lock page scroll while open - backdrop click closes it too.
  useEffect(() => {
    if (!open) return;
    const handler = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open]);

  // One scroll bar while the panel is open (Neil, 11/13/2026: "weird ...
  // two scroll bars and not just one"). On a computer the whole page is what
  // scrolls, and html keeps a stable scrollbar gutter, so the panel's own bar
  // stood beside the page's. Open: the page's bar and gutter go, the body is
  // padded by the same width so nothing behind the scrim moves, and the panel
  // reaches the right edge. Closed: all of it is put back.
  useEffect(() => {
    if (!open) return undefined;
    const html = document.documentElement;
    const body = document.body;
    const bar = Math.max(0, window.innerWidth - html.clientWidth);
    const prev = { hOverflow: html.style.overflow, gutter: html.style.scrollbarGutter, bOverflow: body.style.overflow, pad: body.style.paddingRight };
    html.style.overflow = 'hidden';
    html.style.scrollbarGutter = 'auto';
    body.style.overflow = 'hidden';
    if (bar) body.style.paddingRight = `${bar}px`;
    return () => {
      html.style.overflow = prev.hOverflow;
      html.style.scrollbarGutter = prev.gutter;
      body.style.overflow = prev.bOverflow;
      body.style.paddingRight = prev.pad;
    };
  }, [open]);

  // Who an approval can be handed off to - needed here too since approving an
  // inventory request now requires picking an allocator up front (the backend
  // rejects approvals with no assigned_allocator_email).
  // Keyed on the boolean, not `can`: the function changes identity with the
  // role context, which re-fetched this list on every screen switch (Sep 29).
  const isManager = can('manager');
  useEffect(() => {
    if (!isManager) return;
    api.getInventoryAllocators().then(setAllocators).catch(() => {});
  }, [isManager]);

  // Clean up any pending auto-dismiss timers on unmount
  useEffect(() => () => {
    Object.values(dismissTimers.current).forEach(clearTimeout);
    Object.values(resolveTimers.current).forEach(clearTimeout);
  }, []);

  // Auto-action checkout_pending notifications that are no longer relevant -
  // i.e. the checkout was handled directly in the Checkouts tab (not via the bell),
  // so there are no more pending checkouts for that order/id.
  useEffect(() => {
    if (!can('manager')) return;
    // Never judge from an empty/loading checkout list - on first load invRequests
    // is [] and every pending notification would be wrongly cleared for good.
    if (invRequestsLoading || !invRequests.length) return;
    notifications.forEach(n => {
      if (n.type !== 'checkout_pending' || (n.recipient && n.recipient !== bellEmail) || n.actioned) return;
      const refId = n.refId ?? '';
      if (!refId) return;
      // Grace period: a fresh notification can arrive (realtime) before the
      // checkout poll knows about the new order - judging against that stale
      // list wrongly cleared brand-new requests. Give the data 90s to catch up.
      const ageMs = Date.now() - new Date(n.timestamp).getTime();
      if (!Number.isFinite(ageMs) || ageMs < 90_000) return;
      const stillPending = invRequests.some(c =>
        c.status === 'pending' && (c.orderId === refId || c.id === refId)
      );
      if (!stillPending) markActioned(n.id);
    });
  }, [notifications, invRequests, invRequestsLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleOpen() {
    setOpen(o => !o);
  }

  // Translates a thrown API error into something a manager can act on -
  // e.g. "already resolved" beats a bare "API error 409" or a silent failure.
  function friendlyActionError(err) {
    if (err?.status === 409) return 'This request was already resolved (likely by someone else) - refresh to see its current status.';
    if (err?.status === 403) return "You don't have permission to do that.";
    // FastAPI 422 sends detail as an array of {loc,msg,type} objects - join the
    // messages so we never render a bare "[object Object]".
    if (Array.isArray(err?.detail)) {
      const msg = err.detail.map(d => (typeof d === 'string' ? d : d?.msg)).filter(Boolean).join('; ');
      if (msg) return msg;
    }
    // Any other 4xx (400/409/etc.) with a plain-string backend detail - surface it.
    if (typeof err?.detail === 'string' && err.detail) return err.detail;
    return "Couldn't go through - please try again.";
  }

  // Replaces an instant markActioned+dismiss with a brief "Approved ✓ /
  // Rejected" confirmation on the card, then a smooth collapse-and-slide-out -
  // gives the manager visual confirmation their action landed before it clears.
  function resolveAndDismiss(n, kind) {
    setResolvedIds(prev => ({ ...prev, [n.id]: { kind, collapsing: false } }));
    resolveTimers.current[`${n.id}-collapse`] = setTimeout(() => {
      setResolvedIds(prev => prev[n.id] ? { ...prev, [n.id]: { ...prev[n.id], collapsing: true } } : prev);
    }, 550);
    resolveTimers.current[n.id] = setTimeout(() => {
      dismiss(n.id);
      setResolvedIds(prev => {
        const next = { ...prev };
        delete next[n.id];
        return next;
      });
      delete resolveTimers.current[n.id];
      delete resolveTimers.current[`${n.id}-collapse`];
    }, 950);
  }

  function clearActionError(id) {
    setActionError(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev }; delete next[id]; return next;
    });
  }

  function handleAction(n, action) {
    const refId       = n.refId       ?? '';
    const itemName    = n.itemName    ?? 'the item';
    const requestedBy = n.requestedBy ?? '';

    // New Items checkout pending - needs allocator picker before approving
    if (n.type === 'checkout_pending' || n.type === 'inv_request') {
      if (action === 'approve') {
        setApprovingId(n.id);
        setPickedAllocator('');
        setRejectingId(null);
        clearActionError(n.id);
      } else {
        setRejectingId(n.id);
        setApprovingId(null);
        clearActionError(n.id);
      }
    } else if (n.type === 'req_pending') {
      // Purchase requisition - manager picks who purchases & fulfills it
      // (same allocator picker as checkouts; backend notifies everyone)
      if (action === 'approve') {
        setApprovingId(n.id);
        setPickedAllocator('');
        setRejectingId(null);
        clearActionError(n.id);
      } else { setRejectingId(n.id); }
    } else if (n.type === 'extension_pending') {
      // Item extension request - no allocator needed; resolve straight away.
      // Backend adds the days, notifies the employee and actions this notification.
      if (action === 'approve') {
        clearActionError(n.id);
        api.resolveItemExtension(refId, { action: 'approve' })
          .then(() => {
            markActioned(n.id);
            resolveAndDismiss(n, 'approved');
            refreshInvRequests && refreshInvRequests();
          })
          .catch(err => setActionError(prev => ({ ...prev, [n.id]: friendlyActionError(err) })));
      } else {
        setRejectingId(n.id);
        setApprovingId(null);
        clearActionError(n.id);
      }
    }
  }

  // Confirms approval once an allocator has been picked.
  // checkout_pending: backend fires approved + allocate_request notifications automatically.
  async function submitApprove(n) {
    const chosen = allocators.find(a => a.email === pickedAllocator);
    if (!chosen) return;
    const refId = n.refId ?? '';

    // Purchase requisition: approve + assign the fulfiller in one shot.
    // approveRequisition rejects on failure - await so we only clear on success.
    if (n.type === 'req_pending') {
      setApprovingBusy(true);
      clearActionError(n.id);
      try {
        await approveRequisition(refId, myName, { email: chosen.email, name: chosen.name });
        markActioned(n.id);
        resolveAndDismiss(n, 'approved');
        setApprovingId(null);
        setPickedAllocator('');
      } catch (err) {
        setActionError(prev => ({ ...prev, [n.id]: friendlyActionError(err) }));
      } finally {
        setApprovingBusy(false);
      }
      return;
    }

    // Legacy inv_request notifications are wired to the retired inventory stack -
    // approveRequest (= updateItemCheckout) would 404 on that id. Degrade
    // gracefully rather than faking an "Approved ✓" the backend never recorded.
    if (n.type === 'inv_request') {
      setActionError(prev => ({ ...prev, [n.id]: 'This request type is no longer actionable here.' }));
      return;
    }

    // checkout_pending: ref_id may be an order_id (cart) or a single checkout_id.
    // Find all pending checkouts under this ref so cart orders all get approved.
    let targets = invRequests.filter(c => c.status === 'pending' && (c.orderId === refId || c.id === refId));

    // P1-9: the realtime notification can arrive before the checkout poll knows
    // about the new order - don't conclude "already processed" from a stale list.
    // Refresh once and re-check (mirrors the auto-action effect's grace period).
    if (!targets.length) {
      try {
        const fresh = await api.getItemCheckouts();
        targets = fresh.filter(c => c.status === 'pending' && (c.orderId === refId || c.id === refId));
      } catch { /* keep empty targets; fall through to the not-found message */ }
      refreshInvRequests && refreshInvRequests();
      if (!targets.length) {
        setActionError(prev => ({ ...prev, [n.id]: 'Request not found - it may have already been processed. Refresh to see the latest state.' }));
        return;
      }
    }

    setApprovingBusy(true);
    clearActionError(n.id);
    try {
      // Sequential (not Promise.all) so the backend batches the order's
      // notifications into one instead of racing into per-item duplicates.
      const results = [];
      for (const c of targets) {
        try { results.push({ ok: true, value: await approveRequest(c.id, myName, chosen.email, chosen.name) }); }
        catch (e) { results.push({ ok: false, reason: e }); }
      }
      const anySucceeded = results.some(r => r.ok);
      const firstFailure = results.find(r => !r.ok);
      if (anySucceeded) {
        markActioned(n.id);
        resolveAndDismiss(n, 'approved');
        setApprovingId(null);
        setPickedAllocator('');
      } else if (firstFailure) {
        setActionError(prev => ({ ...prev, [n.id]: friendlyActionError(firstFailure.reason) }));
      }
    } finally {
      setApprovingBusy(false);
    }
  }

  async function submitReject(n) {
    if (!rejectReason.trim()) return;
    const refId  = n.refId ?? '';
    const reason = rejectReason.trim();
    clearActionError(n.id);

    // Await every path and only mark actioned / dismiss on success - these APIs
    // and context fns now reject on failure, and the old code always showed
    // "Rejected - clearing…" even when nothing landed.
    try {
      if (n.type === 'extension_pending') {
        await api.resolveItemExtension(refId, { action: 'reject', note: reason });
        refreshInvRequests && refreshInvRequests();
      } else if (n.type === 'checkout_pending') {
        // For cart orders, ref_id = order_id; find all pending checkouts under it.
        // Only PATCH real checkout ids - the old fallback of PATCHing the order id
        // as a checkout id was a guaranteed 404 that still faked "Rejected ✓".
        const targets = invRequests.filter(c =>
          c.status === 'pending' && (c.orderId === refId || c.id === refId)
        );
        if (!targets.length) {
          setActionError(prev => ({ ...prev, [n.id]: 'Request not found - it may have already been processed. Refresh to see the latest state.' }));
          return;
        }
        // Sequential so the backend batches the order's rejection notifications into one.
        const results = [];
        for (const c of targets) {
          try { results.push({ ok: true, value: await api.updateItemCheckout(c.id, { status: 'rejected', resolved_by: myName, reject_reason: reason }) }); }
          catch (e) { results.push({ ok: false, reason: e }); }
        }
        refreshInvRequests && refreshInvRequests();
        if (!results.some(r => r.ok)) {
          setActionError(prev => ({ ...prev, [n.id]: friendlyActionError(results.find(r => !r.ok)?.reason) }));
          return;
        }
      } else if (n.type === 'inv_request') {
        // Legacy inventory-request stack is retired - there's no checkout id to
        // reject here (rejectRequest = updateItemCheckout → 404), so don't fake
        // success; leave the card actionable with a clear explanation.
        setActionError(prev => ({ ...prev, [n.id]: 'This request type is no longer actionable here.' }));
        return;
      } else if (n.type === 'req_pending') {
        // rejectRequisition rejects on failure; backend notifies the beneficiary.
        await rejectRequisition(refId, myName, reason);
      }
    } catch (err) {
      setActionError(prev => ({ ...prev, [n.id]: friendlyActionError(err) }));
      return;
    }

    markActioned(n.id);
    resolveAndDismiss(n, 'rejected');
    setRejectingId(null);
    setRejectReason('');
  }

  // Lets the assigned allocator hand the item over directly from the bell:
  // the Items handover sheet opens (the photo is evidence - calling
  // allocateItem with none was refused by the server and the refusal was
  // swallowed). The bell clears itself once the handover lands.
  const [handOverFor, setHandOverFor] = useState(null);   // the bell row
  function handleInlineAllocate(n) {
    const refId = n.refId ?? '';
    if (!refId) return;
    setOpen(false);
    setHandOverFor(n);
  }

  // Tickets is the desk's own module - grant-gated to supervisor+ (App.jsx
  // VIEW_MIN_ROLES). A ticket notification's action always points there
  // (tickets.py's tk_action), which is right for an agent but an Access
  // Restricted wall for a plain requester. Support is their own entry point
  // (mounts the same TicketDrawer directly, unaffected by that gate) - send
  // them there instead, same ticket id either way. Two call sites need this
  // (the card's own click, and the "View ticket" button inside it that stops
  // propagation to navigate on its own) - shared here so they can't drift.
  function ticketAwareView(view) {
    return (view === 'tickets' && !can('administrator') && !myGrantedModules.has('tickets')) ? 'support' : view;
  }

  // Timesheet review bells name the employee + period (timesheet_review._notify,
  // Sep 29): open THAT timecard in People > Time, same two-halves handoff as
  // tasks and tickets (lib/pendingOpen.js).
  // Punch-fix requests name their row (Neil, 10/02): the same helper the
  // priority bar uses opens the request, else the timecard.
  // An AMA question opens itself on the AMA tab (Priyanka, 10/15: "Open AMA"
  // reached nothing). Older rows carry no amaThreadId; their refId is the
  // question's id (accounting_ask._notify).
  // A reclass bell ("AMA Change Awaiting Bookkeeper", "AMA Reclass ...") names
  // the reclass, never a question (12/15/2026: it opened "Question not
  // found"). Bells stored before then carry only its refId.
  function amaReclassOf(n) {
    if (n.type !== 'acct_ama') return '';
    if (n.action?.amaReclassId) return n.action.amaReclassId;
    return !n.action?.amaThreadId && /^AMA (Reclass|Change)\b/.test(n.title || '') ? (n.refId || '') : '';
  }
  function openTimecardFor(n) {
    const reclass = amaReclassOf(n);
    if (reclass) {
      openNotificationTarget({ amaReclassId: reclass, amaReclassDate: n.action?.amaReclassDate || '' });
      return;
    }
    // AMA Lines To Answer: the AMA list on the reader's own lines.
    if (n.action?.amaAnswerBy) {
      openNotificationTarget({ amaAnswerBy: n.action.amaAnswerBy });
      return;
    }
    if (n.type === 'acct_ama' && (n.action?.amaThreadId || n.refId)) {
      openNotificationTarget({ amaThreadId: n.action?.amaThreadId || n.refId });
      return;
    }
    if (!n.action?.timecard && !n.action?.punchRequestId) return;
    openNotificationTarget(n.action);
  }

  function handleUpdateClick(n) {
    markRead(n.id);
    let dest = destinationFor(n);
    // "Request returned" opens the Completed filter - unless the order is only
    // PARTIALLY back, in which case it still lives under Active.
    if (n.type === 'item_returned') {
      const related = (invRequests || []).filter(c => c.orderId === n.refId || c.id === n.refId);
      const anyOut = related.some(c => ['approved', 'pending_receipt', 'allocated'].includes(c.status));
      dest = ['inventory', anyOut ? 'checkouts' : 'checkouts-completed'];
    }
    if (dest) {
      dest = [ticketAwareView(dest[0]), dest[1]];
      setOpen(false);
      // Window event instead of onNavigate: App navigates on it AND the target
      // view's own listener switches its internal tab even when the app-level
      // view/sub didn't change (repeat clicks on the same destination).
      window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: dest[0], sub: dest[1] } }));
      // Task cards name the task they are about (task_notify puts it in the
      // action). Without this, "View task" only reached My Tasks and left you
      // to find the task the card had just named. Deferred like the header
      // search does it - the Task module may not be mounted yet, and it owns
      // the drawer.
      // Both halves matter: setPendingOpen serves a module still downloading
      // its chunk (it drains the note on mount), the event serves one that is
      // already up. See lib/pendingOpen.js.
      const taskId = n.action?.taskId;
      if (taskId) {
        setPendingOpen('task', taskId);
        setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-task', { detail: { taskId } })), 0);
      }
      // Tickets, same idea - the card names a ticket by its number, so landing
      // on the Tickets list and leaving you to find it is the same miss.
      const ticketId = n.action?.ticketId;
      if (ticketId) {
        setPendingOpen('ticket', ticketId);
        setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId } })), 0);
      }
      openTimecardFor(n);
    }
  }

  // Needs Action (managers+) and Updates, and the unread count: ONE rule
  // shared with the dashboard's card and tile (lib/notificationCounts.js).
  const { actionable, updates, unread: myUnread } = bellLists(allNotifications, { isManager: can('manager'), myEmail: bellEmail, myName: bellName });

  // A toast click set this to a notification id - open the panel on that card
  // with the full set of choices (Review / Approve All / Reject All) visible.
  // It used to jump straight into the allocator picker, which hid the other
  // two options and read as "the buttons are gone".
  useEffect(() => {
    if (!pendingApprovalId) return;
    const n = actionable.find(x => x.id === pendingApprovalId);
    if (!n) { clearPendingApproval(); return; }
    setOpen(true);
    markRead(n.id);
    clearPendingApproval();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApprovalId]);

  // Fired by openPanel() from outside (e.g. the dashboard's "Unread
  // Notifications" tile) - just pop the list open, no specific item involved.
  useEffect(() => {
    if (openPanelSignal) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPanelSignal]);

  const isEmpty  = actionable.length === 0 && updates.length === 0;

  return (
    <>
      {/* Bell button */}
      <button
        onClick={handleOpen}
        style={{
          position: 'relative', width: 34, height: 34,
          border: 'none', background: open ? 'var(--mist)' : 'rgba(0,0,0,0.04)',
          borderRadius: 9, color: 'var(--ink)', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          transition: 'background var(--transition-fast)',
        }}
        aria-label="Notifications"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Bell style={{ width: 16, height: 16 }} />
        {myUnread > 0 && (
          // Room for the number (Neil, 11/13/2026: "the numbers are getting
          // cropped"): the pill was 14px tall for 11px bold digits, so they
          // ran into its edges. It is 18px now with 5px either side, grows
          // with the number ("99+" included), keeps the digits one width
          // and is ringed in the card color so it reads apart from the bell.
          // It sits on the tile's top right corner, a little past it, so a
          // longer number grows over the corner rather than over the bell.
          <span className="nx-bell-count" style={{
            position: 'absolute', top: -3, right: -5,
            minWidth: 18, height: 18, padding: '0 5px', boxSizing: 'border-box',
            background: 'hsl(var(--color-red-solid))', color: '#fff',
            borderRadius: 999, fontSize: 11, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            lineHeight: '18px', fontFamily: 'Inter, sans-serif', whiteSpace: 'nowrap',
            fontVariantNumeric: 'tabular-nums', boxShadow: '0 0 0 2px var(--card)',
            pointerEvents: 'none',
          }}>
            {/* The real number up to 99, so it matches the dashboard's count. */}
            {myUnread > 99 ? '99+' : myUnread}
          </span>
        )}
      </button>

      {/* The backdrop and the panel live on <body> (11/17/2026): inside the
          header they were placed against the header, not the screen - its
          -webkit-backdrop-filter makes it the frame for anything fixed inside
          it in Safari, so on a phone the panel's top (title, close) sat above
          the screen and the page showed under its foot. */}
      {createPortal(<>
      {/* Backdrop */}
      <div onClick={() => setOpen(false)} style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)',
        zIndex: isPhone ? 2700 : 1200, opacity: open ? 1 : 0, pointerEvents: open ? 'auto' : 'none',
        transition: 'opacity 0.25s ease',
      }} />

      {/* Drawer - mirrors My Requests / Access Manager so the panel slides in from the side.
          Closed, it is out of reach (Neil, 11/12/2026, navigation review): inert
          takes it out of the Tab order, so focus can no longer land on its
          off-screen buttons and scroll the whole shell sideways to show them.
          It is a dialog only while open: the closed panel stays in the page, and
          as a standing role="dialog" it made every "is a popup open?" check
          (the header's Ctrl+F, C then T, Approvals' keys, Escape in Purchase
          Requests, Links and Accounting Reports) answer yes on every screen. */}
      {/* nx-sheet: the panel shapes itself for phones - without it style.css's
          "dialogs become bottom sheets" rule (role="dialog" + position: fixed)
          turned its header and its list into two sheets, each with a grab bar
          and a 92vh cap (phone pass, 11/15/2026). Height is in style.css
          (.notif-drawer, dvh) so the end of the list clears Safari's bar. */}
      <div className="notif-drawer nx-sheet" role={open ? 'dialog' : undefined} aria-label="Notifications Panel" data-nx-noguard="" inert={!open} style={{
        position: 'fixed', top: 0, right: 0,
        // A little wider (Neil, 11/13/2026): 620px, from 560.
        width: 'min(620px, 94vw)',
        background: 'var(--card)',
        boxShadow: open ? '-12px 0 48px rgba(0,0,0,0.22)' : 'none',
        // A phone: the whole screen, so the top layer - over Tasks' floating
        // List / + bar (2500), which painted on the open panel and took taps
        // (the phone menu's layer, style.css .mobile-menu; popups stay above).
        zIndex: isPhone ? 2701 : 1201,
        display: 'flex', flexDirection: 'column',
        transform: open ? 'translateX(0)' : 'translateX(100%)',
        transition: 'transform 0.28s cubic-bezier(0.4, 0, 0.2, 1)',
      }}>
        {/* Header. A computer: the title and count on the left, the actions
            on the right. A phone (style.css .nx-ntf-hdr): the title with the
            notice and close icons on one row, the count and Mark All Read /
            Clear All under it - side by side when they fit. */}
        <div className="nx-ntf-hdr">
          <div className="nx-ntf-hdr-title">Notifications</div>
          <div className="nx-ntf-hdr-meta">
            <div className="nx-ntf-hdr-sub">
              {isEmpty ? 'All caught up' : `${actionable.length ? `${actionable.length} need${actionable.length === 1 ? 's' : ''} action · ` : ''}${updates.length} update${updates.length !== 1 ? 's' : ''}`}
            </div>
            {(myUnread > 0 || updates.length > 0) && (
              <div className="nx-ntf-hdr-text">
                {myUnread > 0 && (
                  <button onClick={markAllRead} className="nx-ntf-hdr-btn is-brand">
                    Mark All Read
                  </button>
                )}
                {updates.length > 0 && (
                  <button onClick={() => { markAllRead(); updates.forEach(n => dismiss(n.id)); }}
                    title="Moves these to Closed, where they stay for 30 days"
                    className="nx-ntf-hdr-btn">
                    Clear All
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="nx-ntf-hdr-icons">
            {can('manager') && (
              <button onClick={() => setRaising(true)} aria-label="Raise a priority notice" title="Raise a priority notice for someone - a yellow bar on their screen until they click it off"
                className="nx-ntf-hdr-icon">
                <Megaphone size={18} />
              </button>
            )}
            <button onClick={() => setOpen(false)} aria-label="Close" title="Close" className="nx-ntf-hdr-icon">
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="nx-ntf-list" style={{ overflowY: 'auto', flex: 1, minHeight: 0, overscrollBehavior: 'contain' }}>
          {isEmpty && (
            <div style={{ padding: '64px 24px', textAlign: 'center', color: 'var(--muted)', fontSize: 14 }}>
              <Bell size={36} style={{ opacity: 0.22, marginBottom: 14, display: 'block', margin: '0 auto 14px' }} />
              No notifications yet
            </div>
          )}

          {/* Needs Action */}
          {actionable.length > 0 && (
            <>
              <div className="nx-ntf-sec">Needs Action <span className="nx-ntf-sec-n">{actionable.length}</span></div>
              {actionable.slice(0, 300).map(n => {
                const meta = TYPE_META[n.type];
                const isRejecting = rejectingId === n.id;
                const isApproving = approvingId === n.id;
                const resolution  = resolvedIds[n.id];
                const resolvedColor = resolution?.kind === 'approved' ? 'var(--color-green)' : 'var(--color-red)';
                const invReq = n.type === 'inv_request' ? invRequests.find(r => r.id === n.refId) : null;
                const days   = n.action?.days ?? invReq?.days;
                const stage  = STAGE_META[n.type];
                return (
                  <div key={n.id} style={{
                    overflow: 'hidden',
                    transition: 'max-height 0.4s cubic-bezier(.16,1,.3,1), opacity 0.32s ease, transform 0.36s cubic-bezier(.16,1,.3,1)',
                    maxHeight: resolution?.collapsing ? 0 : 380,
                    opacity: resolution?.collapsing ? 0 : 1,
                    transform: resolution?.collapsing ? 'translateX(28px) scale(0.97)' : 'translateX(0) scale(1)',
                  }}>
                  <div
                    className={`nx-ntf-act${n.read ? '' : ' is-unread'}`}
                    style={{ background: resolution ? `hsla(${resolvedColor},0.07)` : undefined }}
                    onClick={() => !resolution && markRead(n.id)}>
                    {resolution ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0' }}>
                        <div style={{ width: 38, height: 38, borderRadius: 10, background: `hsla(${resolvedColor},0.15)`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, animation: 'fadeInUp 0.22s cubic-bezier(.16,1,.3,1) both' }}>
                          {resolution.kind === 'approved'
                            ? <CheckCircle size={19} color={`hsl(${resolvedColor})`} />
                            : <XCircle size={19} color={`hsl(${resolvedColor})`} />}
                        </div>
                        <span style={{ fontSize: 15, fontWeight: 700, color: `hsl(${resolvedColor})`, animation: 'fadeInUp 0.22s cubic-bezier(.16,1,.3,1) both' }}>
                          {resolution.kind === 'approved' ? 'Approved - clearing…' : 'Rejected - clearing…'}
                        </span>
                      </div>
                    ) : (
                    <>
                    <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                      <meta.icon size={16} color={`hsl(${meta.color})`} className="nx-ntf-icon" aria-hidden="true" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="nx-ntf-head">
                          <span className="nx-ntf-title">{n.title}</span>
                          <span className="nx-ntf-time">{timeAgo(n.timestamp)}</span>
                        </div>
                        {(n.requestedBy || days != null || stage) && (
                          <div className="nx-ntf-facts">
                            {stage && <span style={{ color: `hsl(${stage.color})`, fontWeight: 600 }}>{stage.label}</span>}
                            {n.requestedBy && <span>Requested by <strong>{n.requestedBy}</strong></span>}
                            {days != null && <span>{days} day{days !== 1 ? 's' : ''}</span>}
                          </div>
                        )}
                        <p className="nx-ntf-body" style={{ marginBottom: 12 }}>{renderNotifBody(n.body)}</p>
                      </div>
                    </div>
                    {/* The decision row sits under the text on a computer and
                        takes the card's full width on a phone (style.css
                        .nx-ntf-ctl), so the three buttons share one row. */}
                    <div className="nx-ntf-ctl">
                        {!isRejecting && !isApproving ? (
                          <div className="nx-ntf-ctl-row">
                            {/* Neil: Review = yellow/caution with a ? icon so people
                                know it opens the full list to decide item-by-item */}
                            <button onClick={e => { e.stopPropagation(); markRead(n.id); setOpen(false); window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: n.type === 'req_pending' ? { view: 'myhr', sub: 'purchase' } : { view: 'inventory', sub: 'checkouts' } })); }}
                              className="nx-ntf-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, borderRadius: 9, border: '1px solid hsla(var(--color-orange),0.4)', background: 'hsla(var(--color-orange),0.12)', color: 'hsl(var(--color-orange))', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
                              <HelpCircle size={15} /> Review
                            </button>
                            <button onClick={e => { e.stopPropagation(); handleAction(n, 'approve'); }}
                              className="nx-ntf-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, borderRadius: 9, border: 'none', background: 'hsla(var(--color-green),0.12)', color: 'hsl(var(--color-green))', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
                              <Check size={15} /> {n.type === 'extension_pending' ? 'Approve' : 'Approve All'}
                            </button>
                            <button onClick={e => { e.stopPropagation(); setRejectingId(n.id); setRejectReason(''); setApprovingId(null); clearActionError(n.id); }}
                              className="nx-ntf-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, borderRadius: 9, border: 'none', background: 'hsla(var(--color-red),0.10)', color: 'hsl(var(--color-red))', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
                              <X size={15} /> {n.type === 'extension_pending' ? 'Reject' : 'Reject All'}
                            </button>
                          </div>
                        ) : isApproving ? (
                          <div onClick={e => e.stopPropagation()}>
                            {(n.type === 'inv_request' || n.type === 'checkout_pending' || n.type === 'req_pending') ? (
                              <>
                                <p style={{ fontSize: 13, color: 'hsl(var(--color-green))', fontWeight: 700, margin: '0 0 8px' }}>
                                  {n.type === 'req_pending'
                                    ? `Who should purchase & fulfill this for ${n.requestedBy}?`
                                    : `Who should hand this over to ${n.requestedBy}?`}
                                </p>
                                {actionError[n.id] && (
                                  <p style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'hsl(var(--color-red))', background: 'hsla(var(--color-red),0.08)', borderRadius: 8, padding: '8px 12px', margin: '0 0 8px', lineHeight: 1.4 }}>
                                    <AlertCircle size={14} style={{ flexShrink: 0 }} /> {actionError[n.id]}
                                  </p>
                                )}
                                <select
                                  autoFocus
                                  className="form-input"
                                  style={{ width: '100%', fontSize: 13, marginBottom: 8, padding: '9px 12px' }}
                                  value={pickedAllocator}
                                  onChange={e => setPickedAllocator(e.target.value)}>
                                  <option value="">Select a person…</option>
                                  {allocators.map(a => (
                                    <option key={a.email} value={a.email}>{a.name}</option>
                                  ))}
                                </select>
                                <div style={{ display: 'flex', gap: 8 }}>
                                  <button onClick={() => submitApprove(n)} disabled={!pickedAllocator || approvingBusy} className="nx-ntf-tap"
                                    style={{ flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '9px 0', borderRadius: 8, border: 'none', background: 'hsl(var(--color-green-solid))', color: '#fff', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif', opacity: pickedAllocator && !approvingBusy ? 1 : 0.4 }}>
                                    {approvingBusy ? <><Spinner size={14} /> Approving…</> : 'Confirm Approval'}
                                  </button>
                                  <button onClick={() => { setApprovingId(null); setPickedAllocator(''); }} disabled={approvingBusy} className="nx-ntf-tap"
                                    style={{ padding: '9px 16px', borderRadius: 8, border: '1px solid var(--line)', background: 'none', color: 'var(--muted)', fontSize: 13, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
                                    Cancel
                                  </button>
                                </div>
                              </>
                            ) : null}
                          </div>
                        ) : (
                          <div onClick={e => e.stopPropagation()}>
                            {actionError[n.id] && (
                              <p style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'hsl(var(--color-red))', background: 'hsla(var(--color-red),0.08)', borderRadius: 8, padding: '8px 12px', margin: '0 0 8px', lineHeight: 1.4 }}>
                                <AlertCircle size={14} style={{ flexShrink: 0 }} /> {actionError[n.id]}
                              </p>
                            )}
                            <input
                              autoFocus
                              className="form-input"
                              style={{ width: '100%', fontSize: 13, marginBottom: 8, padding: '9px 12px' }}
                              placeholder="Reason for rejection…"
                              value={rejectReason}
                              onChange={e => setRejectReason(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') submitReject(n); if (e.key === 'Escape') { setRejectingId(null); setRejectReason(''); } }}
                            />
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button onClick={() => submitReject(n)} disabled={!rejectReason.trim()} className="nx-ntf-tap"
                                style={{ flex: 1, padding: '9px 0', borderRadius: 8, border: 'none', background: 'hsl(var(--color-red-solid))', color: '#fff', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter, sans-serif', opacity: rejectReason.trim() ? 1 : 0.4 }}>
                                Confirm Reject
                              </button>
                              <button onClick={() => { setRejectingId(null); setRejectReason(''); }} className="nx-ntf-tap"
                                style={{ padding: '9px 16px', borderRadius: 8, border: '1px solid var(--line)', background: 'none', color: 'var(--muted)', fontSize: 13, cursor: 'pointer', fontFamily: 'Inter, sans-serif' }}>
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                    </div>
                    </>
                    )}
                  </div>
                  </div>
                );
              })}
            </>
          )}

          {/* Updates - lifecycle notifications for the same request are grouped
              into one evolving row, under Today and Earlier (Oct 28 2026: flat
              rows - an unread dot, a bare icon, the kind as a small word, no
              tinted cards or pill chips; Neil: "gimmicky and not professional"). */}
          {updates.length > 0 && (() => {
            const groups = groupByRequest(updates).slice(0, 300);
            const today = new Date().toDateString();
            const sections = [
              ['Today', groups.filter(g => new Date(g.primary.timestamp).toDateString() === today)],
              ['Earlier', groups.filter(g => new Date(g.primary.timestamp).toDateString() !== today)],
            ].filter(([, rows]) => rows.length);
            return sections.map(([label, rows]) => (
              <section key={label} aria-label={label}>
                <div className="nx-ntf-sec">{label} <span className="nx-ntf-sec-n">{rows.length}</span></div>
                {rows.map(({ key, primary: n, trail }) => {
                  const meta = TYPE_META[n.type] ?? TYPE_META['approved'];
                  // Manager alerts must not read like routine lifecycle updates -
                  // their kind word in orange and the body in full ink.
                  const isAlert = n.type === 'custom_alert';
                  const Icon = isAlert ? AlertTriangle : meta.icon;
                  const kinds = [isAlert && ['Alert', 'hsl(var(--color-orange))'],
                    n.priority === 1 && ['Needs Action', 'hsl(var(--color-gold))']].filter(Boolean);
                  return (
                    <SwipeAway key={key} enabled={touchUi} label="Clear" onAway={() => dismiss(n.id)}
                      className={`nx-ntf-row ${n.read ? 'is-read' : 'is-unread'}`} onClick={() => handleUpdateClick(n)}>
                      <Icon size={16} color={`hsl(${isAlert ? 'var(--color-orange)' : meta.color})`} className="nx-ntf-icon" aria-hidden="true" />
                      <div style={{ minWidth: 0 }}>
                        {kinds.length > 0 && (
                          <div className="nx-ntf-kind"
                            title={n.priority === 1 ? 'Also on the yellow bar at the top of your screen until you click it off' : undefined}>
                            {kinds.map(([word, color], i) => (
                              <span key={word} style={{ color }}>{i > 0 && <span className="nx-ntf-kind-sep" aria-hidden="true">·</span>}{word}</span>
                            ))}
                          </div>
                        )}
                        <div className="nx-ntf-head">
                          <span className="nx-ntf-title">{n.title}</span>
                          <span className="nx-ntf-time">{timeAgo(n.timestamp)}</span>
                        </div>
                        {trail.length > 0 && (
                          <div className="nx-ntf-trail">
                            {[...trail, n].map((t, i, all) => {
                              const tMeta = STAGE_META[t.type];
                              if (!tMeta) return null;
                              const last = i === all.length - 1;
                              return (
                                <span key={t.id}>
                                  <span style={last ? { color: `hsl(${tMeta.color})`, fontWeight: 600 } : undefined}>{tMeta.label}</span>
                                  {!last && <span aria-hidden="true"> → </span>}
                                </span>
                              );
                            })}
                          </div>
                        )}
                        <p className={`nx-ntf-body${isAlert ? ' is-ink' : ''}`}>{renderNotifBody(n.body)}</p>
                        {n.action && n.action.kind === 'allocate' && (
                          <button
                            className="nx-ntf-link"
                            onClick={e => { e.stopPropagation(); handleInlineAllocate(n); }}>
                            {n.action.label}
                            <ArrowRight size={13} aria-hidden="true" />
                          </button>
                        )}
                        {n.action && n.action.kind !== 'allocate' && n.action.label && onNavigate && (
                          <button
                            className="nx-ntf-link"
                            onClick={e => {
                              e.stopPropagation(); markRead(n.id); setOpen(false);
                              // This button bypasses handleUpdateClick entirely
                              // (stopPropagation) - ticketAwareView is shared with it
                              // so the Tickets->Support redirect can't drift between them.
                              // An Operations bell may name its facility (12/09/2026) -
                              // remembered first, as openFacility does, so the screen opens on it.
                              if (n.action.facility && n.action.view === 'operations') saveFacility(n.action.facility);
                              onNavigate(ticketAwareView(n.action.view), n.action.sub);
                              // The card's own click (handleUpdateClick) opens the task
                              // the card is about; this button stops propagation, so it
                              // never reached that and "View task" landed on My Tasks
                              // with the task left to find. Same deferred dispatch, for
                              // the same reason: the Task module may not be mounted yet
                              // and it owns the drawer.
                              const { taskId, ticketId } = n.action;
                              if (taskId) {
                                setPendingOpen('task', taskId);
                                setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-task', { detail: { taskId } })), 0);
                              }
                              if (ticketId) {
                                setPendingOpen('ticket', ticketId);
                                setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId } })), 0);
                              }
                              openTimecardFor(n);
                            }}>
                            {n.action.label}
                            <ArrowRight size={13} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      <button className="nx-ntf-x" onClick={e => { e.stopPropagation(); dismiss(n.id); }} aria-label="Close" title="Close (kept under Closed for 30 days)">
                        <X size={15} />
                      </button>
                    </SwipeAway>
                  );
                })}
              </section>
            ));
          })()}

          {/* Closed (Neil, 10/01): everything cleared in the last 30 days, so
              an accidental Clear All is not the end of it. Restore puts one
              back; the server removes rows after 30 days. */}
          {closedRows.length > 0 && (
            <>
              <button type="button" onClick={() => setShowClosed(s => !s)} aria-expanded={showClosed}
                className="nx-ntf-sec"
                style={{ width: '100%', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>
                {showClosed ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                Closed <span className="nx-ntf-sec-n">{closedRows.length}</span>
                <span style={{ marginLeft: 'auto', fontWeight: 500, letterSpacing: 0, textTransform: 'none', fontSize: 12 }}>Kept 30 days</span>
              </button>
              {showClosed && closedRows.slice(0, 300).map(n => {
                const meta = TYPE_META[n.type] ?? TYPE_META['approved'];
                const Icon = n.priority === 1 ? AlertTriangle : meta.icon;
                return (
                  <div key={n.id} className="nx-ntf-closed" style={{ borderBottom: '1px solid var(--line)', display: 'flex', gap: 12, alignItems: 'flex-start', opacity: 0.75 }}>
                    <Icon size={15} color={`hsl(${n.priority === 1 ? 'var(--color-gold)' : meta.color})`} className="nx-ntf-icon" aria-hidden="true" />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n.title}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0, whiteSpace: 'nowrap' }}>{timeAgo(n.timestamp)}</span>
                      </div>
                      {n.body && <p style={{ fontSize: 13, color: 'var(--muted)', margin: '2px 0 0', lineHeight: 1.4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{renderNotifBody(n.body)}</p>}
                    </div>
                    <button onClick={() => restore(n.id)} title="Put it back in the list" className="nx-ntf-tap"
                      style={{ background: 'none', border: '1px solid var(--line)', cursor: 'pointer', color: 'var(--wk-brand-ink)', padding: '5px 10px', borderRadius: 8, flexShrink: 0, fontSize: 13, fontWeight: 600, fontFamily: 'Inter, sans-serif' }}>
                      Restore
                    </button>
                  </div>
                );
              })}
            </>
          )}
        </div>
      </div>
      </>, document.body)}
      {raising && <RaiseNotice onClose={() => setRaising(false)} myEmail={myEmail} />}
      {handOverFor && (
        <Suspense fallback={null}>
          <HandOverSheet checkoutId={handOverFor.refId} onClose={() => setHandOverFor(null)}
            onDone={() => { markActioned(handOverFor.id); dismiss(handOverFor.id); }} />
        </Suspense>
      )}
    </>
  );
}
