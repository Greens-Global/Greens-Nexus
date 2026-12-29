"""Pay period close alerts and stalled-sheet escalation (Oct 19 2026).

An audit of the Time Clock found that nobody was TOLD when a pay period
closed: an approver learned about the Time Sheets waiting on them only by
opening Workday > Time Sheet, and a sheet nobody approved - or one approved
but never signed - just sat there. Every half hour (`period_close_loop`, in a
thread) this scan keeps three kinds of priority notices current:

  1. PERIOD CLOSE - after a pay period's last day, each approver gets ONE
     notice per period listing the Time Sheets waiting on them (names and a
     count). The approver is whoever timesheet_review says reviews that
     person: manager_of (the manager, else the company's first manager, else
     the company's HR contact who can act), else the Global Admins
     (timesheet_review.no_approver). "Waiting on them" = the same rows their
     Time Sheets to Review list shows: a review "with_manager", or a closed
     period with hours and no review that is not finalized
     (timesheet_review.not_reviewed), over the last LOOKBACK_PERIODS closed
     periods, never before REVIEW_LAUNCH.
     ref_id `period-close:{approver}:{start}:{end}`.
  2. APPROVAL STALLED - a sheet still waiting on its approver more than
     `timesheetEscalateDays` days (per company, Shifts settings, default 2;
     0 = off) after the period ended goes to the approver's own manager,
     else the employee's company HR contact - never back to the approver.
     ref_id `period-stalled:{recipient}:{start}:{end}`.
  3. NOT SIGNED - an approved sheet the employee has not signed
     UNSIGNED_WAIT_DAYS after it went to them (the same clock
     finalize_unsigned_blocker uses, so HR's never arrives before they can
     act on it; someone who left is HR's at once) goes to their MANAGER and
     to the company's HR contacts, else the Super Administrators (Neil,
     12/28/2026). Who hears is timesheet_due.unsigned_by_reader. ONE notice a
     person for every closed period, ref_id `sign-stalled:{recipient}`, and it
     comes back the next morning (MORNING_HOUR on the reader's clock) while
     anything on it is unsigned: one that was opened or closed used to stay
     gone for weeks with the sheets still not signed.

The first two are one rollup per recipient per period. All are rewritten in place
(notify_rollup.upsert_rollup, replace): it comes back to the top, unread,
only when a NEW name joins it; a shrinking list is a quiet update. When a
notice's list is empty it is resolved (actioned, priority 0) with a closing
line - the bar across the top goes away by itself as sheets get approved.

"Today" is each employee's own local date (the offset of their latest punch,
like _employee_today), from `now_utc` - passed in by tests.

Never imports routers.timeclock at module level (it is a large router).
"""
from __future__ import annotations

import asyncio
import json
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import or_
from sqlalchemy.orm import Session

from database import SessionLocal
from models import NexusEmployee, NexusNotification, NexusRole, TimePunch, TimesheetReview
from notify_rollup import resolve_rollup, upsert_rollup
import job_switch

CHECK_EVERY_SEC = 30 * 60
DEFAULT_ESCALATE_DAYS = 2
NAMES_SHOWN = 12
MORNING_HOUR = 7            # when a notice about unsigned sheets comes back, on the reader's clock

CLOSE, STALLED, UNSIGNED = "period-close", "period-stalled", "sign-stalled"
_REVIEWER_ACTION = {"view": "hr", "sub": "hr-time"}   # Time Sheets to Review (People > Time only, Oct 22)


def _span(start: str, end: str) -> str:
    import timesheet_review
    return f"{timesheet_review.us_date(start)} - {timesheet_review.us_date(end)}"


def _ref(kind: str, recipient: str, start: str, end: str) -> str:
    return f"{kind}:{recipient}:{start}:{end}"


def _split_ref(ref: str) -> tuple:
    """(kind, recipient, start, end) - an email never holds a colon."""
    kind, rest = ref.split(":", 1)
    recipient, start, end = rest.rsplit(":", 2)
    return kind, recipient, start, end


def _names(names: list) -> str:
    names = sorted(set(names))
    shown = ", ".join(names[:NAMES_SHOWN])
    return shown + (f" and {len(names) - NAMES_SHOWN} more" if len(names) > NAMES_SHOWN else "")


def _sheets(n: int) -> str:
    return f"{n} time sheet{'s' if n != 1 else ''}"


def _global_admins(db: Session) -> list:
    return sorted({(r.email or "").strip().lower() for r in
                   db.query(NexusRole).filter(NexusRole.role == "owner").all() if r.email})


def _today(db: Session, email: str, now_utc: datetime) -> str:
    import timesheet_review
    return (now_utc - timedelta(minutes=timesheet_review._offset(db, email))).date().isoformat()


def _closed_periods(db: Session, email: str, today: str) -> list:
    """timesheet_review.closed_periods, judged against `today` instead of the
    wall clock: the last LOOKBACK_PERIODS periods that are over, newest first."""
    import timesheet_review
    s, _e, _pt = timesheet_review.period_for(db, email, today)
    out = []
    for _ in range(max(1, timesheet_review.LOOKBACK_PERIODS)):
        s, e, pt = timesheet_review.period_for(db, email, (date.fromisoformat(s) - timedelta(days=1)).isoformat())
        out.append((s, e, pt))
    return out


def _days_after(today: str, end: str) -> int:
    return (date.fromisoformat(today) - date.fromisoformat(end)).days


def _escalate_days(db: Session, company: str, cache: dict) -> int:
    if company not in cache:
        from routers.shift_requests import get_settings
        try:
            cache[company] = max(0, int(get_settings(db, company).get("timesheetEscalateDays",
                                                                       DEFAULT_ESCALATE_DAYS)))
        except (TypeError, ValueError):
            cache[company] = DEFAULT_ESCALATE_DAYS
    return cache[company]


def _skip_level(db: Session, approver: str, employee: str) -> str:
    """Who hears that `approver` has not approved: their own manager, else
    the employee's company HR contact; '' when that is nobody new."""
    import timesheet_review
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == approver).first()
    for cand in (((emp.manager_email if emp else "") or "").strip().lower(),
                 timesheet_review.hr_of(db, employee)):
        if cand and cand not in (approver, employee):
            return cand
    return ""


def _parse(iso: str):
    try:
        t = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _collect(db: Session, now_utc: datetime) -> dict:
    """{ref_id: {"recipient", "kind", "start", "end", "payType", "names": [...],
    "lines": [...]}} for every notice that should be open right now."""
    import timesheet_review as tr
    from routers.timeclock import _finalized_row, time_tracking_exempt_emails
    want: dict = {}

    def add(kind, recipient, start, end, pay_type, name, line=None, days=0, email=""):
        key = _ref(kind, recipient, start, end)
        slot = want.setdefault(key, {"recipient": recipient, "kind": kind, "start": start, "end": end,
                                     "payType": pay_type, "names": [], "lines": [], "days": days, "emails": []})
        slot["days"] = min(slot["days"] or days, days or slot["days"])
        slot["names"].append(name)
        slot["lines"].append(line or name)
        slot["emails"].append(email)

    exempt = time_tracking_exempt_emails(db)
    admins = _global_admins(db)
    esc_cache: dict = {}
    for emp in (db.query(NexusEmployee)
                .filter(NexusEmployee.status.in_(("active", "onboarding")), NexusEmployee.work_email != "").all()):
        em = (emp.work_email or "").strip().lower()
        if not em or em in exempt or tr.outside_review(db, em, emp):
            continue
        today = _today(db, em, now_utc)
        approvers = None
        for start, end, pay_type in _closed_periods(db, em, today):
            if end < tr.REVIEW_LAUNCH or tr.outside_review(db, em, emp, end):
                break             # India before 12/01/2026 was paid outside Nexus (newest first)
            if _finalized_row(db, em, start, end):
                continue
            r = (db.query(TimesheetReview)
                 .filter(TimesheetReview.employee_email == em, TimesheetReview.period_start == start,
                         TimesheetReview.status != "unlocked")
                 .order_by(TimesheetReview.created_at.desc()).first())
            if r is not None and r.status != "with_manager":
                continue          # with the employee, out for signature (below) or done
            if r is None and not (db.query(TimePunch.id)
                                  .filter(TimePunch.employee_email == em, TimePunch.voided == 0,
                                          TimePunch.local_date >= start, TimePunch.local_date <= end).first()):
                continue          # no hours, nothing to approve
            if approvers is None:
                lead = tr.manager_of(db, em)
                approvers = [lead] if lead else [a for a in admins if a != em]
            name = tr.display_name(db, em)
            for a in approvers:
                add(CLOSE, a, start, end, pay_type, name, email=em)
            days = _escalate_days(db, emp.company or "", esc_cache)
            if days and len(approvers) == 1 and _days_after(today, end) > days:
                up = _skip_level(db, approvers[0], em)
                if up:
                    add(STALLED, up, start, end, pay_type, name,
                        f"{name} (waiting on {tr.display_name(db, approvers[0])})", days=days)

    # Not signed yet: ONE notice a reader, every closed period in it.
    import timesheet_due
    for reader, rows in timesheet_due.unsigned_by_reader(db, now=now_utc, paper=True).items():
        want[f"{UNSIGNED}:{reader}"] = {"recipient": reader, "kind": UNSIGNED, "rows": rows,
                                        "people": timesheet_due.by_person(db, rows)}
    return want


def _unsigned_words(slot: dict) -> tuple:
    people, hr = slot["people"], any(u["forHr"] for u in slot["rows"])
    n = len(people)
    who = f"{n} {'person' if n == 1 else 'people'}" if hr else f"{n} of your people"
    lines = [f"{who} {'has' if n == 1 else 'have'} not signed a Time Sheet from a pay period that already closed."]
    for p in people[:NAMES_SHOWN]:
        ago = "today" if not p["days"] else "1 day ago" if p["days"] == 1 else f"{p['days']} days ago"
        lines.append(f"{p['name']}{' (left the company)' if p['left'] else ''} - {p['what']}, approved {ago}")
    if n > NAMES_SHOWN:
        lines.append(f"and {n - NAMES_SHOWN} more")
    lines.append("Remind them, or print it for them to sign on paper."
                 + (" You can also use Finalize Without Employee Signature in People > Time > Payroll." if hr else ""))
    return "Time Sheets Still Not Signed", "\n".join(lines)


def _words(slot: dict) -> tuple:
    if slot["kind"] == UNSIGNED:
        return _unsigned_words(slot)
    n, span = len(slot["names"]), _span(slot["start"], slot["end"])
    lines = _names(slot["lines"])
    if slot["kind"] == CLOSE:
        return ("Time Sheets to Approve",
                f"The pay period {span} has closed. {_sheets(n)} {'is' if n == 1 else 'are'} waiting on "
                f"your approval: {lines}.")
    return ("Time Sheet Approvals Overdue",
            f"{_sheets(n)} for {span} {'is' if n == 1 else 'are'} still not approved more than "
            f"{slot['days']} day{'s' if slot['days'] != 1 else ''} after the pay period ended: {lines}.")


def _action(slot: dict) -> dict:
    if slot["kind"] == CLOSE:
        return dict(_REVIEWER_ACTION)
    if slot["kind"] == UNSIGNED:
        # One Time Sheet opens itself; several open the Waiting on a Signature
        # list. `sheets` is what the notice covers, read back by `scan`.
        act = {**_REVIEWER_ACTION, "sheets": sorted(u["reviewId"] for u in slot["rows"])}
        if len(slot["rows"]) == 1:
            u = slot["rows"][0]
            act.update(timecard=u["email"], start=u["start"], payType=u["payType"])
        return act
    return {"view": "hr", "sub": "hr-time", "start": slot["start"], "payType": slot["payType"]}


_CLOSED_WORDS = {
    CLOSE: ("Time Sheets Approved", "Every time sheet for {span} that was waiting on you is approved."),
    STALLED: ("Overdue Time Sheets Cleared", "Every overdue time sheet for {span} is now approved."),
    UNSIGNED: ("Unsigned Time Sheets Cleared", "Every Time Sheet that was waiting on a signature is signed or finalized."),
}
# HR's notices from before 12/28/2026 were one a period: their sheets are not signed, only listed elsewhere.
_MOVED_WORDS = ("Unsigned Time Sheets Are in One Notice", "Every Time Sheet still waiting on a signature is now listed in one notice.")


def _covers(row) -> set:
    try:
        return set(json.loads(row.action or "{}").get("sheets") or [])
    except (ValueError, AttributeError):
        return set()


def _back_this_morning(db: Session, row, now_utc: datetime, zones) -> bool:
    """The first scan of a new day, from MORNING_HOUR on the reader's clock.
    The notice is raised again then even if it is still open, so its
    created_at is always the day it was last shown and one closed today
    returns tomorrow, not in half an hour."""
    from zoneinfo import ZoneInfo
    try:
        zone = ZoneInfo(zones.get(row.recipient) or "America/Los_Angeles")
    except Exception:   # noqa: BLE001 - an unknown zone reads as Pacific
        zone = ZoneInfo("America/Los_Angeles")
    shown, here = _parse(row.created_at), now_utc.astimezone(zone)
    return shown is not None and here.hour >= MORNING_HOUR and shown.astimezone(zone).date() < here.date()


def _emit_period_closed(db: Session, slot: dict, old, told: set) -> None:
    """One `period.closed` outbox row per person and period, when their name
    first joins an approver's Time Sheets to Approve notice (the names a
    notice already carries were told before). `told` dedupes a person whose
    period waits on several approvers within one scan."""
    import workflows
    from workflows.packs._people import employee_row
    body = (old.body or "") if old is not None else ""
    for name, em in zip(slot["names"], slot.get("emails") or []):
        if not em or (em, slot["start"], slot["end"]) in told or (old is not None and name in body):
            continue
        told.add((em, slot["start"], slot["end"]))
        workflows.emit(db, "period.closed", subject=employee_row(db, em),
                       extra={"start": slot["start"], "end": slot["end"], "payType": slot["payType"],
                              "approver": slot["recipient"]})


def scan(db: Session, now_utc: datetime | None = None) -> dict:
    """One pass: write / refresh / resolve the notices. Commits. Returns
    counts {opened, updated, resolved}."""
    from notify_company import notification_company
    now_utc = now_utc or datetime.now(timezone.utc)
    want = _collect(db, now_utc)
    stats = {"opened": 0, "updated": 0, "resolved": 0}
    closed_told: set = set()
    import item_due
    zones = item_due.Zones(db)
    for key, slot in want.items():
        title, body = _words(slot)
        old = (db.query(NexusNotification)
               .filter(NexusNotification.recipient == slot["recipient"], NexusNotification.ref_id == key,
                       NexusNotification.type == "custom_alert", NexusNotification.actioned == False)  # noqa: E712
               .first())
        if slot["kind"] == UNSIGNED:
            # New: a sheet joined it, or it is a new morning and they still have not signed.
            fresh = (old is None or bool({u["reviewId"] for u in slot["rows"]} - _covers(old))
                     or _back_this_morning(db, old, now_utc, zones))
        else:
            # Back to the top, unread, only when someone new joined the list.
            fresh = old is None or any(n not in (old.body or "") for n in slot["names"])
        if old is not None and old.body == body and old.title == title and not (slot["kind"] == UNSIGNED and fresh):
            continue
        if slot["kind"] == CLOSE:
            # Workflows (Oct 28 2026): `period.closed` once per person and
            # period - the first time an approver is told about it.
            _emit_period_closed(db, slot, old, closed_told)
        if upsert_rollup(db, recipient=slot["recipient"], key=key, title=title, line=body,
                         action=_action(slot), company=notification_company(db, slot["recipient"]),
                         replace=True, quiet=not fresh, priority=1, open_only=True):
            stats["opened"] += 1
        else:
            stats["updated"] += 1
    prefixes = [NexusNotification.ref_id.like(f"{k}:%") for k in (CLOSE, STALLED, UNSIGNED)]
    for n in (db.query(NexusNotification)
              .filter(or_(*prefixes), NexusNotification.type == "custom_alert",
                      NexusNotification.actioned == False).all()):  # noqa: E712
        if n.ref_id in want:
            continue
        if n.ref_id.startswith(f"{UNSIGNED}:"):
            mine = f"{UNSIGNED}:{(n.recipient or '').lower()}"
            title, line = _MOVED_WORDS if n.ref_id != mine and mine in want else _CLOSED_WORDS[UNSIGNED]
            if resolve_rollup(db, recipient=n.recipient, key=n.ref_id, title=title, line=line):
                stats["resolved"] += 1
            continue
        try:
            kind, recipient, start, end = _split_ref(n.ref_id)
        except ValueError:
            continue
        if recipient != (n.recipient or "").lower() or kind not in _CLOSED_WORDS:
            continue
        title, line = _CLOSED_WORDS[kind]
        if resolve_rollup(db, recipient=recipient, key=n.ref_id, title=title, line=line.format(span=_span(start, end))):
            stats["resolved"] += 1
    db.commit()
    return stats


def _tick() -> dict:
    db = SessionLocal()
    try:
        # HR's corrected cards nobody signed in time are accepted as sent (Oct 22).
        import timesheet_review as tr
        accepted = tr.accept_unsigned_corrections(db)
        # Reviews nobody can decide any more leave the reviewer's list (Oct 22).
        retired = tr.retire_stale(db)
        db.commit()
        if accepted:
            print(f"[period-close] accepted {accepted} unsigned corrected time sheet(s)")
        if retired:
            print(f"[period-close] retired {retired} stale time sheet review(s)")
    except Exception as e:   # noqa: BLE001 - the notices below still run
        db.rollback()
        print(f"[period-close] correction acceptance failed: {e}")
    try:
        # India Contractor Extra Time (Oct 27 2026): on the month's last day,
        # one reminder to each contractor with weekend / holiday hours unclaimed.
        from routers import extra_time
        reminded = extra_time.remind_unclaimed(db)
        db.commit()
        if reminded:
            print(f"[period-close] reminded {reminded} contractor(s) to claim Extra Time")
    except Exception as e:   # noqa: BLE001 - the notices below still run
        db.rollback()
        print(f"[period-close] Extra Time reminder failed: {e}")
    if job_switch.off("period_close"):   # Workflows > Automations switch: the notices only
        db.close()
        return {}
    try:
        return scan(db)
    except Exception as e:   # noqa: BLE001 - a bad row must not kill the loop
        db.rollback()
        print(f"[period-close] scan failed: {e}")
        return {}
    finally:
        db.close()


async def period_close_loop():
    """Started from main.py's lifespan on the elected leader. The scan is
    synchronous DB work, so it runs in a thread (CLAUDE.md: never block the
    event loop)."""
    await asyncio.sleep(180)
    while True:
        s = await asyncio.to_thread(_tick)
        if s and any(s.values()):
            print(f"[period-close] {s}")
        await asyncio.sleep(CHECK_EVERY_SEC)
