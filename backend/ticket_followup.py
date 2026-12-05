"""A parked ticket's follow-up day (Neil, 12/05/2026 - the Tickets redesign,
"Nothing Rots").

A ticket moved to Waiting for User, Waiting for Vendor or On Hold used to sit
there until somebody remembered it. Now every parked ticket carries the moment
it comes back to its assignee as their move (`task_tickets.follow_up_at`, ISO
UTC like the SLA datetimes):

- Moving INTO one of the three states with no day picked sets it to
  FOLLOW_UP_BUSINESS_DAYS business days later (Saturday and Sunday skipped) at
  9:00 AM on the ticket company's clock (its team time zone - the Shifts
  setting maintenance_services.company_zone reads - else California).
- A person who may change the ticket's status may pick another day
  (`followUpAt` on the save: an ISO date reads as 9:00 AM that day on the same
  clock, a datetime as it is; "" on a ticket already parked takes the day off).
- Leaving the three states by ANY path clears it: every status write goes
  through ticket_sla.set_status, which calls `on_status` here.
- `scan` (inside ticket_notify's leader-gated loop, in its worker thread)
  sends the assignee ONE main-bell notice when the day comes
  (ticket_bells.upsert - one row per ticket, updated in place) and stamps
  `follow_up_notified_for` with the day it was sent for, so a day is told
  once and a new day is told again.

NOTHING here changes a ticket's status. A follow-up coming due never closes,
resolves or reopens anything - it only says whose move it is
(frontend/src/tickets/move.js reads `followUpAt` / `followUpDue`).

Confidential (Ask HR) tickets keep a follow-up day like any other, but the
scan never bells for one: its query runs under the global hook that hides
them (database.py), and ticket_bells.upsert refuses one besides.
"""
from datetime import date, datetime, time as dtime, timedelta, timezone

from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

import models

FOLLOW_UP_BUSINESS_DAYS = 2
FOLLOW_UP_AT = dtime(9, 0)                 # on the ticket company's clock
# "waiting" = the legacy Waiting for User (ticket_sla.WAITING_STATUSES).
PARKED_STATUSES = ("waiting_user", "waiting_vendor", "on_hold", "waiting")
_FALLBACK_ZONE = "America/Los_Angeles"
UNSET = object()                           # "the save did not mention followUpAt"


def is_parked(status) -> bool:
    return (status or "") in PARKED_STATUSES


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def company_zone(db: Session, company_id: str = ""):
    """The ticket company's clock: its team time zone, else California."""
    from zoneinfo import ZoneInfo
    try:
        import maintenance_services
        return maintenance_services.company_zone(db, company_id or "")
    except Exception:
        return ZoneInfo(_FALLBACK_ZONE)


def add_business_days(d: date, n: int) -> date:
    """`n` Monday-to-Friday days after `d` (holidays are not skipped - the
    same rule as the overdue reminders)."""
    while n > 0:
        d += timedelta(days=1)
        if d.weekday() < 5:
            n -= 1
    return d


def _at_nine(day: date, zone) -> str:
    import ticket_sla
    return ticket_sla.iso(datetime.combine(day, FOLLOW_UP_AT, tzinfo=zone))


def default_at(db: Session, t, now: datetime | None = None) -> str:
    """FOLLOW_UP_BUSINESS_DAYS business days from now, 9:00 AM on the ticket
    company's clock."""
    zone = company_zone(db, getattr(t, "company_id", "") or "")
    today = (now or _utcnow()).astimezone(zone).date()
    return _at_nine(add_business_days(today, FOLLOW_UP_BUSINESS_DAYS), zone)


def clean(db: Session, t, value) -> str:
    """A save's `followUpAt` as it is stored: "" for blank, an ISO date as
    9:00 AM that day on the ticket company's clock, an ISO datetime as that
    moment (no offset reads as UTC, like every stored ticket datetime).
    Raises ValueError for anything else."""
    import ticket_sla
    raw = str(value or "").strip()
    if not raw:
        return ""
    if len(raw) == 10:
        try:
            return _at_nine(date.fromisoformat(raw), company_zone(db, getattr(t, "company_id", "") or ""))
        except ValueError:
            raise ValueError("Pick a follow-up day.") from None
    when = ticket_sla.parse(raw)
    if when is None:
        raise ValueError("Pick a follow-up day.")
    return ticket_sla.iso(when)


def due(t, now: datetime | None = None) -> bool:
    """The payload's `followUpDue`: parked, and its follow-up day has come."""
    import ticket_sla
    if not is_parked(getattr(t, "status", "")):
        return False
    at = ticket_sla.parse(getattr(t, "follow_up_at", "") or "")
    return at is not None and at <= (now or _utcnow())


def clear(t) -> None:
    t.follow_up_at = ""
    t.follow_up_notified_for = ""


def on_status(t) -> None:
    """ticket_sla.set_status's hook: a ticket that is not parked has no
    follow-up day, whoever moved it and however."""
    if not is_parked(getattr(t, "status", "")) and (
            (getattr(t, "follow_up_at", "") or "") or (getattr(t, "follow_up_notified_for", "") or "")):
        clear(t)


def apply(db: Session, t, prev_status, requested=UNSET, now: datetime | None = None) -> None:
    """Settle the follow-up day after a save (or at filing): `prev_status` is
    what the ticket was before it, `requested` the cleaned followUpAt it
    carried (UNSET when it carried none). Does not commit."""
    import ticket_sla
    if not is_parked(t.status):
        clear(t)
        return
    moved = (t.status or "") != (prev_status or "")
    if requested is not UNSET and requested:
        t.follow_up_at = requested
        return
    if moved:
        # Into a parked state with no day picked. Between two parked states a
        # day still ahead is kept (somebody chose it); one already past, or
        # none, starts over.
        ahead = ticket_sla.parse(t.follow_up_at or "") if is_parked(prev_status) else None
        if ahead is None or ahead <= (now or _utcnow()):
            t.follow_up_at = default_at(db, t, now)
        return
    if requested is not UNSET:   # "" on a ticket already parked: no day
        clear(t)


def words(db: Session, t) -> str:
    """The follow-up day as a person reads it, on the ticket company's clock:
    "12/09/2026 at 9:00 AM"."""
    import ticket_sla
    at = ticket_sla.parse(getattr(t, "follow_up_at", "") or "")
    if at is None:
        return ""
    local = at.astimezone(company_zone(db, getattr(t, "company_id", "") or ""))
    return f"{local.strftime('%m/%d/%Y')} at {local.strftime('%I:%M %p').lstrip('0')}"


# ── The tickets that were already waiting ────────────────────────────────────
BACKFILL_MARK = "tickets.follow_up_backfill_2026_12_05"


def backfill_once(db: Session, now: datetime | None = None) -> int | None:
    """Once (BACKFILL_MARK): a ticket that was parked BEFORE the follow-up day
    existed has none, so it would never come back - the very thing this is
    for. Each gets the ordinary default, counted from this pass (two business
    days, 9:00 AM on its company's clock), and is marked as already told, so
    the day brings it back to Your Move WITHOUT a bell: a release must not
    ring every assignee once per old ticket. A day picked afterwards is told
    as usual. Ask HR tickets get a day too (a date, nothing of the request;
    their bell is refused elsewhere regardless). Changes no status.
    Returns how many tickets got a day, or None when the pass already ran."""
    from routers.task_util import now_iso
    if db.get(models.NexusSetting, BACKFILL_MARK):
        return None
    T = models.TaskTicket
    rows = (db.query(T).execution_options(include_confidential=True)
            .filter(T.status.in_(PARKED_STATUSES), func.coalesce(T.follow_up_at, "") == "").all())
    for t in rows:
        t.follow_up_at = default_at(db, t, now)
        t.follow_up_notified_for = t.follow_up_at
    stamp = now_iso()
    db.add(models.NexusSetting(key=BACKFILL_MARK, value=stamp, updated_by="startup", updated_at=stamp))
    db.commit()
    return len(rows)


# ── The bell ─────────────────────────────────────────────────────────────────

def _days(n: int) -> str:
    return f"{n} Day" if n == 1 else f"{n} Days"


def bell_title(db: Session, t, now: datetime) -> str:
    """ "No Answer From Elena Ruiz in 6 Days" - counted from when the ticket
    started waiting (the SLA pause), else its last comment, else its last
    change; the first day counts as one (move.js says the same)."""
    import ticket_sla
    from ticket_notify import _name_of
    since = (ticket_sla.parse(t.sla_paused_at or "") or ticket_sla.parse(t.last_comment_at or "")
             or ticket_sla.parse(t.modified_at or "") or now)
    n = max(1, int((now - since).total_seconds() // 86400))
    if (t.status or "") == "waiting_vendor":
        return f"No Word From the Vendor in {_days(n)}"
    if (t.status or "") == "on_hold":
        return "On Hold Until Today"
    who = _name_of(db, (t.requester_email or "").strip().lower()) or "the Requester"
    return f"No Answer From {who} in {_days(n)}"


def scan(db: Session, now: datetime | None = None) -> int:
    """One pass: bell the assignee of every parked ticket whose follow-up day
    has come and has not been told yet. Returns how many bells went out.
    Changes no status. Blocking DB work - only ever called from a worker
    thread (ticket_notify._ticket_scan_once)."""
    import ticket_bells
    import ticket_confidential
    import ticket_notify
    import ticket_sla
    from ticket_code import ticket_no

    now = now or _utcnow()
    now_s = ticket_sla.iso(now)
    T = models.TaskTicket
    # No opt-in for confidential tickets: the global hook leaves them out.
    rows = (db.query(T)
            .filter(T.status.in_(PARKED_STATUSES),
                    and_(T.follow_up_at.isnot(None), T.follow_up_at != "", T.follow_up_at <= now_s),
                    func.coalesce(T.follow_up_notified_for, "") != T.follow_up_at,
                    and_(T.assignee_email.isnot(None), T.assignee_email != ""),
                    or_(T.approval_status.is_(None), T.approval_status != "pending"))
            .with_for_update().all())
    sent = 0
    for t in rows:
        if ticket_confidential.is_confidential(t) or not due(t, now):
            continue
        assignee = (t.assignee_email or "").strip().lower()
        t.follow_up_notified_for = t.follow_up_at   # told, or nobody to tell: once either way
        if not ticket_notify._is_sendable(db, assignee):
            continue
        if ticket_bells.upsert(db, kind="ticket_follow_up", recipient=assignee, ticket=t,
                               title=bell_title(db, t, now),
                               body=f"{ticket_no(t.code)} · {t.subject}") is not None:
            sent += 1
    db.commit()
    return sent
