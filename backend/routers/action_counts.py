"""What is waiting on me (Pranshu, Oct 18 2026): the red dot on a sidebar
module and the count on the tab inside it, so nobody has to open Team to find
out a time-off request is waiting.

    GET /me/action-counts -> {"counts": {view: {tab: n}}}

`view` and `tab` are the frontend's own ids (Sidebar NAV view, the module's
tab key). A module's dot is the sum of its tabs.

Every count asks the SAME function or rule the screen uses - the time-off
list's canDecide, the shift inbox's _decidable, Time Sheet review's
waiting_on / to_sign, the Nexus Sign inbox's myTurn - and an approver count
goes through the same dependency the list route uses, so the number never
disagrees with the screen and a caller without access simply gets nothing.
One count failing never blanks the others.

The approval counts (time off, punch fixes, Time Sheets to review and to
sign, Nexus Sign, shift requests and swaps, role changes, vendor and
customer changes, schedules to confirm, weather calls and announcements to
acknowledge) are read from the Approvals
registry (approvals_inbox.collect, Oct 27 2026) - ONE pass over every
source - so a module's count and the Approvals screen always agree; the
`approvals` view's own count is that registry's total.

Left out on purpose (too slow to poll every minute): Time Sheet review's
never-submitted closed periods (timesheet_review.not_reviewed builds a time
card per person) and AMA questions (they read the ledger).
"""
import logging
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import approvals_inbox
import cache
import models
from auth import get_current_user
from database import get_db

log = logging.getLogger(__name__)
router = APIRouter(prefix="/me", tags=["Action Counts"])


def _safe(db: Session, fn) -> int:
    """`fn()`'s count; 0 when the caller has no access (the route's own
    dependency raised) or the count failed - one bad count never blanks the
    bar."""
    try:
        return int(fn() or 0)
    except HTTPException:
        return 0
    except Exception:   # noqa: BLE001 - a badge is never worth a 500
        log.exception("action count failed")
        db.rollback()
        return 0


# ── Workday ──────────────────────────────────────────────────────────────────

def _timesheet(db: Session, me: str, to_sign: int) -> int:
    """Time Sheets waiting on my signature, or sent back to me. The ones
    waiting on my review count on People > Time (Oct 22). `to_sign` is the
    Approvals registry's timesheet_review.to_sign count.
    A time-tracking-exempt person has no time sheet of their own, so nothing
    of theirs is "sent back": a review row left from before they became
    exempt would otherwise show as a "1" over an empty tab for good
    (Neil, Oct 21 2026)."""
    from routers.timeclock import is_time_tracking_exempt
    sent_back = 0 if is_time_tracking_exempt(db, me) else (
        db.query(func.count(models.TimesheetReview.id))
        .filter(models.TimesheetReview.employee_email == me,
                models.TimesheetReview.status == "with_employee").scalar())
    return to_sign + (sent_back or 0)


# A schedule to confirm, a weather call to acknowledge and an announcement to
# acknowledge are Approvals sources (12/05/2026: schedule_confirm, weather_ack,
# announcement_ack) - read from the registry below like every other approval.

def _checklist_steps(db: Session, me: str) -> int:
    """My open steps that are due - today or before, or with no date. A step
    due in three weeks is on the card, but not waiting on me yet."""
    import hr_checklists
    I = models.HrChecklistItem
    return (db.query(func.count(I.id))
            .join(models.HrChecklist, models.HrChecklist.id == I.checklist_id)
            .filter(hr_checklists.owned_by(me), I.status == "open", models.HrChecklist.status == "open",
                    or_(I.due_date.is_(None), I.due_date == "", func.substr(I.due_date, 1, 10) <= date.today().isoformat()))
            .scalar())


# ── Team / People (approvers) ────────────────────────────────────────────────
# Time off, shift requests and punch fixes come from the Approvals registry.

def _ask_hr(db: Session, user: dict) -> int:
    """Ask HR requests waiting on me - open HR tickets assigned to me, or
    nobody's yet in a company I am HR for (hr_tickets.waiting_on, Oct 27
    2026: Ask HR runs through Tickets)."""
    import hr_tickets
    return hr_tickets.waiting_on(db, user)


# ── Help Center / Dashboard ──────────────────────────────────────────────────

def _kb_signoffs(db: Session, user: dict, me: str) -> int:
    """Published pages that need my signature and do not have it for their
    current major version (Oct 2026 rebuild: kb_core.signoff_state is the one
    rule; audiences decide who owes a signature). Inside my company wall, as
    My Work and My Training list them - a page I cannot open can never be
    signed, so it would stand on the badge for good."""
    import kb_access
    import kb_core
    n = 0
    docs = db.query(models.KbDocument).filter(models.KbDocument.status == "approved", models.KbDocument.require_ack.is_(True)).all()
    for d in kb_access.wall_rows(docs, user, db):
        st = kb_core.signoff_state(db, d, me)
        if st["required"] and not st["signed"]:
            n += 1
    return n


def _training(db: Session, me: str) -> int:
    """Assigned, published courses not completed (or expired) - read only,
    the same rule My Training shows (kb_core.training_status)."""
    import kb_core
    n = 0
    for a in db.query(models.KbCourseAssignment).filter(func.lower(models.KbCourseAssignment.user_email) == me).all():
        c = db.query(models.KbCourse).filter(models.KbCourse.id == a.course_id).first()
        if not c or c.status != "published":
            continue
        st = kb_core.training_status(db, c, kb_core.progress_of(db, c, me), a.due_date, me)
        if st["status"] != "Completed":
            n += 1
    return n


def _my_tickets(db: Session, me: str, acting: bool = False) -> int:
    """Tickets I raised that wait on me: the desk asked me something
    (waiting_user) or replied since I last looked (Support's unread dot)."""
    T = models.TaskTicket
    # My own Ask HR tickets count too - the query is mine only. Not under Act
    # As: nobody else learns that a person asked HR.
    return (db.query(func.count(T.id)).execution_options(include_confidential=not acting)
            .filter(func.lower(T.requester_email) == me,
                    or_(T.status.is_(None), T.status.notin_(("resolved", "closed"))),
                    or_(T.status == "waiting_user",
                        (T.requester_update_at != "") & (T.requester_update_at > func.coalesce(T.requester_seen_at, ""))))
            .scalar())


# Per caller, 30 s (11/05/2026): the counts run every Approvals source - 4-8 s
# on prod - and every tab asks each minute. The app asks with fresh=1 right
# after its own writes, so a decision still clears its badge at once.
_counts_cache = cache.TTLCache("action_counts", ttl=30)


@router.get("/action-counts")
def action_counts(fresh: bool = False, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """{"counts": {view: {tab: n}}} - zero counts are left out."""
    key = repr(sorted(user.items()))   # the whole identity: Act As, externals, level
    if fresh:
        _counts_cache.invalidate(key)
    return _counts_cache.get_or_load(key, lambda: _action_counts(db, user))


def _action_counts(db: Session, user: dict) -> dict:
    me = (user.get("email") or "").lower()
    s = lambda fn: _safe(db, fn)   # noqa: E731
    # The approval counts: one pass over the Approvals registry (a source that
    # fails or that the caller cannot open counts 0 there, as _safe does).
    try:
        inbox = approvals_inbox.collect(db, user, counts_only=True)
    except Exception:   # noqa: BLE001 - a badge is never worth a 500
        log.exception("approvals count failed")
        db.rollback()
        inbox = {"counts": {}, "total": 0}
    a = inbox["counts"].get
    # People > Time lists it; HR's second level of Second Approval By HR
    # (leave depth, Oct 27 2026) counts with it, once.
    time_off = a("time_off", 0) + a("time_off_hr", 0)
    counts = {
        "myhr": {
            "timesheet": s(lambda: _timesheet(db, me, a("timesheet_sign", 0))),
            "overview": a("schedule_confirm", 0) + a("weather_ack", 0)
                        + s(lambda: _checklist_steps(db, me)) + a("nexus_sign", 0)
                        # HR (Oct 27 2026): the HR Letters card lives here.
                        + a("hr_letter", 0),
            "timeoff": a("shift_peer", 0),
            # Performance (Oct 29 2026): reviews waiting on you and goals to approve.
            "performance": a("perf_review", 0) + a("perf_goal", 0),
        },
        "shifts": {
            # Team > Requests moved into Approvals (Neil, 11/04/2026): shift
            # requests and time off count on Approvals' badge, not Team's.
            "headcount": a("headcount", 0),   # Team > Headcount (Oct 27 2026)
        },
        "hr": {
            # Punch fixes are decided in Approvals and counted there (Neil, 12/30/2026).
            "hr-time": time_off + a("timesheet_review", 0)
                       + a("extra_time", 0)    # People > Time > Extra Time (Oct 27 2026)
                       # Salary advances live on the person's Time Sheet (Oct 29 2026).
                       + a("salary_advance", 0) + a("salary_advance_payout", 0),
            "hr-people": s(lambda: _ask_hr(db, user))
                         # Role changes are an Approvals source (Oct 28 2026), counted once there.
                         + a("role_change", 0)
                         + a("probation", 0),   # recommendations (Oct 27 2026; past the end with none = passed, Oct 29)
            # Corrective Action (12/07/2026): reports to review, approvals and the deliverer's steps.
            "hr-incidents": a("hr_incident", 0) + a("hr_incident_step", 0),
        },
        # Construction (Neil, 11/03/2026): daily logs to review, RFIs to
        # answer and submittals to decide - the Approvals sources, counted once.
        "ops": {
            "construction-dashboard": a("construction_log_review", 0) + a("construction_rfi_response", 0)
                                      + a("construction_submittal_decision", 0)
                                      # Change orders waiting on a decision were left out (found 12/05/2026).
                                      + a("construction_change_order", 0),
        },
        "accounting": {
            # Vendor and customer changes: the Approvals source (Oct 28 2026).
            "partners": a("accounting_partner_change", 0),
            # AMA changes waiting on a bookkeeper: the Approvals source (12/15/2026).
            "ama": a("ama_reclass", 0),
        },
        "support": {
            "kb": s(lambda: _kb_signoffs(db, user, me)) + s(lambda: _training(db, me)),
            "open": s(lambda: _my_tickets(db, me, bool(user.get("acting_as")))),
        },
        "dashboard": {
            # Dashboard > Approvals (Oct 30 2026): the inbox total on the tab -
            # what the caller decides plus their own to-dos. An announcement
            # to acknowledge is one of them (the announcement_ack source,
            # 12/05/2026) - it had a count of its own here, and would now be
            # counted twice on the Dashboard's dot.
            "approvals": int(inbox.get("total") or 0),
        },
        # The Approvals screen (Oct 27 2026): every decision above, plus
        # reimbursements, purchase requests and hiring votes.
        "approvals": {
            "inbox": int(inbox.get("total") or 0),
        },

        # Workflows (Oct 28 2026): workflows the system paused (needs
        # attention) in the caller's scope, plus workflow approvals waiting
        # on them (the `workflow` source above).
        "workflows": {
            "overview": s(lambda: _workflows_attention(db, user)) + a("workflow", 0),
        },
    }
    return {"counts": {v: {t: n for t, n in tabs.items() if n} for v, tabs in counts.items()
                       if any(tabs.values())}}


def _workflows_attention(db: Session, user: dict) -> int:
    from workflows import store as wf_store
    if wf_store.grant_rank(db, user) < 1:
        return 0
    return wf_store.visible_workflows(db, user).filter(models.Workflow.status == "needs_attention").count()
