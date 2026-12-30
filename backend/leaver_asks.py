"""A leaver's open asks go to their backup (Neil, 12/11/2026: "Re sent to
their backup"; plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

Runs once, when Offboard makes someone Left (hr_life_events.
apply_separation_now), AFTER their direct reports moved, so a rule that
works its approver out live already names the new manager. "Their backup" is
the person their work goes to - task_projects.resolve_handover_target: the
person named on the Offboard form, else their supervisor, else Settings >
Hiring & Onboarding > Offboarding Handover - the same person who received
their tasks and logins. One rule, never a second "who covers a leaver".

Moving a notice alone would hand the backup a request they are refused on, so
where a module STORES who may act, the record moves too, the way Items moves
a leaver's allocator (routers/items.force_return_person):

  - a reimbursement waiting on them as its approver: the approver becomes the
    backup (the HR step is HR's, whoever holds it);
  - a workflow approval naming them: the backup takes their place in the
    list (an answer they already gave stays theirs);
  - a construction change order waiting on them as its internal approver:
    the backup approves it when they may (they run the job and may see its
    money), else it goes back to Draft for its writer to name someone who can
    (construction_changes.hand_approvals, 12/27/2026);
  - the construction jobs they managed or ran as superintendent: the backup
    takes that part on each open job, the leaver comes off its lists, and the
    job's own asks follow (construction_notify.hand_job_roles, 12/29/2026);
  - a Time Sheet waiting on them as its reviewer: the reviewer becomes the
    employee's reviewer now (manager_of - the new manager), else the backup;
  - an envelope they still had to sign for someone else: never re-signed by
    anyone automatically - a signature is a person's own act - so its sender
    gets "Pick a New Signer", and Nexus Sign's Change Signer does the rest;
  - a packet ask, a shift request, Extra Time to review, a purchase request:
    the notice is sent to the backup (those rules let any holder of the role
    act).

Every notice sent on says whose it was ("Was waiting on Ana Diaz, who left on
12/11/2026"). The leaver's own notices are then settled - they cannot sign in
any more - into the Closed list like any settled notice (bell_settle.close),
never deleted. Never raises: an offboarding never fails on a notice."""
from __future__ import annotations

import json
import re
import uuid
from datetime import datetime, timezone

from sqlalchemy import func, or_

import bell_settle

COPY_TITLES = ("Shift Request to Approve", "Extra Time to Review")
COPY_TYPES = ("req_pending",)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _action(row) -> dict:
    try:
        a = json.loads(row.action or "")
    except (TypeError, ValueError):
        return {}
    return a if isinstance(a, dict) else {}


def _send_on(db, row, to: str, why: str) -> None:
    """A copy of `row` for `to`, saying whose it was. One per person and ref."""
    from models import NexusNotification as N
    to = (to or "").strip().lower()
    if not to or to == (row.recipient or "").lower():
        return
    dup = (db.query(N).filter(N.recipient == to, N.ref_id == (row.ref_id or ""), N.title == row.title,
                              or_(N.actioned == False, N.actioned.is_(None)))   # noqa: E712
           .first()) if row.ref_id else None
    if dup is not None:
        return
    db.add(N(id=str(uuid.uuid4()), type=row.type, recipient=to, title=row.title,
             body=((row.body or "").rstrip() + "\n" + why).strip(), ref_id=row.ref_id or "",
             item_name=row.item_name or "", requested_by=row.requested_by or "", action=row.action or "",
             actioned=False, read_by="", company=row.company or "", created_at=_now(),
             priority=int(row.priority or 0)))


def _left_day(emp) -> str:
    """The day they left, YYYY-MM-DD: the last day on their record (the newest
    Left entry of the status log), else today where the company works. Never
    the UTC date, which is a day ahead from 4 PM Pacific (People review,
    12/29/2026)."""
    import exit_statement
    import hr_life_events
    try:
        day = str(exit_statement._left_entry(emp).get("effectiveDate") or "")[:10]
    except Exception:   # noqa: BLE001 - a record with no log reads as today
        day = ""
    return day if re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) else hr_life_events._today()


def hand_on(db, emp, to: str, actor: str = "") -> dict:
    """Send `emp`'s open asks to `to` and settle theirs. The caller commits.
    Returns counts for the exit's record."""
    out = {"reimbursements": 0, "approvals": 0, "timesheets": 0, "signers": 0, "notices": 0, "settled": 0}
    leaver = (getattr(emp, "work_email", "") or "").strip().lower()
    to = (to or "").strip().lower()
    if not leaver:
        return out
    try:
        import models
        from hr_life_events import person_name
        from timesheet_review import us_date
        name = person_name(db, leaver) or leaver
        why = f"Was waiting on {name}, who left on {us_date(_left_day(emp))}."
        N = models.NexusNotification
        mine = (db.query(N).filter(func.lower(N.recipient) == leaver,
                                   or_(N.actioned == False, N.actioned.is_(None)))   # noqa: E712
                .order_by(N.created_at).all())
        done_refs: set[str] = set()

        # Reimbursements they were to approve: the backup approves them now.
        if to:
            R = models.ExpenseReimbursement
            for r in (db.query(R).filter(R.status == "submitted", func.lower(R.approver_email) == leaver)
                      .with_for_update().all()):
                r.approver_email = to
                from routers.reimbursements import _log
                _log(r, actor or "nexus", "approver_changed", f"{name} left - {person_name(db, to) or to} approves it now")
                out["reimbursements"] += 1
                done_refs.add(r.id)

        # Workflow approvals naming them: the backup takes their place.
        if to:
            from workflows.approvals import current_approvers
            A = models.WorkflowApproval
            for ap in db.query(A).filter(or_(A.outcome == "", A.outcome.is_(None))).with_for_update().all():
                names = [str(e or "").lower() for e in (ap.approvers or [])]
                if leaver not in names:
                    continue
                answered = {str(x.get("email") or "").lower() for x in (ap.responses or [])}
                if leaver in answered:
                    continue
                swapped = []
                for e in names:
                    e2 = to if e == leaver else e
                    if e2 not in swapped:
                        swapped.append(e2)
                ap.approvers = swapped
                out["approvals"] += 1
                if to in [c.lower() for c in current_approvers(ap)]:
                    done_refs.add(f"wf-approval:{ap.id}")

        # The jobs they ran (12/29/2026): the backup manages them, or is their
        # superintendent, from here - before the change orders, which go to
        # the backup only when that person runs the job.
        import construction_notify
        roles = construction_notify.hand_job_roles(db, leaver, to, actor)
        out["jobs"] = len(roles["jobs"])

        # Construction change orders they were to approve inside the company.
        import construction_changes
        handed = construction_changes.hand_approvals(db, leaver, to, why)
        out["changeOrders"] = len(handed)
        done_refs |= handed

        # Time Sheets waiting on them as reviewer: the employee's reviewer now.
        import timesheet_review as tr
        T = models.TimesheetReview
        for r in (db.query(T).filter(func.lower(T.manager_email) == leaver,
                                     T.status.in_(("with_manager", "correcting", "with_employee",
                                                   "approved", "signing")))
                  .with_for_update().all()):
            now_rev = tr.manager_of(db, r.employee_email) or ""
            if now_rev == leaver:
                now_rev = ""
            r.manager_email = now_rev or to
            out["timesheets"] += 1

        for row in mine:
            a = _action(row)
            ref = row.ref_id or ""
            if row.type == "reimbursement" and ref in done_refs:
                _send_on(db, row, to, why)
                out["notices"] += 1
            elif (ref.startswith("wf-approval:") or ref.startswith("co:")) and ref in done_refs:
                _send_on(db, row, to, why)
                out["notices"] += 1
            elif a.get("view") == "hr" and a.get("sub") == "hr-time":
                emp_email = (a.get("timecard") or "").lower()
                r = tr.active_review(db, emp_email, a.get("start") or "") if emp_email else None
                if r is not None and (r.manager_email or "") and r.manager_email != leaver:
                    _send_on(db, row, r.manager_email, why)
                    out["notices"] += 1
            elif row.type in construction_notify.ROLE_ASKS and roles["jobs"]:
                # A job's ask (a log to review, a permit running out): the
                # backup holds the part now; a copy that is not theirs to
                # answer is settled by the bell's own check.
                _send_on(db, row, to, why)
                out["notices"] += 1
            elif (row.title or "").startswith(bell_settle.SIGN_TITLE) and ref:
                out["signers"] += _ask_sender(db, ref, leaver, name, to, emp)
            elif (row.requested_by == "nexus-sign" or row.type in COPY_TYPES
                  or (row.title or "").startswith(COPY_TITLES)):
                _send_on(db, row, to, why)
                out["notices"] += 1
            bell_settle.close(row)
            out["settled"] += 1
        db.flush()
    except Exception as e:   # noqa: BLE001 - the offboarding goes on
        print(f"[leaver-asks] {leaver}: {type(e).__name__}: {str(e)[:200]}")
    return out


def _ask_sender(db, request_id: str, leaver: str, name: str, to: str, emp) -> int:
    """An envelope still waiting on the leaver's signature for someone else:
    its sender (the backup when the leaver sent it) picks a new signer."""
    import models
    req = db.get(models.HrSignRequest, request_id)
    if req is None or (req.status or "") != "pending":
        return 0
    if (req.employee_id or "") and req.employee_id == getattr(emp, "id", None):
        return 0          # their own paper - the exit's package rules handle it
    party = (db.query(models.HrSignParty)
             .filter(models.HrSignParty.request_id == req.id, func.lower(models.HrSignParty.email) == leaver,
                     ~models.HrSignParty.status.in_(bell_settle.PARTY_DONE)).first())
    if party is None:
        return 0
    sender = (req.created_by or "").strip().lower()
    if not sender or sender == leaver:
        sender = to
    if not sender:
        return 0
    from routers.hr import _hr_notify
    _hr_notify(db, sender, f"Pick a New Signer - {req.title}",
               f"{name} left and still had to sign \"{req.title}\". Open it in Nexus Sign and change the signer.",
               ref_id=bell_settle.NEW_SIGNER + req.id, requested_by="nexus",
               action={"view": "documents", "sub": "documents-esign-requests"}, priority=1)
    return 1
