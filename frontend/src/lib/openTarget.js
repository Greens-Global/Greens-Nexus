import { setPendingOpen } from './pendingOpen';
import { openPunchFix } from '../approvals/focus';
import { saveFacility } from '../operations/facilityChoice';

// Who is looking (RoleContext sets it, Act As included - the same `myEmail`
// every "mine" derivation keys on). Read only to send a link to my OWN
// card in People > Time to my own Time Sheet.
let viewerEmail = '';
export function setOpenTargetViewer(email) { viewerEmail = (email || '').trim().toLowerCase(); }

// A notification's action names WHAT it is about beside where to go: a task
// (taskId), a ticket (ticketId), or a person's timecard (timecard + start +
// payType, from timesheet_review._notify). Every place that acts on a
// notification - the bell, a toast, the priority bar - hands that target
// over the same way: the pending note for a module still downloading its
// chunk, and the live event for one already on screen (lib/pendingOpen.js).
// Without this, Valinda's timesheet notice landed on People > Time with the
// first employee selected (Visesh, 09/30).
export function openNotificationTarget(action) {
  if (!action) return;
  const fire = (name, detail) => setTimeout(() => window.dispatchEvent(new CustomEvent(name, { detail })), 0);
  // An Operations bell may name its facility (12/09/2026): remembered as openFacility does.
  if (action.facility && action.view === 'operations') saveFacility(action.facility);
  if (action.taskId) { setPendingOpen('task', action.taskId); fire('nexus:open-task', { taskId: action.taskId }); }
  if (action.ticketId) { setPendingOpen('ticket', action.ticketId); fire('nexus:open-ticket', { ticketId: action.ticketId }); }
  // Tickets to Assign (Oct 26 2026): the desk opens on its Unassigned list.
  if (action.ticketFilter) { setPendingOpen('ticketFilter', action.ticketFilter); fire('nexus:ticket-filter', { filter: action.ticketFilter }); }
  // An Ask My Accountant question (Priyanka, 10/15): Accounting > AMA opens
  // with that question's panel (AskAccountantTab drains the note on mount).
  if (action.amaThreadId) { setPendingOpen('amaThread', action.amaThreadId); fire('nexus:open-ama-thread', { id: action.amaThreadId }); }
  // An AMA reclass (12/15/2026: its bell opened "Question not found"): the AMA
  // tab opens that line's Change This Line - from the bell or from Approvals.
  if (action.amaReclassId) {
    const t = { id: action.amaReclassId, date: action.amaReclassDate || '' };
    setPendingOpen('amaReclass', t);
    fire('nexus:open-ama-reclass', t);
  }
  // AMA Lines To Answer (Neil, 12/21/2026): the AMA tab opens on the lines
  // that are the reader's to answer (Who Should Answer: Me).
  if (action.amaAnswerBy) { setPendingOpen('amaAnswerBy', action.amaAnswerBy); fire('nexus:ama-answer-by', { who: action.amaAnswerBy }); }
  // A punch-fix request names its row, reviewed in Approvals (Neil,
  // 12/30/2026; the action's own view, hr-time-requests, lands there too -
  // App.jsx). It wins over the timecard keys the same action carries.
  if (action.punchRequestId) {
    openPunchFix(action.punchRequestId);
    fire('nexus:open-punch-request', { id: action.punchRequestId });
    return;
  }
  // A link to MY OWN card in People > Time - a workflow notice (one link
  // for everyone on the salary_advance entity) or a bell stored before
  // its recipient got their own link - lands on my own Time Sheet (Oct 29
  // 2026 review). Dispatched now, not after a tick: the caller's own
  // navigate to People > Time came first in the same handler, so the two
  // batch and People > Time never draws.
  if (action.timecard && viewerEmail && String(action.timecard).trim().toLowerCase() === viewerEmail) {
    if (action.start) {
      const own = { start: action.start, payType: action.payType || '' };
      setPendingOpen('myTimecard', own);
      fire('nexus:open-my-timecard', own);
    }
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'timeclock', sub: 'timesheet' } }));
    return;
  }
  if (action.timecard) {
    const detail = { email: action.timecard, start: action.start || '', payType: action.payType || '' };
    setPendingOpen('timecard', detail);
    fire('nexus:open-timecard', detail);
  }
  // The employee's OWN Time Sheet on the notice's period (Oct 22): a bonus or
  // a change on a past period opened the current one, where it is not.
  if (action.view === 'timeclock' && action.start && !action.timecard) {
    // `submit`: the briefing's Review and Submit - land on Send to Manager (11/12/2026).
    const detail = { start: action.start, payType: action.payType || '', ...(action.submit ? { submit: true } : {}) };
    setPendingOpen('myTimecard', detail);
    fire('nexus:open-my-timecard', detail);
  }
}
