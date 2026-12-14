"""When a Time Sheet must be approved by (Neil, 12/02/2026).

"Let's add a deadline to approve directly under the time sheet approval
area." ONE rule, read by every place an approver decides a Time Sheet:

  - the review panel on the Time Sheet (timesheet_review.state_for:
    `approveDue` for the manager side only - the employee never sees it,
    Neil: "Managers only") and its sticky approve bar,
  - People > Time > Timesheets to Review (queue_row / not_reviewed rows),
  - Dashboard > Approvals (approvals_inbox: the row's `due` and an
    "Approve By" fact),
  - the reminder bells (run, from reminders.run_daily_scan).

The deadline: the period's last day + `days`, at `time`, on the clock of the
EMPLOYEE's company (its team time zone, shift_expect.team_tz). A deadline
that lands on a Saturday or a Sunday moves to the Monday; company holidays
are not skipped. Settings > Time & Pay > Time Sheet Approval Due, layered
through scoped_settings (defaults <- the tenant row <- a company's own) and
resolved by the employee's company. Default: 2 days after, 5:00 PM - the
bi-weekly period ending Saturday is due Monday at 5:00 PM (Neil).

It never blocks anything: an approval after the deadline goes through
exactly as before. It only words the time left and sends the reminders.

The bells (Neil: "a bell on the due day, and another when it's overdue"):
ONE live bell per approver per pay period, naming the people still waiting.
  - due:     the last daily scan before the deadline (the scan runs once a
             day at reminders._SCAN_HOUR_UTC, ~6 AM California) - once.
  - overdue: the first scan after the deadline - once; it takes the due
             bell's place (that one is marked done), so a push goes out.
After that the red "overdue" words on the approval screens carry it - no
daily nagging. Each scan rewrites the live bell's list in place, and
`settle` takes a person off it the moment their Time Sheet is approved or
sent back; the bell is done when nobody is left.
Who: whoever approves that Time Sheet now - the person's manager
(timesheet_review.manager_of, which falls back to the company's HR contact),
plus the live stand-in of that manager (approver delegation); with nobody,
the Super Administrators (the Global Admin fallback the review lists use).
A Backup Manager is not belled as well. People whose time sheets are not
reviewed in Nexus (timesheet_review.outside_review - India's periods that
ended before 12/01/2026) and
time-tracking exempt people are never on it.
"""
from __future__ import annotations

import json
import re
import uuid
from datetime import date, datetime, time, timedelta, timezone

from sqlalchemy import or_
from sqlalchemy.orm import Session

from models import NexusEmployee, NexusNotification, NexusRole, TimesheetReview

KEY = "timesheet.approval_due"
DEFAULTS = {"days": 2, "time": "17:00"}
MAX_DAYS = 14

DUE_TYPE = "timesheet_approve_due"          # the bell's notification types
OVERDUE_TYPE = "timesheet_approve_overdue"
TYPES = (DUE_TYPE, OVERDUE_TYPE)
WINDOW = timedelta(hours=24)                # the due bell: the last daily scan before the deadline
WAITING = ("submit", "with_manager")        # timesheet_due states waiting on the approver
PEOPLE_KEY = "approveDuePeople"             # who the live bell names (in its action JSON)
NAMES_SHOWN = 8

_HHMM = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")


# ── The setting ──────────────────────────────────────────────────────────────

def clean(cfg: dict | None) -> dict:
    """`days` 0 - 14 after the period's last day, `time` HH:MM (24-hour, as
    stored; the screen shows it as AM / PM)."""
    cfg = cfg or {}
    try:
        days = int(cfg.get("days", DEFAULTS["days"]))
    except (TypeError, ValueError):
        days = DEFAULTS["days"]
    m = _HHMM.match(str(cfg.get("time") or "").strip())
    at = f"{int(m.group(1)):02d}:{m.group(2)}" if m else DEFAULTS["time"]
    return {"days": min(MAX_DAYS, max(0, days)), "time": at}


def settings(db: Session, company_id: str = "") -> dict:
    import scoped_settings
    return clean(scoped_settings.get(db, KEY, DEFAULTS, company_id))


def _zone(db: Session, company_id: str):
    import shift_expect
    return shift_expect.zone(shift_expect.team_tz(db, company_id or ""))


# ── The deadline ─────────────────────────────────────────────────────────────

def due_day(end: str, days: int) -> date:
    """The period's last day + `days`; a Saturday or a Sunday moves to Monday."""
    d = date.fromisoformat(end) + timedelta(days=days)
    if d.weekday() >= 5:
        d += timedelta(days=7 - d.weekday())
    return d


def words(local: datetime, with_zone: bool = False) -> str:
    """'Monday, 11/30/2026 at 5:00 PM' (US format), '... 5:00 PM PST' with the zone."""
    clock = local.strftime("%I:%M %p").lstrip("0")
    out = f"{local.strftime('%A')}, {local.strftime('%m/%d/%Y')} at {clock}"
    return f"{out} {local.strftime('%Z')}".rstrip() if with_zone else out


def deadline_for(db: Session, company_id: str, end: str, cache: dict | None = None) -> dict:
    """The deadline of a period ending `end` for a person of `company_id`:
    {"dueAt": UTC ISO, "dueDay": the local day, "dueWords": in that company's clock}."""
    cid = company_id or ""
    hit = cache.get(cid) if cache is not None else None
    if hit is None:
        hit = (settings(db, cid), _zone(db, cid))
        if cache is not None:
            cache[cid] = hit
    cfg, tz = hit
    day = due_day(end, cfg["days"])
    hh, mm = (int(x) for x in cfg["time"].split(":"))
    local = datetime.combine(day, time(hh, mm), tzinfo=tz)
    at = local.astimezone(timezone.utc)
    return {"dueAt": at.strftime("%Y-%m-%dT%H:%M:%SZ"), "dueDay": day.isoformat(),
            "dueWords": words(local), "dueWordsZone": words(local, with_zone=True)}


def deadline(db: Session, email: str, end: str, cache: dict | None = None) -> dict | None:
    """The approval deadline of `email`'s period ending `end` - by the
    employee's company. None when it cannot be worked out (never raises: a
    deadline must never cost a screen its review panel)."""
    if not end:
        return None
    try:
        import scoped_settings
        key = ("company", (email or "").strip().lower())
        if cache is not None and key in cache:
            cid = cache[key]
        else:
            cid = scoped_settings.company_of_email(db, (email or "").strip().lower())
            if cache is not None:
                cache[key] = cid
        return deadline_for(db, cid, end, cache)
    except Exception as e:   # noqa: BLE001
        print(f"[timesheet_approve_due] no deadline for {email} {end}: {e}")
        return None


def _at(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


# ── Who is belled ────────────────────────────────────────────────────────────

def _super_admins(db: Session, cache: dict) -> list:
    if "owners" not in cache:
        cache["owners"] = sorted({(r.email or "").strip().lower() for r in
                                  db.query(NexusRole).filter(NexusRole.role == "owner").all() if r.email})
    return cache["owners"]


def approvers(db: Session, email: str, review_id: str = "", cache: dict | None = None) -> list:
    """Whoever approves `email`'s Time Sheet now: their manager (else the
    company's HR contact - manager_of), else the manager the review was sent
    to, else the Super Administrators; plus the manager's live stand-in."""
    import approval_delegation
    import timesheet_review as tsr
    cache = {} if cache is None else cache
    em = (email or "").strip().lower()
    lead = tsr.manager_of(db, em)
    if not lead and review_id:
        r = db.query(TimesheetReview).filter(TimesheetReview.id == review_id).first()
        lead = ((r.manager_email if r else "") or "").strip().lower()
    if not lead:
        out = list(_super_admins(db, cache))
    else:
        out = [lead] + [(dl or "").lower() for dl, _dg in approval_delegation.stand_ins(db, em, [lead])]
    return [a for a in dict.fromkeys(out) if a and a != em]


# ── The bells ────────────────────────────────────────────────────────────────

def _label(start: str, end: str) -> str:
    import timesheet_review as tsr
    return f"{tsr.us_date(start)} - {tsr.us_date(end)}"


def _names(db: Session, emails: list) -> str:
    import timesheet_review as tsr
    names = sorted(tsr.display_name(db, e) or e for e in emails)
    if len(names) > NAMES_SHOWN:
        names = names[:NAMES_SHOWN] + [f"{len(emails) - NAMES_SHOWN} more"]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


def bell_text(db: Session, kind: str, start: str, end: str, people: dict) -> tuple[str, str]:
    """(title, body) of the bell for `people` ({email: deadline dict})."""
    import timesheet_review as tsr
    label = _label(start, end)
    first = min(people.values(), key=lambda d: d["dueAt"])
    when = first["dueWordsZone"]
    if len(people) == 1:
        who = next(iter(people))
        name = tsr.display_name(db, who) or who
        if kind == OVERDUE_TYPE:
            return ("Time Sheet Overdue for Approval",
                    f"{name}'s time sheet for {label} was due for your approval by {when}. "
                    "Review and approve it so payroll has the approved hours.")
        return ("Time Sheet Due for Approval",
                f"{name}'s time sheet for {label} is due for your approval by {when}.")
    n = len(people)
    if kind == OVERDUE_TYPE:
        return ("Time Sheets Overdue for Approval",
                f"{n} time sheets for {label} were due for your approval by {when}: {_names(db, list(people))}. "
                "Review and approve them so payroll has the approved hours.")
    return ("Time Sheets Due for Approval",
            f"{n} time sheets for {label} are due for your approval by {when}: {_names(db, list(people))}.")


def _action(people: dict, start: str, pay_types: dict) -> dict:
    """One person: their Time Sheet for the period. Several: People > Time,
    where Timesheets to Review lists them."""
    if len(people) == 1:
        who = next(iter(people))
        act = {"view": "hr", "sub": "hr-time", "timecard": who, "start": start, "payType": pay_types.get(who, "")}
    else:
        act = {"view": "hr", "sub": "hr-time"}
    return {**act, PEOPLE_KEY: sorted(people)}


def _people_of(n: NexusNotification) -> list:
    try:
        return list((json.loads(n.action or "{}") or {}).get(PEOPLE_KEY) or [])
    except (TypeError, ValueError):
        return []


def _live(db: Session, recipient: str, ref: str, lock: bool = False) -> list:
    q = (db.query(NexusNotification)
         .filter(NexusNotification.type.in_(TYPES), NexusNotification.recipient == recipient,
                 NexusNotification.ref_id == ref,
                 or_(NexusNotification.actioned == False, NexusNotification.actioned.is_(None))))  # noqa: E712
    return (q.with_for_update() if lock else q).all()


def _ever(db: Session, kind: str, recipient: str, ref: str) -> bool:
    return db.query(NexusNotification.id).filter(
        NexusNotification.type == kind, NexusNotification.recipient == recipient,
        NexusNotification.ref_id == ref).first() is not None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def sync(db: Session, recipient: str, start: str, end: str, people: dict, pay_types: dict,
         now: datetime) -> int:
    """One approver's bell for one period: send the due / overdue bell when
    its time has come (once each), else rewrite the live one in place.
    Returns how many bells were sent."""
    from notify_company import notification_company
    ref = f"{start}|{end}"
    first = min(_at(d["dueAt"]) for d in people.values())
    phase = OVERDUE_TYPE if now >= first else DUE_TYPE if now >= first - WINDOW else ""
    live = _live(db, recipient, ref, lock=True)
    send = ""
    if phase == OVERDUE_TYPE and not _ever(db, OVERDUE_TYPE, recipient, ref):
        send = OVERDUE_TYPE
    elif phase == DUE_TYPE and not _ever(db, DUE_TYPE, recipient, ref) and not _ever(db, OVERDUE_TYPE, recipient, ref):
        send = DUE_TYPE
    if send:
        for n in live:               # the overdue bell takes the due bell's place
            n.actioned = True
        title, body = bell_text(db, send, start, end, people)
        db.add(NexusNotification(
            id=str(uuid.uuid4()), type=send, recipient=recipient, title=title, body=body, ref_id=ref,
            item_name="", requested_by="", action=json.dumps(_action(people, start, pay_types)),
            actioned=False, read_by="", company=notification_company(db, recipient),
            created_at=_now_iso(), priority=1))
        return 1
    for n in live:
        if sorted(_people_of(n)) != sorted(people):
            n.title, n.body = bell_text(db, n.type, start, end, people)
            n.action = json.dumps(_action(people, start, pay_types))
    return 0


def run(db: Session, now: datetime | None = None) -> int:
    """The daily pass (reminders.run_daily_scan). The caller commits."""
    import backup_manager
    import timesheet_due
    import timesheet_review as tsr
    now = now or datetime.now(timezone.utc)
    cache: dict = {}
    groups: dict = {}       # (approver, start, end) -> {employee: deadline}
    pay_types: dict = {}
    employees = (db.query(NexusEmployee)
                 .filter(NexusEmployee.status.in_(("active", "onboarding"))).all())
    for e in employees:
        em = (e.work_email or "").strip().lower()
        if not em:
            continue
        sp = db.begin_nested()
        try:
            if tsr.outside_review(db, em, e):
                sp.commit()
                continue
            for row in timesheet_due.due(db, em, figures=False):
                if row["state"] not in WAITING or tsr.outside_review(db, em, e, row["end"]):
                    continue
                dl = deadline(db, em, row["end"], cache)
                if not dl:
                    continue
                pay_types[em] = row.get("payType") or ""
                lead = approvers(db, em, row.get("reviewId") or "", cache)
                for a in lead:
                    groups.setdefault((a, row["start"], row["end"]), {})[em] = dl
                # Once the deadline has passed, the employee's backup manager
                # hears too (Neil, 12/13/2026) - they may already approve as a
                # stand-in (backup_manager.managed_directly); the bell is
                # the overdue one only, never the due one.
                if now >= _at(dl["dueAt"]):
                    backup = (backup_manager.backup_of(db, em)[0] or "").strip().lower()
                    if backup and backup != em and backup not in lead:
                        groups.setdefault((backup, row["start"], row["end"]), {})[em] = dl
            sp.commit()
        except Exception as ex:   # noqa: BLE001 - one person's time sheet never stops the pass
            sp.rollback()
            print(f"[timesheet_approve_due] skipped {em}: {ex}")
    sent = 0
    for (a, s, e), people in groups.items():
        sent += sync(db, a, s, e, people, pay_types, now)
    # A live bell whose people all left the list by a path that did not
    # settle it (finalized by HR, closed out, the period moved on) is done.
    for n in (db.query(NexusNotification)
              .filter(NexusNotification.type.in_(TYPES),
                      or_(NexusNotification.actioned == False, NexusNotification.actioned.is_(None))).all()):  # noqa: E712
        start, _, end = (n.ref_id or "").partition("|")
        if (n.recipient, start, end) not in groups:
            n.actioned = True
    return sent


def settle(db: Session, email: str, start: str) -> int:
    """`email`'s Time Sheet for the period starting `start` is no longer
    waiting on its approver (approved, sent back): take them off every live
    bell of that period; a bell with nobody left is done. Never raises (a
    savepoint, so a failed read cannot abort the caller); the caller commits."""
    em = (email or "").strip().lower()
    if not em or not start:
        return 0
    try:
        sp = db.begin_nested()
    except Exception:   # noqa: BLE001
        return 0
    try:
        n_done = 0
        rows = (db.query(NexusNotification)
                .filter(NexusNotification.type.in_(TYPES), NexusNotification.ref_id.like(f"{start}|%"),
                        or_(NexusNotification.actioned == False, NexusNotification.actioned.is_(None)))  # noqa: E712
                .with_for_update().all())
        for n in rows:
            people = _people_of(n)
            if em not in people:
                continue
            left = [p for p in people if p != em]
            if not left:
                n.actioned = True
                n_done += 1
                continue
            _s, _, end = (n.ref_id or "").partition("|")
            cache: dict = {}
            dls = {p: deadline(db, p, end, cache) for p in left}
            dls = {p: d for p, d in dls.items() if d}
            if not dls:
                n.actioned = True
                n_done += 1
                continue
            prev = json.loads(n.action or "{}") or {}
            n.title, n.body = bell_text(db, n.type, start, end, dls)
            pay = {prev.get("timecard"): prev.get("payType", "")} if prev.get("timecard") else {}
            n.action = json.dumps(_action(dls, start, pay))
        sp.commit()
        return n_done
    except Exception as e:   # noqa: BLE001 - a bell must never cost an approval
        sp.rollback()
        print(f"[timesheet_approve_due] bells not settled for {em} {start}: {e}")
        return 0
