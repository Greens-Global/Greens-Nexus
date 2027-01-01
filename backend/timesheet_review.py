"""Timesheet review + Nexus Sign (Sep 2026).

The flow Sagar set out:
    employee submits -> manager changes and sends it back -> employee changes
    and resubmits -> ... until the manager agrees; then it is signed
    employee -> manager -> HR, and HR's signature finalizes it for payroll.
    Signatures may be electronic or on paper (Nexus Sign's paper return).

Two phases, deliberately separate:

REVIEW (here). The timesheet is live and editable, one side at a time: while it
is "with_manager" the employee cannot propose changes, while "with_employee"
the manager cannot edit (guard_edit, called from every timeclock edit route).
Each hand-off is a round with a note and the per-day hours that moved since the
previous hand-off, so nobody has to re-check the whole period.

SIGNING (Nexus Sign). When the manager agrees, the exact version he agreed to
is fingerprinted, rendered to a PDF and sent as an envelope - employee first,
manager second, HR contact last. Nexus Sign already brings consent, a code,
drawn/typed/paper signatures, the certificate and the sealed copy in the
employee's Documents. While the envelope is out, the period is locked. A
decline in Nexus Sign cancels it and hands the timesheet back to whoever
declined (HR's goes to the manager) for another round. HR's signature
completes it: the sign-off rows the timecard shows are written and the period
is finalized (locked, pay snapshot), exactly as the old Finalize button did.

Nexus Sign calls back through on_progress / on_declined / on_voided / on_completed
(routers/esign.py, by HrSignRequest.link_kind == "timesheet"); each is guarded
so a problem here can never break a signature.

OCT 16 2026 (Neil, Charmi, Pranshu, Sagar - call): the chain above is
replaced. ONLY THE EMPLOYEE SIGNS - "who gets hurt if there's a mistake?
The employee" - so:
    the manager (or the HR contact when nobody is set) clicks Agree / Review
    & Approve - no signature, no code; the employee need not have submitted
    first - and the envelope goes straight to the employee, its only signer
    ->  their signature finalizes the period; the PDF carries a timestamped
    log of who approved it ("Approved by Max Test (manager) on 10/16/2026 at
    2:15 PM").
Any change after the manager approved - the employee asking for a punch fix,
the manager editing - reopens it: back with the manager to approve again
(the envelope is voided). HR is the one override: HR may edit at any point
without anyone's approval; a card out for signature is pulled back and waits
as "approved" until the employee signs the edited version (is_hr /
_hr_override / employee_approve). HR's Unlock of a finalized period starts a
new round (status "unlocked").

OCT 17 2026: an employee who never signs (left the company, unreachable)
would hold the period open for good - no finalization, no manager approval
row, so their hours were missing from the finalized-only IIF and Import Hub's
approved-only export. HR may Finalize Without Employee Signature
(finalize_unsigned): any time once the person is no longer active, or once an
approved card has waited UNSIGNED_WAIT_DAYS for an active one. A reason is
required and is logged on the review and on the approval row.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy.orm import Session

from models import (HrEntity, HrSignParty, HrSignRequest, NexusEmployee, PunchRequest,
                    TimeApproval, TimePunch, TimesheetReview)

ACTIVE = ("with_manager", "with_employee", "approved", "signing", "correcting")
# HR unlocked a finalized period to correct it (Neil, Oct 22 2026): only HR /
# Global Admin changes it, then the employee signs the corrected card again -
# or it is accepted on its own after UNSIGNED_WAIT_DAYS. See start_correction.
CORRECTING = "correcting"
# The rounds that close a correction (the period is finalized again).
_CORRECTION_ENDS = ("completed", "finalized_unsigned", "relocked", "auto_accepted", "signed_on_paper")
# The reviewer's decisions a stand-in may take (approver delegation, Oct 17) -
# the rounds that record who they were taken for.
_DELEGABLE = ("sent_back", "agreed", "approved")
LINK_KIND = "timesheet"
# Nexus Sign role keys, in signing order. Only the EMPLOYEE signs (Neil, Oct
# 16): the lead approver - their manager, or the company's HR contact / a
# Global Admin when nobody is set - approves by clicking Agree, and the
# employee's signature finalizes the period. The manager and HR rows are gone
# from the envelope; the approval is printed on the document instead.
ROLES = (("employee", "Employee"),)
# Display order of the parties of any envelope, old three-signer ones included.
_PARTY_ORDER = {"employee": 0, "manager": 1, "hr": 2}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _tc():
    from routers import timeclock
    return timeclock


def us_date(iso: str) -> str:
    try:
        return date.fromisoformat((iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def us_datetime(iso: str, offset_min: int = 0) -> str:
    """'10/16/2026 at 2:15 PM' in the employee's local time (offset_min is
    minutes WEST of UTC, the punch convention); '' when unreadable."""
    try:
        t = datetime.fromisoformat((iso or "").replace("Z", "+00:00")[:19])
    except ValueError:
        return ""
    from datetime import timedelta
    t = t - timedelta(minutes=offset_min or 0)
    return f"{t.strftime('%m/%d/%Y')} at {t.strftime('%I:%M %p').lstrip('0')}"


def _hm(minutes) -> str:
    m = int(round(minutes or 0))
    return f"{m // 60}h {m % 60:02d}m"


# ── Who is involved ──────────────────────────────────────────────────────────

def _employee(db: Session, email: str):
    return db.query(NexusEmployee).filter(NexusEmployee.work_email == (email or "").lower()).first()


def display_name(db: Session, email: str) -> str:
    return _tc()._display_name(db, email)


def manager_of(db: Session, email: str) -> str:
    """The employee's own manager; else their company's first manager."""
    emp = _employee(db, email)
    mgr = ((emp.manager_email if emp else "") or "").strip().lower()
    if mgr and mgr != email:
        return mgr
    ent = db.query(HrEntity).filter(HrEntity.id == (emp.company if emp else "")).first() if emp else None
    for m in ((ent.manager_emails or []) if ent else []):
        if (m or "").lower() not in ("", email):
            return m.lower()
    # Nobody set: the company's HR contact is the lead approver (Neil, Oct 16 -
    # HR and the Global Admins decide when there is no manager, never "any
    # manager").
    hr = ((ent.hr_contact_email if ent else "") or "").strip().lower()
    if not hr or hr == email:
        return ""
    # Only someone who can actually act on it: manager level or an HR editor
    # grant (what Agree / Send Back require) - else "nobody to review".
    from auth import _module_level, _role_for
    if _role_for(hr, db)[1] >= 3 or _module_level(hr, "hr", db) >= 2:
        return hr
    return ""


def hr_of(db: Session, email: str) -> str:
    """The HR contact of the employee's company (People -> Companies)."""
    emp = _employee(db, email)
    ent = db.query(HrEntity).filter(HrEntity.id == (emp.company if emp else "")).first() if emp else None
    return ((ent.hr_contact_email if ent else "") or "").strip().lower()


def is_hr(db: Session, actor: str, employee_email: str) -> bool:
    """HR, the one override on a timesheet (Neil, Oct 16): the company's HR
    contact, a Super Administrator, an Administrator inside their companies
    (hr_access.is_hr_for), or a Full HR grant. Never on their own card -
    there they are the employee like anyone else. A manager is not HR."""
    actor, employee_email = (actor or "").strip().lower(), (employee_email or "").strip().lower()
    if not actor or actor == employee_email:
        return False
    if actor == hr_of(db, employee_email):
        return True
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, level_for
    level = level_for(actor, db)
    if level >= _LEVELS["owner"]:
        return True
    if level >= _LEVELS["administrator"]:
        # An Administrator is HR only inside their companies once the walls
        # are on (Pranshu, 11/11/2026): the one scoped rule.
        import hr_access
        return hr_access.is_hr_for(db, actor, employee_email)
    return _module_level(actor, "hr", db) >= _MODULE_LEVEL_RANK["full"]


def _offset(db: Session, email: str) -> int:
    """The employee's UTC offset, from their latest punch (0 if none)."""
    last = (db.query(TimePunch).filter(TimePunch.employee_email == email)
            .order_by(TimePunch.at.desc()).first())
    return (last.tz_offset_min or 0) if last else 0


# ── The period and its numbers ───────────────────────────────────────────────

def period_for(db: Session, email: str, anchor: str) -> tuple[str, str, str]:
    """(start, end, pay_type): salaried staff by the calendar month, hourly by
    the bi-weekly pay period - the same bounds the timecard itself uses."""
    tc = _tc()
    if tc._pay_type(db, email) == "fixed":
        s, e = tc._fixed_bounds(db, email, anchor or tc._employee_today(db, email))   # a bi-weekly salary: the pay period
        return s, e, "fixed"
    s, e = tc._pay_period(anchor or tc._employee_today(db, email))
    return s, e, "hourly"


def card_for(db: Session, email: str, start: str, end: str, pay_type: str) -> dict:
    tc = _tc()
    if pay_type == "fixed":
        return tc._fixed_card(db, email, start)
    return tc._compute_timecard(db, email, start, end)


def day_minutes(card: dict, pay_type: str) -> dict:
    rows = card.get("fixedDays") if pay_type == "fixed" and card.get("fixedDays") else card.get("days") or []
    out = {}
    for d in rows:
        out[d["date"]] = out.get(d["date"], 0) + int(d.get("workedMin") or 0)
    return out


def fingerprint(db: Session, email: str, start: str, end: str) -> str:
    """Identity of the timesheet's contents: every live punch (time, kind,
    pending edit) and every pending add/remove request in the period. Any
    change to any of them changes this - which is what makes an agreement or a
    signature go stale."""
    punches = (db.query(TimePunch)
               .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                       TimePunch.local_date >= start, TimePunch.local_date <= end).all())
    reqs = (db.query(PunchRequest)
            .filter(PunchRequest.employee_email == email, PunchRequest.status == "pending",
                    PunchRequest.local_date >= start, PunchRequest.local_date <= end).all())
    body = sorted([p.id, p.kind, p.at, p.pending_at or "", p.edit_status or "", p.category or ""]
                  for p in punches) + sorted(["req", r.id] for r in reqs)
    # CA meal / rest premium lines change the pay (ca_breaks.py) - only a
    # card that has any adds them, so every other fingerprint is unchanged.
    import ca_breaks
    prem = ca_breaks.premium_rows(db, email, start, end)
    if prem:
        body += sorted(["prem", p.id, p.local_date, p.kind] for p in prem)
    # India Contractor Extra Time claims (Oct 27 2026) change the pay - only a
    # card that has any adds them, so every other fingerprint is unchanged.
    from models import ExtraTimeClaim
    claims = (db.query(ExtraTimeClaim)
              .filter(ExtraTimeClaim.employee_email == email, ExtraTimeClaim.status != "withdrawn",
                      ExtraTimeClaim.local_date >= start, ExtraTimeClaim.local_date <= end).all())
    if claims:
        body += sorted(["xt", c.id, c.local_date, c.status, int(c.claimed_min or 0), int(c.approved_min or 0)]
                       for c in claims)
    # Bonuses are NOT part of it (Neil, Oct 23): one added after an approval or
    # a signature never makes either go stale.
    return hashlib.sha256(json.dumps(body).encode()).hexdigest()


# What the signed PDF prints as totals (build_pdf), by pay type - the numbers a
# signature vouches for.
_SIGNED_KEYS = {
    "hourly": (("regMin", "Regular"), ("otMin", "Overtime"), ("dtMin", "Double Time"), ("sickMin", "Sick"),
               # Personal time (Charmi, Oct 21: Amy's 8 h of Personal was in no
               # frozen total) - its own pay class like Sick / Vacation.
               ("vacationMin", "Vacation"), ("personalMin", "Personal"), ("workedMin", "Total Worked"),
               ("mealPremiumMin", "Meal Premium"), ("restPremiumMin", "Rest Premium")),
    "fixed": (("workedMin", "Worked"), ("missedFullDays", "Missed Full Days"),
              ("missedHalfDays", "Missed Half Days"), ("weekendDaysWorked", "Weekend Days Worked"),
              # India Contractor policy (Oct 27 2026): approved Extra Time is
              # pay the signature vouches for (0 on every other card).
              ("extraTimeMin", "Approved Extra Time")),
}
TOTALS_CHANGED_NOTE = "Pay settings changed after approval - sent back for a fresh signature"


def signed_totals(card: dict, pay_type: str) -> dict:
    """The totals and per-day hours a Time Sheet PDF prints - frozen on the
    round that sent it for signature, compared again when the signature
    comes back (totals_drift)."""
    t = card.get("totals") or {}
    keys = _SIGNED_KEYS["fixed" if pay_type == "fixed" else "hourly"]
    return {"payType": pay_type, "totals": {k: int(t.get(k) or 0) for k, _l in keys},
            "days": {d: int(m) for d, m in day_minutes(card, pay_type).items()}}


def totals_drift(sent: dict, now: dict) -> list:
    """Plain-words differences between what was signed and what finalize
    would record now ([] = the same). Hours are h/m; day counts are counts."""
    if not sent:
        return []
    out = []
    if sent.get("payType") != now.get("payType"):
        out.append(f"Pay type {sent.get('payType')} -> {now.get('payType')}")
        return out
    labels = dict(_SIGNED_KEYS["fixed" if now.get("payType") == "fixed" else "hourly"])
    for k, label in labels.items():
        # A key added after this round was frozen (personalMin, Oct 21) is not
        # a change - its hours were already inside the frozen Total Worked.
        if k not in (sent.get("totals") or {}):
            continue
        a, b = int((sent.get("totals") or {}).get(k, 0)), int((now.get("totals") or {}).get(k, 0))
        if a != b:
            fmt = _hm if k.endswith("Min") else str
            out.append(f"{label} {fmt(a)} -> {fmt(b)}")
    for c in _changes(sent.get("days") or {}, now.get("days") or {}):
        out.append(f"{us_date(c['date'])} {_hm(c['before'])} -> {_hm(c['after'])}")
    return out


def pay_figures(db: Session, email: str, start: str, end: str, final=None) -> dict:
    """signed_totals plus the pay, bonuses left out - what Re-lock compares, so
    a pay setting or a rate that moved since the card was locked is a change
    like any other (12/31/2026). `final`: its live finalization row - a
    salaried one froze its pay with the bonuses it had that day, and only those
    come back out (Neil, Oct 23: a later bonus never makes a signature stale)."""
    pay_type = period_for(db, email, start)[2]
    card = card_for(db, email, start, end, pay_type)
    bonuses = card.get("bonuses") or []
    if final is not None and pay_type == "fixed":
        bonuses = [b for b in bonuses if (b.get("at") or "") <= (final.approved_at or "")]
    pay = float((card.get("totals") or {}).get("totalPay") or 0) - sum(float(b.get("amount") or 0) for b in bonuses)
    return {**signed_totals(card, pay_type), "pay": round(pay, 2)}


def _changes(before: dict, after: dict) -> list:
    out = []
    for d in sorted(set(before) | set(after)):
        b, a = int(before.get(d, 0)), int(after.get(d, 0))
        if b != a:
            out.append({"date": d, "before": b, "after": a})
    return out


# ── Lookup ────────────────────────────────────────────────────────────────────

def active_review(db: Session, email: str, start: str) -> TimesheetReview | None:
    return (db.query(TimesheetReview)
            .filter(TimesheetReview.employee_email == email, TimesheetReview.period_start == start,
                    TimesheetReview.status.in_(ACTIVE + ("completed",)))
            .order_by(TimesheetReview.created_at.desc()).first())


def review_covering(db: Session, email: str, local_date: str) -> TimesheetReview | None:
    return (db.query(TimesheetReview)
            .filter(TimesheetReview.employee_email == email,
                    TimesheetReview.period_start <= local_date, TimesheetReview.period_end >= local_date,
                    TimesheetReview.status.in_(ACTIVE))
            .first())


def guard_edit(db: Session, email: str, local_date: str, actor_email: str, *,
               employee_request: bool = False, dry_run: bool = False, what: str = "") -> None:
    """Called by every route that changes hours, BEFORE the change. One side at
    a time during review.

    `employee_request`: the EMPLOYEE's own punch fix (an add / remove request
    or a proposed time) - filed by them, or decided by the approver. That is
    the employee's change, not the manager's, so it goes through whichever side
    holds the timesheet (Oct 1: back with the employee, their "add clock-in"
    request could not be approved - neither side could move).

    Oct 16 (Neil): HR may change it at any point (_hr_override). Anyone else
    changing a timesheet the manager already approved - or one out for the
    employee's signature - reopens it: back with the manager to approve again
    (reopen). `dry_run` only answers whether the change may go ahead (the Add
    Time screen's lock check), changing nothing. `what`: the change in words
    for the notices and the approval log ("added a bonus: ...", Oct 22) -
    default "changed the hours"."""
    email = (email or "").lower()
    actor = (actor_email or "").lower()
    r = review_covering(db, email, (local_date or "")[:10])
    if not r:
        return
    is_employee = actor == email
    if not is_employee and is_hr(db, actor, email):
        if not dry_run:
            _hr_override(db, r, actor, what)
        return
    if in_correction(r):
        # Neil, Oct 22: "supervisor shouldn't be the one making a change like
        # that" - the employee says what is wrong by declining in Nexus Sign.
        raise HTTPException(403, f"HR unlocked this pay period to correct it. Only HR can change it until "
                                 f"{display_name(db, email)} signs it again.")
    if r.status in ("approved", "signing"):
        if not dry_run:
            reopen(db, r, actor, what or ("asked for a change" if (is_employee or employee_request) else "changed the hours"))
        return
    if employee_request:
        return
    if r.status == "with_manager" and is_employee:
        raise HTTPException(403, "Your time sheet is with your manager for review. They can send it "
                                 "back to you if something needs changing.")
    if r.status == "with_employee" and not is_employee:
        raise HTTPException(403, f"This time sheet is back with {display_name(db, email)} for changes. "
                                 "It returns to you when they resubmit.")


# ── Rounds ────────────────────────────────────────────────────────────────────

def _round(db: Session, r: TimesheetReview, *, by: str, action: str, note: str = "",
           with_changes: bool = False, extra: dict | None = None) -> dict:
    entry = {"at": _now(), "by": (by or "").lower(), "action": action, "note": (note or "").strip()[:1000]}
    if action in _DELEGABLE:
        # A stand-in's decision is logged "by X for Y" (approver delegation,
        # Oct 17): on the round - the approval log and the PDF read it - and
        # in audit_logs.
        import approval_delegation
        for_ = approval_delegation.acting_for(db, by, r.employee_email)
        if for_:
            entry["for"] = for_
            approval_delegation.audit(db, by, for_, f"Time sheet {action.replace('_', ' ')}",
                                      "timesheet_reviews", r.id, r.employee_email)
    if extra:
        entry.update(extra)
    if with_changes:
        card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
        now = day_minutes(card, r.pay_type)
        entry["changes"] = _changes(r.last_snapshot or {}, now) if r.last_snapshot else []
        entry["workedMin"] = int((card.get("totals") or {}).get("workedMin") or sum(now.values()))
        r.last_snapshot = now
    r.rounds = list(r.rounds or []) + [entry]
    r.updated_at = entry["at"]
    # A Sign Your Time Sheet bell speaks of the card as it stood (timesheet_due.unsigned).
    try:
        import timesheet_due
        timesheet_due.end_sign_bells(db, r.employee_email, r.period_start)
    except Exception as e:   # noqa: BLE001 - a bell must never cost a round
        print(f"[timesheet_review] sign bells not ended for {r.employee_email}: {e}")
    # Workflows (Oct 28 2026): every round is one outbox row - never raises.
    import workflows
    try:
        from workflows.packs.time import review_status_change
        change = review_status_change(r, action)
    except Exception:   # noqa: BLE001 - a pack that fails to load is the catalog's problem, never a round's
        change = ("", r.status or "")
    workflows.emit(db, "timesheet.review_changed", subject=r, actor=entry["by"], changes={"status": change},
                   extra={"action": action, "by": entry["by"], "note": entry["note"], "for": entry.get("for", "")})
    return entry


def _notify(db: Session, to: str, title: str, body: str, r: TimesheetReview) -> None:
    """The employee lands on their own timecard. Everyone else - the
    reviewing manager included - opens THAT employee's card for THAT period
    in People > Time > Payroll (Sep 29). Time Sheets to Review lives only in
    People > Time now; the Workday copy is gone (Oct 22)."""
    if not to:
        return
    if to.lower() == r.employee_email:
        action = {"view": "timeclock", "sub": "timecard", "email": r.employee_email, "start": r.period_start}
    else:
        action = _reviewer_action(r)
    # A timesheet waiting on someone is a priority notice: the bar across the
    # top of their screen until they act (Neil, call of 09/29).
    _tc()._hr_notify(db, to, title, body, action=action, priority=1)


def _reviewer_action(r: TimesheetReview) -> dict:
    return {"view": "hr", "sub": "hr-time", "timecard": r.employee_email,
            "start": r.period_start, "payType": r.pay_type}


def _notify_reviewer(db: Session, r: TimesheetReview, title: str, body: str, actor: str = "") -> None:
    """The time sheet now waits on its reviewer: the reviewer, plus the live
    stand-in of that reviewer (approver delegation, Oct 17) - one notice each,
    opening the card in People > Time."""
    _notify(db, r.manager_email, title, body, r)
    import approval_delegation
    for dl, dg in approval_delegation.stand_ins(db, r.employee_email, [r.manager_email]):
        if dl != (actor or "").lower():
            _tc()._hr_notify(db, dl, title, f"For {display_name(db, dg)}: {body}",
                             action=_reviewer_action(r), priority=1)


def _who(db: Session, e: dict) -> str:
    """A round's actor as the logs print it: 'Max Test', or 'Max Test for
    Dana Boss' when a stand-in acted (approver delegation)."""
    who = display_name(db, e.get("by", ""))
    return f"{who} for {display_name(db, e['for'])}" if e.get("for") else who


def _label(r: TimesheetReview) -> str:
    return f"{us_date(r.period_start)} - {us_date(r.period_end)}"


def _void_envelope(db: Session, r: TimesheetReview, actor: str, note: str) -> None:
    """Pull an envelope that is out for signature back (voided, logged)."""
    if r.sign_request_id:
        from routers.esign import _log
        req = db.query(HrSignRequest).filter(HrSignRequest.id == r.sign_request_id).first()
        if req and req.status == "pending":
            req.status = "voided"
            _log(db, req.id, "voided", f"by {actor}: {note}")
    r.sign_request_id = ""


def _end_early_close(r: TimesheetReview, by: str) -> None:
    """Back with the manager, the period is open to its own last day again: the
    early close is over, or a salaried person would lose the days worked after
    it (12/31/2026). The manager closes it again if it should still stop early."""
    if closed_early_of(r):
        r.closed_early = {**(r.closed_early or {}), "endedAt": _now(), "endedBy": (by or "").lower()}


def reopen(db: Session, r: TimesheetReview, actor: str, what: str, *, note: str | None = None,
           extra: dict | None = None) -> None:
    """A change to a timesheet the manager already approved (or that is out
    for the employee's signature) by anyone but HR: it goes back to the
    manager to approve again (Oct 16 - "if the employee is unhappy, they edit
    their time card again and it opens it again")."""
    if r.status not in ("approved", "signing"):
        return
    was_signing = r.status == "signing"
    _void_envelope(db, r, actor, what)
    if in_correction(r):
        r.status, r.agreed_fingerprint = CORRECTING, ""
        _round(db, r, by=actor, action="reopened", note=what if note is None else note, extra=extra)
        _notify_correction_hr(db, r, "Corrected Time Sheet Back With HR",
                              f"{display_name(db, actor)} {what} on {display_name(db, r.employee_email)}'s "
                              f"corrected time sheet for {_label(r)}, so it is back with HR.")
        return
    r.status, r.agreed_fingerprint = "with_manager", ""
    _end_early_close(r, actor)
    _round(db, r, by=actor, action="reopened", note=what if note is None else note, extra=extra)
    who = display_name(db, actor)
    msg = (f"{who} {what} on {display_name(db, r.employee_email)}'s time sheet for {_label(r)} after it was "
           f"approved{' and sent for signature' if was_signing else ''}, so it is back with the manager to "
           "review and approve again.")
    if actor != (r.manager_email or "").lower():
        _notify_reviewer(db, r, "Time Sheet Back for Review", msg, actor)
    if actor != r.employee_email:
        _notify(db, r.employee_email, "Time Sheet Back for Review", msg, r)


def _hr_override(db: Session, r: TimesheetReview, actor: str, note: str = "") -> None:
    """HR changes the hours - no approval needed, at any point (Neil, Oct 16:
    the last-second payroll edits, Jeremy's overtime paid as a bonus). The
    review keeps its place; one already approved stays approved, and one out
    for signature is pulled back so the employee signs the edited version.
    The employee always signs the final card."""
    if r.status not in ("approved", "signing", CORRECTING):
        return       # still in review: HR edits like the manager, nothing moves
    correcting = in_correction(r)
    was_signing = r.status == "signing"
    r.agreed_fingerprint = ""        # the approved version now includes HR's edit
    last = (r.rounds or [{}])[-1] if r.rounds else {}
    if (not was_signing and last.get("action") == "hr_edited" and last.get("by") == actor
            and (last.get("note") or "") == (note or "")):   # a bonus gets its own line
        return       # one line (and one notice) per HR pass, not one per punch
    if was_signing:
        _void_envelope(db, r, actor, "HR changed the hours")
        r.status = CORRECTING if correcting else "approved"
    _round(db, r, by=actor, action="hr_edited", note=note)
    if correcting:
        return       # the employee hears when HR sends the corrected card to sign
    _notify(db, r.employee_email, "Time Sheet Updated by HR",
            f"{display_name(db, actor)} (HR) updated your time sheet for {_label(r)}. Review the hours, "
            "then approve and sign it.", r)


# ── Waiting on a reviewer ────────────────────────────────────────────────────

def submit_blocker(db: Session, email: str, start: str, end: str) -> str:
    """Why the employee may not submit (or resubmit) this period yet, in plain
    words; '' when they may. A missing clock-out, a clock-out with no
    clock-in or a break that never ended is fixed by the employee BEFORE it
    reaches the manager (Oct 1) - the same blocking exceptions agree() checks.
    Judged as if the employee's own pending punch fixes were approved: their
    fixes ARE requests, and the manager approves them during review."""
    tc = _tc()
    # Not before the period's last day (Oct 16): a timesheet submitted on day
    # one sat with the manager for two weeks, during which the employee could
    # no longer file punch fixes and the manager could not agree.
    if tc._employee_today(db, email) < end:
        return (f"This period runs through {us_date(end)}. Submit it on that day, once your "
                "last shift is in, or any day after.")
    exc = tc._blocking_exceptions(db, email, start, end, with_pending=True)
    if not exc:
        return ""
    return (f"Fix {'this' if len(exc) == 1 else 'these'} on your time sheet before you submit it - "
            f"{tc._exception_summary(exc)}.")


def approve_blocker(db: Session, email: str, start: str, end: str) -> str:
    """Why the manager's Review & Approve would be refused right now, in plain
    words; '' when it would go through. The same checks approve() makes, so
    the screen can say so up front instead of after the click (Sep 29)."""
    tc = _tc()
    # "<=": on the last day itself a shift may still be ahead - the gate used
    # to open at midnight of the last day (Oct 16).
    if tc._employee_today(db, email) <= end:
        return (f"This period runs to {us_date(end)}. You can approve it after that day, "
                "once every day is in.")
    return hours_blocker(db, email, start, end)


def hours_blocker(db: Session, email: str, start: str, end: str) -> str:
    """approve_blocker's checks of the hours themselves - a missing punch, a
    change or an Extra Time claim waiting on a decision - without its "the
    period must be over" gate. A Time Sheet closed early (close_early) is
    checked with this alone."""
    tc = _tc()
    exc = tc._blocking_exceptions(db, email, start, end)
    pending = tc._pending_fixes(db, email, start, end)
    if exc:
        if pending:
            # The employee's fixes are on the timecard, waiting on the approver.
            return (f"{display_name(db, email)} has {pending} punch "
                    f"fix{'' if pending == 1 else 'es'} waiting for your approval on the time sheet above - "
                    f"approve {'it' if pending == 1 else 'them'} to clear: {tc._exception_summary(exc)}.")
        return (f"Fix {'this' if len(exc) == 1 else 'these'} on the time sheet before you can approve - "
                f"{tc._exception_summary(exc)}. Or send it back to the employee to fix.")
    if pending:
        # Oct 16: the manager resolves every change before approving, so the
        # employee signs a card with nothing left open on it.
        return (f"{display_name(db, email)} has {pending} change{'' if pending == 1 else 's'} waiting for your "
                f"decision on the time sheet above - approve or reject {'it' if pending == 1 else 'them'} first.")
    # India Contractor Extra Time (Neil, Oct 27 2026): nothing is approved
    # while a claim of the month is still waiting on a decision.
    from routers import extra_time
    xt = extra_time.pending_count(db, email, start, end)
    if xt:
        return (f"{display_name(db, email)} has {xt} Extra Time claim{'' if xt == 1 else 's'} pending for this "
                f"month - approve or decline {'it' if xt == 1 else 'them'} first (on the time sheet above, or "
                "People > Time > Extra Time).")
    return ""


def agree_blocker(db: Session, r: TimesheetReview) -> str:
    return approve_blocker(db, r.employee_email, r.period_start, r.period_end)


def review_flag(db: Session, email: str, start: str, end: str, blocker: str | None = None, *,
                worked_min: int | None = None, reader: str = "") -> str:
    """Why Approve All Clean (Oct 17) leaves this time sheet for one-by-one
    review, in plain words; '' when it is clean. Clean = Approve would go
    through (approve_blocker: the period is over, no missing punch, no punch
    fix or edit waiting on a decision) AND the card has no exception at all -
    an unusually long shift or break, or a shift Nexus auto-closed, does not
    block Approve but is worth a look before it is approved in bulk.
    `blocker`: the approve_blocker the caller already worked out.

    Needs a Look (Neil, 12/13/2026, timesheet_outcome.needs_a_look): a card
    with no exception is still left for one-by-one review when it ran well
    past the schedule or someone other than the `reader` entered its
    punches - rules, no AI; Approve itself is never blocked by it.
    `worked_min`: the hours the caller already has, so no second card."""
    blocker = approve_blocker(db, email, start, end) if blocker is None else blocker
    if blocker:
        return blocker
    exc = _tc()._period_exceptions(db, email, start, end)
    if not exc:
        import timesheet_outcome
        return timesheet_outcome.needs_a_look(db, email, start, end, worked_min, reader)
    return (f"Look at {'this' if len(exc) == 1 else 'these'} before approving - "
            f"{_tc()._exception_summary(exc)}.")


def waiting_on(db: Session, reviewer: str) -> list:
    """Timesheets submitted to `reviewer` that they have not decided yet,
    oldest first."""
    import backup_manager
    me = (reviewer or "").lower()
    rows = (db.query(TimesheetReview)
            .filter(TimesheetReview.status == "with_manager",
                    TimesheetReview.manager_email == me).all())
    # ...and those of everyone `reviewer` manages NOW - their direct reports
    # and the people they are Backup Manager for (Neil, Oct 13). A review
    # submitted before the employee's manager changed stays addressed to the
    # old one; without this the new manager never saw it (Oct 17).
    mine = backup_manager.managed_directly(db, me)
    # ...and, for a Global Admin, the people nobody else can review: no
    # manager and no HR contact who can act (Neil, Oct 16 - "HR and the
    # Global Admins decide when there is no manager").
    if _is_global_admin(db, me):
        mine |= {r.employee_email for r in db.query(TimesheetReview)
                 .filter(TimesheetReview.status == "with_manager").all()
                 if not manager_of(db, r.employee_email)}
    # ...and, while an approver delegation names `reviewer`, the delegator's
    # people (approval_delegation.delegated_people - never further: no chains).
    import approval_delegation
    mine |= set(approval_delegation.delegated_people(db, me))
    if mine:
        seen = {r.id for r in rows}
        rows += [r for r in db.query(TimesheetReview)
                 .filter(TimesheetReview.status == "with_manager",
                         TimesheetReview.employee_email.in_(sorted(mine))).all() if r.id not in seen]
    rows = [r for r in rows if r.employee_email != me]          # never their own
    rows = [r for r in rows if not outside_review(db, r.employee_email, end=r.period_end)]
    # ...and never one that can no longer be decided (stale_reason) - the sweep
    # retires it, but the list must not wait for the sweep (Oct 22).
    rows = [r for r in rows if not stale_reason(db, r, launch=False)]
    return sorted(rows, key=lambda r: (r.updated_at or "", r.period_start))


# A review in review (with the manager or back with the employee) that nobody
# can finish any more is RETIRED, with the reason logged as a round (Neil, Oct
# 22 2026: Sagar's September time sheet, submitted 09/28 under the old rules,
# sat on Time Sheets to Review for weeks - Approve blocked by 11 missing
# punches on a period that predates the review launch, and no way to clear
# it). Only waiting_on listed it - not_reviewed already skipped those periods.
# A retired review is out of ACTIVE, so it no longer locks the period either
# (review_covering / guard_edit). Nothing is deleted.
RETIRED = "retired"


def stale_reason(db: Session, r: TimesheetReview, *, launch: bool = True) -> str:
    """Why this review can never be decided, in plain words; '' while it can.
    `launch`: also retire one whose period ended before REVIEW_LAUNCH (signed
    off the old way) - the sweep does, waiting_on does not need to."""
    if r.status not in ("with_manager", "with_employee"):
        return ""
    email = r.employee_email
    if launch and (r.period_end or "") < REVIEW_LAUNCH:
        return (f"Submitted before time sheet review began on {us_date(REVIEW_LAUNCH)} - "
                "periods before then were signed off the old way.")
    if _tc()._finalized_row(db, email, r.period_start, r.period_end):
        return "The pay period was finalized on the payroll screen."
    from routers.timeclock import is_time_tracking_exempt
    if is_time_tracking_exempt(db, email):
        return f"{display_name(db, email)} is exempt from time tracking now."
    # The pay type changed (salaried month <-> hourly two weeks): the period
    # is no longer on their time sheet, so its panel can never be opened and
    # a resubmit lands on a different period.
    start, _end, pay_type = period_for(db, email, r.period_start)
    if start != r.period_start or (r.pay_type and pay_type != r.pay_type):
        return (f"{display_name(db, email)}'s pay schedule changed, so {_label(r)} is no longer "
                "one of their pay periods.")
    return ""


def retire_stale(db: Session) -> int:
    """Retire every review stale_reason gives a reason for (from
    timesheet_alerts' period-close tick). Returns how many; the caller commits."""
    done = 0
    for r in (db.query(TimesheetReview)
              .filter(TimesheetReview.status.in_(("with_manager", "with_employee")))
              .with_for_update().all()):
        why = stale_reason(db, r)
        if not why:
            continue
        r.status = RETIRED
        _round(db, r, by="nexus", action=RETIRED, note=why)
        done += 1
    return done


def can_view_envelope(db: Session, req, user: dict) -> bool:
    """Who may open a signed Time Sheet envelope (Neil, Oct 20 2026 - hotfix:
    "Valinda should be able to see this and Amy should be able to see it as a
    recipient and global admin and HR should be able to see it, but not
    everyone"): its parties (the employee), the manager who approved it, the
    employee's company HR contact, a Full HR grant, and Global Admins. An HR
    Viewer / Editor or an Administrator's role alone does not open one."""
    me = (user.get("email") or "").strip().lower()
    if not me:
        return False
    from sqlalchemy import func
    if db.query(HrSignParty.id).filter(HrSignParty.request_id == req.id,
                                       func.lower(HrSignParty.email) == me).first():
        return True
    r = _for(db, req)
    employee = (r.employee_email if r else "") or ""
    if r is not None and me in {(r.agreed_by or "").lower(), (r.manager_email or "").lower()} - {""}:
        return True
    if employee and me == hr_of(db, employee):
        return True
    from auth import _MODULE_LEVEL_RANK, _module_level, is_global_admin
    if _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"]:
        return True
    return is_global_admin({"email": me}, db)


def _is_global_admin(db: Session, email: str) -> bool:
    from models import NexusRole
    return bool(email) and db.query(NexusRole).filter(NexusRole.email == email,
                                                      NexusRole.role == "owner").first() is not None


def no_approver(db: Session, among: set | None = None) -> set:
    """Active, time-tracked people with nobody to review their timesheet -
    only those in `among` when given (not_reviewed passes the people with
    punches, so the per-person lookups skip everyone else)."""
    from routers.timeclock import is_time_tracking_exempt
    out = set()
    for e in db.query(NexusEmployee).filter(NexusEmployee.status.in_(("active", "onboarding"))).all():
        em = (e.work_email or "").lower()
        if among is not None and em not in among:
            continue
        if em and not manager_of(db, em) and not is_time_tracking_exempt(db, em):
            out.add(em)
    return out


def to_sign(db: Session, signer: str) -> list:
    """Timesheet envelopes waiting on `signer`'s signature right now (their
    turn in Nexus Sign), as rows for the Workday > Time Sheet card (Oct 16).
    Managers reach the People and Documents screens only through an Access
    Group grant, so without one the bell and the email link both landed on
    Access Restricted and the manager could never sign; this card signs in
    place, the same way the employee does on their own timecard."""
    me = (signer or "").lower()
    if not me:
        return []
    out = []
    parties = (db.query(HrSignParty)
               .filter(HrSignParty.email == me, HrSignParty.status.in_(["waiting", "notified", "viewed"])).all())
    for p in parties:
        req = db.query(HrSignRequest).filter(HrSignRequest.id == p.request_id).first()
        if not req or req.status != "pending" or req.current_order != p.ordinal:
            continue
        if (getattr(req, "link_kind", "") or "") != LINK_KIND:
            continue
        r = db.query(TimesheetReview).filter(TimesheetReview.id == req.link_id).first()
        if not r or r.status != "signing":
            continue
        # The employee's own envelope is listed too: their Time Sheet opens on
        # the CURRENT period while the envelope is for the one just closed, so
        # the card signs it in place from any period (Oct 16).
        row = {"id": r.id, "partyId": p.id, "role": p.role_key, "employeeEmail": r.employee_email,
               "name": display_name(db, r.employee_email), "periodStart": r.period_start,
               "periodEnd": r.period_end, "payType": r.pay_type, "agreedAt": r.agreed_at or "",
               "agreedBy": display_name(db, r.agreed_by) if r.agreed_by else ""}
        # CA-rule staff only: the meal and rest break statement their
        # signature confirms, and Report a Missed Break (ca_breaks.py).
        if p.role_key == "employee" and needs_break_attestation(db, r):
            row["breakAttestation"] = break_attestation_state(db, r)
        out.append(row)
    # HR changed an agreed timesheet that was out for signature (Oct 17): its
    # envelope was pulled back, so it has no party yet - without this row the
    # employee had only the one bell to find it by. needsResign: the card
    # sends the fresh envelope (POST /{id}/sign) and opens it.
    for r in db.query(TimesheetReview).filter(TimesheetReview.employee_email == me,
                                              TimesheetReview.status == "approved").all():
        row = {"id": r.id, "partyId": "", "role": "employee", "employeeEmail": r.employee_email,
               "name": display_name(db, r.employee_email), "periodStart": r.period_start,
               "periodEnd": r.period_end, "payType": r.pay_type, "agreedAt": r.agreed_at or "",
               "agreedBy": display_name(db, r.agreed_by) if r.agreed_by else "", "needsResign": True}
        if needs_break_attestation(db, r):
            row["breakAttestation"] = break_attestation_state(db, r)
        out.append(row)
    return sorted(out, key=lambda x: (x["agreedAt"], x["periodStart"]))


def _approve_due(db: Session, email: str, end: str, cache: dict | None = None) -> dict | None:
    """The approval deadline the approver's screens show (Neil, 12/02/2026 -
    timesheet_approve_due is the ONE rule). Managers only: never on a
    payload for the employee themselves."""
    import timesheet_approve_due
    return timesheet_approve_due.deadline(db, email, end, cache)


def queue_row(db: Session, r: TimesheetReview, reader: str = "") -> dict:
    """One line of the reviewer's list: who, which period, the hours as last
    submitted, when, their note, and whether Agree would go through now.
    `reader`: whose list it is (Needs a Look leaves out what they entered)."""
    last = next((e for e in reversed(r.rounds or []) if e.get("action") in ("submitted", "resubmitted")), {})
    blocker = agree_blocker(db, r)
    return {"id": r.id, "employeeEmail": r.employee_email, "name": display_name(db, r.employee_email),
            "periodStart": r.period_start, "periodEnd": r.period_end, "payType": r.pay_type,
            "workedMin": int(last.get("workedMin") or 0), "submittedAt": last.get("at") or r.updated_at or "",
            "resubmitted": last.get("action") == "resubmitted", "note": last.get("note") or "",
            "agreeBlocker": blocker, "notSubmitted": False,
            # Approve All Clean skips it while this says why (Oct 17).
            "reviewFlag": review_flag(db, r.employee_email, r.period_start, r.period_end, blocker,
                                      worked_min=int(last.get("workedMin") or 0) or None, reader=reader),
            # When it must be approved by (timesheet_approve_due, 12/02/2026).
            "approveDue": _approve_due(db, r.employee_email, r.period_end)}


# India was not reviewed in Nexus (Charmi, 11/16/2026: "India employees are
# still not using this module for billing, so approval should not reflect").
# Their closed periods sat on every approver's Time Sheets to Review list, the
# Approvals inbox and the morning briefing as "not submitted". Where a person
# works is ca_breaks.country_of - their People country, else their company's.
#
# India pays from Nexus starting with December 2026 (Neil, 12/08/2026:
# "December will be the first invoiced month"): an India pay period that ENDS
# on or after REVIEW_INDIA_FROM is reviewed and signed like anyone's, and its
# signature drafts the contractor's invoice. A period that ended before it was
# paid outside Nexus - it never asks an approver, and HR closes it out
# (close_out_outside_nexus). REVIEW_INDIA = True reviews every India period,
# whatever its date.
REVIEW_INDIA = False
REVIEW_INDIA_FROM = "2026-12-01"


def in_india(db: Session, email: str, emp=None) -> bool:
    """Where the person works: their People country, else their company's."""
    import ca_breaks
    em = (email or "").lower()
    return (ca_breaks.country_of(db, em, emp) if emp is not None else ca_breaks.country_of(db, em)) == "IN"


def outside_review(db: Session, email: str, emp=None, end: str = "") -> bool:
    """True when a time sheet is not reviewed in Nexus: the person works in
    India and the period (`end`, its last day) ended before REVIEW_INDIA_FROM.
    With no `end` it answers for the person - True only while NO India period
    is reviewed - so a caller walking a person's periods asks again for each.
    Their punches, cards and pay stay exactly as they are - only the approval
    lists leave the period out. The date is read first: a period from
    REVIEW_INDIA_FROM on costs no country read."""
    if REVIEW_INDIA:
        return False
    if REVIEW_INDIA_FROM and (not end or end >= REVIEW_INDIA_FROM):
        return False
    return in_india(db, email, emp)


def last_closed_period(db: Session, email: str) -> tuple[str, str, str]:
    """The person's most recent pay period that is already over."""
    return closed_periods(db, email, 1)[0]


# How far back the reviewer's list looks for a closed period nobody reviewed
# (Oct 17): a period missed one cycle must not drop off the list when the next
# one closes - but nothing from before the review + Nexus Sign launch, which
# was signed off the old way.
LOOKBACK_PERIODS = 3
REVIEW_LAUNCH = "2026-10-01"


def _lookback_floor() -> str:
    """The earliest day a period ending on or after REVIEW_LAUNCH can start
    (a month at most, with margin) - read at call time like the launch."""
    from datetime import timedelta
    return (date.fromisoformat(REVIEW_LAUNCH) - timedelta(days=40)).isoformat()


def closed_periods(db: Session, email: str, n: int | None = None) -> list:
    """The person's last `n` pay periods that are over (default
    LOOKBACK_PERIODS, read at call time), newest first."""
    from datetime import timedelta
    s, _e, _pt = period_for(db, email, _tc()._employee_today(db, email))
    out = []
    for _ in range(max(1, LOOKBACK_PERIODS if n is None else n)):
        prev = (date.fromisoformat(s) - timedelta(days=1)).isoformat()
        s, e, pt = period_for(db, email, prev)
        out.append((s, e, pt))
    return out


def not_reviewed(db: Session, reviewer: str) -> list:
    """Oct 16 (Neil): the manager reviews first - the employee need not have
    submitted. So the reviewer's list also has every person they manage (or
    back up) whose last closed period has hours but no review and is not
    finalized: a queue_row-shaped dict with no review id. The last
    LOOKBACK_PERIODS closed periods, so one missed cycle stays on the list;
    a Global Admin also gets the people nobody else can review."""
    import backup_manager
    tc = _tc()
    from routers.timeclock import is_time_tracking_exempt
    me = (reviewer or "").lower()
    # Two bulk reads stand in for three per-person-per-period queries (11/05/2026:
    # ~20 queries a person, 10 s on dev and minutes on prod for a Super
    # Administrator): the days each person punched, and the reviews already
    # there. A period lists only with a punch inside it, and every period that
    # can list ends on or after REVIEW_LAUNCH, so no punch before
    # the floor can matter - a person with none since is skipped untouched.
    floor = _lookback_floor()
    punched: dict = {}
    for em_, ld in (db.query(TimePunch.employee_email, TimePunch.local_date).distinct()
                    .filter(TimePunch.voided == 0, TimePunch.local_date >= floor).all()):
        punched.setdefault(em_, []).append(ld or "")
    reviewed = {(r.employee_email, r.period_start) for r in
                db.query(TimesheetReview.employee_email, TimesheetReview.period_start)
                .filter(TimesheetReview.status != "unlocked", TimesheetReview.period_start >= floor).all()}
    people = set(backup_manager.managed_directly(db, me))
    if _is_global_admin(db, me):
        people |= no_approver(db, among=set(punched))
    # A live approver delegation naming `reviewer` brings the delegator's people.
    import approval_delegation
    people |= set(approval_delegation.delegated_people(db, me))
    out = []
    due_cache: dict = {}
    for em in sorted((people & set(punched)) - {me}):
        emp = _employee(db, em)
        if not emp or (emp.status or "active") not in ("active", "onboarding") or is_time_tracking_exempt(db, em):
            continue
        if outside_review(db, em, emp):
            continue
        for start, end, pay_type in closed_periods(db, em):
            if end < REVIEW_LAUNCH or outside_review(db, em, emp, end):
                break             # newest first: everything older is outside too
            if (em, start) in reviewed:
                continue
            if not any(start <= ld <= end for ld in punched[em]):
                continue
            if tc._finalized_row(db, em, start, end):
                continue
            card = card_for(db, em, start, end, pay_type)
            blocker = approve_blocker(db, em, start, end)
            out.append({"id": "", "employeeEmail": em, "name": display_name(db, em), "periodStart": start,
                        "periodEnd": end, "payType": pay_type,
                        "workedMin": int((card.get("totals") or {}).get("workedMin") or 0),
                        "submittedAt": "", "resubmitted": False, "note": "",
                        "agreeBlocker": blocker, "notSubmitted": True,
                        "reviewFlag": review_flag(db, em, start, end, blocker,
                                                  worked_min=int((card.get("totals") or {}).get("workedMin") or 0),
                                                  reader=me),
                        "approveDue": _approve_due(db, em, end, due_cache)})
    return sorted(out, key=lambda x: (x["periodStart"], x["name"]))


# ── Review actions ───────────────────────────────────────────────────────────

def submit(db: Session, employee_email: str, anchor: str, note: str = "") -> TimesheetReview:
    """Employee: first submission, or a resubmission after it was sent back."""
    email = employee_email.lower()
    # Exempt from time tracking = no timesheet at all (Visesh, 10/02). The
    # exemption is set on the person's role in Settings > Access.
    from routers.timeclock import is_time_tracking_exempt
    if is_time_tracking_exempt(db, email):
        raise HTTPException(400, "You are exempt from time tracking, so there is no time sheet to submit.")
    _tc()._lock_time_sheet(db, email)
    start, end, pay_type = period_for(db, email, anchor)
    r = active_review(db, email, start)
    if r and r.status == "with_manager":
        raise HTTPException(409, "Your time sheet is already with your manager.")
    if r and r.status == "signing":
        raise HTTPException(409, "This time sheet is out for your signature. Sign it, or decline it in "
                                 "Nexus Sign with a reason to send it back to your manager.")
    if r and r.status == "completed":
        raise HTTPException(409, "This time sheet is already signed and finalized.")
    if r and r.status == CORRECTING:
        raise HTTPException(409, "HR is correcting this time sheet. You will be asked to sign it again when "
                                 "they are done.")
    mgr = manager_of(db, email)
    if not mgr:
        raise HTTPException(409, "You have no manager set in Nexus People, so there is nobody to review "
                                 "your time sheet. Ask HR to set your manager.")
    if _tc()._finalized_row(db, email, start, end):
        raise HTTPException(409, "This pay period is already finalized.")
    blocker = submit_blocker(db, email, start, end)
    if blocker:
        raise HTTPException(409, blocker)
    first = r is None
    if r is not None and r.status == "approved":
        # Approved, but the employee does not agree: back to the manager with
        # their note instead of signing (Oct 16).
        r.agreed_fingerprint = ""
    if first:
        r = TimesheetReview(id=str(uuid.uuid4()), employee_email=email, period_start=start, period_end=end,
                            pay_type=pay_type, manager_email=mgr, rounds=[], last_snapshot={},
                            created_at=_now())
        db.add(r)
    r.manager_email = mgr
    r.status = "with_manager"
    _round(db, r, by=email, action="submitted" if first else "resubmitted", note=note, with_changes=True)
    who = display_name(db, email)
    _notify_reviewer(db, r, "Time Sheet to Review",
                     f"{who} {'submitted' if first else 'resubmitted'} their time sheet for {_label(r)}."
                     + (f' "{note.strip()[:200]}"' if (note or "").strip() else ""), email)
    # Its Submit Your Time Sheet bell is done (timesheet_due, 11/12/2026).
    import timesheet_due
    timesheet_due.settle_bells(db, email, start)
    db.commit()
    return r


def send_back(db: Session, r: TimesheetReview, actor: str, note: str) -> TimesheetReview:
    if r.status != "with_manager":
        raise HTTPException(409, "Only a time sheet that is with the manager can be sent back.")
    if not (note or "").strip():
        raise HTTPException(422, "Say what needs changing so they know what to look at.")
    r.status = "with_employee"
    _round(db, r, by=actor, action="sent_back", note=note, with_changes=True)
    import timesheet_approve_due   # off the approver's "due for approval" bell (12/02/2026)
    timesheet_approve_due.settle(db, r.employee_email, r.period_start)
    _notify(db, r.employee_email, "Time Sheet Sent Back",
            f"{display_name(db, actor)} sent your time sheet for {_label(r)} back: \"{note.strip()[:200]}\"", r)
    db.commit()
    return r


def approve(db: Session, r: TimesheetReview, actor: str, note: str = "", *, ip: str = "",
            user_agent: str = "") -> TimesheetReview:
    """The manager's Agree / Review & Approve (Oct 16): "I have looked at this,
    this time is accurate". No signature and no code - a timestamped click,
    logged on the PDF - and it sends the envelope straight to the employee,
    the only signer (Neil's flow); their signature finalizes the period."""
    tc = _tc()
    if r.status != "with_manager":
        raise HTTPException(409, "Only a time sheet waiting on the manager's review can be approved.")
    today = tc._employee_today(db, r.employee_email)
    if today <= r.period_end:
        raise HTTPException(409, f"This period runs to {us_date(r.period_end)}. Approve it after the "
                                 "last day, so every day is in before it is signed.")
    exc = tc._blocking_exceptions(db, r.employee_email, r.period_start, r.period_end)
    if exc:
        if tc._pending_fixes(db, r.employee_email, r.period_start, r.period_end):
            # The employee's fixes are waiting on THIS approver - say so, in the
            # words the panel shows (agree_blocker), not "send it back".
            raise HTTPException(409, {"code": "unresolved_exceptions", "message": agree_blocker(db, r),
                                      "exceptions": exc})
        tc._exceptions_409(exc, can_override=False)   # a review has no override - send it back instead
    blocker = agree_blocker(db, r)
    if blocker:
        raise HTTPException(409, blocker)       # changes still waiting on a decision
    r.agreed_fingerprint = fingerprint(db, r.employee_email, r.period_start, r.period_end)
    # The HR contact no longer signs (Oct 16) - kept on the review for the
    # record and for the finalize notice; a company without one still closes.
    r.agreed_at, r.agreed_by, r.hr_email = _now(), actor.lower(), hr_of(db, r.employee_email)
    _round(db, r, by=actor, action="agreed", note=note, with_changes=True)
    r.sign_request_id = _send_envelope(db, r, actor, ip=ip, user_agent=user_agent)
    r.status = "signing"
    # Approved without a submission: the Submit bell is done (11/12/2026).
    import timesheet_due
    timesheet_due.settle_bells(db, r.employee_email, r.period_start)
    # ...and it is off its approver's "due for approval" bell (12/02/2026).
    import timesheet_approve_due
    timesheet_approve_due.settle(db, r.employee_email, r.period_start)
    db.commit()
    return r


agree = approve     # the name the /agree route and older callers use


def approve_period(db: Session, employee_email: str, anchor: str, actor: str, note: str = "") -> TimesheetReview:
    """Review & Approve straight from the timecard, whether or not the
    employee submitted it (Oct 16: the manager reviews first)."""
    email = (employee_email or "").strip().lower()
    from routers.timeclock import is_time_tracking_exempt
    if is_time_tracking_exempt(db, email):
        raise HTTPException(400, "This person is exempt from time tracking, so there is no time sheet to approve.")
    # Two approvers at once: the second finds the first one's review, never
    # makes another and a second envelope.
    _tc()._lock_time_sheet(db, email)
    start, end, pay_type = period_for(db, email, anchor)
    r = active_review(db, email, start)
    if r is None:
        if _tc()._finalized_row(db, email, start, end):
            raise HTTPException(409, "This pay period is already finalized.")
        r = TimesheetReview(id=str(uuid.uuid4()), employee_email=email, period_start=start, period_end=end,
                            pay_type=pay_type, manager_email=manager_of(db, email) or actor.lower(),
                            rounds=[], last_snapshot={}, status="with_manager", created_at=_now())
        db.add(r)
    elif r.status == "approved":
        raise HTTPException(409, "This time sheet is approved and waiting for the employee to sign HR's changes.")
    elif r.status == "with_employee":
        raise HTTPException(409, "This time sheet is back with the employee for changes.")
    elif r.status in ("signing", "completed"):
        raise HTTPException(409, "This time sheet is already approved and with the employee to sign.")
    elif r.status == CORRECTING:
        raise HTTPException(409, "HR unlocked this time sheet to correct it. Only HR changes it now.")
    return approve(db, r, actor, note)


def employee_approve(db: Session, r: TimesheetReview, actor: str, *, ip: str = "",
                     user_agent: str = "") -> TimesheetReview:
    """The employee signs again after HR changed an approved timesheet that
    was out for their signature (_hr_override pulled that envelope back): a
    fresh envelope of the edited card, the employee its only signer. The
    manager's own approval sends the first envelope (approve)."""
    actor = (actor or "").lower()
    if actor != r.employee_email:
        raise HTTPException(403, "Only the employee signs their own time sheet.")
    if r.status == "signing":
        return r                               # already out - the panel opens it
    if r.status != "approved":
        raise HTTPException(409, "There is nothing for you to sign yet - your manager's approval sends "
                                 "the time sheet to you to sign.")
    r.agreed_fingerprint = fingerprint(db, r.employee_email, r.period_start, r.period_end)
    _round(db, r, by=actor, action="employee_approved")
    r.sign_request_id = _send_envelope(db, r, actor, ip=ip, user_agent=user_agent)
    r.status = "signing"
    db.commit()
    return r


# ── HR finalizes without the employee's signature (Oct 17) ───────────────────

# How long an approved card waits on an ACTIVE employee's signature before HR
# may finalize it without them. Someone who left may be finalized at once.
UNSIGNED_WAIT_DAYS = 3


def _has_left(db: Session, email: str) -> bool:
    emp = _employee(db, email)
    return bool(emp) and (emp.status or "active") not in ("active", "onboarding")


def _waiting_since(r: TimesheetReview) -> str:
    """When the card last went to the employee to sign: the newest approval,
    HR change or re-sign round."""
    for e in reversed(list(r.rounds or [])):
        if e.get("action") in ("agreed", "approved", "hr_edited", "employee_approved", "closed_early"):
            return e.get("at") or ""
    return r.agreed_at or r.updated_at or ""


def finalize_unsigned_blocker(db: Session, email: str, start: str, actor: str) -> str:
    """Why HR's Finalize Without Employee Signature would be refused now, in
    plain words; '' when it would go through."""
    email, actor = (email or "").lower(), (actor or "").lower()
    if not is_hr(db, actor, email):
        return "Only HR can finalize a time sheet without the employee's signature."
    s, e, _pt = period_for(db, email, start)
    if _tc()._finalized_row(db, email, s, e):
        return "This pay period is already finalized."
    r = active_review(db, email, s)
    ce = closed_early_of(r)
    if ce:
        # Closed early (Neil, 12/16/2026): HR closes it off as soon as the
        # paper comes back - no wait, and the period need not be over.
        if r.status not in ("approved", "signing"):
            return "This time sheet is not waiting for a signature."
        # Time punched after it was closed (the 12/17/2026 review): the hours
        # the manager approved are not the hours that would be finalized.
        if r.agreed_fingerprint and fingerprint(db, email, s, e) != r.agreed_fingerprint:
            return ("Time was added after this time sheet was closed early, so it is not what the manager "
                    "approved. Unlock it to add the time, and the manager approves it again.")
        return hours_blocker(db, email, s, e)
    if not _has_left(db, email):
        if not r or r.status not in ("approved", "signing"):
            return ("The manager approves the time sheet first. HR can finalize it without the employee's "
                    "signature only once it has waited for their signature, or once they have left.")
        since = _waiting_since(r)
        try:
            due = datetime.fromisoformat(since.replace("Z", "+00:00")) + timedelta(days=UNSIGNED_WAIT_DAYS)
        except ValueError:
            due = None
        if due is not None:
            if due.tzinfo is None:
                due = due.replace(tzinfo=timezone.utc)
            if datetime.now(timezone.utc) < due:
                return (f"{display_name(db, email)} has until {us_date(due.date().isoformat())} to sign "
                        f"({UNSIGNED_WAIT_DAYS} days after it went to them). After that, or once they "
                        "leave, HR can finalize it without their signature.")
    # The hours themselves must be clean - HR can fix the punches first.
    return approve_blocker(db, email, s, e)


def finalize_unsigned(db: Session, email: str, start: str, actor: str, reason: str) -> TimesheetReview:
    """HR: finalize the period with no employee signature. The envelope (if
    any) is voided, the approval row payroll reads is written - the manager's
    approval when there was one, else HR's - and the period is finalized, with
    the reason on the review's history and on that row."""
    email, actor, reason = (email or "").lower(), (actor or "").lower(), (reason or "").strip()
    if len(reason) < 5:
        raise HTTPException(422, "Say why it is being finalized without the employee's signature.")
    _tc()._lock_time_sheet(db, email)
    blocker = finalize_unsigned_blocker(db, email, start, actor)
    if blocker:
        raise HTTPException(403 if blocker.startswith("Only HR") else 409, blocker)
    s, e, pay_type = period_for(db, email, start)
    r = active_review(db, email, s)
    # Every notice that still asks about this period is done (12/10/2026): the
    # envelope's "Signature Required" bar stayed on the employee's screen after
    # HR finalized it. FIRST, so the finalize's own commit carries it.
    _settle_period_notices(db, email, s, (r.sign_request_id if r is not None else "") or "")
    return _finalize_without_signature(db, email, s, e, pay_type, actor, reason)


# ── HR closes off a card signed on paper (Neil, 12/10/2026) ──────────────────
#
# "HR should be able to disregard and close off a time card signing request
# after a certain period of time under the assumption that the time card was
# signed physically but they should have to confirm that and then close it
# off." The same wait and the same gate as Finalize Without Employee
# Signature (finalize_unsigned_blocker); HR must CONFIRM the paper signature
# (`confirmed`, refused without it), and the record says so in its own words:
# the round is `signed_on_paper`, by HR, the approval row's note names who
# confirmed it. No employee_sign row is written - Nexus holds no evidence of
# the signature, only HR's word, and the history says exactly that. The
# envelope is voided and every notice about the period is settled, like
# finalize_unsigned. A scan in hand goes through Nexus Sign's own paper
# return instead (the envelope then completes with the scan as evidence).

PAPER_REASON = "Signed on paper - confirmed by HR"


def close_signed_on_paper(db: Session, email: str, start: str, actor: str, confirmed: bool,
                          note: str = "") -> TimesheetReview:
    email, actor, note = (email or "").lower(), (actor or "").lower(), (note or "").strip()
    if not confirmed:
        raise HTTPException(422, f"Confirm that {display_name(db, email)} signed this time sheet on paper "
                                 "before closing it off.")
    _tc()._lock_time_sheet(db, email)
    blocker = finalize_unsigned_blocker(db, email, start, actor)
    if blocker:
        raise HTTPException(403 if blocker.startswith("Only HR") else 409, blocker)
    s, e, pay_type = period_for(db, email, start)
    r = active_review(db, email, s)
    _settle_period_notices(db, email, s, (r.sign_request_id if r is not None else "") or "")
    reason = f"{PAPER_REASON}: {note[:300]}" if note else PAPER_REASON
    return _finalize_without_signature(db, email, s, e, pay_type, actor, reason, paper=True)


def _finalize_without_signature(db: Session, email: str, s: str, e: str, pay_type: str, actor: str, reason: str,
                                *, notify_manager: bool = True, paper: bool = False) -> TimesheetReview:
    """The steps of HR's Finalize Without Employee Signature once it may go
    through - shared by finalize_unsigned, close_signed_on_paper and
    close_out_outside_nexus so all leave the same record (Oct 28). `paper`:
    HR confirmed the employee signed on paper - the words say so."""
    r = active_review(db, email, s)
    if r is None:
        r = TimesheetReview(id=str(uuid.uuid4()), employee_email=email, period_start=s, period_end=e,
                            pay_type=pay_type, manager_email=manager_of(db, email) or actor,
                            rounds=[], last_snapshot={}, status="with_manager", created_at=_now())
        db.add(r)
    _void_envelope(db, r, actor, "Signed on paper - confirmed by HR" if paper
                   else "Finalized by HR without the employee's signature")
    tc = _tc()
    worked = int((card_for(db, email, s, e, r.pay_type).get("totals") or {}).get("workedMin") or 0)
    for old in (db.query(TimeApproval)
                .filter(TimeApproval.employee_email == email, TimeApproval.revoked == 0,
                        TimeApproval.period_start == s, TimeApproval.period_end == e,
                        TimeApproval.kind.in_(("employee_sign", "manager"))).all()):
        old.revoked = 1
    approved = r.status in ("approved", "signing") and r.agreed_by
    approver = (r.agreed_by if approved else actor).lower()
    db.add(TimeApproval(id=str(uuid.uuid4()), employee_email=email, period_start=s, period_end=e,
                        worked_min=worked, approved_by=approver,
                        approved_at=(r.agreed_at if approved else "") or _now(), kind="manager",
                        note=(f"Signed on paper - confirmed by {display_name(db, actor)} (HR)" if paper else
                              f"Finalized by {display_name(db, actor)} (HR) without the employee's signature: "
                              f"{reason[:400]}")))
    r.status = "completed"
    _round(db, r, by=actor, action="signed_on_paper" if paper else "finalized_unsigned", note=reason)
    if notify_manager and r.manager_email and r.manager_email not in (actor, email):
        if paper:
            _tc()._hr_notify(db, r.manager_email, "Time Sheet Signed on Paper",
                             f"{display_name(db, actor)} (HR) confirmed {display_name(db, email)} signed their "
                             f"time sheet for {_label(r)} on paper and closed it off for payroll.",
                             action=_reviewer_action(r))
        else:
            # News, not a request: the bell, never the bar across the top (12/10/2026 -
            # a priority notice nobody can act on is a stale one from the start).
            _tc()._hr_notify(db, r.manager_email, "Time Sheet Finalized by HR",
                             f"{display_name(db, actor)} (HR) finalized {display_name(db, email)}'s time sheet "
                             f"for {_label(r)} without their signature: \"{reason[:200]}\"",
                             action=_reviewer_action(r))
    db.flush()
    tc.finalize_timecard(tc.FinalizeIn(email=email, start=s, end=e, allow_exceptions=True),
                         user={"email": actor, "level": 4}, db=db)
    return r


# ── Close a Time Sheet early (Neil, 12/16/2026) ──────────────────────────────
#
# "If an employee leaves or is on suspension and it's mid-pay period ... we
# need to finalize their time card mid period and collect a signature." The
# manager side or HR closes the period on the last day worked, any time and
# for any reason, behind a hold to confirm (a rare, non-standard step). It is
# the manager's approval of the days worked, so it leaves the same record as
# Review & Approve - the round, the fingerprint, agreed_* - plus
# `closed_early` on the review: who, when, why, the last day worked and how it
# is signed. Then, as usual: printed and signed on paper (HR closes it off with
# Signed on Paper as soon as it is back - no wait, the period need not be
# over), sent through Nexus Sign (to the work or the personal email on the
# People record - a leaver may have no work mailbox), or, by HR only,
# finalized now without a signature. The period keeps its own dates on every
# record (payroll, the lock and the unlock read them); the days after the last
# day worked stay empty, and a salaried person is not paid for them
# (timeclock._fixed_card, status after_last_day). HR's Unlock opens the whole
# period again (start_correction ends the early close).

CLOSE_REASONS = {"leaving": "Leaving the company", "suspended": "Suspended", "leave": "Leave of absence"}
CLOSE_HOW = ("paper", "email", "none")


def closed_early_of(r: TimesheetReview | None) -> dict:
    """The review's early close while it stands ({} = none, or HR unlocked it)."""
    ce = dict((r.closed_early or {}) if r is not None else {})
    return ce if ce.get("through") and not ce.get("endedAt") else {}


def closed_through(db: Session, email: str, start: str) -> str:
    """The last day worked of a period closed early, else ''. `start` = the
    period's first day."""
    r = (db.query(TimesheetReview)
         .filter(TimesheetReview.employee_email == (email or "").lower(), TimesheetReview.period_start == start,
                 TimesheetReview.status.in_(ACTIVE + ("completed",)))
         .order_by(TimesheetReview.created_at.desc()).first())
    return closed_early_of(r).get("through", "")


def _punch_days(db: Session, email: str, start: str, end: str) -> list:
    return sorted({d for (d,) in db.query(TimePunch.local_date)
                   .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                           TimePunch.local_date >= start, TimePunch.local_date <= end).distinct().all() if d})


def close_early_options(db: Session, email: str, s: str, e: str, r: TimesheetReview | None,
                        card: dict | None = None) -> dict | None:
    """What the Close & Finalize Early sheet needs, for the manager side or HR
    - or None when the period cannot be closed early now (it is over, it is
    finalized, or it is already approved)."""
    tc = _tc()
    if r is not None and r.status not in ("with_manager", "with_employee"):
        return None
    today = tc._employee_today(db, email)
    if today > e or tc._finalized_row(db, email, s, e):
        return None
    if card is None:
        card = card_for(db, email, s, e, period_for(db, email, s)[2])
    worked = {d: int(m) for d, m in day_minutes(card, (r.pay_type if r else "") or "hourly").items()
              if m and s <= d <= e}
    days = _punch_days(db, email, s, today)
    emp = _employee(db, email)
    return {"today": today, "lastWorked": days[-1] if days else "", "workedThrough": worked,
            "workEmail": email, "personalEmail": ((getattr(emp, "personal_email", "") or "").strip().lower()
                                                  if emp else ""),
            "left": _has_left(db, email)}


def close_early(db: Session, email: str, anchor: str, actor: str, *, through: str, reason: str,
                note: str = "", how: str = "paper", to: str = "", ip: str = "",
                user_agent: str = "") -> TimesheetReview:
    """Close the period on `through` (the last day worked) and approve it.
    The caller checked `actor` is the employee's manager side or HR."""
    from routers.timeclock import is_time_tracking_exempt
    email, actor = (email or "").strip().lower(), (actor or "").strip().lower()
    reason, note, how = (reason or "").strip(), (note or "").strip(), (how or "").strip()
    name = display_name(db, email)
    if actor == email:
        raise HTTPException(403, "You can't close your own time sheet.")
    label = CLOSE_REASONS.get(reason, reason)
    if len(label) < 3:
        raise HTTPException(422, "Say why the time sheet is being closed early.")
    if how not in CLOSE_HOW:
        raise HTTPException(422, "Pick how the time sheet is signed.")
    if how == "none" and not is_hr(db, actor, email):
        raise HTTPException(403, "Only HR can finalize a time sheet without the employee's signature.")
    if is_time_tracking_exempt(db, email):
        raise HTTPException(400, "This person is exempt from time tracking, so there is no time sheet to close.")
    tc = _tc()
    tc._lock_time_sheet(db, email)
    s, e, pay_type = period_for(db, email, anchor)
    if tc._finalized_row(db, email, s, e):
        raise HTTPException(409, "This pay period is already finalized.")
    today = tc._employee_today(db, email)
    if today > e:
        raise HTTPException(409, f"This pay period ended on {us_date(e)}. Review & Approve it as usual.")
    try:
        date.fromisoformat(through or "")
    except ValueError:
        raise HTTPException(422, "Pick the last day worked.")
    if not (s <= through <= today):
        raise HTTPException(422, f"The last day worked must be between {us_date(s)} and {us_date(today)}.")
    later = [d for d in _punch_days(db, email, s, e) if d > through]
    if later:
        raise HTTPException(409, f"{name} has time on {us_date(later[0])}, after {us_date(through)}. Pick that "
                                 "day or later as the last day worked, or remove that time first.")
    if tc._clocked_in_now(db, email):
        raise HTTPException(409, f"{name} is clocked in right now. Clock them out before closing the time sheet.")
    blocker = hours_blocker(db, email, s, e)
    if blocker:
        raise HTTPException(409, blocker)
    r = (db.query(TimesheetReview)
         .filter(TimesheetReview.employee_email == email, TimesheetReview.period_start == s,
                 TimesheetReview.status.in_(ACTIVE + ("completed",)))
         .order_by(TimesheetReview.created_at.desc()).with_for_update().first())
    if r is not None and r.status not in ("with_manager", "with_employee"):
        raise HTTPException(409, "This time sheet is already approved.")
    signer = ""
    if how == "email":
        emp = _employee(db, email)
        allowed = {email, ((getattr(emp, "personal_email", "") or "").strip().lower() if emp else "")} - {""}
        signer = (to or email).strip().lower()
        if signer not in allowed:
            raise HTTPException(422, "Send it to the work email or the personal email on their People record.")
    if r is None:
        r = TimesheetReview(id=str(uuid.uuid4()), employee_email=email, period_start=s, period_end=e,
                            pay_type=pay_type, manager_email=manager_of(db, email) or actor,
                            rounds=[], last_snapshot={}, status="with_manager", created_at=_now())
        db.add(r)
    r.agreed_fingerprint = fingerprint(db, email, s, e)
    r.agreed_at, r.agreed_by, r.hr_email = _now(), actor, hr_of(db, email)
    r.closed_early = {"by": actor, "at": r.agreed_at, "reason": label[:200], "through": through, "how": how,
                      "sentTo": signer, "note": note[:500]}
    _round(db, r, by=actor, action="closed_early",
           note=f"{label[:200]} - last day worked {us_date(through)}" + (f". {note[:300]}" if note else ""),
           with_changes=True, extra={"through": through, "how": how})
    import timesheet_due
    timesheet_due.settle_bells(db, email, s)
    import timesheet_approve_due
    timesheet_approve_due.settle(db, email, s)
    if how == "none":
        r.status = "signing"
        db.flush()
        _settle_period_notices(db, email, s, "")
        return _finalize_without_signature(
            db, email, s, e, r.pay_type, actor,
            f"Closed early - {label[:200]}, last day worked {us_date(through)}" + (f". {note[:200]}" if note else ""))
    if how == "email":
        r.sign_request_id = _send_envelope(
            db, r, actor, ip=ip, user_agent=user_agent, signer=signer,
            message=f"Please review and sign your time sheet for {us_date(s)} - {us_date(through)}, "
                    "your last day worked in this pay period.")
    r.status = "signing"
    _tell_closed_early(db, r, actor)
    db.commit()
    return r


def _tell_closed_early(db: Session, r: TimesheetReview, actor: str) -> None:
    """News, not a request: HR hears when a manager closes one early (HR
    closes off the paper copy), the manager hears when HR does."""
    ce, email = closed_early_of(r), r.employee_email
    how = (f"Waiting for the signed paper copy - close it off with Signed on Paper once it is back."
           if ce.get("how") == "paper" else f"Sent for signature to {ce.get('sentTo') or email}.")
    body = (f"{display_name(db, actor)} closed {display_name(db, email)}'s time sheet for {_label(r)} early "
            f"({ce.get('reason', '')}), last day worked {us_date(ce.get('through', ''))}. {how}")
    if is_hr(db, actor, email):
        to = {(r.manager_email or "").lower()}
    else:
        to = {hr_of(db, email)} | {(r.hr_email or "").lower()}
    for who in to - {"", actor, email}:
        _tc()._hr_notify(db, who, "Time Sheet Closed Early", body, action=_reviewer_action(r))


def after_live_punch(db: Session, email: str, local_date: str) -> None:
    """A punch on a day after a closed-early Time Sheet's last day worked: it
    is recorded (a punch is never refused), and HR and the manager hear once."""
    email = (email or "").lower()
    r = (db.query(TimesheetReview)
         .filter(TimesheetReview.employee_email == email, TimesheetReview.period_start <= local_date,
                 TimesheetReview.period_end >= local_date, TimesheetReview.status.in_(ACTIVE + ("completed",)))
         .order_by(TimesheetReview.created_at.desc()).first())
    ce = closed_early_of(r)
    if not ce or local_date <= ce["through"] or ce.get("punchedAfter"):
        return
    r.closed_early = {**(r.closed_early or {}), "punchedAfter": local_date}
    told = {hr_of(db, email), (r.manager_email or "").lower()}
    if r.status in ("approved", "signing"):
        # Not final yet: a change after approval, like any other (the
        # 12/17/2026 review - the hourly card counts every punch, so the hours
        # approved were no longer the hours to be paid). The whole period is
        # open again and goes back to the manager, who closes it again on the
        # new last day worked or approves it as usual; reopen tells them.
        r.closed_early = {**r.closed_early, "endedAt": _now(), "endedBy": email}
        reopen(db, r, email, f"clocked in on {us_date(local_date)}, after the last day worked,")
        told.discard((r.manager_email or "").lower())
        body = (f"{display_name(db, email)} clocked in on {us_date(local_date)}, after the last day worked on their "
                f"time sheet for {_label(r)}, which was closed early. It is open again and back with the manager.")
    else:
        body = (f"{display_name(db, email)} clocked in on {us_date(local_date)}, after the last day worked on their "
                f"time sheet for {_label(r)}, which was closed early. HR can unlock it to add the time.")
    for who in told - {"", email}:
        _tc()._hr_notify(db, who, "Time After a Closed Time Sheet", body, action=_reviewer_action(r))


# ── Pay periods paid outside Nexus (Charmi, 10/27 call item 10) ──────────────
#
# "That payroll was done in SwipeClock before the team used Nexus ... why is
# this notification still popping up?" Periods that ENDED before 10/04/2026
# (the first period Nexus ran) were paid from SwipeClock, yet their Nexus
# review, its old company-signed envelope and the not-reviewed list kept
# asking people every morning. HR closes them out through the finalize-with-
# reason path above - the same envelope void, approval row, review history
# and lock - with the reason below; the signature step itself is untouched
# for every period from 10/04/2026 on. The manager gets no "Finalized by HR"
# notice for these (a bulk close-out would put dozens on the bar), and the
# priority notices that pointed at the period are marked done so the bar
# clears too. Run by closeout_swipeclock_periods.py, never on its own.

OUTSIDE_NEXUS_BEFORE = "2026-10-04"
OUTSIDE_NEXUS_REASON = "Processed in SwipeClock before Nexus"

# India (Neil, 12/08/2026): the India team was paid outside Nexus through
# November 2026 and "December will be the first invoiced month". Their pay
# periods that ended before REVIEW_INDIA_FROM close out the same way, with the
# reason below, and from that date on their time sheets are reviewed and
# signed (outside_review) - one date, so no India period is ever both.
# Run by closeout_india_periods.py, never on its own.
INDIA_OUTSIDE_NEXUS_REASON = "Paid outside Nexus"


def outside_nexus_before(db: Session, email: str) -> str:
    """The day a person's pay periods started going through review and
    signature: one that ENDED before it was paid outside Nexus and may be
    closed out. 10/04/2026 for everyone; REVIEW_INDIA_FROM for someone who
    works in India."""
    if REVIEW_INDIA_FROM > OUTSIDE_NEXUS_BEFORE and not REVIEW_INDIA and in_india(db, email):
        return REVIEW_INDIA_FROM
    return OUTSIDE_NEXUS_BEFORE


def close_out_outside_nexus(db: Session, email: str, start: str, actor: str,
                            reason: str = "") -> TimesheetReview | None:
    """HR: close out one person's pay period that was paid outside Nexus.
    None when it is already finalized. Refuses a period ending on or after
    the person's outside_nexus_before, and anyone but HR, in plain words.
    `reason` defaults to the SwipeClock one for a period that ended before
    OUTSIDE_NEXUS_BEFORE, else to India's."""
    email, actor, reason = (email or "").lower(), (actor or "").lower(), (reason or "").strip()
    if not is_hr(db, actor, email):
        raise HTTPException(403, "Only HR can close out a time sheet without the employee's signature.")
    s, e, pay_type = period_for(db, email, start)
    reason = reason or (OUTSIDE_NEXUS_REASON if e < OUTSIDE_NEXUS_BEFORE else INDIA_OUTSIDE_NEXUS_REASON)
    if len(reason) < 5:
        raise HTTPException(422, "Say why it is being closed out.")
    cutoff = outside_nexus_before(db, email)
    if e >= cutoff:
        raise HTTPException(409, f"Only pay periods that ended before {us_date(cutoff)} were paid outside "
                                 f"Nexus - {us_date(s)} - {us_date(e)} goes through review and signature as usual.")
    if _tc()._finalized_row(db, email, s, e):
        return None
    r = active_review(db, email, s)
    sign_id = (r.sign_request_id if r is not None else "") or ""
    # Housekeeping, not news: no Workflows event for the old periods (Charmi
    # 10/28 review - "time sheet changed" would fire once per period). The
    # review's rounds, the approval note and the voided envelope's log stay.
    # Notices FIRST (Backend Tester, 10/29): Time Clock's finalize commits at
    # its end, so the cleanup goes out in that same commit. A failure in
    # either step leaves the period unfinalized with its notices open, and it
    # stays on the close-out list for a retry - never finalized with its old
    # notices still asking (a retry skipped it as already finalized). The
    # finalize itself adds no notice the cleanup would catch.
    # No contractor invoice either (12/08/2026): a period paid outside Nexus
    # was billed outside Nexus - the finalize drafts nothing and bells nobody.
    import workflows
    from routers import contractor_invoices
    with workflows.quiet(), contractor_invoices.no_draft():
        _settle_period_notices(db, email, s, sign_id)
        r = _finalize_without_signature(db, email, s, e, pay_type, actor, reason, notify_manager=False)
        db.flush()
    return r


def _settle_period_notices(db: Session, email: str, start: str, sign_request_id: str) -> int:
    """Mark done the open notices about one person's period: the old
    envelope's "Signature Required" (ref_id - a bell, not always the bar) and
    the review / sign notices whose action opens that card. Kept in the bell
    like any handled notice."""
    from sqlalchemy import or_
    from models import NexusNotification
    n = 0
    near = [NexusNotification.action.ilike(f"%{email}%")] + ([NexusNotification.ref_id == sign_request_id] if sign_request_id else [])
    for row in db.query(NexusNotification).filter(or_(NexusNotification.actioned == False,  # noqa: E712
                                                      NexusNotification.actioned.is_(None)),
                                                  or_(*near)).all():
        hit = bool(sign_request_id) and row.ref_id == sign_request_id
        if not hit and row.action:
            try:
                a = json.loads(row.action)
            except (TypeError, ValueError):
                a = {}
            if isinstance(a, dict):
                who = (a.get("timecard") or a.get("email") or "").lower()
                hit = who == email and a.get("start") == start
        if hit:
            import bell_settle
            bell_settle.close(row)
            n += 1
    return n


# ── HR corrects a finalized period (Neil, Oct 22 2026) ───────────────────────
#
# "HR should always be able to unlock and modify ... but requires re signing
# if already signed. Employee must accept the changes, legally, always. ...
# HR/Global Admin only - supervisor shouldn't be the one making a change like
# that." Unlock (timeclock.unfinalize_timecard, is_hr) puts the review in
# CORRECTING: only HR changes the hours (guard_edit). Then either
#   - nothing changed: Re-lock, no new signature (relock), or
#   - Send to Employee to Sign: one envelope of the corrected card (send_correction);
#     their signature finalizes it (on_completed), a decline brings it back
#     to HR, and one not signed UNSIGNED_WAIT_DAYS after it was sent is
#     accepted as sent (accept_unsigned_corrections, from timesheet_alerts'
#     half-hourly loop) - the envelope and the notice tell them the date.
# The manager is told at the unlock and when it is final again.

def in_correction(r: TimesheetReview | None) -> bool:
    """An unlock round with nothing after it that finalized the period again."""
    for e in reversed(list((r.rounds if r is not None else None) or [])):
        a = e.get("action")
        if a == "unlocked":
            return True
        if a in _CORRECTION_ENDS:
            return False
    return False


def _unlock_round(r: TimesheetReview) -> dict:
    return next((e for e in reversed(list(r.rounds or [])) if e.get("action") == "unlocked"), {})


def _sent_round(r: TimesheetReview) -> dict:
    return next((e for e in reversed(list(r.rounds or [])) if e.get("action") == "correction_sent"), {})


def accept_by(r: TimesheetReview) -> str:
    """The day a corrected card out for signature is accepted on its own ('' = none)."""
    at = _sent_round(r).get("at") or ""
    try:
        return (datetime.fromisoformat(at.replace("Z", "+00:00")) + timedelta(days=UNSIGNED_WAIT_DAYS)).isoformat()
    except ValueError:
        return ""


def _notify_correction_hr(db: Session, r: TimesheetReview, title: str, body: str) -> None:
    """Whoever unlocked it, else the company's HR contact."""
    to = (_unlock_round(r).get("by") or hr_of(db, r.employee_email) or "").lower()
    if to and to != r.employee_email:
        _notify(db, to, title, body, r)


def _tell_manager(db: Session, r: TimesheetReview, actor: str, title: str, body: str) -> None:
    m = (r.manager_email or manager_of(db, r.employee_email) or "").lower()
    if m and m not in (actor, r.employee_email):
        _notify(db, m, title, body, r)


def _hr_only(db: Session, r: TimesheetReview, actor: str) -> None:
    if not is_hr(db, actor, r.employee_email):
        raise HTTPException(403, "Only HR or a Super Administrator can do this.")
    if r.status != CORRECTING:
        raise HTTPException(409, "This time sheet is not unlocked for corrections.")


def start_correction(db: Session, email: str, start: str, end: str, actor: str, reason: str,
                     locked: dict | None = None) -> TimesheetReview:
    """Called by the unlock, after the final row is revoked: the review is
    HR's to correct, holding the fingerprint of the version that was locked and
    its hours and pay (`locked`: pay_figures, read before the revoke)."""
    email, actor = email.lower(), actor.lower()
    r = active_review(db, email, start)
    if r is None or r.status not in ("completed", CORRECTING):
        # Finalized another way (the legacy Finalize button): a review to hold the correction.
        _s, _e, pay_type = period_for(db, email, start)
        r = TimesheetReview(id=str(uuid.uuid4()), employee_email=email, period_start=start, period_end=end,
                            pay_type=pay_type, manager_email=manager_of(db, email) or actor,
                            rounds=[], last_snapshot={}, status=CORRECTING, created_at=_now())
        db.add(r)
    r.status = CORRECTING
    if closed_early_of(r):
        # The whole period is open again (a suspended person back at work).
        r.closed_early = {**(r.closed_early or {}), "endedAt": _now(), "endedBy": actor}
    _round(db, r, by=actor, action="unlocked", note=reason,
           extra={"lockedFingerprint": fingerprint(db, email, start, end), "signedEnvelope": r.sign_request_id or "",
                  "lockedFigures": locked or {}})
    who = display_name(db, actor)
    _notify(db, email, "Time Sheet Unlocked by HR",
            f"{who} (HR) unlocked your time sheet for {_label(r)} to correct it: \"{reason[:200]}\". When HR is "
            "done you will be asked to review and sign it again.", r)
    _tell_manager(db, r, actor, "Time Sheet Unlocked by HR",
                  f"{who} (HR) unlocked {display_name(db, email)}'s time sheet for {_label(r)} to correct it: "
                  f"\"{reason[:200]}\". Only HR changes it now; {display_name(db, email)} signs it again.")
    return r


def correction_changed(db: Session, r: TimesheetReview) -> bool:
    """Would locking it now record anything but what was signed? The punches,
    and the hours and pay they come to: a pay setting or a rate changed since
    asks for a new signature too (Neil, Oct 22: "requires re signing")."""
    was = _unlock_round(r)
    if fingerprint(db, r.employee_email, r.period_start, r.period_end) != was.get("lockedFingerprint"):
        return True
    locked = was.get("lockedFigures") or {}
    if not locked:
        return False         # unlocked before the figures were kept
    now = pay_figures(db, r.employee_email, r.period_start, r.period_end)
    return bool(totals_drift(locked, now)) or abs(float(locked.get("pay") or 0) - now["pay"]) > 0.005


def relock(db: Session, r: TimesheetReview, actor: str) -> TimesheetReview:
    """Unlocked, nothing changed: locked again with no new signature - the
    signed copy still describes this exact card (Pranshu, Oct 22)."""
    actor = (actor or "").lower()
    _hr_only(db, r, actor)
    if correction_changed(db, r):
        raise HTTPException(409, f"The time sheet changed since it was unlocked, so "
                                 f"{display_name(db, r.employee_email)} must sign the corrected version. "
                                 "Use Send to Employee to Sign.")
    r.status = "completed"
    _round(db, r, by=actor, action="relocked")
    db.flush()
    tc = _tc()
    tc.finalize_timecard(tc.FinalizeIn(email=r.employee_email, start=r.period_start, end=r.period_end,
                                       allow_exceptions=True), user={"email": actor, "level": 4}, db=db)
    msg = (f"{display_name(db, actor)} (HR) locked {display_name(db, r.employee_email)}'s time sheet for "
           f"{_label(r)} again without changes - the signed copy stands.")
    _notify(db, r.employee_email, "Time Sheet Locked Again", msg, r)
    _tell_manager(db, r, actor, "Time Sheet Locked Again", msg)
    return r


def send_correction(db: Session, r: TimesheetReview, actor: str, *, ip: str = "",
                    user_agent: str = "") -> TimesheetReview:
    """HR is done: the corrected card goes to the employee, its only signer.
    The earlier signature no longer covers these hours, so its sign-off row
    is revoked (the signed copy stays in Documents / Egnyte as the record)."""
    actor = (actor or "").lower()
    _hr_only(db, r, actor)
    if not correction_changed(db, r):
        raise HTTPException(409, "Nothing on the time sheet changed since it was unlocked. Use Re-lock instead - "
                                 "no new signature is needed.")
    blocker = approve_blocker(db, r.employee_email, r.period_start, r.period_end)
    if blocker:
        raise HTTPException(409, blocker)
    for old in (db.query(TimeApproval)
                .filter(TimeApproval.employee_email == r.employee_email, TimeApproval.revoked == 0,
                        TimeApproval.period_start == r.period_start, TimeApproval.period_end == r.period_end,
                        TimeApproval.kind == "employee_sign").all()):
        old.revoked, old.revoked_by = 1, actor
    r.agreed_fingerprint = fingerprint(db, r.employee_email, r.period_start, r.period_end)
    _round(db, r, by=actor, action="correction_sent", note=_unlock_round(r).get("note", ""))
    due = us_date(accept_by(r)[:10])
    r.sign_request_id = _send_envelope(
        db, r, actor, ip=ip, user_agent=user_agent,
        message=(f"HR corrected your time sheet for {_label(r)}. Please review and sign it. If you do not sign "
                 f"or decline it by {due}, the corrected time sheet is accepted as sent."))
    r.status = "signing"
    _notify(db, r.employee_email, "Corrected Time Sheet to Sign",
            f"{display_name(db, actor)} (HR) corrected your time sheet for {_label(r)}. Review it and sign it, or "
            f"decline it with what is wrong. If you do neither by {due}, it is accepted as sent.", r)
    return r


def accept_unsigned_corrections(db: Session, now_utc: datetime | None = None) -> int:
    """A corrected card not signed or declined UNSIGNED_WAIT_DAYS after it was
    sent is accepted as sent (Pranshu, Oct 22) - unless its totals moved
    since, which sends it back to HR like a signature would. Returns how many."""
    now_utc = now_utc or datetime.now(timezone.utc)
    done = 0
    for r in db.query(TimesheetReview).filter(TimesheetReview.status == "signing").all():
        if not in_correction(r):
            continue
        due = accept_by(r)
        try:
            due_at = datetime.fromisoformat(due)
        except ValueError:
            continue
        if due_at.tzinfo is None:
            due_at = due_at.replace(tzinfo=timezone.utc)
        if now_utc < due_at:
            continue
        _tc()._lock_time_sheet(db, r.employee_email)
        db.refresh(r)
        if r.status != "signing":
            continue         # signed or declined while this waited
        card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
        sent = next((e.get("signed") for e in reversed(r.rounds or []) if e.get("envelope") == r.sign_request_id), None)
        if sent:
            now = signed_totals(card, r.pay_type)
            now["payType"] = period_for(db, r.employee_email, r.period_start)[2]
            drift = totals_drift(sent, now)
            if drift:
                req = db.query(HrSignRequest).filter(HrSignRequest.id == r.sign_request_id).first()
                if req is not None:
                    _reopen_totals_changed(db, r, req, drift)
                continue
        by = (_sent_round(r).get("by") or hr_of(db, r.employee_email) or "").lower()
        _void_envelope(db, r, "Nexus", f"Not signed within {UNSIGNED_WAIT_DAYS} days - accepted as sent")
        r.status = "completed"
        _round(db, r, by=by, action="auto_accepted")
        db.flush()
        tc = _tc()
        tc.finalize_timecard(tc.FinalizeIn(email=r.employee_email, start=r.period_start, end=r.period_end,
                                           allow_exceptions=True), user={"email": by, "level": 4}, db=db)
        who = display_name(db, r.employee_email)
        msg = (f"{who}'s corrected time sheet for {_label(r)} was not signed within {UNSIGNED_WAIT_DAYS} days, "
               "so it was accepted as sent and finalized for payroll.")
        _notify(db, r.employee_email, "Corrected Time Sheet Accepted",
                f"You did not sign or decline your corrected time sheet for {_label(r)} within "
                f"{UNSIGNED_WAIT_DAYS} days, so it was accepted as sent and finalized for payroll.", r)
        _notify_correction_hr(db, r, "Corrected Time Sheet Accepted", msg)
        _tell_manager(db, r, by, "Corrected Time Sheet Accepted", msg)
        done += 1
    return done


# ── The document and the envelope ────────────────────────────────────────────

# What the employee attests to by signing, printed just above their signature
# line as one paragraph (Charmi, Oct 1 - the paper time sheet; Pranshu, Oct 20
# - "in this pay period"). California staff (needs_break_attestation) read
# BREAK_STATEMENT and INJURY_STATEMENT after it (Neil, 12/01/2026: "It should
# be California only"); everyone else reads EMPLOYEE_ATTESTATION alone.
EMPLOYEE_ATTESTATION = ("By execution and signature of this time sheet, I agree I have reviewed this "
                        "time sheet, and agree in this pay period that the hours stated are accurate and correct.")
INJURY_STATEMENT = ("I did not suffer any work-related injury or illness during this pay period that I "
                    "have not already reported to my supervisor.")


def attestation_text(ca: bool) -> str:
    """The whole statement above the employee's signature line."""
    return " ".join([EMPLOYEE_ATTESTATION, BREAK_STATEMENT, INJURY_STATEMENT] if ca else [EMPLOYEE_ATTESTATION])


def _sig_fields(spot: dict) -> list:
    """The employee's signature and date fields, where build_pdf drew their
    lines (`spot`: page + normalized boxes from timesheet_pdf), plus the
    signing date in the Approval History's last row (Oct 20) - Nexus Sign
    stamps every date field with the day they sign."""
    role = ROLES[0][0]      # only the employee signs
    out = [{"id": f"{role}_{kind}", "role": role, "type": kind, "page": spot["page"],
            **dict(zip(("x", "y", "w", "h"), spot[kind])), "required": True} for kind in ("sign", "date")]
    h = spot.get("history")
    if h:
        out.append({"id": f"{role}_history_date", "role": role, "type": "date", "page": h["page"],
                    **dict(zip(("x", "y", "w", "h"), h["box"])), "required": True})
    return out


def _minutes_between(a: str, b: str) -> int:
    try:
        ta = datetime.fromisoformat(a.replace("Z", "+00:00")[:19])
        tb = datetime.fromisoformat(b.replace("Z", "+00:00")[:19])
    except (AttributeError, ValueError):
        return 0
    return max(0, round((tb - ta).total_seconds() / 60))


def punch_pairs(seg: dict) -> list:
    """A shift as SwipeClock punch pairs (Charmi / Visesh, Oct 20) - the same
    rows the Time Sheet screen draws (PayrollTimecard workStretches): one row
    per stretch of work, In = the clock-in or a break end, Out = a break start
    or the clock-out, with the break between. DISPLAY ONLY: the rows' minutes
    add up to the shift's paid seg["workedMin"] exactly (rounding and a paid
    rest break land on the last complete row). Items:
      {"kind": "work", "in", "inId", "out", "outId", "min"}
      {"kind": "break", "start", "startId", "end", "endId", "min", "implicit", "paidMin"}
      {"kind": "auto", "min"}     an auto-deducted lunch (no break punched)"""
    brks = (seg.get("breaks") or []) if seg.get("in") else []
    if not brks:
        out = [{"kind": "work", "in": seg.get("in") or "", "inId": seg.get("inId") or "",
                "out": seg.get("out") or "", "outId": seg.get("outId") or "", "min": int(seg.get("workedMin") or 0)}]
        if int(seg.get("deductedMin") or 0) > 0:
            out.append({"kind": "auto", "min": int(seg["deductedMin"])})
        return out
    pts = [(seg.get("in") or "", seg.get("inR") or seg.get("in") or "", seg.get("inId") or "", None)]
    for b in brks:
        pts.append((b.get("start") or "", b.get("start") or "", b.get("startId") or "", b))
        end = "" if b.get("implicit") else (b.get("end") or "")
        pts.append((end, end, "" if b.get("implicit") else (b.get("endId") or ""), None))
    pts.append((seg.get("out") or "", seg.get("outR") or seg.get("out") or "", seg.get("outId") or "", None))
    work = []
    for i in range(0, len(pts), 2):
        a, b = pts[i], pts[i + 1]
        work.append({"kind": "work", "in": a[0], "inId": a[2], "out": b[0], "outId": b[2],
                     "min": _minutes_between(a[1], b[1]) if (a[0] and b[0]) else 0, "_brk": b[3]})
    paid = max(0, int(seg.get("workedMin") or 0))
    if not paid:
        for w in work:
            w["min"] = 0
    else:
        diff = paid - sum(w["min"] for w in work)
        for w in reversed(work):
            if diff == 0:
                break
            if not (w["in"] and w["out"]):
                continue
            nv = max(0, w["min"] + diff)
            diff -= nv - w["min"]
            w["min"] = nv
    items = []
    for w in work:
        brk = w.pop("_brk")
        items.append(w)
        if brk:
            items.append({"kind": "break", "start": brk.get("start") or "", "startId": brk.get("startId") or "",
                          "end": brk.get("end") or "", "endId": brk.get("endId") or "",
                          "min": int(brk.get("min") or 0), "implicit": bool(brk.get("implicit")),
                          "paidMin": int(brk.get("paidMin") or 0)})
    return items


def build_pdf(db: Session, r: TimesheetReview, card: dict | None = None, paper_by: str = "") -> tuple[bytes, dict]:
    """The agreed timesheet as a PDF (timesheet_pdf, landscape): page 1 the
    Time Sheet screen's grid and totals, page 2 the attestation, the
    employee's signature and the Approval History. Returns (bytes, spot) -
    where the signature landed, for _sig_fields.
    `card`: the computed card to print (_send_envelope freezes its totals).
    `paper_by`: HR printing it to be signed on paper (paper_pdf) - every
    note on the card prints, the manager / HR day notes included."""
    if card is None:
        card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
    emp = _employee(db, r.employee_email)
    ent = db.query(HrEntity).filter(HrEntity.id == (emp.company if emp else "")).first() if emp else None
    # Every punch prints in the zone it was recorded in (its own tz_offset_min),
    # not the zone of the person's latest punch: a period agreed after the US
    # DST change would otherwise show every clock time an hour off (Oct 16).
    # Through the day AFTER the period: an overnight shift that starts on the
    # last day clocks out with local_date = end + 1 and still prints here.
    _end_nx = (date.fromisoformat(r.period_end) + timedelta(days=1)).isoformat()
    _rows = (db.query(TimePunch).filter(TimePunch.employee_email == r.employee_email,
                                        TimePunch.local_date >= r.period_start,
                                        TimePunch.local_date <= _end_nx).all())
    offsets = {p.id: (p.tz_offset_min or 0) for p in _rows}
    last = (db.query(TimePunch).filter(TimePunch.employee_email == r.employee_email)
            .order_by(TimePunch.at.desc()).first())
    default_offset = (last.tz_offset_min or 0) if last else 0
    offset = default_offset      # the approval log's times

    def local_time(iso: str, punch_id: str = "") -> str:
        if not iso:
            return "-"
        try:
            t = datetime.fromisoformat(iso.replace("Z", "+00:00")[:19])
        except ValueError:
            return "-"
        from datetime import timedelta
        t = t - timedelta(minutes=offsets.get(punch_id, default_offset))
        return t.strftime("%I:%M %p").lstrip("0")

    import timesheet_pdf
    import re as _re
    # The Time Sheet screen's grid in SwipeClock's layout on page 1, the
    # signature and Approval History on page 2 (Charmi, Oct 20 2026) -
    # timesheet_pdf. The header names the company the person is set up in.
    ca = needs_break_attestation(db, r)
    import time_off_marks
    card = {**card, "outMarks": time_off_marks.by_day(db, r.employee_email, r.period_start, r.period_end)}
    return timesheet_pdf.render(card, {
        "start": r.period_start, "end": r.period_end, "pay_type": r.pay_type,
        "entity": (ent.name if ent else "") or "", "name": display_name(db, r.employee_email),
        "code": (getattr(emp, "employee_code", "") or "") if emp else "",
        "dept": card.get("dept") or ((emp.department or "") if emp else ""), "period": _label(r),
        "kind": ("Salaried (bi-weekly)" if card.get("periodKind") == "biweekly" else "Salaried (monthly)")
                if r.pay_type == "fixed" else "Hourly (bi-weekly)",
        "generated": us_datetime(_now(), offset),
        # The employee is the signer: their own note only, never the manager / HR one.
        "notes": _tc()._timecard_notes(db, r.employee_email, r.period_start, r.period_end, own=not paper_by),
        "paper_note": (f"Printed by {display_name(db, paper_by)} on {us_datetime(_now(), offset)} "
                       "to be signed on paper - not through Nexus Sign.") if paper_by else "",
        "punch_meta": card.get("punchMeta") or {}, "time": local_time, "us_date": us_date,
        "names_in": lambda s: _re.sub(r"[\w.+-]+@[\w-]+(\.[\w-]+)+", lambda m: display_name(db, m.group(0)), s),
        # CA-rule staff (Neil, Oct 18 2026): no separate question - the meal and
        # rest break statement is boxed with the attestation just above the
        # signature, so signing confirms it (on_progress records it). A missed
        # break is reported instead of signing (claim_breaks).
        "attestation": [attestation_text(ca)],
        "sign_note": ["A missed meal or rest break is reported instead of signing: the time sheet goes back "
                      "to the manager, who adds the premium pay."] if ca and can_report_breaks(db, r) else [],
        # Every step with who and when (Oct 16, Neil: "manager Sahil approved
        # Jackson's time card on this time at this date"; Oct 20, Charmi: the
        # whole history - employee, manager, HR - in one place).
        "approval_history": approval_history(db, r, offset) + (_finalized_step(db, r, offset) if paper_by else []),
        **({"sign_note": [], "sign_step": "Signed by employee on paper"} if paper_by else {}),
    })


def _finalized_step(db: Session, r: TimesheetReview, offset: int) -> list:
    """The paper copy of a period HR finalized outside a review: who locked it
    and when, so the printout says it is final."""
    if r.status == "completed":
        return []        # its history already ends with the signature that finalized it
    row = _tc()._finalized_row(db, r.employee_email, r.period_start, r.period_end)
    if row is None:
        return []
    return [{"step": "Finalized by HR - period locked", "by": display_name(db, row.approved_by or ""),
             "when": us_datetime(row.approved_at or "", offset), "note": row.note or ""}]


# Review stages a time sheet prints at: the manager has approved it.
PRINTABLE = ("approved", "signing", "completed", CORRECTING)


def paper_pdf(db: Session, employee_email: str, anchor: str, actor: str, team: bool = False) -> tuple[bytes, str]:
    """A period's time sheet to be signed on PAPER, not through Nexus Sign
    (Neil, Oct 23 2026), for any kind of employee; it changes nothing. HR, or
    the manager side (`team` - the caller checked the employee is in their
    scope), never on their own card - and only once the manager has approved
    it or it is finalized (Oct 28 2026). Returns (pdf, filename)."""
    email = (employee_email or "").strip().lower()
    if actor == email or not (team or is_hr(db, actor, email)):
        raise HTTPException(403, "Only the employee's manager or HR can print a time sheet to sign on paper.")
    start, end, pay_type = period_for(db, email, anchor)
    r = active_review(db, email, start)
    if not ((r and r.status in PRINTABLE) or _tc()._finalized_row(db, email, start, end)):
        raise HTTPException(409, "The time sheet prints once the manager has approved it.")
    r = r or TimesheetReview(
        employee_email=email, period_start=start, period_end=end, pay_type=pay_type, rounds=[], status="paper")
    pdf, _ = build_pdf(db, r, paper_by=actor)
    return pdf, f"Time Sheet - {display_name(db, email)} - {start} to {end}.pdf"


# What each review round reads as in the PDF's Approval History.
_HISTORY_STEPS = {
    "submitted": "Submitted by employee", "resubmitted": "Resubmitted by employee",
    "sent_back": "Sent back for changes", "agreed": "Approved by manager", "approved": "Approved by manager",
    "declined": "Declined in Nexus Sign", "returned": "Returned for changes", "cancelled": "Signing canceled",
    "reopened": "Reopened after approval", "hr_edited": "Hours changed by HR",
    "employee_approved": "Approved for signature by employee", "unlocked": "Unlocked by HR",
    "recalled": "Signing recalled for a change", "totals_changed": "Totals changed after approval",
    "finalized_unsigned": "Finalized by HR without the employee's signature",
    "signed_on_paper": "Signed by employee on paper - confirmed by HR",
    "break_attested": "Meal and rest breaks confirmed by employee",
    "break_not_collected": "Signed on paper without the meal and rest break statement",
    "correction_sent": "Corrected time sheet sent to the employee to sign",
    "relocked": "Locked again by HR - nothing changed",
    "auto_accepted": "Corrected time sheet accepted - not signed within the wait",
    "closed_early": "Closed early and approved",
}


def approval_history(db: Session, r: TimesheetReview, offset: int = 0) -> list:
    """Every round of the review, oldest first, as [{step, by, when, note}] -
    the PDF's Approval History (the employee's signature is its last row,
    stamped when they sign)."""
    out = []
    for e in (r.rounds or []):
        step = _HISTORY_STEPS.get(e.get("action"))
        if e.get("action") == "hr_edited" and e.get("note"):
            step = "Changed by HR"   # the note says what - a bonus is not hours (Oct 22)
        if not step:
            continue
        out.append({"step": step, "by": _who(db, e), "when": us_datetime(e.get("at", ""), offset),
                    "note": (e.get("note") or "")[:160]})
    return out


def approval_log(db: Session, r: TimesheetReview, offset: int = 0) -> list:
    """The timestamped lines the signed PDF carries: the manager's approval,
    HR's changes, the employee's own approval - newest approval round only
    (an earlier approval that was reopened no longer stands)."""
    rounds = list(r.rounds or [])
    start = max([i for i, e in enumerate(rounds) if e.get("action") in ("approved", "agreed", "closed_early")]
                or [0])
    words = {"approved": "Approved by {who} (manager) on {when}",
             "agreed": "Approved by {who} (manager) on {when}",
             "hr_edited": "Hours changed by {who} (HR) on {when}",
             "employee_approved": "Approved for signature by {who} (employee) on {when}",
             "finalized_unsigned": "Finalized without the employee's signature by {who} (HR) on {when}",
             "signed_on_paper": "Signed by the employee on paper - confirmed by {who} (HR) on {when}",
             # CA-rule staff only (ca_breaks.py) - no other card has this round.
             "break_attested": "Meal and rest breaks: confirmed by {who} (employee) by signing on {when}",
             "break_not_collected": "Meal and rest breaks: signed on paper without the printed statement "
                                    "(recorded {when})",
             # HR's correction of a signed period (Neil, Oct 22): the earlier
             # signature, the unlock and its reason, then what went out to sign.
             "signed_employee": "Signed by {who} (employee) on {when}",
             "unlocked": "Unlocked for corrections by {who} (HR) on {when}",
             "correction_sent": "Corrected time sheet sent to sign by {who} (HR) on {when}",
             "auto_accepted": "Accepted on {when} - not signed within " + str(UNSIGNED_WAIT_DAYS)
                              + " days of being sent",
             "closed_early": "Closed early and approved by {who} on {when}"}
    out = []
    for e in rounds[start:]:
        w = words.get(e.get("action"))
        if e.get("action") == "hr_edited" and e.get("note"):
            w = "Changed by {who} (HR) on {when}"     # the note says what - a bonus is not hours (Oct 22)
        if w:
            line = w.format(who=_who(db, e), when=us_datetime(e.get("at", ""), offset))
            if e.get("note"):
                line += f' - "{e["note"][:80]}"'
            out.append(line)
    return out


def _send_envelope(db: Session, r: TimesheetReview, actor: str, *, ip: str, user_agent: str,
                   message: str = "", signer: str = "") -> str:
    """`signer`: where the employee signs when it is not their work address -
    a Time Sheet closed early for someone who left goes to the personal email
    on their People record (close_early), signed from a link with no login."""
    from routers import esign
    card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
    pdf, spot = build_pdf(db, r, card)
    emp = _employee(db, r.employee_email)
    safe = esign._safe_filename(f"Time Sheet {display_name(db, r.employee_email)} {us_date(r.period_start).replace('/', '-')}")
    path = f"esign/{uuid.uuid4()}/{safe}.pdf"
    up = esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf")
    if not up.is_success:
        raise HTTPException(502, "The time sheet could not be stored for signing. Try again.")
    who = {"employee": r.employee_email}
    to = (signer or "").strip().lower() or r.employee_email
    parties = [esign.PartyIn(role_key=role, name=display_name(db, who[role]),
                             email=to if role == "employee" else who[role],
                             kind="external" if role == "employee" and to != r.employee_email else "internal",
                             ordinal=i + 1, party_role="signer")
               for i, (role, _l) in enumerate(ROLES)]
    # Sent by Nexus, not the approving manager (Neil, Oct 20: "it should be
    # created by Nexus"); the approval stays in r.agreed_by and the PDF's
    # Approval History. The employee is the only signer.
    out = esign._create_request(
        db, {"email": esign.SYSTEM_SENDER}, title=f"Time Sheet - {display_name(db, r.employee_email)} - {_label(r)}",
        source="pdf", template_id="", employee_id=(emp.id if emp else ""), candidate_id="",
        entity_id=(emp.company if emp else ""), body_snapshot=[], pdf_storage_path=path,
        fields=esign._clean_fields(_sig_fields(spot)),
        message=message or f"Please review and sign the time sheet for {_label(r)}.", expires_on="",
        parties=parties, ip=ip, user_agent=user_agent, routing="sequential",
        excluded_ack=True, document_class="employment")
    req = db.query(HrSignRequest).filter(HrSignRequest.id == out["id"]).first()
    req.link_kind, req.link_id = LINK_KIND, r.id
    # Freeze the totals this PDF prints on the round that sent it (Oct 20,
    # Neil's audit): a pay setting changed while it waits for the signature
    # (rounding, auto-lunch, breaks, the overtime rule, the pay type) would
    # otherwise finalize numbers the employee never saw - on_completed
    # compares and reopens instead (totals_drift).
    rounds = list(r.rounds or [])
    if rounds:
        rounds[-1] = {**rounds[-1], "envelope": req.id, "signed": signed_totals(card, r.pay_type)}
        r.rounds = rounds
    if needs_break_attestation(db, r):
        # build_pdf printed the CA meal and rest break statement above the
        # signature line; on_progress reads this to know a paper copy has it.
        esign._log(db, req.id, "break_statement",
                   f'Printed above the employee\'s signature: "{BREAK_STATEMENT}"', ip=ip, user_agent=user_agent)
    return req.id


def egnyte_folder(db: Session, req) -> str:
    """Where the signed timesheet is filed in Egnyte (esign._signed_folder):
    the employee's person folder - created if missing, as a hire's is - plus
    the timesheet.signed-subfolder wiring: the first listed name that already
    exists there, else the first one (Oct 20: 'Timesheets & Attendance', an
    older 'Timesheets' folder keeps being used). Neil, Oct 16: the
    PDF goes in the employee's file. '' when there is no folder to file into
    (Egnyte off, no company or name in People): the sealed copy still lands
    in their Nexus Documents, and it is never filed under someone else."""
    try:
        import egnyte_wiring
        from services import egnyte as svc
        if not svc.configured():
            return ""
        emp = (db.query(NexusEmployee).filter(NexusEmployee.id == req.employee_id).first()
               if getattr(req, "employee_id", "") else None)
        if emp is None:
            r = _for(db, req)
            emp = _employee(db, r.employee_email) if r else None
        if emp is None:
            return ""
        base = egnyte_wiring.provision_person_folder(emp, db)
        raw, _src = egnyte_wiring.effective("timesheet.signed-subfolder")
        subs = [s.strip().strip("/") for s in (raw or "").split(",") if s.strip().strip("/")]
        if not subs:
            return base
        # Matched ignoring a leading number (11/04/2026): the person's own
        # "3. Timesheets & Attendance" IS the folder - never make a second one
        # beside it - and wins over a plain one Nexus made there before.
        have: dict = {}
        # A plural s too (12/09/2026): "3. Timesheet & Attendance" is the folder.
        for n in egnyte_wiring._list_children(base) or []:
            k = egnyte_wiring._plural_blind(n)
            if k not in have or (egnyte_wiring._fold(have[k]) == egnyte_wiring._fold_loose(have[k])
                                 and egnyte_wiring._fold(n) != egnyte_wiring._fold_loose(n)):
                have[k] = n
        sub = next((have[k] for k in map(egnyte_wiring._plural_blind, subs) if k in have), subs[0])
        return f"{base.rstrip('/')}/{sub}"
    except Exception as e:      # filing must never block sealing
        print(f"[timesheet-review] no Egnyte folder for {getattr(req, 'id', '')}: {type(e).__name__}: {e}")
        # Egnyte trouble making the folder is a failed filing, not "nothing to
        # file": logged, so timesheet_filing's retry pass picks it up (Oct 20).
        try:
            from routers.esign import _log
            why = f"Egnyte {e.status}" if getattr(e, "status", None) else type(e).__name__
            _log(db, req.id, "archive_failed", f"Egnyte folder not ready: {why}: {str(e)[:160]}")
        except Exception:
            pass
        return ""


def egnyte_filing(db: Session, r) -> str:
    """'filed', 'trying' (a failed filing is retried), or '' when Nexus never
    tried (no envelope, Egnyte off)."""
    if not r.sign_request_id:
        return ""
    from models import HrSignEvent
    kinds = {t for (t,) in db.query(HrSignEvent.type).filter(
        HrSignEvent.request_id == r.sign_request_id,
        HrSignEvent.type.in_(("archived", "archive_failed"))).all()}
    return "filed" if "archived" in kinds else "trying" if kinds else ""


def egnyte_filename(db: Session, req) -> str:
    """The signed time sheet's file name in Egnyte (Neil, Oct 20), on the
    filing convention 'YYYY-MM-DD - Originator - Title': the date the employee
    signed (their local day), then
    'Erin Test Time Sheet - 10-04-2026 to 10-17-2026 (signed) - 1a2b3c4d.pdf'
    (Egnyte allows no '/'; the envelope id stays at the end). '' when the
    review is gone - the generic name is used then."""
    import re
    r = _for(db, req)
    if r is None:
        return ""
    try:
        signed = datetime.fromisoformat((req.completed_at or "").replace("Z", "+00:00"))
    except ValueError:
        signed = datetime.now(timezone.utc)
    day = (signed - timedelta(minutes=_offset(db, r.employee_email))).date().isoformat()
    who = re.sub(r'[\\/:*?"<>|]+', " ", display_name(db, r.employee_email)).strip()
    span = f"{us_date(r.period_start)} to {us_date(r.period_end)}".replace("/", "-")
    return f"{day} - {who} Time Sheet - {span} (signed) - {req.id[:8]}.pdf"


# ── Nexus Sign callbacks ─────────────────────────────────────────────────────

def _for(db: Session, req) -> TimesheetReview | None:
    if (getattr(req, "link_kind", "") or "") != LINK_KIND:
        return None
    return db.query(TimesheetReview).filter(TimesheetReview.id == req.link_id).first()


def on_progress(db: Session, req) -> None:
    """A party finished (e-signature, paper return, or any other way Nexus Sign
    advances): record each new signature once in the review history."""
    r = _for(db, req)
    if not r or r.status != "signing":
        return
    done = {e.get("action") for e in (r.rounds or [])}
    for p in db.query(HrSignParty).filter(HrSignParty.request_id == req.id).all():
        if p.status == "signed" and f"signed_{p.role_key}" not in done:
            paper = (p.signature_kind or "") == "paper"
            if p.role_key == "employee" and needs_break_attestation(db, r) and not break_attested(r):
                # CA staff (Oct 18): the signature IS the confirmation - the
                # statement is on the signing screen and printed above the
                # signature line. Only a paper return of a copy printed
                # without it (an envelope sent before the statement existed)
                # is recorded as not confirmed, never as a Yes.
                if paper and not statement_printed(db, req.id):
                    _round(db, r, by=p.email, action="break_not_collected",
                           note="Signed on paper without the meal and rest break statement")
                else:
                    _record_break_confirmed(db, r, p, paper)
            _round(db, r, by=p.email, action=f"signed_{p.role_key}",
                   note="Signed on paper" if paper else "")


def on_declined(db: Session, req, party, reason: str) -> None:
    """A decline sends it back to the manager with the reason (Oct 16: the
    employee who is unhappy edits their card again and it reopens; HR's
    return on an older three-signer envelope also goes to the manager)."""
    r = _for(db, req)
    if not r or r.status != "signing":
        return
    correcting = in_correction(r)
    r.status = CORRECTING if correcting else "with_manager"
    r.sign_request_id, r.agreed_fingerprint = "", ""
    if not correcting:
        _end_early_close(r, party.email)
    _round(db, r, by=party.email, action="returned" if party.role_key == "hr" else "declined",
           note=reason, with_changes=True)
    msg = (f"{display_name(db, party.email)} did not sign the time sheet for {_label(r)}"
           + (f': "{reason.strip()[:200]}"' if (reason or "").strip() else "") + ".")
    if correcting:
        _notify_correction_hr(db, r, "Corrected Time Sheet Declined", msg + " It is back with HR to correct.")
        return
    _notify(db, r.manager_email, "Time Sheet Returned for Changes", msg + " It is back with you to review.", r)
    if (party.email or "").lower() != r.employee_email:
        _notify(db, r.employee_email, "Time Sheet Returned for Changes", msg, r)


def recall_for_change(db: Session, r: TimesheetReview, actor: str, note: str) -> None:
    """An approver is applying a change the employee asked for (a punch fix)
    while the agreed version is out for signature. Nobody should have to go
    into Nexus Sign and decline a timesheet to approve a lunch (Neil, 10/08:
    the approver only saw "out for signature... decline it there"). The
    envelope is voided and the review comes back to the manager for another
    round, with the reason in the history, so the fix applies and a fresh
    agreed version goes out to be signed."""
    if r.status != "signing":
        return
    if is_hr(db, actor, r.employee_email):
        _hr_override(db, r, actor.lower(), note)     # HR: the employee signs the new version
        return
    _void_envelope(db, r, actor, note)
    r.status, r.sign_request_id, r.agreed_fingerprint = "with_manager", "", ""
    _end_early_close(r, actor)
    _round(db, r, by=actor, action="recalled", note=note)
    msg = (f"{display_name(db, actor)} approved a change to {display_name(db, r.employee_email)}'s "
           f"time sheet for {_label(r)} while it was out for signature ({note}). Signing was canceled "
           "and the time sheet is back with the manager to agree again.")
    _notify(db, r.manager_email, "Time Sheet Signing Recalled", msg, r)
    if r.employee_email != r.manager_email:
        _notify(db, r.employee_email, "Time Sheet Signing Recalled", msg, r)


def on_voided(db: Session, req, actor: str) -> None:
    r = _for(db, req)
    if not r or r.status != "signing":
        return
    correcting = in_correction(r)
    r.status, r.sign_request_id, r.agreed_fingerprint = (CORRECTING if correcting else "with_manager"), "", ""
    if not correcting:
        _end_early_close(r, actor)
    _round(db, r, by=actor, action="cancelled", note="Signing was canceled in Nexus Sign.")
    if correcting:
        return
    _notify(db, r.manager_email, "Time Sheet Signing Canceled",
            f"Signing of {display_name(db, r.employee_email)}'s time sheet for {_label(r)} was canceled. "
            "It is back with you.", r)


def on_completed(db: Session, req) -> None:
    """Everyone signed: write the sign-offs the timecard shows and finalize the
    period for payroll with HR as the finalizer."""
    r = _for(db, req)
    if not r or r.status != "signing":
        return
    tc = _tc()
    parties = {p.role_key: p for p in db.query(HrSignParty).filter(HrSignParty.request_id == req.id).all()}
    card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
    # The numbers signed must be the numbers finalized (Oct 20): recompute the
    # card and compare it with what the PDF printed. A pay setting that moved
    # while it waited sends it back rather than finalizing silently. An
    # envelope sent before this check existed carries nothing to compare.
    sent = next((e.get("signed") for e in reversed(r.rounds or []) if e.get("envelope") == req.id), None)
    if sent:
        now = signed_totals(card, r.pay_type)
        now["payType"] = period_for(db, r.employee_email, r.period_start)[2]
        drift = totals_drift(sent, now)
        if drift:
            _reopen_totals_changed(db, r, req, drift)
            return
    worked = int((card.get("totals") or {}).get("workedMin") or 0)
    base = dict(employee_email=r.employee_email, period_start=r.period_start, period_end=r.period_end,
                worked_min=worked)
    for kind in ("employee_sign", "manager"):
        for old in (db.query(TimeApproval)
                    .filter(TimeApproval.employee_email == r.employee_email, TimeApproval.revoked == 0,
                            TimeApproval.period_start == r.period_start, TimeApproval.period_end == r.period_end,
                            TimeApproval.kind == kind).all()):
            old.revoked = 1
    e = parties.get("employee")
    if e:
        db.add(TimeApproval(id=str(uuid.uuid4()), approved_by=e.email, approved_at=e.signed_at or _now(),
                            kind="employee_sign", note=e.name or display_name(db, e.email), **base))
    # The approver's "Agree" is the manager approval (Oct 16: approvers do not
    # sign); the row the timecard badges, exports and briefings read.
    approver = (r.agreed_by or r.manager_email or "").lower()
    if approver:
        db.add(TimeApproval(id=str(uuid.uuid4()), approved_by=approver, approved_at=r.agreed_at or _now(),
                            kind="manager", note=f"Agreed in review; Nexus Sign {req.id}", **base))
    corrected = in_correction(r)
    # Signed: nothing about the period asks anyone for anything (12/10/2026).
    _settle_period_notices(db, r.employee_email, r.period_start, req.id)
    r.status = "completed"
    _round(db, r, by=approver or r.hr_email, action="completed")
    if corrected:
        _tell_manager(db, r, "", "Corrected Time Sheet Signed",
                      f"{display_name(db, r.employee_email)} signed the corrected time sheet for {_label(r)}. "
                      "It is finalized for payroll again.")
    db.flush()
    if not tc._finalized_row(db, r.employee_email, r.period_start, r.period_end):
        tc.finalize_timecard(tc.FinalizeIn(email=r.employee_email, start=r.period_start, end=r.period_end,
                                           allow_exceptions=True),
                             user={"email": approver or r.hr_email, "level": 4}, db=db)


def _reopen_totals_changed(db: Session, r: TimesheetReview, req, drift: list) -> None:
    """The employee signed, but the card no longer computes to what they
    signed: nothing is finalized. The review goes back to the manager - where
    any change after approval sends it (reopen) - so a fresh approval sends
    the current numbers for a fresh signature. The signed envelope stays in
    Nexus Sign as the record of what was signed, logged as superseded; it is
    never used for payroll."""
    from routers.esign import _log
    detail = "; ".join(drift[:6]) + (f"; and {len(drift) - 6} more" if len(drift) > 6 else "")
    _log(db, req.id, "superseded", f"{TOTALS_CHANGED_NOTE}: {detail}"[:900])
    correcting = in_correction(r)
    r.status, r.sign_request_id, r.agreed_fingerprint = (CORRECTING if correcting else "with_manager"), "", ""
    if not correcting:
        _end_early_close(r, "")
    _round(db, r, by="", action="totals_changed", note=TOTALS_CHANGED_NOTE, extra={"drift": drift[:20]})
    who = display_name(db, r.employee_email)
    if correcting:
        _notify_correction_hr(db, r, "Corrected Time Sheet Back With HR",
                              f"The totals on {who}'s corrected time sheet for {_label(r)} changed after it was "
                              f"sent ({detail}). It was not finalized - send it to {who} to sign again.")
        return
    msg = (f"{who} signed the time sheet for {_label(r)}, but its totals changed after it was approved "
           f"({detail}). It was not finalized - it is back with the manager to approve again, and "
           f"{who} signs the updated version.")
    _notify_reviewer(db, r, "Time Sheet Back for Review", msg)
    _notify(db, r.employee_email, "Time Sheet Back for Review",
            f"Your time sheet for {_label(r)} changed after you signed it ({detail}). Your manager reviews "
            "it again, then it comes back to you to sign.", r)


def safe(fn, *a, **kw) -> None:
    """Run a callback without ever letting it break a Nexus Sign action."""
    try:
        fn(*a, **kw)
    except Exception as e:   # pragma: no cover - logged, never raised
        print(f"[timesheet-review] {getattr(fn, '__name__', fn)} failed: {type(e).__name__}: {e}")


# ── What the timecard shows ──────────────────────────────────────────────────

# Where a review stands after an approval that may since have moved: the
# hours were approved, then HR edited them, a change reopened it, or HR
# unlocked it to correct (changed_since_approval).
_CHANGED_STATES = ("approved", "signing", "with_manager", CORRECTING)


def changed_since_approval(db: Session, r: TimesheetReview, card: dict | None = None) -> list | None:
    """"Changed Since You Approved" (Neil, 11/04/2026): [{date, before,
    after}] minutes per day between the manager's approval and now, [] when
    nothing moved, None when there is nothing to compare. last_snapshot is
    written only by a round with changes (_round(with_changes=True): submit,
    resubmit, send back, approve) - reopen, an HR edit, re-sign and unlock
    leave it alone - so it holds the approval's minutes only while the newest
    such round IS the approval. A later round (a resubmit after a reopen)
    overwrote it with something else: None, never a wrong list. `card`: the
    already computed card for this exact period (no second computation);
    any other window is ignored and the period's own card is computed."""
    if r is None or not r.agreed_at or not r.last_snapshot or r.status not in _CHANGED_STATES:
        return None
    writer = next((e for e in reversed(list(r.rounds or [])) if "changes" in e), None)
    if not writer or writer.get("action") not in ("agreed", "approved"):
        return None
    if card is not None:
        b0 = card.get("periodStart") or card.get("start")
        b1 = card.get("periodEnd") or card.get("end")
        if (b0, b1) != (r.period_start, r.period_end):
            card = None
    if card is None:
        card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
    return _changes(r.last_snapshot, day_minutes(card, r.pay_type))


def state_for(db: Session, email: str, start: str, viewer: str, viewer_team: bool,
              *, card: dict | None = None) -> dict | None:
    """The review panel's data for one employee-period, with what THIS viewer
    may do right now. viewer_team = the viewer manages this person (or HR).
    `card`: the timecard the caller already computed for this period, read
    for changedDays instead of computing it again."""
    email, viewer = (email or "").lower(), (viewer or "").lower()
    r = active_review(db, email, start)
    is_self = viewer == email
    manager_side = viewer_team and not is_self
    hr_view = manager_side and is_hr(db, viewer, email)
    if not r:
        s, e, _pt = period_for(db, email, start)
        out = {"status": "not_submitted", "canSubmit": is_self, "rounds": [], "parties": [], "submitBlocker": "",
               "periodStart": s, "periodEnd": e, "employeeEmail": email, "isHr": hr_view,
               # Oct 16: the manager reviews and approves without waiting for a submission.
               "canApprove": manager_side and not _tc()._finalized_row(db, email, s, e),
               "agreeBlocker": approve_blocker(db, email, s, e) if manager_side else "",
               "managerEmail": manager_of(db, email),
               "canUnlock": hr_view and bool(_tc()._finalized_row(db, email, s, e))}
        if hr_view:
            out["finalizeUnsignedBlocker"] = finalize_unsigned_blocker(db, email, s, viewer)
            out["canFinalizeUnsigned"] = not out["finalizeUnsignedBlocker"]
            out["employeeLeft"] = _has_left(db, email)
        if is_self:
            out["submitBlocker"] = submit_blocker(db, email, s, e)
        if out["canApprove"]:
            out["approveDue"] = _approve_due(db, email, e)
            out["closeEarly"] = close_early_options(db, email, s, e, None, card)
        return out
    parties, my_party, turn = [], None, None
    if r.sign_request_id:
        req = db.query(HrSignRequest).filter(HrSignRequest.id == r.sign_request_id).first()
        rows = db.query(HrSignParty).filter(HrSignParty.request_id == r.sign_request_id).all()
        for p in sorted(rows, key=lambda p: _PARTY_ORDER.get(p.role_key, 9)):
            parties.append({"role": p.role_key, "name": p.name, "email": p.email, "status": p.status,
                            "signedAt": p.signed_at or "", "signatureKind": p.signature_kind or ""})
            if p.email == viewer and req and req.status == "pending" and p.ordinal == req.current_order:
                my_party = p.id
            if req and req.status == "pending" and p.ordinal == req.current_order:
                turn = p.role_key
    unsigned_blocker = (finalize_unsigned_blocker(db, email, r.period_start, viewer)
                        if hr_view and r.status in ACTIVE else "")
    corr = in_correction(r)
    out = {
        "canFinalizeUnsigned": hr_view and r.status in ACTIVE and not unsigned_blocker,
        "finalizeUnsignedBlocker": unsigned_blocker,
        "employeeLeft": _has_left(db, email) if hr_view else False,
        "id": r.id, "status": r.status, "payType": r.pay_type, "employeeEmail": r.employee_email,
        "periodStart": r.period_start, "periodEnd": r.period_end,
        "managerEmail": r.manager_email, "hrEmail": r.hr_email or hr_of(db, email),
        "agreedAt": r.agreed_at, "agreedBy": r.agreed_by, "signRequestId": r.sign_request_id,
        "rounds": r.rounds or [], "parties": parties, "turn": turn, "myPartyId": my_party,
        "canSubmit": is_self and r.status in ("with_employee", "approved"),
        "canSendBack": manager_side and r.status == "with_manager",
        "canAgree": manager_side and r.status == "with_manager",
        "canApprove": manager_side and r.status == "with_manager",
        "canEmployeeApprove": is_self and r.status == "approved",
        "isHr": hr_view,
        # Where the signed copy stands in Egnyte - the screen said "filed"
        # whether or not it was (Charmi, 12/01/2026).
        "egnyteFiling": egnyte_filing(db, r) if r.status == "completed" else "",
        "approvalLog": (approval_log(db, r, _offset(db, email))
                        if r.status in ("approved", "signing", "completed", CORRECTING) else []),
        # HR's correction of a finalized period (Oct 22).
        "inCorrection": corr,
        "correction": ({"by": _unlock_round(r).get("by", ""), "at": _unlock_round(r).get("at", ""),
                        "reason": _unlock_round(r).get("note", ""),
                        "acceptBy": accept_by(r) if r.status == "signing" else ""} if corr else None),
        "canUnlock": hr_view and r.status == "completed"
                     and bool(_tc()._finalized_row(db, email, r.period_start, r.period_end)),
        "agreeBlocker": agree_blocker(db, r) if manager_side and r.status == "with_manager" else "",
        "submitBlocker": (submit_blocker(db, email, r.period_start, r.period_end)
                          if is_self and r.status in ("with_employee", "approved") else ""),
    }
    # When the approver must decide it by (12/02/2026): the approver's side
    # only, while it waits on them.
    if manager_side and r.status == "with_manager":
        out["approveDue"] = _approve_due(db, email, r.period_end)
    # Close & Finalize Early (Neil, 12/16/2026): the manager side or HR, while
    # the period is still running; then what was decided, on every side.
    if manager_side and r.status in ("with_manager", "with_employee"):
        out["closeEarly"] = close_early_options(db, email, r.period_start, r.period_end, r, card)
    ce = closed_early_of(r)
    if ce:
        out["closedEarly"] = {k: ce.get(k, "") for k in ("by", "at", "reason", "through", "how", "sentTo")}
        if manager_side:
            out["closedEarly"]["note"] = ce.get("note", "")
    # What moved since the manager approved (Neil, 11/04/2026): per day,
    # minutes then and now. Only when the snapshot really is the approval's.
    moved = changed_since_approval(db, r, card)
    if moved is not None:
        out["changedDays"], out["changedSince"] = moved, r.agreed_at
    if hr_view and r.status == CORRECTING:
        changed = correction_changed(db, r)
        out["canSendCorrection"], out["canRelock"] = changed, not changed
        out["correctionBlocker"] = approve_blocker(db, email, r.period_start, r.period_end) if changed else ""
    # CA-rule staff only (ca_breaks.py): the meal and rest break statement
    # their signature confirms. No key for anyone else.
    if is_self and r.status in ("signing", "approved") and needs_break_attestation(db, r):
        out["breakAttestation"] = break_attestation_state(db, r)
    return out


# ── CA meal and rest breaks at signing (Neil, Oct 17-18 2026, ca_breaks.py) ──
#
# Staff in the US (Country or Region - Pranshu, Oct 20; hourly and salaried)
# are NOT asked a separate question (Neil, Oct 18: one
# step fewer). The statement below is shown on the signing screen and printed
# in the box just above their signature line, so signing the time sheet
# confirms it - no tick box. on_progress records the confirmation as a round
# on the review and an "attested" event on the envelope, which the sealed
# certificate prints. A missed break is reported INSTEAD of signing: the
# employee names the day(s) and Meal / Rest, the premium lines are created
# from the claim, and the time sheet goes back to the manager through
# reopen() - the same path a punch-fix request takes after approval.
# Nobody else sees any of this (needs_break_attestation is False).

BREAK_STATEMENT = "I was provided every meal and rest break California law requires."     # Pranshu, Oct 20


def needs_break_attestation(db: Session, r: TimesheetReview) -> bool:
    """The meal and rest break statement (and the injury sentence with it)
    prints and is confirmed by signing for CALIFORNIA staff only - hourly and
    salaried alike (Neil, 12/01/2026: "It should be California only";
    before, everyone whose Country or Region was the US). California is
    ca_breaks.reminder_scope, the meal reminder's rule: a USD pay rate,
    hourly or fixed, on the California overtime rule, working in the US and
    not known to work outside California. Everyone else signs the hours
    sentence alone."""
    import ca_breaks
    em = (r.employee_email or "").strip().lower()
    from models import PayrollRate
    rate = db.query(PayrollRate).filter(PayrollRate.employee_email == em).first()
    return ca_breaks.reminder_scope(db, em, rate_row=rate)


def can_report_breaks(db: Session, r: TimesheetReview) -> bool:
    """Report a Missed Break adds premium pay, which only an hourly card on
    the California rule pays - so only those staff get it (ca_breaks.in_scope,
    THE rule for every CA premium feature). A salaried US employee sees the
    statement without it."""
    if (r.pay_type or "hourly") != "hourly":
        return False
    import ca_breaks
    return ca_breaks.is_ca(db, r.employee_email)


def break_attested(r: TimesheetReview) -> bool:
    """The employee confirmed the statement on the envelope out now."""
    env = r.sign_request_id or ""
    return bool(env) and any(e.get("action") == "break_attested" and e.get("envelope") == env
                             for e in (r.rounds or []))


def statement_printed(db: Session, request_id: str) -> bool:
    """This envelope's PDF carries the statement above the signature line
    (_send_envelope logs it when it builds one)."""
    from models import HrSignEvent
    return db.query(HrSignEvent.id).filter(HrSignEvent.request_id == request_id,
                                           HrSignEvent.type == "break_statement").first() is not None


def _record_break_confirmed(db: Session, r: TimesheetReview, party, paper: bool) -> None:
    _round(db, r, by=party.email, action="break_attested",
           note="Signed on paper" if paper else "Signed", extra={"envelope": r.sign_request_id})
    from routers.esign import _log
    _log(db, r.sign_request_id, "attested",
         f'{display_name(db, party.email)} signed under the statement: "{BREAK_STATEMENT}"',
         party_id=party.id, ip=getattr(party, "ip", "") or "", user_agent=getattr(party, "user_agent", "") or "")


def break_attestation_state(db: Session, r: TimesheetReview) -> dict:
    """What the signing screen shows: the statement, the days the meal
    detection flagged (pre-filled on Report a Missed Break) and the days with
    work (the pickable ones)."""
    card = card_for(db, r.employee_email, r.period_start, r.period_end, r.pay_type)
    import ca_breaks
    worked = ca_breaks.worked_days(card.get("days") or [])
    # Every caller is the EMPLOYEE's own signing screen, and the CA meal
    # check's flags are for HR only (Charmi, Oct 20 2026: "I don't want the
    # employee to ever see") - so no flagged days here; the employee picks
    # any worked day they missed a break on.
    return {"required": True, "statement": BREAK_STATEMENT, "answered": break_attested(r),
            "canReport": can_report_breaks(db, r),
            "flaggedDays": [], "workedDays": worked}


def claim_breaks(db: Session, r: TimesheetReview, actor: str, claims: list, note: str = "") -> TimesheetReview:
    """Report a Missed Break (instead of signing): the claimed days become premium lines and the time
    sheet goes back to the manager (reopen - the punch-fix path). Nothing is
    signed."""
    import ca_breaks
    tc = _tc()
    actor = (actor or "").lower()
    if actor != r.employee_email:
        raise HTTPException(403, "Only the employee answers this for their own time sheet.")
    if not can_report_breaks(db, r):
        raise HTTPException(409, "Missed break reports are only for hourly staff on the California overtime rule.")
    if r.status not in ("signing", "approved"):
        raise HTTPException(409, "This time sheet is not waiting for your signature.")
    if tc._finalized_row(db, r.employee_email, r.period_start, r.period_end):
        raise HTTPException(409, "This pay period is already finalized.")
    clean, seen = [], set()
    for c in claims or []:
        day = str((c or {}).get("date") or "")[:10]
        kind = str((c or {}).get("kind") or "").lower()
        if kind not in ca_breaks.KINDS:
            raise HTTPException(422, "Pick Meal or Rest for each day.")
        if not (r.period_start <= day <= r.period_end):
            raise HTTPException(422, f"{us_date(day)} is not in this pay period.")
        if (day, kind) not in seen:
            seen.add((day, kind))
            clean.append({"date": day, "kind": kind})
    if not clean:
        raise HTTPException(422, "Pick at least one day and say whether it was a meal or a rest break.")
    worked = set(ca_breaks.worked_days(card_for(db, r.employee_email, r.period_start, r.period_end,
                                                r.pay_type).get("days") or []))
    off = sorted({c["date"] for c in clean if c["date"] not in worked})
    if off:
        raise HTTPException(422, f"No time worked on {', '.join(us_date(d) for d in off)} - a missed break "
                                 "can only be on a day you worked.")
    note = (note or "").strip()[:500]
    for c in clean:
        ca_breaks.add_premium(db, r.employee_email, c["date"], c["kind"], actor, source="claim",
                              note=note, review_id=r.id)
    words = "; ".join(f"{us_date(c['date'])} {'Meal' if c['kind'] == 'meal' else 'Rest'}" for c in clean)
    reopen(db, r, actor, "reported a missed meal or rest break",
           note=f"Missed breaks: {words}" + (f' - "{note}"' if note else ""),
           extra={"breakClaims": clean, "claimNote": note})
    db.commit()
    return r
