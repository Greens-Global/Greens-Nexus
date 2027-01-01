"""Nexus Daily Briefing (Aug 2026 - Neil's "one email" ask, call 8/21).

Every employee gets exactly ONE email a day, ~2.5 hours before THEIR OWN
shift starts, replacing the scatter of individual Nexus notification emails.
Sections are color-banded by urgency: red (needs your approval), amber
(activity on something you're watching), blue (FYI - manager add-on only in
this phase), green (completed since your last briefing). A section with
nothing in it is omitted, never rendered empty.

Settings live in NexusSetting (key="daily_briefing_config", JSON value) -
same pattern as ticket_notify.py. `mode`:
  - "off"  - loop still scans + logs (so timing/dedupe can be watched) but
             never sends mail.
  - "test" - computes each real employee's real content, but the SEND is
             redirected to `test_recipients` with a "[TEST -> original]"
             subject prefix, so every employee's actual briefing can be
             eyeballed without anyone else receiving anything. This is the
             mode Phase 1 ships in - Neil was explicit: build it, don't turn
             it on for real people until it's proven.
  - "live" - sends to the real employee.

Dedupe + "since last briefing" cursor is NexusDailyBriefingLog (models.py) -
one row per (employee, shift-local calendar day). Shift-start resolution
reuses routers.timeclock._shift_start_for / _shift_local_now rather than
reimplementing shift lookup - those already handle ScheduledShift ->
ShiftAssignment -> preset fallback and, as of Sep 11, the Shift preset's own
`timezone` field (e.g. GG India's shift stays anchored to IST) instead of
guessing the employee's zone from their last punch's browser offset.

Timing (Sep 27): the before-shift lead is `leadMinutes` in the config (30 to
360, default 150). People with NO shift on their local "today" (a day off on
their Shift preset, a weekend, or no preset and no published scheduled shift)
used to never get a briefing. With `includeNoShift` on they get one at
`defaultSendTime` (local HH:MM) in their own zone: their assigned Shift
preset's timezone when they have one, else `defaultTimeZone`. Off by default
so a deploy never starts mailing a new group of people on its own.
"""
import asyncio
import json
import re
import uuid
from datetime import datetime, timezone, timedelta, date, time as dtime
from html import escape
from urllib.parse import urlencode

from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import and_, func, or_, text
from sqlalchemy.orm import Session

import models
from database import SessionLocal
import graph_mail
import briefing_card
import briefing_mail_actions
import task_mail_actions
import ticket_mail_templates
from ticket_code import display_number
from app_url import app_url
from routers.task_util import task_assignees
from routers.timeclock import _shift_start_for, _shift_local_now
import job_switch

_SETTINGS_KEY = "daily_briefing_config"
_DEFAULT_SETTINGS = {
    "mode": "off",              # off|test|live
    "test_recipients": [],
    # Outlook card on the email (briefing_card.py), off | quick | full. Off by
    # default (Sep 26): Outlook dictates a card's colors and buttons.
    #   quick - our designed email plus a small collapsed "decisions waiting"
    #           card on top whose Approve / Reject act inside Outlook.
    #   full  - the whole briefing as a card, replacing the designed email.
    # A saved True from the earlier on/off switch means "full".
    "outlook_card": "off",
    # Timing (Sep 27). leadMinutes = how long before a shift starts the
    # briefing goes out. The other three cover people with no shift today:
    # off by default, sent at defaultSendTime (local 24h HH:MM) in the
    # person's own zone, else defaultTimeZone.
    "leadMinutes": 150,
    "includeNoShift": False,
    "defaultSendTime": "07:00",
    "defaultTimeZone": "America/Los_Angeles",
}


def card_style(cfg: dict) -> str:
    v = cfg.get("outlook_card")
    if v is True:
        return "full"
    return v if v in ("quick", "full") else "off"

TRIGGER_MINUTES_BEFORE_SHIFT = 150   # 2.5h - agreed on the call
SCAN_EVERY_SEC = 15 * 60             # tight enough to catch a shift-relative
                                      # instant within 15 minutes, matching
                                      # timeclock_watch.py's 30-min precedent
                                      # for a similar per-person threshold
LOOKBACK_DAYS_MAX = 14               # the window never reaches further back (two weeks off)
LOOKBACK_HOURS_FIRST_RUN = 48        # "since" window when an employee has no
                                      # prior briefing logged yet
LEAD_MINUTES_MIN, LEAD_MINUTES_MAX = 30, 360
NO_SHIFT_CATCH_UP_MIN = 240          # a no-shift send still goes out if the
                                      # scan (or a restart) runs up to 4h after
                                      # the default time; later than that the
                                      # day is skipped rather than mailing at night
_FALLBACK_TZ = "America/Los_Angeles"
_HHMM = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def _valid_zone(name) -> bool:
    if not isinstance(name, str) or not name.strip():
        return False
    try:
        ZoneInfo(name.strip())
        return True
    except (ZoneInfoNotFoundError, ValueError):
        return False


def validate_timing(patch: dict) -> dict:
    """Checks and normalizes the timing keys of a config patch. Raises
    ValueError with a readable message on a bad value; keys not present are
    left alone."""
    out = dict(patch)
    if "leadMinutes" in out:
        v = out["leadMinutes"]
        if isinstance(v, bool) or not isinstance(v, int) or not (LEAD_MINUTES_MIN <= v <= LEAD_MINUTES_MAX):
            raise ValueError(f"Minutes before shift must be a whole number from {LEAD_MINUTES_MIN} to {LEAD_MINUTES_MAX}.")
    if "includeNoShift" in out and not isinstance(out["includeNoShift"], bool):
        raise ValueError("includeNoShift must be true or false.")
    if "defaultSendTime" in out:
        v = str(out["defaultSendTime"] or "").strip()
        if not _HHMM.match(v):
            raise ValueError("Default send time must be HH:MM (24-hour), for example 07:00.")
        out["defaultSendTime"] = v
    if "defaultTimeZone" in out:
        if not _valid_zone(out["defaultTimeZone"]):
            raise ValueError("Default time zone must be a valid IANA name, for example America/Los_Angeles.")
        out["defaultTimeZone"] = out["defaultTimeZone"].strip()
    return out


def lead_minutes(cfg: dict) -> int:
    v = cfg.get("leadMinutes")
    if isinstance(v, int) and not isinstance(v, bool) and LEAD_MINUTES_MIN <= v <= LEAD_MINUTES_MAX:
        return v
    return TRIGGER_MINUTES_BEFORE_SHIFT


def _default_send_time(cfg: dict) -> dtime:
    m = _HHMM.match(str(cfg.get("defaultSendTime") or ""))
    return dtime(int(m.group(1)), int(m.group(2))) if m else dtime(7, 0)


def _default_zone(cfg: dict) -> str:
    v = cfg.get("defaultTimeZone")
    return v.strip() if _valid_zone(v) else _FALLBACK_TZ


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def _fmt_date(iso_str: str) -> str:
    """ISO (YYYY-MM-DD) -> MM/DD/YYYY, per the US date-format convention."""
    try:
        return datetime.strptime(iso_str, "%Y-%m-%d").strftime("%m/%d/%Y")
    except (TypeError, ValueError):
        return iso_str or ""


def _since(*stamps) -> dict:
    """The row's `since` key - when this item started waiting on the person -
    from the first timestamp that exists, or no key at all when the source
    row never recorded one (never an invented "now"). The page sends it on as
    `createdAt`; the email templates read their own keys and never see it."""
    for v in stamps:
        if v:
            return {"since": v}
    return {}


def _sentence(text: str) -> str:
    """First letter upper-cased, the rest left alone (so task codes and names
    inside the text keep their own casing)."""
    return text[:1].upper() + text[1:] if text else ""


# ── Settings ───────────────────────────────────────────────────────────────

def get_settings(db: Session) -> dict:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == _SETTINGS_KEY).first()
    if not row or not row.value:
        return json.loads(json.dumps(_DEFAULT_SETTINGS))
    try:
        cfg = json.loads(row.value)
    except (TypeError, ValueError):
        cfg = {}
    merged = json.loads(json.dumps(_DEFAULT_SETTINGS))
    merged.update(cfg)
    return merged


def save_settings(db: Session, patch: dict, actor_email: str) -> dict:
    """Merge a PATCH into what is stored now, under the row lock
    (scoped_settings.merge_save) - two saves at once keep both changes."""
    import scoped_settings

    def build(stored: dict) -> dict:
        merged = json.loads(json.dumps(_DEFAULT_SETTINGS))
        merged.update(stored)
        merged.update(patch)
        return merged
    merged = scoped_settings.merge_save(db, _SETTINGS_KEY, build, actor_email)
    db.commit()
    return merged


# ── Trigger + dedupe ──────────────────────────────────────────────────────

def _last_log(db: Session, email: str):
    """The last briefing actually SENT - a day logged without a send (nothing
    to say, a holiday, time off) never moves the "since" window, so what
    happened that day comes in the next email (Nov 17 2026: the newest row,
    sent or not, used to reset the window to the 48-hour fallback)."""
    return (db.query(models.NexusDailyBriefingLog)
            .filter(models.NexusDailyBriefingLog.employee_email == email,
                    models.NexusDailyBriefingLog.sent_at != "")
            .order_by(models.NexusDailyBriefingLog.created_at.desc())
            .first())


# ── Days with no briefing (Neil, 11/17/2026) ────────────────────────────────
# A company holiday on the person's calendar (a Day Off - a half day or an
# optional holiday still sends) skips everyone; a full day of the person's own
# approved time off skips them unless they manage someone. The send time comes
# from shift_expect, which knows neither, so a 3:30 AM "before your shift"
# email used to arrive on Thanksgiving and every day of a vacation.

def holiday_off(db: Session, emp: "models.NexusEmployee", iso: str) -> bool:
    if not emp or not emp.company:
        return False
    import holiday_policies
    rows = (db.query(models.HrCompanyHoliday)
            .filter(models.HrCompanyHoliday.company_id == emp.company, models.HrCompanyHoliday.date == iso).all())
    if not rows:
        return False
    country = holiday_policies.person_country(
        emp, holiday_policies.company_countries(db, [emp.company]).get(emp.company, ""))
    h = holiday_policies.holidays_by_date(rows, country).get(iso)
    return bool(h) and (h.get("type") or "mandatory") == "mandatory"


def on_time_off(db: Session, email: str, iso: str) -> bool:
    """A FULL day of approved time off (a request with hours is part of a day)."""
    return (db.query(models.TimeOffRequest.id)
            .filter(func.lower(models.TimeOffRequest.employee_email) == (email or "").lower(),
                    models.TimeOffRequest.status == "approved",
                    models.TimeOffRequest.start_date <= iso,
                    or_(models.TimeOffRequest.end_date >= iso,
                        and_(func.coalesce(models.TimeOffRequest.end_date, "") == "",
                             models.TimeOffRequest.start_date == iso)),
                    func.coalesce(models.TimeOffRequest.start_time, "") == "").first()) is not None


def manages_anyone(db: Session, email: str) -> bool:
    return (db.query(models.NexusEmployee.id)
            .filter(func.lower(models.NexusEmployee.manager_email) == (email or "").lower()).first()) is not None


def skip_reason(db: Session, emp: "models.NexusEmployee", iso: str) -> str:
    """'holiday' / 'time_off' when this person gets no briefing on `iso`."""
    if holiday_off(db, emp, iso):
        return "holiday"
    if on_time_off(db, emp.work_email, iso) and not manages_anyone(db, emp.work_email):
        return "time_off"
    return ""


def _log_skip(db: Session, emp: "models.NexusEmployee", briefing_date: str, mode: str) -> None:
    """A row for a day with no email, so the scan does not ask again today."""
    db.add(models.NexusDailyBriefingLog(
        id=str(uuid.uuid4()), employee_email=emp.work_email, briefing_date=briefing_date, sent_at="", mode=mode,
        red_count=0, amber_count=0, blue_count=0, green_count=0, created_at=_now_iso()))
    db.commit()


def _clock(hhmm: str) -> str:
    """'08:00' -> '8:00 AM'."""
    try:
        t = datetime.strptime((hhmm or "")[:5], "%H:%M")
    except ValueError:
        return ""
    return t.strftime("%I:%M %p").lstrip("0")


def today_line_for(db: Session, email: str, iso: str) -> str:
    """'Your shift 8:00 AM - 4:30 PM, Round Rock' - the one expected-shift rule
    (shift_expect), the published shift's label as its place. '' when no shift."""
    try:
        import shift_expect
        exp = shift_expect.expected_start(db, email, date.fromisoformat(iso))
    except Exception:
        return ""
    if not exp or not exp.get("start"):
        return ""
    start, end = _clock(exp.get("start")), _clock(exp.get("end") or "")
    if not start:
        return ""
    label = ""
    if exp.get("source") == "scheduled":
        row = (db.query(models.ScheduledShift.label)
               .filter(func.lower(models.ScheduledShift.employee_email) == (email or "").lower(),
                       models.ScheduledShift.work_date == iso, models.ScheduledShift.published == 1)
               .order_by(models.ScheduledShift.start_hhmm).first())
        label = ((row[0] if row else "") or "").strip()
    text = f"Your shift {start} - {end}" if end else f"Your shift starts at {start}"
    return f"{text}, {label}" if label else text


def since_label_for(since_iso: str, briefing_date: str, local_now: datetime) -> str:
    """'Tuesday, 11/24/2026' when the last briefing sent was before yesterday -
    the first one back after days off says how far back it reaches."""
    if not since_iso or not briefing_date:
        return ""
    try:
        sent = datetime.strptime(since_iso[:19], "%Y-%m-%dT%H:%M:%S")
        day = date.fromisoformat(briefing_date)
    except ValueError:
        return ""
    if local_now is not None:
        sent = sent + (local_now - datetime.now(timezone.utc).replace(tzinfo=None))
        # The recipient's own today, not the shift's date: a shift starting
        # just after midnight is briefed the evening before, and its date
        # would read every email as a two-day gap (review, 11/17/2026).
        day = local_now.date()
    if (day - sent.date()).days < 2:
        return ""
    return f"{sent.strftime('%A')}, {sent.strftime('%m/%d/%Y')}"


def _leave_labeler(db: Session, recipient: str):
    """r -> the time-off type as `recipient`'s briefing names it. A
    confidential request (Neil, Sep 30) still shows its type to everyone -
    only its note is private, and the briefing never carries notes."""
    return lambda r: r.type or "time off"


def _already_logged_today(db: Session, email: str, briefing_date: str) -> bool:
    return (db.query(models.NexusDailyBriefingLog)
            .filter(models.NexusDailyBriefingLog.employee_email == email,
                    models.NexusDailyBriefingLog.briefing_date == briefing_date)
            .first()) is not None


def _trigger_due(db: Session, email: str, lead: int = TRIGGER_MINUTES_BEFORE_SHIFT) -> tuple:
    """(due: bool, briefing_date: str, local_now: datetime) - due once the
    employee's SHIFT's own timezone has reached shift_start minus
    TRIGGER_MINUTES_BEFORE_SHIFT, for a shift on today's or tomorrow's date in
    that zone (whichever the trigger window actually falls on - a person whose
    shift starts at 1am local needs their briefing to fire while "today" by
    wall clock is still yesterday's date, exactly like the call-out to reject
    a fixed UTC hour). Uses the Shift preset's own `timezone` field (e.g. GG
    India's 18:00 shift stays on IST) rather than guessing the employee's
    timezone from their last punch - a team's shift clock doesn't move just
    because someone hasn't punched in yet."""
    # Candidate dates span a full day either side of UTC-today rather than the
    # employee's own local date: which calendar date a shift is scheduled/
    # assigned on is independent of the timezone the shift then runs in, and a
    # +/-1 day window comfortably covers every real-world UTC offset (-12..+14).
    utc_today = datetime.now(timezone.utc).date()
    for dd in (utc_today - timedelta(days=1), utc_today, utc_today + timedelta(days=1)):
        shift = _shift_start_for(db, email, dd)
        if not shift:
            continue
        hh, mm = shift[0].split(":")
        local_now = _shift_local_now(shift[2])
        shift_start = datetime.combine(dd, datetime.min.time()).replace(hour=int(hh), minute=int(mm))
        trigger_at = shift_start - timedelta(minutes=lead)
        if trigger_at <= local_now < shift_start and not _already_logged_today(db, email, dd.isoformat()):
            return True, dd.isoformat(), local_now
    return False, "", _shift_local_now("America/Los_Angeles")


def _no_shift_eligible(emp: "models.NexusEmployee") -> bool:
    """Who the no-shift default may mail: active, not deleted, internal
    (Microsoft 365) staff. Shift sends never needed this filter since only a
    current employee has a shift; without it a default time would reach
    offboarded people and HR-record-only externals."""
    return ((emp.status or "active") == "active" and not (emp.deleted_at or "")
            and (emp.identity_type or "internal") == "internal")


def _person_zone(db: Session, email: str, cfg: dict) -> str:
    """The person's own time zone when Nexus knows it: the one they set for
    themselves (My Profile > Date & Time, person_zone.py, 11/13/2026), else
    their assigned Shift preset's timezone, which still holds on their days
    off, else the configured default."""
    import person_zone
    own = person_zone.stored(db, email)
    if own:
        return own
    assign = db.query(models.ShiftAssignment).filter(models.ShiftAssignment.employee_email == email).first()
    if assign and assign.shift_id:
        preset = db.query(models.Shift).filter(models.Shift.id == assign.shift_id).first()
        if preset and _valid_zone(preset.timezone):
            return preset.timezone.strip()
    return _default_zone(cfg)


def _no_shift_due(db: Session, email: str, cfg: dict) -> tuple:
    """(due, briefing_date, local_now) for a person with no shift on their
    local today. "No shift" is decided by the same _shift_start_for the shift
    path uses: no published ScheduledShift on that date and, if they have a
    Shift preset, the weekday is not one of its working days. Due from the
    default send time until NO_SHIFT_CATCH_UP_MIN later. The dedupe row is per
    local date, so a person whose shift path already logged today (or a shift
    published after this sent) is never mailed twice for the same day."""
    local_now = _shift_local_now(_person_zone(db, email, cfg))
    today = local_now.date()
    if _shift_start_for(db, email, today):
        return False, "", local_now
    send_at = datetime.combine(today, _default_send_time(cfg))
    if not (send_at <= local_now < send_at + timedelta(minutes=NO_SHIFT_CATCH_UP_MIN)):
        return False, "", local_now
    if _already_logged_today(db, email, today.isoformat()):
        return False, "", local_now
    return True, today.isoformat(), local_now


# ── Content ───────────────────────────────────────────────────────────────

def _collaborator_emails(t: "models.Task") -> set:
    # Same guard as task_util.email_list: a null in follower_emails would raise
    # here too, and this runs inside the briefing loop where the failure is
    # silent rather than a visible 500.
    return set(task_assignees(t)) | {(t.owner_email or "").lower()} | \
           {f.lower() for f in (t.follower_emails or []) if isinstance(f, str)}


def _item_action_rows(db: Session, email: str, is_manager: bool) -> list:
    """Read-only against models.ItemCheckout / models.ItemAssignment. The
    rows that are the reader's own (to hand over, to confirm, to accept) are
    queried directly; the approval to address is walled with Item
    Management's rule (routers.items.walled_item_rows) and the extensions
    come from the Approvals source itself, so the briefing never disagrees
    with the Approvals badge (Nov 2026 review). `is_manager` is kept for the
    caller's signature; the items-manager rule decides now."""
    # Every row here is a physical handover, a photo requirement, or an
    # allocator pick (per CLAUDE.md's "photos are evidence" rule) - none of
    # that can be a one-click email action, so these stay "Open in Nexus"
    # only. Module tag drives the email's per-module accordion grouping.
    rows = []
    items_url = f"{app_url()}/itemmanagement"
    me = _items_user(db, email)
    from routers.items import walled_item_rows
    for c in walled_item_rows(db.query(models.ItemCheckout)
                              .filter(models.ItemCheckout.status == "pending",
                                      models.ItemCheckout.approver_email == email),
                              models.ItemCheckout, db, me).all():
        rows.append({"title": f"Approve Checkout: {c.item_name}",
                     "detail": f"Requested by {c.requested_by}", "url": items_url, "module": "items",
                     **_since(c.created_at)})
    for c in (db.query(models.ItemCheckout)
              .filter(models.ItemCheckout.status == "approved",
                      models.ItemCheckout.assigned_allocator_email == email).all()):
        # Waiting on the allocator since the approval (resolved_at), not the ask.
        rows.append({"title": f"Hand Over: {c.item_name}",
                     "detail": f"Approved for {c.requested_by}", "url": items_url, "module": "items",
                     **_since(c.resolved_at, c.created_at)})
    for c in (db.query(models.ItemCheckout)
              .filter(models.ItemCheckout.status == "pending_receipt",
                      models.ItemCheckout.requested_by_email == email).all()):
        rows.append({"title": f"Confirm Receipt: {c.item_name}",
                     "detail": "Handed over - confirm you received it", "url": items_url, "module": "items",
                     **_since(c.handed_over_at, c.created_at)})
    for a in (db.query(models.ItemAssignment)
              .filter(models.ItemAssignment.status == "pending_acceptance",
                      models.ItemAssignment.assignee_email == email).all()):
        rows.append({"title": f"Accept Assignment: {a.item_name}",
                     "detail": f"Assigned by {a.assigned_by}", "url": items_url, "module": "items",
                     **_since(a.created_at)})
    # Extensions to decide: exactly the Approvals source (approvals_inbox:
    # an items manager, inside the company wall, never their own ask), so the
    # briefing and the Approvals badge agree (review, Nov 2026). `is_manager`
    # (has reports) no longer decides it - the items-manager rule does.
    import approvals_inbox
    for r in approvals_inbox._item_extensions(db, me, {}):
        # No `since`: the extension ask stamps no time of its own and the
        # checkout's created_at is the original request, not this wait.
        rows.append({"title": f"Approve Extension: {_fact(r, 'Item')}",
                     "detail": f"{r['person']['name']} requested {_fact(r, 'More Days')} more day(s)",
                     "url": items_url, "module": "items"})
    return rows


def _items_user(db: Session, email: str) -> dict:
    """The briefing reader as Item Management sees them (email + tier), for
    the company wall and the items-manager rule."""
    import auth
    return {"email": email, "level": auth.level_for(email, db)}


def _fact(row: dict, label: str) -> str:
    return next((f.get("value", "") for f in row.get("facts") or [] if f.get("label") == label), "")


def _ticket_url(*, ticket_id: str, for_requester: bool) -> str:
    return ticket_mail_templates._ticket_url(app_url(), ticket_id, for_requester=for_requester)


def _ticket_ref(code: str) -> str:
    """A ticket's number as the email's ID column shows it: "#27", the same as
    everywhere else (Oct 1) - never the stored, zero-padded "000027"."""
    shown = display_number(code)
    return f"#{shown}" if shown else ""


def _ticket_action_rows(db: Session, email: str) -> list:
    """Read-only against models.TaskTicket, same pattern as
    _item_action_rows. Only the approval decision is a plain yes/no with no
    picker attached - it gets a one-click Approve/Reject (rejecting still
    lands on the confirm page since a reason is required there, same as
    Nexus itself - see routers/briefing_actions.py). An assigned, unresolved
    ticket has no single safe one-click resolution (status change needs a
    resolution reason) so it stays "Open in Nexus" only, same reasoning as
    the checkout/assignment rows above (Pranshu, Sep 20)."""
    rows = []
    for t in (db.query(models.TaskTicket)
              .filter(models.TaskTicket.approval_status == "pending",
                      models.TaskTicket.approver_email == email,
                      models.TaskTicket.status.notin_(["resolved", "closed"])).all()):
        rows.append({
            "title": f"Approve: {t.subject}",
            "detail": f"{_ticket_ref(t.code) or 'Ticket'} - waiting on your decision",
            "url": _ticket_url(ticket_id=t.id, for_requester=False),
            "module": "tickets",
            "action_kind": "ticket_approval", "action_id": t.id, "action_email": email,
            # The approver is named at intake, so the wait starts with the ticket.
            **_since(t.created_at),
        })
    for t in (db.query(models.TaskTicket)
              .filter(models.TaskTicket.assignee_email == email,
                      models.TaskTicket.status.notin_(["resolved", "closed"])).all()):
        rows.append({
            "ref": _ticket_ref(t.code), "title": t.subject,
            # Title Case status label, the same one the ticket emails use.
            "detail": f"Assigned to you - {ticket_mail_templates.status_label(t.status or 'new')}",
            "url": _ticket_url(ticket_id=t.id, for_requester=False),
            "module": "tickets",
            **_since(t.created_at),
        })
    return rows


def _ticket_needs_to_know_rows(db: Session, email: str, since_iso: str) -> list:
    """By requester_update_at (a reply or change they can see, by someone else),
    never last_comment_at: an internal note and their own reply move that one."""
    rows = []
    for t in (db.query(models.TaskTicket)
              .filter(models.TaskTicket.requester_email == email,
                      models.TaskTicket.requester_update_at >= since_iso,
                      models.TaskTicket.requester_update_at != "",
                      models.TaskTicket.status.notin_(["resolved", "closed"])).all()):
        rows.append({
            "ref": _ticket_ref(t.code), "title": t.subject,
            "detail": "New activity on your ticket",
            "url": _ticket_url(ticket_id=t.id, for_requester=True),
            "module": "tickets",
        })
    return rows


def _ticket_completed_rows(db: Session, email: str, since_iso: str) -> list:
    rows = []
    for t in (db.query(models.TaskTicket)
              .filter(models.TaskTicket.requester_email == email,
                      models.TaskTicket.status.in_(["resolved", "closed"]),
                      models.TaskTicket.resolved_at >= since_iso,
                      models.TaskTicket.resolved_at != "").all()):
        rows.append({
            "ref": _ticket_ref(t.code), "title": t.subject,
            "detail": "Resolved" if t.status == "resolved" else "Closed",
            "url": _ticket_url(ticket_id=t.id, for_requester=True),
            "module": "tickets",
        })
    return rows


_ESIGN_URL = "/documents/documents-esign"   # same landing every internal signer's own notification email already uses (esign.py _send_sign_email) - no per-envelope deep link exists for internal parties, so this is not a step down from what they get today.


def _esign_action_rows(db: Session, email: str) -> list:
    """Read-only against HrSignRequest/HrSignParty (Nexus Sign, part of the
    Documents module). Reuses esign.py's own _its_their_turn rather than
    re-deriving it - sequential vs parallel routing, acting-role filtering
    (signer/approver/certified_delivery vs a CC) and the decline/consent
    edge cases are intricate enough that a second copy would drift (Pranshu,
    Sep 20). External parties are skipped: they sign via a token link with no
    Nexus login, so there is no Nexus account to send a briefing to. Signing
    itself is never a one-click mail action - it is a drawn/typed signature
    plus ESIGN/UETA consent, which is exactly the kind of thing CLAUDE.md's
    "photos are evidence" rule already rules out for a bare link."""
    from routers.esign import _its_their_turn
    rows = []
    candidates = (db.query(models.HrSignParty)
                  .filter(models.HrSignParty.email == email, models.HrSignParty.kind == "internal",
                          models.HrSignParty.status.in_(["waiting", "notified", "viewed"])).all())
    if not candidates:
        return rows
    req_ids = {p.request_id for p in candidates}
    reqs = {r.id: r for r in db.query(models.HrSignRequest)
            .filter(models.HrSignRequest.id.in_(req_ids), models.HrSignRequest.status == "pending").all()}
    for p in candidates:
        req = reqs.get(p.request_id)
        if not req or not _its_their_turn(req, p):
            continue
        own_sheet = _own_time_sheet_to_sign(db, req, p)
        if own_sheet:
            rows.append(own_sheet)
            continue
        rows.append({
            "title": f"Sign: {req.title}",
            "detail": "Signature required",
            # Workday signs it for everyone (Documents needs a grant) - esign._sign_link.
            "url": f"{app_url()}/workday/sign:{p.id}",
            "module": "documents",
            # A party records no notified_at, so the envelope's send is the
            # closest honest start of the wait.
            **_since(req.created_at),
        })
    return rows


def _own_time_sheet_to_sign(db: Session, req, party) -> dict | None:
    """The person's OWN Time Sheet out for their signature, as a Time Sheet
    row with a Sign Time Sheet button (Neil, 11/12/2026: the reminder stays
    until the time sheet is finalized, and the signature is that last step).
    None for any other envelope, or a manager / HR party on an old
    three-signer one - those stay plain "Sign:" Documents rows."""
    import timesheet_review as tsr
    if (getattr(req, "link_kind", "") or "") != tsr.LINK_KIND or party.role_key != "employee":
        return None
    r = db.query(models.TimesheetReview).filter(models.TimesheetReview.id == req.link_id).first()
    if r is None:
        return None
    span = f"{_fmt_date(r.period_start)} - {_fmt_date(r.period_end)}"
    if tsr.in_correction(r):
        title, detail = "Sign Your Corrected Time Sheet", f"HR corrected {span} - sign it to finalize your pay."
    else:
        who = tsr.display_name(db, r.agreed_by) if r.agreed_by else "Your manager"
        title, detail = "Sign Your Time Sheet", f"{who} approved {span} - sign it to finalize your pay."
    url = f"{app_url()}/workday/sign:{party.id}"
    return {"title": title, "detail": detail, "url": url, "module": "timecard",
            "cta": ("Sign Time Sheet", url), "urgency": "overdue", **_since(req.created_at)}


def _envelope_url(request_id: str) -> str:
    """That envelope, opened - the ?request= link Nexus Sign's own
    completion email uses (ESign reads it on mount). The bare signatures page
    left the reader to find which document the row meant (11/05/2026)."""
    return f"{app_url()}/documents/documents-esign-requests?request={request_id}"


def _esign_needs_to_know_rows(db: Session, email: str, since_iso: str) -> list:
    """Envelopes you sent where a party declined since your last briefing -
    the one mid-flight esign event that needs your attention without waiting
    for full completion (a decline usually means re-sending to someone
    else)."""
    rows = []
    # Dedupe in Python, not .distinct() - HrSignRequest has JSON (not JSONB)
    # columns, which Postgres has no equality operator for, so a
    # SELECT DISTINCT across the full entity 500s there (fine on SQLite,
    # which is why local testing never caught it).
    seen_ids, declined = set(), []
    for req in (db.query(models.HrSignRequest)
                .join(models.HrSignEvent, models.HrSignEvent.request_id == models.HrSignRequest.id)
                .filter(models.HrSignRequest.created_by == email,
                        models.HrSignEvent.type == "declined",
                        models.HrSignEvent.at >= since_iso).all()):
        if req.id not in seen_ids:
            seen_ids.add(req.id)
            declined.append(req)
    for req in declined:
        rows.append({
            "title": f"Declined: {req.title}",
            "detail": "A signer declined - review and re-send if needed",
            "url": _envelope_url(req.id),
            "module": "documents",
        })
    return rows


def _esign_completed_rows(db: Session, email: str, since_iso: str) -> list:
    my_party_reqs = {p.request_id for p in
                      db.query(models.HrSignParty)
                      .filter(models.HrSignParty.email == email, models.HrSignParty.kind == "internal").all()}
    rows = []
    for req in (db.query(models.HrSignRequest)
                .filter(models.HrSignRequest.status == "completed",
                        models.HrSignRequest.completed_at >= since_iso,
                        (models.HrSignRequest.created_by == email) |
                        (models.HrSignRequest.id.in_(my_party_reqs))).all()):
        rows.append({
            "title": f"Fully Executed: {req.title}",
            "detail": "Completed",
            "url": _envelope_url(req.id),
            "module": "documents",
        })
    return rows


def _red_rows(db: Session, email: str, my_reports: dict) -> list:
    rows = []
    # Filtered in Python rather than SQL: assignee_emails is a JSON list and
    # there is no containment predicate that works on both SQLite and Postgres.
    # The pre-filter keeps the scan to pending approvals only.
    for t in [x for x in db.query(models.Task)
              .filter(models.Task.type == "approval",
                      models.Task.approval_status == "pending").all()
              if email in task_assignees(x)]:
        rows.append({
            "title": f"Approve: {t.title}",
            "detail": "Waiting on your decision",
            "url": f"{app_url()}/tasks/mine?task={t.id}",
            "module": "tasks", "task_id": t.id,
            # One decision, no photo/picker required - safe to act on straight
            # from the email (via the confirm page, not a bare GET - see
            # briefing_mail_actions.py for why).
            "action_kind": "task_approval", "action_id": t.id, "action_email": email,
            # Nothing records when approval was asked for, so the task's own
            # creation is the start of the wait.
            **_since(t.created_at),
        })
    if my_reports:
        # One card per employee, not one per request - a person with several
        # pending requests (e.g. two separate vacation windows) used to get a
        # separate card each, which made the same "Approve X's time off" line
        # repeat and drowned out the rest of the section (Pranshu, Sep 15).
        by_employee = {}
        leave = _leave_labeler(db, email)
        for r in (db.query(models.TimeOffRequest)
                  .filter(models.TimeOffRequest.status == "pending",
                          # approved by the manager, waiting for HR: not theirs now
                          func.coalesce(models.TimeOffRequest.approval_stage, "") != "hr",
                          models.TimeOffRequest.employee_email.in_(list(my_reports))).all()):
            by_employee.setdefault((r.employee_email or "").lower(), []).append(r)
        for emp_email, reqs in by_employee.items():
            emp = my_reports.get(emp_email)
            name = f"{emp.first_name} {emp.last_name}".strip() if emp else emp_email
            reqs.sort(key=lambda r: r.start_date)
            if len(reqs) == 1:
                r = reqs[0]
                rows.append({
                    "title": f"Approve: {name}'s Time Off ({leave(r)})",
                    "detail": f"{_fmt_date(r.start_date)} - {_fmt_date(r.end_date)}",
                    "url": f"{app_url()}/timeclock",
                    "module": "time_off",
                    # Only a single, unambiguous request gets a one-click
                    # decision - a bundled card (below) covers several requests
                    # at once and there is no single Approve to bind the link to.
                    "action_kind": "timeoff_approval", "action_id": r.id, "action_email": email,
                    **_since(r.created_at),
                })
            else:
                types = {leave(r) for r in reqs}
                same_type = next(iter(types)) if len(types) == 1 else None
                label = f"({same_type})" if same_type else f"({len(reqs)} requests)"
                rows.append({
                    "title": f"Approve: {name}'s Time Off {label}",
                    "detail": f"{len(reqs)} pending requests",
                    "url": f"{app_url()}/timeclock",
                    "module": "time_off",
                    # Each request keeps its own Approve / Reject, and the HTML
                    # email adds Approve All / Reject All for the card, opening
                    # a page where any or all of them are ticked and decided
                    # at once (Neil, Oct 26 - a pair per line alone let him
                    # decide only one per click). See _bundle_buttons.
                    "sub_actions": [{
                        "detail": f"{_fmt_date(r.start_date)} - {_fmt_date(r.end_date)}" +
                                  ("" if same_type else f" ({leave(r)})"),
                        "action_kind": "timeoff_approval", "action_id": r.id, "action_email": email,
                        **_since(r.created_at),
                    } for r in reqs],
                    # The card has waited as long as its oldest request.
                    **_since(min((r.created_at for r in reqs if r.created_at), default="")),
                })
    rows.extend(_timecard_rows(db, email))
    rows.extend(_timesheet_review_rows(db, email))
    rows.extend(_unsigned_rows(db, email))
    rows.extend(_punch_fix_rows(db, my_reports))
    rows.extend(_shift_request_rows(db, email, my_reports))
    rows.extend(_item_action_rows(db, email, bool(my_reports)))
    rows.extend(_ticket_action_rows(db, email))
    rows.extend(_esign_action_rows(db, email))
    rows.extend(_packet_verify_rows(db, email))
    rows.extend(_yours_to_do_rows(db, email))
    return rows


def _packet_verify_rows(db: Session, email: str) -> list:
    """A packet generated and waiting for the reader to check and send - a
    promotion their manager started, an offer, a hiring packet - every morning
    until it is sent or voided (Pranshu, 12/18/2026: "it should also come in
    the daily briefing till it is approved"). Exactly the Approvals source
    (approvals_inbox "Packets To Verify"), so the email, the list and the
    badge agree. A read that fails is left out; the briefing still sends."""
    import approvals_inbox
    try:
        got = approvals_inbox._hr_packets_to_verify(db, _items_user(db, email), {})
    except Exception:   # noqa: BLE001 - one list never stops the morning email
        import logging
        logging.getLogger(__name__).exception("briefing: packets to verify failed")
        db.rollback()
        return []
    rows = []
    for r in got:
        link = r.get("link") or {}
        path = "/".join(x for x in (link.get("view") or "", link.get("sub") or "") if x)
        rows.append({"title": r["title"], "detail": r.get("detail") or "", "url": f"{app_url()}/{path}",
                     "module": "people", **_since(r.get("createdAt") or "")})
    return rows


# Yours To Do the briefing words itself (a Time Sheet or document to sign, a
# swap to answer, an item to accept - each with its own buttons above).
_OWN_TODO_SOURCES = {"timesheet_sign", "nexus_sign", "shift_peer", "assignment_accept"}
# Which part of the email a registry source reads under.
_TODO_MODULE = {"schedule_confirm": "shifts", "weather_ack": "shifts", "announcement_ack": "announcements",
                "interview": "hiring", "vendor_paper": "construction", "construction_rfi_response": "construction",
                "perf_review": "performance", "perf_feedback": "performance", "perf_plan": "performance",
                "perf_goal_answer": "performance"}


def _yours_to_do_rows(db: Session, email: str) -> list:
    """Everything else that is the reader's own to do, read from the Approvals
    registry (approvals_inbox.yours_to_do - what My Work and Dashboard >
    Approvals list), so the email, the list and the badge agree (12/05/2026):
    a schedule to confirm, a weather call or an announcement to acknowledge,
    an interview to give, a sub's papers running out, an RFI to answer, a
    review or a plan waiting on them. Open in Nexus only - never a one-click
    email action. A source that fails is left out; the briefing still sends."""
    import approvals_inbox
    try:
        got = approvals_inbox.yours_to_do(db, _items_user(db, email))
    except Exception:   # noqa: BLE001 - one list never stops the morning email
        import logging
        logging.getLogger(__name__).exception("briefing: yours to do failed")
        db.rollback()
        return []
    rows = []
    for r in got["rows"]:
        if r.get("source") in _OWN_TODO_SOURCES:
            continue
        link = r.get("link") or {}
        path = "/".join(x for x in (link.get("view") or "", link.get("sub") or "") if x)
        rows.append({"title": r["title"], "detail": r.get("detail") or "", "url": f"{app_url()}/{path}",
                     "module": _TODO_MODULE.get(r.get("source"), r.get("group") or "other"),
                     **_since(r.get("createdAt") or "")})
    return rows


_PUNCH_KIND = {"in": "clock-in", "out": "clock-out", "break_start": "break start", "break_end": "break end"}


PUNCH_FIX_GRACE_DAYS = 7   # after its pay period ends, a fix has been paid out


def _punch_fix_rows(db: Session, my_reports: dict) -> list:
    """A direct report's timesheet fixes waiting on their manager (Neil, 10/01:
    every module's pending actions, not just tasks): requests to add or remove
    a punch, and proposed new times for a punch. One row per person, like
    their time off. Decided in Nexus - each one may need a look at the card.

    Not a fix that can no longer matter (Oct 15 2026 - August fixes from
    the SwipeClock overlap kept showing up in October): one whose pay
    period ended more than PUNCH_FIX_GRACE_DAYS ago - payroll runs the week
    after a period closes, so by then it has been paid - or whose period is
    finalized and locked, where approving it is refused. The fix itself is
    left exactly as it is; only the reminder stops."""
    if not my_reports:
        return []
    import timesheet_review
    from routers.timeclock import _finalized_row
    cutoff = (datetime.now(timezone.utc).date() - timedelta(days=PUNCH_FIX_GRACE_DAYS)).isoformat()
    locked_cache: dict = {}

    def locked(email: str, day: str) -> bool:
        key = ((email or "").lower(), day or "")
        if key not in locked_cache:
            if not day:
                locked_cache[key] = False
            else:
                _, end, _ = timesheet_review.period_for(db, key[0], day)
                locked_cache[key] = end < cutoff or _finalized_row(db, key[0], day) is not None
        return locked_cache[key]

    reports = list(my_reports)
    by_person: dict = {}
    told: set = set()      # a break change is one line, however many punches it moves (routers/shift_breaks.py)
    for r in (db.query(models.PunchRequest)
              .filter(models.PunchRequest.status == "pending",
                      func.lower(models.PunchRequest.employee_email).in_(reports)).all()):
        if locked(r.employee_email, r.local_date):
            continue
        if r.fix_id and r.fix_id in told:
            continue
        told.add(r.fix_id)
        what = (f"add a {_PUNCH_KIND.get(r.punch_kind, r.punch_kind)}" if r.action == "add" else "remove a punch")
        if r.fix_id:
            what = "change their breaks"
        got = by_person.setdefault((r.employee_email or "").lower(), {"req": [], "edit": [], "since": [], "ids": []})
        got["req"].append((r.local_date or "", f"{what} on {_fmt_date(r.local_date)}"))
        got["ids"].append((r.local_date or "", r.id))
        got["since"].append(r.created_at)
    for p in (db.query(models.TimePunch)
              .filter(models.TimePunch.edit_status == "pending",
                      func.lower(models.TimePunch.employee_email).in_(reports)).all()):
        if p.voided or not p.pending_at or locked(p.employee_email, p.local_date):
            continue
        if p.fix_id and p.fix_id in told:
            continue
        told.add(p.fix_id)
        got = by_person.setdefault((p.employee_email or "").lower(), {"req": [], "edit": [], "since": [], "ids": []})
        got["edit"].append((p.local_date or "", f"{'new breaks' if p.fix_id else 'a new ' + _PUNCH_KIND.get(p.kind, p.kind) + ' time'} "
                                                f"on {_fmt_date(p.local_date)}"))
        got["since"].append(p.edited_at)
    rows = []
    for em, got in by_person.items():
        emp = my_reports.get(em)
        name = (f"{emp.first_name or ''} {emp.last_name or ''}".strip() if emp else "") or em
        items = sorted(got["req"] + got["edit"])
        n = len(items)
        rows.append({
            "title": f"Approve: {name}'s Time Sheet Fix" + (f"es ({n})" if n > 1 else ""),
            "detail": ("Asked to " + items[0][1]) if n == 1 else "; ".join(t for _, t in items[:3]) +
                      (f"; and {n - 3} more" if n > 3 else ""),
            # People > Time > Punch requests on THIS person's earliest request
            # (the bell's own target, punchRequestId) when there is one; a
            # proposed time sits on the person's card, opened on that period
            # (11/05/2026: the bare links opened the list or Payroll on
            # whoever sorted first).
            "url": _punch_fix_url(db, em, got),
            "module": "timecard",
            # One row per person: it has waited as long as the oldest fix.
            **_since(min((x for x in got["since"] if x), default="")),
        })
    return rows


def _punch_fix_url(db: Session, email: str, got: dict) -> str:
    if got["ids"]:
        return f"{app_url()}/hr/hr-time-requests?punchRequest={min(got['ids'])[1]}"
    import timesheet_review
    day = min(d for d, _ in got["edit"]) if got["edit"] else ""
    start, _, pay_type = timesheet_review.period_for(db, email, day) if day else ("", "", "")
    return _timecard_url(email, start, pay_type)


def _shift_request_rows(db: Session, email: str, my_reports: dict) -> list:
    """Shift requests waiting on this person (Neil, 10/01): a direct report's
    open-shift ask, swap or offer for the manager to approve, and a teammate's
    swap or offer for them to accept. Only shifts still ahead - a request for
    a day that has passed can no longer be acted on."""
    from routers import shift_requests as sr
    me = email.lower()
    reports = set(my_reports) - {me}
    pending = (db.query(models.ShiftRequest)
               .filter(models.ShiftRequest.status.in_(sr.PENDING),
                       models.ShiftRequest.shift_date >= sr.earliest_today()).all())
    mine = [r for r in pending if
            (r.status == "pending_manager" and ({(r.requester_email or "").lower(),
                                                  (r.target_email or "").lower()} & reports))
            or (r.status == "pending_peer" and (r.target_email or "").lower() == me)]
    mine = sr.still_ahead(db, mine) if mine else []
    if not mine:
        return []
    names = sr._names(db)
    rows = []
    for r in sorted(mine, key=lambda x: (x.shift_date or "", x.shift_start or "")):
        label = sr._KIND_LABEL.get(r.kind, r.kind)
        if r.status == "pending_peer":
            rows.append({"title": f"Respond: Shift {label.title()} From {names.get(r.requester_email, r.requester_email)}",
                         "detail": sr._describe(r, names), "url": f"{app_url()}/shifts/mine", "module": "shifts",
                         **_since(r.created_at)})
        else:
            # A swap/offer reaches the manager only once the peer accepted.
            rows.append({"title": f"Approve: {label.title()} Request", "detail": sr._describe(r, names),
                         "url": f"{app_url()}/shifts/schedule", "module": "shifts",
                         **_since(r.peer_decided_at, r.created_at)})
    return rows


def _timecard_url(email: str, start, pay_type) -> str:
    """People > Time opened on THIS person's card for THIS period - the
    ?timecard / start / type link TimeAdmin reads on mount, the same target
    the bell's action names (timesheet_review._reviewer_action). The bare
    /hr/hr-time link landed on Payroll with whoever sorts first selected
    (11/05/2026: "it takes me to the payroll screen but not the particular
    employee")."""
    q = {"timecard": email or ""}
    if start:
        q["start"] = str(start)
    if pay_type:
        q["type"] = str(pay_type)
    return f"{app_url()}/hr/hr-time?{urlencode(q)}"


def _timesheet_review_rows(db: Session, email: str) -> list:
    """Timesheets submitted to this person for review (Sep 29) - one row each,
    opening People > Time's Time Sheets to Review list (Oct 22). Send Back
    needs a note and Agree may be refused for a still-open period, so these are
    "Open in Nexus" rather than one-click actions."""
    # People > Time's own list, from its cache (11/05/2026): building it is the
    # costly part of the briefing, and the two used to build it twice.
    from routers.timesheet_reviews import waiting_for
    reviews = waiting_for(db, (email or "").lower())["reviews"]
    rows = []
    for q in reviews:
        if q.get("notSubmitted"):
            continue
        hours = f"{q['workedMin'] // 60}h {q['workedMin'] % 60:02d}m"
        rows.append({
            "title": f"Review {q['name']}'s Time Sheet",
            "detail": f"{_fmt_date(q['periodStart'])} - {_fmt_date(q['periodEnd'])} - {hours}"
                      + (" - resubmitted" if q["resubmitted"] else ""),
            # That person's card on that period - the same place the bell opens.
            "url": _timecard_url(q["employeeEmail"], q["periodStart"], q["payType"]),
            "cta": ("Review Time Sheet", _timecard_url(q["employeeEmail"], q["periodStart"], q["payType"])),
            "module": "timecard",
            **_since(q.get("submittedAt")),
        })
    # Oct 17: the manager reviews first, so a closed period nobody submitted
    # is theirs to act on too...
    for q in (q for q in reviews if q.get("notSubmitted")):
        hours = f"{q['workedMin'] // 60}h {q['workedMin'] % 60:02d}m"
        rows.append({
            "title": f"Review {q['name']}'s Time Sheet",
            "detail": f"{_fmt_date(q['periodStart'])} - {_fmt_date(q['periodEnd'])} - {hours} - not submitted",
            "url": _timecard_url(q.get("employeeEmail"), q.get("periodStart"), q.get("payType")),
            "cta": ("Review Time Sheet", _timecard_url(q.get("employeeEmail"), q.get("periodStart"), q.get("payType"))),
            "module": "timecard",
            **_since(q["periodEnd"]),
        })
    # ...and an employee whose timesheet HR changed signs the updated card.
    for r in db.query(models.TimesheetReview).filter(models.TimesheetReview.employee_email == email,
                                                     models.TimesheetReview.status == "approved").all():
        rows.append({
            "title": "Sign Your Updated Time Sheet",
            "detail": f"{_fmt_date(r.period_start)} - {_fmt_date(r.period_end)} - HR changed your time sheet",
            # Your own Time Sheet on THAT period, not the current one.
            "url": _own_sheet_url(r.period_start, r.pay_type),
            "cta": ("Sign Time Sheet", _own_sheet_url(r.period_start, r.pay_type)),
            "module": "timecard", "urgency": "overdue",
            **_since(r.updated_at),
        })
    return rows


def _unsigned_rows(db: Session, email: str) -> list:
    """Approved Time Sheets their employee has not signed (Pranshu,
    12/01/2026) as ONE item, a line a person (Neil, 12/28/2026: "notify them
    to take action") - it was a row per Time Sheet, so one person filled
    three. The manager's from the day after the approval, HR's once they may
    finalize it without the signature: timesheet_due.unsigned_by_reader.
    It stays every day until they sign."""
    email = (email or "").lower()
    try:
        import timesheet_due
        import timesheet_outcome
        rows = timesheet_due.unsigned_by_reader(db, reader=email, manager_days=1).get(email) or []
        rows = [u for u in rows if u["days"] >= 1]
        if not rows:
            return []
        people = timesheet_due.by_person(db, rows)
        lines = []
        for p in people:
            text = p["what"] + (" - left the company" if p["left"] else "")
            # Someone else enters their time, so the sign question after a
            # clock-in never reaches them (Neil, 12/13/2026).
            own, others = timesheet_outcome._punch_makers(db, p["email"], p["start"], p["end"])
            if others and not own:
                text += " - does not clock in, print it to sign"
            lines.append({"name": p["name"], "text": text, "days": p["days"]})
        n, first = len(people), people[0]
        one = n == 1 and first["count"] == 1
        url = (_timecard_url(first["email"], first["start"], first["payType"]) if one else f"{app_url()}/hr/hr-time")
        title = (f"{first['name']} Has Not Signed Their Time Sheet{'' if one else 's'}" if n == 1
                 else f"{n} People Have Not Signed Their Time Sheets")
        detail = "From a pay period that already closed. Remind them, or print it to sign on paper."
        if any(u["forHr"] for u in rows):
            detail += " You can also finalize it without their signature."
        return [{"title": title, "detail": detail, "people": lines, "url": url,
                 "cta": ("Open Time Sheet" if one else "Open List", url),
                 "module": "timecard", "urgency": "overdue", **_since(first["since"])}]
    except Exception as e:   # noqa: BLE001 - one section never costs the briefing
        print(f"[daily_briefing] unsigned time sheets skipped for {email}: {e}")
        return []


def _timecard_rows(db: Session, email: str) -> list:
    """The person's OWN Time Sheets waiting on them (Neil, 11/12/2026: "people
    whose pay period has come to an end ... need to finalize their time sheet
    and submit it for approval", with a button straight to it; it shows every
    day until the time sheet is finalized). Hourly, salaried (bi-weekly or
    monthly) and contractors (India contractors included) alike - the ONE
    rule is timesheet_due.py, which the bell reads too. One row per period:
    closes today / submit / fix first / resubmit, each with a solid button
    (`cta`) opening that period's Time Sheet at its Send to Manager box.
    Replaces the Aug 21 reminder, which checked the retired one-click
    signature and never fired once a period had closed. Never raises: a
    problem here must not cost the person their whole briefing."""
    try:
        import timesheet_due
        return [_due_row(d) for d in timesheet_due.due_cached(db, email)
                if d["state"] in timesheet_due.ACTION_STATES]
    except Exception as e:   # noqa: BLE001
        print(f"[daily-briefing] time sheet rows failed for {email}: {e}")
        return []


def _timecard_update_rows(db: Session, email: str) -> list:
    """Updates for You: the person's Time Sheet is with their manager (or HR
    is correcting it) - nothing to do, but it stays in view until it is
    finalized (Neil, 11/12/2026). The signature it then needs is the Nexus
    Sign row under Action Required."""
    try:
        import timesheet_due
        return [_due_row(d) for d in timesheet_due.due_cached(db, email)
                if d["state"] in timesheet_due.UPDATE_STATES]
    except Exception as e:   # noqa: BLE001
        print(f"[daily-briefing] time sheet updates failed for {email}: {e}")
        return []


def _timesheet_outcome_rows(db: Session, email: str) -> list:
    """Updates for You, for an approver or a company's HR contact: the newest
    closed pay period's Time Sheets while any is not final - "15 of 22 Final,
    7 waiting - 6 on a signature, 1 with HR" (Neil, 12/13/2026,
    timesheet_outcome.briefing_row). Words only, nothing to press."""
    try:
        import timesheet_outcome
        row = timesheet_outcome.briefing_row(db, email, app_url())
        return [row] if row else []
    except Exception as e:   # noqa: BLE001 - one section never costs the briefing
        print(f"[daily-briefing] time sheet outcome skipped for {email}: {e}")
        return []


def _own_sheet_url(start: str, pay_type: str, submit: bool = False) -> str:
    """My own Time Sheet on THAT period (PayrollTimecard reads start / type on
    mount); do=submit also takes them to its Send to Manager box. Never a
    link that submits - mail scanners open every link in a message."""
    q = {"start": start, "type": pay_type or ""}
    if submit:
        q["do"] = "submit"
    return f"{app_url()}/timeclock/timesheet?{urlencode(q)}"


def _period_words(d: dict) -> str:
    """'Pay period 11/01/2026 - 11/14/2026', or 'November 2026 (11/01/2026 -
    11/30/2026)' for a calendar month."""
    s, e = d["start"], d["end"]
    span = f"{_fmt_date(s)} - {_fmt_date(e)}"
    try:
        sd, ed = datetime.strptime(s, "%Y-%m-%d"), datetime.strptime(e, "%Y-%m-%d")
        if sd.day == 1 and (ed + timedelta(days=1)).day == 1 and sd.month == ed.month:
            return f"{sd.strftime('%B %Y')} ({span})"
    except ValueError:
        pass
    return f"Pay period {span}"


def _ended_words(d: dict) -> str:
    """'ended yesterday' / 'ended Saturday' (within the week) / 'ended 10/31/2026'."""
    try:
        days = (datetime.strptime(d["today"], "%Y-%m-%d") - datetime.strptime(d["end"], "%Y-%m-%d")).days
    except (KeyError, ValueError):
        return f"ended {_fmt_date(d.get('end', ''))}"
    if days <= 1:
        return "ended yesterday"
    if days < 7:
        return f"ended {datetime.strptime(d['end'], '%Y-%m-%d').strftime('%A')}"
    return f"ended {_fmt_date(d['end'])}"


def _hm(minutes) -> str:
    m = int(minutes or 0)
    return f"{m // 60}h {m % 60:02d}m"


def _due_row(d: dict) -> dict:
    """One timesheet_due entry as a briefing row."""
    period, approver = _period_words(d), d.get("approver") or ""
    to = f"send it to {approver} for approval" if approver else "send it for approval"
    no_manager = not d.get("approverEmail")
    xt = int(d.get("extraTimePending") or 0)
    extra = (f" {xt} Extra Time claim{'' if xt == 1 else 's'} still "
             f"{'waits' if xt == 1 else 'wait'} on approval.") if xt else ""
    base = {"module": "timecard", **_since(d.get("since"))}
    state = d["state"]
    if state in ("closes_today", "submit") and no_manager:
        # Submit is refused with nobody to send it to; HR reviews it.
        when = "ends today" if state == "closes_today" else _ended_words(d)
        return {**base, "title": "Check Your Time Sheet",
                "detail": f"{period} {when} - {_hm(d.get('workedMin'))} worked. You have no manager set in "
                          f"Nexus People, so HR reviews it - check your hours now.{extra}",
                "url": _own_sheet_url(d["start"], d["payType"]),
                "cta": ("Review Time Sheet", _own_sheet_url(d["start"], d["payType"])),
                "urgency": "today" if state == "closes_today" else "overdue"}
    if state == "closes_today":
        return {**base, "title": "Submit Your Time Sheet - Closes Today",
                "detail": f"{period} ends today - {_hm(d.get('workedMin'))} so far. After your last shift, "
                          f"check your hours and {to}.{extra}",
                "url": _own_sheet_url(d["start"], d["payType"], True),
                "cta": ("Review and Submit", _own_sheet_url(d["start"], d["payType"], True)),
                "urgency": "today"}
    if state == "submit" and d.get("blocker"):
        return {**base, "title": "Fix Your Time Sheet, Then Submit",
                "detail": f"{period} {_ended_words(d)}. {d['blocker']}{extra}",
                "url": _own_sheet_url(d["start"], d["payType"], True),
                "cta": ("Fix and Submit", _own_sheet_url(d["start"], d["payType"], True)),
                "urgency": "overdue"}
    if state == "submit":
        return {**base, "title": "Submit Your Time Sheet",
                "detail": f"{period} {_ended_words(d)} - {_hm(d.get('workedMin'))} worked. Check your hours "
                          f"and {to} so you are paid on time.{extra}",
                "url": _own_sheet_url(d["start"], d["payType"], True),
                "cta": ("Review and Submit", _own_sheet_url(d["start"], d["payType"], True)),
                "urgency": "overdue"}
    if state == "resubmit":
        who = d.get("sentBackBy") or approver or "Your manager"
        note = (d.get("note") or "").strip()
        said = f': "{note[:200]}"' if note else "."
        fix = f" {d['blocker']}" if d.get("blocker") else ""
        return {**base, "title": "Resubmit Your Time Sheet",
                "detail": f"{who} sent {_fmt_date(d['start'])} - {_fmt_date(d['end'])} back{said}{fix}{extra}",
                "url": _own_sheet_url(d["start"], d["payType"], True),
                "cta": ("Review and Resubmit", _own_sheet_url(d["start"], d["payType"], True)),
                "urgency": "overdue"}
    if state == "with_manager":
        return {**base, "title": f"Time Sheet With {approver} for Review" if approver else "Time Sheet Sent for Review",
                "detail": f"{period} - you will be asked to sign it once it is approved.",
                "url": _own_sheet_url(d["start"], d["payType"])}
    return {**base, "title": "HR Is Correcting Your Time Sheet",
            "detail": f"{period} - you will be asked to sign the corrected time sheet.",
            "url": _own_sheet_url(d["start"], d["payType"])}


def _item_needs_to_know_rows(db: Session, email: str, since_iso: str, is_manager: bool) -> list:
    rows = []
    items_url = f"{app_url()}/itemmanagement"
    for c in (db.query(models.ItemCheckout)
              .filter(models.ItemCheckout.status.in_(["approved", "rejected"]),
                      models.ItemCheckout.resolved_at >= since_iso,
                      models.ItemCheckout.requested_by_email == email).all()):
        rows.append({"title": f"Checkout {c.status.title()}: {c.item_name}",
                     "detail": (c.reject_reason or "No reason given") if c.status == "rejected" else "Awaiting handover",
                     "url": items_url, "module": "items"})
    # Returns to check in: exactly the Approvals source (approvals_inbox:
    # an items manager, inside the company wall, never their own return, and
    # not a Reassign the holder has not returned yet) - review, Nov 2026.
    import approvals_inbox
    for r in approvals_inbox._assignment_returns(db, _items_user(db, email), {}):
        rows.append({"title": f"Return Pending Confirmation: {_fact(r, 'Item')}",
                     "detail": f"{r['person']['name']} initiated a return",
                     "url": items_url, "module": "items"})
    return rows


_TASK_COMMENT_PREVIEW_COUNT = 3
_TASK_COMMENT_PREVIEW_CHARS = 180


def _attach_task_comment_previews(db: Session, rows: list) -> None:
    """Mutates each tasks-module row in place, adding a "comments" list of its
    last 3 comments (Sep 23, Pranshu: "the comments made on that particular
    task should be visible in daily brief mail... last 3 comments"). Runs
    regardless of WHY the task made it into this section - a task showing up
    because of a status change still gets its recent comments attached, not
    just one that showed up because of a comment - so the reader gets real
    context instead of just "added a comment" with no content. One batched
    query for all rows' comments, one batched query for author display
    names, rather than a per-row round trip."""
    task_ids = {r["task_id"] for r in rows if r.get("task_id")}
    if not task_ids:
        return
    comments = (db.query(models.TaskComment)
                .filter(models.TaskComment.task_id.in_(task_ids), models.TaskComment.internal == False)  # noqa: E712
                .order_by(models.TaskComment.created_at.desc()).all())
    by_task: dict = {}
    for c in comments:
        bucket = by_task.setdefault(c.task_id, [])
        if len(bucket) < _TASK_COMMENT_PREVIEW_COUNT:
            bucket.append(c)
    author_emails = {c.author_email.lower() for c in comments if c.author_email}
    names = {}
    if author_emails:
        for e in db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email).in_(author_emails)).all():
            names[(e.work_email or "").lower()] = f"{e.first_name} {e.last_name}".strip()
    for r in rows:
        bucket = by_task.get(r.get("task_id") or "")
        if not bucket:
            continue
        r["comments"] = [{
            "author": names.get((c.author_email or "").lower()) or c.author_email or "Someone",
            # A comment's body is rich HTML (the editor wraps every line in
            # <p>, same shape task_mail_actions.comment_html produces) - raw-
            # truncating it left the literal "<p>...</p>" tags visible in the
            # email (Sep 23 screenshot). task_mail_actions._plain already
            # exists for exactly this - HTML -> plain text for a text-only
            # summary - so reuse it instead of a second strip-tags implementation.
            "body": task_mail_actions._plain(c.body or "", _TASK_COMMENT_PREVIEW_CHARS),
        } for c in bucket]


_UPDATE_LINES_PER_TASK = 3


def _is_person_update(a: "models.TaskActivity") -> bool:
    """Something a PERSON did to the task. The system's own bookkeeping -
    reminder emails sent or failed ("Recurring email sent to ..."), a recurring
    copy scheduled, an occurrence closed as Missed, an Asana-era due change -
    is logged under "system" / "asana", and counting it is how Neil got 41-56
    "updates" on tasks nobody had touched (call of 10/01)."""
    actor = (a.actor_email or "").strip().lower()
    # An automation rule's own lines (automation@nexus) are not a person
    # either - the same rule as the Updates card (routers.tasks._is_person).
    from task_automation import AUTOMATION_ACTOR
    return "@" in actor and actor != AUTOMATION_ACTOR and not (a.type or "").startswith("notify_")


def _update_line(a: "models.TaskActivity", names: dict, status_labels) -> str:
    """'Neil Kadakia changed status to In Progress' - who did what, so the
    email itself says what the update was (Neil, 10/01: "It's just listing a
    bunch of tasks, but it's not actually giving me the update")."""
    actor = (a.actor_email or "").strip().lower()
    who = names.get(actor) or actor.split("@")[0].replace(".", " ").title()
    what = a.detail or (a.type or "").replace("_", " ")
    if a.type == "status_changed" and what.startswith("changed status to "):
        what = f"changed status to {status_labels(what[len('changed status to '):])}"
    return f"{who} {what}"


def _amber_rows(db: Session, email: str, since_iso: str, my_reports: dict) -> list:
    activity = [a for a in (db.query(models.TaskActivity)
                            .filter(models.TaskActivity.entity_kind == "task",
                                    models.TaskActivity.at >= since_iso,
                                    # Per-field history rows (Oct 22 2026) stay on the
                                    # task's own History - one line per field edit would
                                    # crowd this list and eat its 500-row window.
                                    models.TaskActivity.type != "field_changed")
                            .order_by(models.TaskActivity.at.desc())
                            .limit(500).all())
                if _is_person_update(a) and (a.actor_email or "").strip().lower() != email.lower()]
    task_ids = {a.entity_id for a in activity}
    tasks = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_(task_ids)).all()} if task_ids else {}
    # Every update on a task since the last briefing, newest first - not just
    # the latest one - one line each, so several people's changes all show.
    by_task: dict = {}
    for a in activity:
        t = tasks.get(a.entity_id)
        if t and email.lower() in _collaborator_emails(t):
            by_task.setdefault(t.id, []).append(a)
    actors = {(a.actor_email or "").strip().lower() for acts in by_task.values() for a in acts}
    names = ({(e.work_email or "").lower(): f"{e.first_name or ''} {e.last_name or ''}".strip()
              for e in db.query(models.NexusEmployee)
              .filter(func.lower(models.NexusEmployee.work_email).in_(actors)).all()} if actors else {})
    label_cache: dict = {}

    def labels_for(project_id: str):
        if project_id not in label_cache:
            opts = task_mail_actions.status_options(db, project_id)
            label_cache[project_id] = lambda key: task_mail_actions.status_label(key, opts)
        return label_cache[project_id]

    rows = []
    for tid, acts in by_task.items():   # dicts keep insertion order: most recent update first
        t = tasks[tid]
        lines = []
        for a in acts:
            line = _update_line(a, names, labels_for(t.project_id or ""))
            if line not in lines:
                lines.append(line)
        shown, more = lines[:_UPDATE_LINES_PER_TASK], len(lines) - _UPDATE_LINES_PER_TASK
        rows.append({
            "title": acts[0].entity_title or t.title,
            "detail": "; ".join(shown) + (f"; and {more} more" if more > 0 else ""),
            "url": f"{app_url()}/tasks/mine?task={t.id}",
            "module": "tasks", "task_id": t.id, "action_email": email,
            # Toggle Completion (Neil, 10/01): completes an open task, reopens
            # a finished one. An approval is decided with Approve / Reject,
            # never toggled.
            "task_open": not bool(t.completed) and t.type != "approval",
            "task_done": bool(t.completed) and t.type != "approval",
            "project_id": t.project_id or "", "task_status": t.status or "",
        })
    _attach_task_comment_previews(db, rows)
    rows.extend(_item_needs_to_know_rows(db, email, since_iso, bool(my_reports)))
    rows.extend(_ticket_needs_to_know_rows(db, email, since_iso))
    rows.extend(_esign_needs_to_know_rows(db, email, since_iso))
    rows.extend(_manager_task_completion_rows(db, email, since_iso, my_reports))
    return rows


def _item_completed_rows(db: Session, email: str, since_iso: str) -> list:
    rows = []
    items_url = f"{app_url()}/itemmanagement"
    for c in (db.query(models.ItemCheckout)
              .filter(models.ItemCheckout.status == "returned",
                      models.ItemCheckout.returned_at >= since_iso,
                      models.ItemCheckout.requested_by_email == email).all()):
        rows.append({"title": f"{c.item_name} Returned", "detail": "Checkout closed out",
                     "url": items_url, "module": "items"})
    for a in (db.query(models.ItemAssignment)
              .filter(models.ItemAssignment.status == "closed",
                      models.ItemAssignment.return_accepted_at >= since_iso,
                      (models.ItemAssignment.assignee_email == email) |
                      (models.ItemAssignment.assigned_by_email == email)).all()):
        rows.append({"title": f"{a.item_name} Assignment Closed", "detail": "Return accepted",
                     "url": items_url, "module": "items"})
    return rows


def _green_rows(db: Session, email: str, since_iso: str) -> list:
    rows = []
    # Completed is "you did this" - only the person actually ASSIGNED the task
    # belongs here (Pranshu, Sep 21). An owner/follower who never did the work
    # is still a collaborator and still needs to know it's done, but that's an
    # FYI, not their own accomplishment - _amber_rows' own activity-feed loop
    # already covers them (a "completed" TaskActivity fires there for every
    # non-actor collaborator), so nothing extra is needed here for that case.
    for t in (db.query(models.Task)
              .filter(models.Task.completed == True,  # noqa: E712
                      models.Task.completed_at >= since_iso).all()):
        if email.lower() not in task_assignees(t):
            continue
        rows.append({
            "title": t.title,
            "detail": "Completed",
            "url": f"{app_url()}/tasks/mine?task={t.id}",
            "module": "tasks", "task_id": t.id, "action_email": email,
            "task_done": t.type != "approval",   # Toggle Completion reopens it
        })
    rows.extend(_item_completed_rows(db, email, since_iso))
    rows.extend(_ticket_completed_rows(db, email, since_iso))
    rows.extend(_esign_completed_rows(db, email, since_iso))
    return rows


def _manager_task_completion_rows(db: Session, email: str, since_iso: str, my_reports: dict) -> list:
    """A manager gets ONE card per direct report summarizing everything that
    report finished since the manager's last briefing - not one row per task
    (Pranshu, Sep 21: "suppose Aarav completed 5 tasks today it should not
    come in large rows"). Mirrors the same "one card per employee" bundling
    _red_rows already does for a report's pending time-off requests. The
    manager just needs to know it happened, not act on each one, so this is
    plain text (titles capped, "+N more" past that) rather than the module
    accordion's own per-card cap - that cap only kicks in ACROSS separate
    cards, and one card per report is already the compact form here."""
    if not my_reports:
        return []
    report_emails = set(my_reports)
    import cubby_tasks
    by_report: dict = {}
    done = (db.query(models.Task)
            .filter(models.Task.completed == True,  # noqa: E712
                    models.Task.completed_at >= since_iso).all())
    others = cubby_tasks.not_their_work(db, done)   # a Cubby team's task is its finisher's
    for t in done:
        for rep in (set(task_assignees(t)) & report_emails) - others.get(t.id, set()):
            by_report.setdefault(rep, []).append(t)
    rows = []
    for rep_email, tasks in by_report.items():
        emp = my_reports.get(rep_email)
        name = f"{emp.first_name} {emp.last_name}".strip() if emp else rep_email
        titles = [t.title for t in tasks]
        shown, hidden = titles[:3], titles[3:]
        detail = "; ".join(shown) + (f"; and {len(hidden)} more" if hidden else "")
        n = len(tasks)
        rows.append({
            "title": f"{name} Completed {n} Task{'' if n == 1 else 's'}",
            "detail": detail,
            "url": f"{app_url()}/tasks/mine?task={tasks[0].id}",
            "module": "tasks",
        })
    return rows


def _blue_rows_manager(db: Session, email: str, my_reports: dict, briefing_date: str) -> list:
    """Manager add-on only - direct reports out today, plus the day-before
    nudge for anyone whose leave STARTS tomorrow (Neil, 8/21: 'I want the
    e-mail on the prior today').

    Anchored on `briefing_date` - the SAME shift-local "today" _trigger_due
    already worked out for this manager - not the server process's own
    date.today() (Sep 22 fix). Those two dates can legitimately differ: a
    manager whose trigger time (shift start minus 2.5h) falls in their own
    early-morning hours can have a local calendar date that's already rolled
    over relative to the container's UTC clock, which silently shifted this
    whole check by a day for exactly the shift-timezone edge cases
    _trigger_due was built to handle in the first place."""
    reports = list(my_reports.values())
    if not reports:
        return []
    report_emails = {e.work_email for e in reports if e.work_email}
    if not report_emails:
        return []
    names = {e.work_email: f"{e.first_name} {e.last_name}".strip() for e in reports}
    today = briefing_date
    tomorrow = (datetime.strptime(briefing_date, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
    rows = []
    leave = _leave_labeler(db, email)
    for r in (db.query(models.TimeOffRequest)
              .filter(models.TimeOffRequest.employee_email.in_(report_emails),
                      models.TimeOffRequest.status == "approved",
                      models.TimeOffRequest.start_date <= today,
                      models.TimeOffRequest.end_date >= today).all()):
        who, hours = names.get(r.employee_email, r.employee_email), _part_day(r)
        rows.append({
            "title": f"{'Out Part of Today' if hours else 'Out Today'}: {who} ({leave(r)})",
            "detail": hours or f"Back after {_fmt_date(r.end_date)}",
            "url": "", "module": "team",
        })
    for r in (db.query(models.TimeOffRequest)
              .filter(models.TimeOffRequest.employee_email.in_(report_emails),
                      models.TimeOffRequest.status == "approved",
                      models.TimeOffRequest.start_date == tomorrow).all()):
        who, hours = names.get(r.employee_email, r.employee_email), _part_day(r)
        rows.append({
            "title": f"{'Out Part of Tomorrow' if hours else 'Starting Leave Tomorrow'}: {who}",
            "detail": (f"{_fmt_date(r.start_date)}, {hours}" if hours else
                       f"{_fmt_date(r.start_date)} - {_fmt_date(r.end_date)}. Reassign anything time-sensitive today."),
            "url": "", "module": "team",
        })
    return rows


def _my_manager(db: Session, email: str):
    """The person's manager as an employee row, or None."""
    me = (db.query(models.NexusEmployee)
          .filter(func.lower(models.NexusEmployee.work_email) == (email or "").lower()).first())
    mgr = ((me.manager_email if me else "") or "").strip().lower()
    if not mgr or mgr == (email or "").lower():
        return None
    return db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == mgr).first()


def _approved_leave(db: Session, emails, first: str, last: str) -> list:
    """Approved time off for `emails` that touches first..last (YYYY-MM-DD),
    soonest first."""
    emails = [e for e in emails if e]
    if not emails:
        return []
    return sorted(db.query(models.TimeOffRequest)
                  .filter(func.lower(models.TimeOffRequest.employee_email).in_(emails),
                          models.TimeOffRequest.status == "approved",
                          models.TimeOffRequest.start_date <= last,
                          models.TimeOffRequest.end_date >= first).all(),
                  key=lambda r: (r.start_date or "", r.employee_email or ""))


def _span(a: str, b: str) -> str:
    return _fmt_date(a) if (a or "")[:10] == (b or "")[:10] else f"{_fmt_date(a)} - {_fmt_date(b)}"


def _part_day(r) -> str:
    """"2:00 PM - 4:00 PM" for time off that covers part of one day, else ''.
    A two-hour appointment is never told as a day off."""
    from routers.timeclock import _hhmm12
    a, b = (r.start_time or "").strip(), (r.end_time or "").strip()
    return f"{_hhmm12(a)} - {_hhmm12(b)}" if a and b else ""


def _off_words(r) -> str:
    """"Off 12/24/2026 - 12/26/2026", or one day with its hours."""
    hours = _part_day(r)
    return f"Off {_span(r.start_date, r.end_date)}" + (f", {hours}" if hours else "")


def _blue_rows_my_manager(db: Session, email: str, briefing_date: str) -> list:
    """Everyone hears when THEIR manager is out (Neil, 10/01: "If a manager is
    off, then the direct reports under them should also get an update ... give
    those notifications early so that people are not guessing"): out today,
    and the day before it starts. Dates only - the kind of leave is the
    manager's own business."""
    mgr = _my_manager(db, email)
    if not mgr:
        return []
    name = f"{mgr.first_name or ''} {mgr.last_name or ''}".strip() or mgr.work_email
    tomorrow = (datetime.strptime(briefing_date, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
    rows = []
    for r in _approved_leave(db, [(mgr.work_email or "").lower()], briefing_date, tomorrow):
        hours = _part_day(r)
        if r.start_date <= briefing_date:
            rows.append({"title": f"Your Manager {name} Is Out {'Part of Today' if hours else 'Today'}",
                         "detail": hours or f"Back after {_fmt_date(r.end_date)}", "url": "", "module": "team"})
        elif r.start_date == tomorrow:
            rows.append({"title": f"Your Manager {name} Is Out {'Part of Tomorrow' if hours else 'From Tomorrow'}",
                         "detail": _off_words(r), "url": "", "module": "team"})
    return rows


def upcoming_time_off_rows(db: Session, email: str, my_reports: dict, first: str, last: str) -> list:
    """Weekly Digest (Neil, 10/01): who is off between first and last - a
    manager's direct reports (with the kind of leave, as the manager may see
    it) and the person's own manager (dates only)."""
    leave = _leave_labeler(db, email)
    names = {k: f"{e.first_name or ''} {e.last_name or ''}".strip() or k for k, e in my_reports.items()}
    rows = []
    for r in _approved_leave(db, [e for e in my_reports if e != email.lower()], first, last):
        who = names.get((r.employee_email or "").lower(), r.employee_email)
        when = (f"Out now, back after {_fmt_date(r.end_date)}" if r.start_date < first
                else _off_words(r))
        rows.append({"title": f"{who} ({leave(r)})", "detail": when, "url": "", "module": "team"})
    mgr, mine = _my_manager(db, email), []
    if mgr:
        name = f"{mgr.first_name or ''} {mgr.last_name or ''}".strip() or mgr.work_email
        for r in _approved_leave(db, [(mgr.work_email or "").lower()], first, last):
            when = (f"Out now, back after {_fmt_date(r.end_date)}" if r.start_date < first
                    else _off_words(r))
            mine.append({"title": f"Your Manager {name}", "detail": when, "url": "", "module": "team"})
    return mine + rows


def due_task_rows(db: Session, email: str, first: str, last: str, *, label_day: bool = True) -> list:
    """Open tasks assigned to `email` due between `first` and `last` (YYYY-MM-DD,
    inclusive), soonest first - what is COMING due, beside the digest's
    Overdue (Oct 2: a recurring task is one open occurrence now, so this is
    where its next date shows up). Same row shape and in-mail actions as the
    other task rows."""
    email = (email or "").lower()
    rows = []
    found = (db.query(models.Task)
             .filter(models.Task.completed == False,  # noqa: E712
                     models.Task.due_on >= first, models.Task.due_on <= last + "~",
                     models.Task.type != "section",
                     (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None))).all())
    mine = sorted((t for t in found if email in set(task_assignees(t))),
                  key=lambda t: ((t.due_on or "")[:10], t.title or ""))
    pids = {t.project_id for t in mine if t.project_id}
    projects = ({p.id: p.name for p in db.query(models.TaskProject).filter(models.TaskProject.id.in_(pids)).all()}
                if pids else {})
    for t in mine:
        d = datetime.strptime(t.due_on[:10], "%Y-%m-%d")
        detail = (f"Due {d.strftime('%a')} {d.strftime('%m/%d/%Y')}" if label_day else "Due today")
        rest = []
        if t.status == "recurring" or (t.recurrence or {}).get("freq"):
            rest.append("recurring")
        if projects.get(t.project_id or ""):
            rest.append(projects[t.project_id])
        detail = " - ".join([detail] + rest)
        rows.append({
            "title": t.title, "detail": detail,
            # The email shows the day as a Due Today tag or a day heading
            # (Nov 15 2026), so its line under the title is the rest.
            "due_on": t.due_on[:10], "due_today": not label_day, "short_detail": " - ".join(rest),
            "url": f"{app_url()}/tasks/mine?task={t.id}",
            "module": "tasks", "task_id": t.id, "action_email": email, "task_open": True,
            "project_id": t.project_id or "", "task_status": t.status or "",
        })
    return rows


def _top_titles(tasks: list, most: int = 3) -> str:
    """The first few to handle, the longest due first (Neil, 12/14/2026: "only
    show the first two or three"): "10th - Call Past Due Tenants - B123, ...
    and 149 more"."""
    ranked = sorted(tasks, key=lambda t: ((t.due_on or "9999")[:10], t.title or ""))
    rest = len(ranked) - most
    return ", ".join(t.title or "Task" for t in ranked[:most]) + (f" and {rest} more" if rest > 0 else "")


def _by_project(db: Session, tasks: list) -> list:
    """[(project id, name, tasks)] - a store is its Tasks project - by name."""
    groups: dict = {}
    for t in tasks:
        groups.setdefault(t.project_id or "", []).append(t)
    names = ({p.id: p.name for p in db.query(models.TaskProject)
              .filter(models.TaskProject.id.in_([g for g in groups if g])).all()} if groups else {})
    return sorted(((pid, names.get(pid) or "Cubby", ts) for pid, ts in groups.items()), key=lambda g: g[1])


def cubby_default_rows(db: Session, email: str, since_iso: str, today: str) -> list:
    """Open Cubby tasks this person has with their whole Cubby team, or only
    as the store manager (Sagar and Neil, 12/14/2026): ONE line per store,
    instead of an email or a row each. Counted: overdue, due today, with no
    date, or new since the last briefing - a lien date months out waits."""
    import cubby_tasks
    email = (email or "").lower()
    L, T = models.CubbyTaskLink, models.Task
    found = (db.query(T, L.created_at).join(L, L.nexus_task_id == T.id)
             .filter(L.by_default.is_(True), T.completed == False,  # noqa: E712
                     (T.deleted_at == "") | (T.deleted_at.is_(None))).all())
    people = cubby_tasks.given_by_default(db, [t.id for t, _ in found])
    mine = [(t, made) for t, made in found
            if email in people.get(t.id, ()) and email in set(task_assignees(t))]
    due = [t for t, made in mine if not t.due_on or t.due_on[:10] <= today or (made or "") >= since_iso]
    from task_project_follow import project_url
    rows = []
    for pid, name, ts in _by_project(db, due):
        rows.append({
            "title": f"{name}: {len(ts)} Cubby Task{'' if len(ts) == 1 else 's'} to Handle",
            "detail": _top_titles(ts),
            "overdue_count": sum(1 for t in ts if t.due_on and t.due_on[:10] < today),
            "url": project_url(app_url(), pid) if pid else f"{app_url()}/tasks/mine",
            "module": "tasks",
        })
    return rows


def _cubby_done_together(db: Session, email: str, rows: list) -> list:
    """The same tasks once completed: one line per store under Completed, and
    only the ones THIS person finished - the rest of the team's are theirs."""
    import cubby_tasks
    people = cubby_tasks.given_by_default(db, [r.get("task_id") for r in rows])
    ids = {tid for tid, who in people.items() if (email or "").lower() in who}
    if not ids:
        return rows
    did = {tid for tid, who in cubby_tasks.finished_by(db, ids).items() if who == (email or "").lower()}
    from task_project_follow import project_url
    tasks = db.query(models.Task).filter(models.Task.id.in_(did)).all()
    return [r for r in rows if r.get("task_id") not in ids] + [{
        "title": f"{name}: {len(ts)} Cubby Task{'' if len(ts) == 1 else 's'} Completed",
        "detail": _top_titles(ts),
        "url": project_url(app_url(), pid) if pid else f"{app_url()}/tasks/mine",
        "module": "tasks",
    } for pid, name, ts in _by_project(db, tasks)]


def without_cubby_default(db: Session, email: str, rows: list, keep=lambda r: False) -> list:
    """`rows` without the tasks `cubby_default_rows` already counts."""
    import cubby_tasks
    people = cubby_tasks.given_by_default(db, [r.get("task_id") for r in rows])
    return [r for r in rows if (email or "").lower() not in people.get(r.get("task_id"), ()) or keep(r)]


def build_sections(db: Session, email: str, since_iso: str, briefing_date: str) -> dict:
    my_reports = {(e.work_email or "").lower(): e for e in
                  db.query(models.NexusEmployee)
                  .filter(func.lower(models.NexusEmployee.manager_email) == email.lower()).all()}
    # Tasks due today are on the day's to-do (Oct 2) - and only there, not
    # again under Updates for You.
    due_today = without_cubby_default(
        db, email, due_task_rows(db, email, briefing_date, briefing_date, label_day=False))
    today_ids = {r["task_id"] for r in due_today}
    sections = {
        "action_required": _red_rows(db, email, my_reports) + due_today
                           + cubby_default_rows(db, email, since_iso, briefing_date),
        "needs_to_know":   [r for r in without_cubby_default(
                                db, email, _amber_rows(db, email, since_iso, my_reports),
                                keep=lambda r: bool(r.get("comments")))   # a person wrote: still shown
                            if r.get("task_id") not in today_ids]
                           + _timecard_update_rows(db, email)
                           + _timesheet_outcome_rows(db, email)
                           + _blue_rows_manager(db, email, my_reports, briefing_date)
                           + _blue_rows_my_manager(db, email, briefing_date),
        "completed":       _cubby_done_together(db, email, _green_rows(db, email, since_iso)),
    }
    stamp_waiting(sections["action_required"], briefing_date)
    return {k: v for k, v in sections.items() if v}


def stamp_waiting(rows: list, briefing_date: str) -> None:
    """`waiting_days` on each row that knows when it started waiting (`since`),
    for the email's Waiting N Days tag and its longest-first order (Neil,
    11/17/2026). A row that waited less than a day gets none."""
    try:
        today = date.fromisoformat(briefing_date[:10])
    except (TypeError, ValueError):
        return
    for r in rows:
        try:
            days = (today - date.fromisoformat(str(r.get("since") or "")[:10])).days
        except ValueError:
            continue
        if days >= 1:
            r["waiting_days"] = days


# ── Render (email-safe: inline styles, Segoe UI stack, table layout) ──────
#
# Sep 25 redesign (Neil: remove anything that reads as AI-generated, look like
# an enterprise product). Plain, neutral layout matching the ticket/task
# notification emails (ticket_mail_templates.ticket_email_html): dark green
# brand bar, no emoji, no gradients.
#
# Nov 15 2026 pass (Neil approved the plan, before / after at
# https://claude.ai/artifact/C6UwnwUwSXoZPd3X9AydHT): one white card per
# section with its modules as light divider rows inside (no "ITEM / ACTIONS"
# header per module), color only where it means something (red = needs you,
# green = brand / done, a short bar beside each heading), white tiles three to
# a row that jump to their section (six in one row pushed the Weekly Digest
# wider than a phone), every section open in every client (the collapse only
# ran in Apple Mail, so an iPhone opened the briefing with nothing showing), a
# subject and inbox preview line that say what is waiting, "Mark Done" /
# "Reopen" for the old "Toggle Completion", small square tags for Due Today /
# Days Overdue, and Approve / Reject at least 40px tall on a phone.
#
# Email-client rules still apply: everything is inline-styled table markup
# that renders correctly with no <style> support at all (Outlook desktop's
# Word engine). The <style> block only adds the phone layout for clients that
# honor it.
# The app's own green (Oct 6: "make the green used in mails the same as the
# default green in the application") - the --color-green status token,
# hsl(142,60%,30%), the same #1f7a40 the task emails' buttons and the one-tap
# action pages already use. An admin's Email Appearance accent still wins
# (email_theme), so every family follows one setting.
_GREEN = "#1f7a40"
_BRAND = _GREEN
_RED = "#b91c1c"
_INK, _BODY, _MUTED, _LINE, _SOFT = "#111827", "#374151", "#6b7280", "#e5e7eb", "#f9fafb"
_LINK = _GREEN

_SECTION_META = {
    # key: (heading, accent, tile label). The accent is the short bar beside
    # the heading and the tile's number - never a tinted table. Red is for
    # what needs the reader, green for done, ink for everything else.
    "action_required": ("Action Required",                    _RED,   "Need Your Action"),
    "needs_to_know":   ("Updates for You",                    _INK,   "Updates"),
    "completed":       ("Completed Since Your Last Briefing", _GREEN, "Completed"),
    # Weekly Digest (weekly_digest.py, Sep 28) - rendered by the same code.
    "overdue":         ("Overdue Tasks",                      _RED,   "Overdue Tasks"),
    "team_overdue":    ("Your Team's Overdue Work",           _INK,   "Team Members Behind"),
    "pending":         ("Needs Your Attention",               _RED,   "Need Your Attention"),
    "due_week":        ("Due This Week",                      _INK,   "Due This Week"),
    # Upcoming Time Off and Upcoming Holidays share one section in the email
    # (weekly_digest.render); the two keys stay for the rows and the counts.
    "coming_up":       ("Coming Up",                          _INK,   "Coming Up"),
    "time_off_ahead":  ("Upcoming Time Off",                  _INK,   "Time Off Ahead"),
    "holidays_ahead":  ("Upcoming Holidays",                  _INK,   "Holidays Ahead"),
}
_ORDER = ["action_required", "needs_to_know", "completed"]

_MODULE_META = {
    "tasks":    "Tasks",
    "tickets":  "Tickets",
    "documents": "Documents",
    "time_off": "Time Off",
    "timecard": "Time Sheet",
    "shifts":   "Shifts",
    "items":    "Items",
    "team":     "Team",
    "holidays": "Holidays",   # Weekly Digest Upcoming Holidays (Oct 29 2026)
    # Yours To Do read from the Approvals registry (12/05/2026, _yours_to_do_rows).
    "announcements": "Announcements", "hiring": "Hiring", "construction": "Construction", "performance": "Performance",
}
# Time Sheet first (Neil, 11/12/2026): getting paid on time leads the email.
_MODULE_ORDER = ["timecard", "tasks", "tickets", "documents", "time_off", "shifts", "items", "team", "holidays"]
# "View all" target per module for the overflow rows - a plain link, so it
# works identically in every client (Pranshu, Sep 20).
_MODULE_VIEW_URL = {
    "tasks": "/tasks/mine", "tickets": "/tickets", "documents": _ESIGN_URL,
    "time_off": "/timeclock", "timecard": "/timeclock", "items": "/itemmanagement",
    "shifts": "/workday",   # your own shifts - the My Schedule card on Workday (Oct 13 2026)
    "announcements": "/dashboard", "hiring": "/hr", "construction": "/construction", "performance": "/workday/performance",
}
# Every row a table lists is a full row with its actions (Oct 6: past the
# first three, rows used to shrink to a title and Open only, so the same email
# offered Comment / React / Toggle on some tasks and not others). The table is
# still capped so one flooded project can't make the email unbounded (Sep 22
# duplicate-task incident) - the rest is counted with a View All link.
_MODULE_ROW_CAP = 18


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _greeting(local_now: datetime) -> str:
    """Matched to the recipient's own clock at send time - the briefing goes
    out 2.5h before each person's shift, so a 6:00 PM IST shift gets it in
    the afternoon, not the morning."""
    if local_now.hour < 12:
        return "Good morning"
    if local_now.hour < 17:
        return "Good afternoon"
    return "Good evening"


def _recipient_local_now(db: Session, email: str) -> datetime:
    """The recipient's wall-clock time now: their shift's own timezone (same
    source _trigger_due uses), else the offset of their last punch."""
    utc_today = datetime.now(timezone.utc).date()
    for dd in (utc_today, utc_today - timedelta(days=1), utc_today + timedelta(days=1)):
        shift = _shift_start_for(db, email, dd)
        if shift:
            return _shift_local_now(shift[2])
    from routers.timeclock import _employee_now
    return _employee_now(db, email)


# Button colors (Pranshu, Sep 26): Approve and Open in Nexus green, Reject red.
# Reject is a red OUTLINE since Nov 15 2026 (still red), so a column of
# decisions is not a column of solid red.
_BUTTON_COLOR = {"approve": _GREEN, "reject": _RED, "open": _GREEN}


def _button(label: str, url: str, kind: str, *, pad: str = "8px 14px", size: str = "13px") -> str:
    """One button, as a table CELL holding the link - put it in _button_bar.

    Outlook desktop draws mail with Word, which ignores padding, border-radius
    and inline-block on a link: the old <a>-only button came out as a thin
    outline with the color only behind the words (Oct 1, Outlook Classic vs
    Outlook web). A cell's bgcolor and padding (mso-padding-alt) are what Word
    does honor, so the button is the cell; everywhere else the link's own
    padding makes the whole button clickable. `kind` is approve / reject /
    open or a color (the closing button passes the brand color)."""
    color = _BUTTON_COLOR.get(kind, kind)
    if kind == "reject":
        fill, ink, edge = "#ffffff", color, "#e8b4b4"
    else:
        fill, ink, edge = color, "#ffffff", color
    link = (f"display:inline-block;padding:{pad};font-size:{size};font-weight:600;line-height:1.3;"
            f"color:{ink};text-decoration:none;border-radius:6px;white-space:nowrap")
    return (f"<td class='nx-btn' bgcolor='{fill}' style='background:{fill};border:1px solid {edge};"
            f"border-radius:6px;mso-padding-alt:{pad}'><a href='{escape(url)}' style='{link}'>{escape(label)}</a></td>")


def _button_bar(cells: list, align: str = "left") -> str:
    """Buttons side by side, 8px apart, in one table row (Outlook desktop has
    no inline-block to line them up with)."""
    gap = "<td class='nx-gap' width='8' style='width:8px;font-size:0;line-height:0'>&nbsp;</td>"
    cells = [c for c in cells if c]
    if not cells:
        return ""
    return (f"<table role='presentation' cellpadding='0' cellspacing='0' border='0' align='{align}' "
            f"style='border-collapse:separate'><tr>{gap.join(cells)}</tr></table>")


def _links(pairs: list) -> str:
    # Plain spacing, not "|" dividers: a divider is left dangling at the end
    # of a line when the links wrap. The trailing ordinary space is the only
    # break point, so each link wraps whole.
    sep = "&nbsp;&nbsp;&nbsp; "
    return sep.join(f"<a href='{escape(url)}' style='color:{_LINK};font-size:13px;font-weight:600;"
                    f"text-decoration:none;white-space:nowrap'>{escape(label)}</a>" for label, url in pairs)


def _decision_buttons(kind: str, action_id: str, email: str, *, labels=("Approve", "Reject"),
                      small: bool = False) -> list:
    # Two links, one per decision - NOT a single link that mutates on GET.
    # Email link scanners (Outlook Safe Links, Gmail) prefetch every URL in a
    # message; each link opens a one-tap confirm page
    # (routers/briefing_actions.py) that only acts on its own POST.
    size = {"pad": "6px 12px", "size": "12.5px"} if small else {}
    return [_button(labels[0], briefing_mail_actions.action_url(kind, action_id, "approve", email), "approve", **size),
            _button(labels[1], briefing_mail_actions.action_url(kind, action_id, "reject", email), "reject", **size)]


def _row_links(row: dict) -> list:
    """[(label, url)] for a row's own actions (Neil, 10/01 and 10/05): Comment,
    React, the completion switch, Open - no Change Status, "Open" rather than
    "Open in Nexus". Each opens the signed one-tap page (routers/mail_actions.py)
    or the item in Nexus - a digest of many tasks cannot run them inside the
    email, which Neil accepted on 10/05. The completion switch says what it
    does (Nov 15 2026, was "Toggle Completion"): Mark Done on an open task,
    Reopen on a finished one - and it comes first, the one most people want."""
    links = []
    if row.get("task_id"):
        # The same signed forms the task notification email uses
        # (task_mail_actions + routers/mail_actions.py): one token per
        # (task, recipient), do= picks the form.
        tok = task_mail_actions.sign_token(row["task_id"], row.get("action_email", ""))
        base = f"{task_mail_actions.api_base()}/mail-actions/page?token={tok}"
        if row.get("task_open") or row.get("task_done"):
            links.append(("Reopen" if row.get("task_done") else "Mark Done", f"{base}&do=toggle"))
        if row.get("task_extend"):
            # Weekly Digest (Neil, Sep 28): "an option to extend the tasks" -
            # do=extend applies the app's own due-date rule.
            links.append(("Extend", f"{base}&do=extend"))
        links += [("Comment", f"{base}&do=comment"), ("React", f"{base}&do=react")]
    if row.get("url"):
        links.append(("Open", row["url"]))
    return links


def _inline_links(pairs: list) -> str:
    """Links on ONE line, dot-separated. On a computer the cell is nowrap, so
    a separator is never left dangling; on a phone the dots are hidden
    (.nx-dot) and the ordinary space after each is where the line wraps."""
    # Spaces as text, not padding: some clients drop a span's padding and ran
    # the links together ("Comment·React", Oct 6).
    dot = f"&nbsp;&nbsp;<span class='nx-dot' style='color:#c4c9d0'>&middot;</span>&nbsp; "
    return dot.join(f"<a href='{escape(url)}' style='color:{_LINK};font-size:13px;font-weight:600;"
                    f"text-decoration:none;white-space:nowrap'>{escape(label)}</a>" for label, url in pairs)


def _actions_cell_html(row: dict, td: str) -> str:
    """The right-hand cell of a row (Neil, 10/05: "in line, the four actions
    are to the right"): the row's links, then Approve / Reject when it is a
    decision - all on ONE line, as cells of one table row so Outlook desktop
    lines them up too. On a phone the cell drops under the row."""
    cells = []
    if row.get("cta"):
        # One solid button that says what it does (Neil, 11/12/2026: "a link
        # directly to do so as a button") in place of the small Open link.
        label, url = row["cta"]
        cells.append(_button(label, url, "open"))
        return (f"<td class='nx-td nx-act' align='right' style='{td};text-align:right;white-space:nowrap'>"
                f"{_button_bar(cells, 'right')}</td>")
    links = _row_links(row)
    if row.get("action_kind"):
        cells += _decision_buttons(row["action_kind"], row["action_id"], row["action_email"])
    if not links and not cells:
        return f"<td class='nx-td nx-act nx-none' style='{td}'></td>"
    # Only "Open": a computer keeps it in line; a phone hides it - the title
    # is the same link (11/17/2026: a line of its own on every ticket).
    only_open = not cells and [label for label, _ in links] == ["Open"]
    # The links and the buttons are two cells of ONE row (one line on a
    # computer); a phone stacks them - links, then buttons a thumb can hit.
    parts = []
    if links:
        parts.append(f"<td class='nx-links' style='white-space:nowrap;vertical-align:middle;"
                     f"padding:{'0 10px 0 0' if cells else '0'}'>{_inline_links(links)}</td>")
    if cells:
        parts.append(f"<td class='nx-btns' style='vertical-align:middle'>{_button_bar(cells, 'right')}</td>")
    return (f"<td class='nx-td nx-act{' nx-open-only' if only_open else ''}' align='right' "
            f"style='{td};text-align:right;white-space:nowrap'>"
            f"<table role='presentation' cellpadding='0' cellspacing='0' border='0' align='right'><tr>"
            f"{''.join(parts)}</tr></table></td>")


def _bundle_buttons(row: dict) -> list:
    """Approve All / Reject All for a bundled row (an employee with several
    pending time-off requests - Neil, Oct 26: "club the requests ... allow for
    one or more to be approved at the same time (or rejected)"), on the last
    line under the per-request pairs (_sub_actions_html) - beside the title
    they pushed the email wider than 680px (Nov 15 2026). The token names
    every request in the bundle (ids comma-joined); its page lists them with
    a checkbox each, all ticked, and decides the ticked ones together
    (routers/briefing_actions.py). A copy for someone else (the Weekly
    Digest's test mode) has no action_kind on its lines and gets no buttons."""
    subs = [s for s in row.get("sub_actions") or [] if s.get("action_kind")]
    if not subs:
        return []
    ids = ",".join(s["action_id"] for s in subs)
    return _decision_buttons(subs[0]["action_kind"], ids, subs[0]["action_email"],
                             labels=("Approve All", "Reject All"))


def _people_html(row: dict) -> str:
    """The people inside one item, a line each: who, what, and how long."""
    out = ""
    for p in row.get("people") or []:
        tone = "red" if p["days"] >= 7 else "amber" if p["days"] >= 3 else "gray"
        out += (f"<div style='font-size:13px;line-height:1.5;color:{_BODY};margin-top:4px'>"
                f"<span style='font-weight:600;color:{_INK}'>{escape(p['name'])}</span>&nbsp;&nbsp; "
                f"{escape(p['text'])}&nbsp;&nbsp; <span style='color:{_STATE_INK[tone]};font-weight:600;"
                f"white-space:nowrap'>{p['days']} day{'' if p['days'] == 1 else 's'}</span></div>")
    return out


def _sub_actions_html(row: dict) -> str:
    """The requests inside a bundled row, one line each with its own small
    Approve / Reject (Neil, Oct 26: individual decisions stay, beside the
    row's Approve All / Reject All). On a phone the pair drops under its
    dates (.nx-sub-* in render_email) - side by side, the buttons were
    squeezed against the card's right edge. A copy for someone else (the
    Weekly Digest's test mode) keeps the dates without the buttons."""
    subs = row.get("sub_actions") or []
    if not subs:
        return ""
    line = f"border-top:1px solid {_LINE}"
    lines = "".join(
        f"<tr><td class='nx-sub-d' style='padding:8px 0;font-size:13px;color:{_BODY};white-space:nowrap;{line}'>"
        f"{escape(s['detail'])}</td>"
        f"<td class='nx-sub-a' align='right' style='padding:6px 0 6px 12px;{line};white-space:nowrap;"
        f"vertical-align:middle'>"
        + (_button_bar(_decision_buttons(s["action_kind"], s["action_id"], s["action_email"], small=True), "right")
           if s.get("action_kind") else "")
        + "</td></tr>"
        for s in subs)
    every = _bundle_buttons(row)
    if every:
        lines += (f"<tr><td class='nx-sub-d' style='padding:8px 0;font-size:13px;font-weight:600;color:{_INK};"
                  f"white-space:nowrap;{line}'>All {len(subs)} Requests</td>"
                  f"<td class='nx-sub-a' align='right' style='padding:6px 0 6px 12px;{line};white-space:nowrap;"
                  f"vertical-align:middle'>{_button_bar(every, 'right')}</td></tr>")
    return (f"<table role='presentation' width='100%' cellpadding='0' cellspacing='0' "
            f"style='margin-top:10px;border-collapse:collapse'>{lines}</table>")


def _comments_html(row: dict) -> str:
    """The latest comment on a task (Sep 23; one since 11/17/2026 - three made
    the email long), as a quiet line under the title. No box, no side bar."""
    if not row.get("comments"):
        return ""
    c = row["comments"][0]          # newest first (_attach_task_comment_previews)
    body = c.get("body") or ""
    body = body if len(body) <= 160 else body[:157].rstrip() + "..."
    return (f"<div style='margin-top:4px;font-size:13px;line-height:1.5;color:{_MUTED}'>"
            f"<span style='color:{_BODY};font-weight:600'>{escape(c['author'])}:</span> {escape(body)}</div>")


# A row's state is plain colored text in its own line (Neil, 11/17/2026: no
# pills or tag boxes): red when it needs you most, amber when it is getting
# old or is due today, gray otherwise.
_STATE_INK = {"red": "#b91c1c", "amber": "#a16207", "gray": _MUTED}


def _row_state(row: dict) -> tuple:
    """(words, tone) for the row's state, or ("", "")."""
    if row.get("overdue_days"):
        n = row["overdue_days"]
        return f"{n} day{'' if n == 1 else 's'} overdue", "red"
    if row.get("due_today"):
        return "Due today", "amber"
    if row.get("overdue_count"):
        return f"{row['overdue_count']} overdue", "red"
    if row.get("waiting_days") and not row.get("people"):   # each person's line says it
        n = row["waiting_days"]
        return f"Waiting {n} day{'' if n == 1 else 's'}", ("red" if n >= 7 else "amber" if n >= 3 else "gray")
    return "", ""


_DECISION_TITLE = re.compile(r"^Approve(?: ([A-Z][\w ]*?))?: ")


def _row_title(row: dict) -> str:
    """The row's title as the email shows it. "Approve: X" beside Approve /
    Reject buttons said Approve twice, so a decision row drops the word
    ("Approve Checkout: X" reads "Checkout: X"); My Briefing and the Outlook
    card keep the full title."""
    title = row.get("name") or row["title"]
    if row.get("action_kind") or any(s.get("action_kind") for s in row.get("sub_actions") or []):
        m = _DECISION_TITLE.match(title)
        if m:
            title = (f"{m.group(1)}: " if m.group(1) else "") + title[m.end():]
    return title


def _detail_text(row: dict) -> str:
    """The line under the title: `short_detail` (the detail without what the
    state or the day already says), a ticket's number first, a team member's
    tasks joined on one line."""
    if row.get("lines"):
        return " - ".join(row["lines"])
    detail = row.get("short_detail") if row.get("short_detail") is not None else row.get("detail") or ""
    if row.get("ref"):
        detail = f"{row['ref']} - {detail}" if detail else row["ref"]
    return detail


def _detail_html(row: dict) -> str:
    words, tone = _row_state(row)
    text = escape(_detail_text(row))
    # No separator dot: the colored words stand apart, and a wrapped line
    # never starts or ends with a stray dot (phone, 11/17/2026).
    state = (f"<span style='color:{_STATE_INK[tone]};font-weight:600;white-space:nowrap'>{escape(words)}</span>"
             if words else "")
    joined = f"{text}&nbsp;&nbsp; {state}" if text and state else (text or state)
    return (f"<div style='font-size:13px;line-height:1.5;color:{_BODY};margin-top:2px'>{joined}</div>"
            if joined else "")


def _row_wrap(cells: str, first: bool) -> str:
    """A row is its OWN little table: in one table shared by every row, the
    widest actions of one row and the widest title area of another added up,
    and the email grew past 680px (Nov 15 2026). Rows are parted by a hairline."""
    edge = "" if first else f"border-top:1px solid {_LINE};"
    return (f"<tr><td style='{edge}padding:0'><table role='presentation' width='100%' cellpadding='0' "
            f"cellspacing='0' style='border-collapse:collapse'><tr>{cells}</tr></table></td></tr>")


def _plain(row: dict) -> bool:
    """A row with nothing to press and nothing under it (who is off, a
    holiday): title and detail share ONE line."""
    return not (row.get("cta") or row.get("action_kind") or row.get("sub_actions") or row.get("task_id")
                or row.get("comments") or row.get("lines") or row.get("url"))


def _item_row_html(row: dict, first: bool = False, *_legacy) -> str:
    """One row: the title and its line on the left, its actions on the same
    line at the right (a phone puts them underneath)."""
    td = "padding:10px 0;vertical-align:top"
    if _plain(row):
        words, tone = _row_state(row)
        rest = " &nbsp;&middot;&nbsp; ".join(p for p in (
            escape(_detail_text(row)),
            f"<span style='color:{_STATE_INK[tone]};font-weight:600'>{escape(words)}</span>" if words else "") if p)
        item = (f"<td class='nx-td nx-item' style='{td};font-size:13.5px;line-height:1.5;color:{_BODY}'>"
                f"<span style='font-weight:600;color:{_INK}'>{escape(_row_title(row))}</span>"
                + (f" &nbsp;&middot;&nbsp; {rest}" if rest else "") + "</td>")
        return _row_wrap(item, first)
    # The title opens the item, so a phone can drop a lone Open link.
    title = escape(_row_title(row))
    if row.get("url"):
        title = f"<a href='{escape(row['url'])}' style='color:{_INK};text-decoration:none'>{title}</a>"
    item = (f"<td class='nx-td nx-item' style='{td}'>"
            f"<div style='font-size:14px;font-weight:600;color:{_INK};line-height:1.4'>{title}</div>"
            f"{_detail_html(row)}{_people_html(row)}{_sub_actions_html(row)}{_comments_html(row)}</td>")
    return _row_wrap(item + _actions_cell_html(row, td.replace("padding:10px 0", "padding:10px 0 10px 12px")), first)


def _done_row_html(row: dict, first: bool = False) -> str:
    """A Completed row: one quiet line with a green check - done is good news,
    not work. A finished task keeps Reopen, Comment and React (Neil, 10/01)."""
    td = "padding:7px 0;vertical-align:top"
    detail = row.get("detail") or ""
    if detail == "Completed":
        detail = ""
    if row.get("ref"):
        detail = f"{row['ref']} - {detail}" if detail else row["ref"]
    item = (f"<td class='nx-td nx-item' style='{td};font-size:13.5px;line-height:1.5;color:{_INK}'>"
            f"<span style='color:{_GREEN};font-weight:700'>&#10003;</span>&nbsp;&nbsp;"
            + (f"<a href='{escape(row['url'])}' style='color:{_INK};text-decoration:none'>{escape(row['title'])}</a>"
               if row.get("url") else escape(row["title"]))
            + (f"<span style='color:{_MUTED}'> &nbsp;&middot;&nbsp; {escape(detail)}</span>" if detail else "")
            + "</td>")
    return _row_wrap(item + _actions_cell_html(row, td.replace("padding:7px 0", "padding:7px 0 7px 12px")), first)


def _overflow_html(module: str, shown: list, hidden: list) -> str:
    """The line under a group that has more rows than it lists: how many are
    not listed, and where to see them all."""
    more = f"{len(hidden)} more not listed. "
    # Team rows are people, not one screen: "View All" used to open the first
    # report's first task (Oct 5), so a team group gets the count only.
    view_url = ("" if module == "team" else
                (shown[0].get("url") if shown else "") or f"{app_url()}{_MODULE_VIEW_URL.get(module, '')}")
    view = _links([(f"View All {len(shown) + len(hidden)} in Nexus", view_url)]) if view_url else ""
    return (f"<tr><td class='nx-td' style='padding:8px 0;border-top:1px solid {_LINE};"
            f"font-size:13px;color:{_BODY}'>{escape(more)}{view}</td></tr>")


def _own_sheet(row: dict) -> bool:
    """The reader's own Time Sheet, to submit or to sign. A team member's
    opens People > Time (_timecard_url); one's own never does."""
    return row.get("module") == "timecard" and bool(row.get("cta")) and "/hr/hr-time" not in (row["cta"][1] or "")


def _group_by_module(rows: list) -> list:
    """[(module_key, label, rows), ...] in _MODULE_ORDER, any untagged module
    appended after in first-seen order so it still renders rather than vanish."""
    buckets: dict = {}
    # Inside a module: your own Time Sheet first (Neil, 11/12/2026) - never
    # under somebody else's - then the one-button rows, then the longest
    # waiting, so the oldest decision is never at the bottom.
    for r in sorted(rows, key=lambda r: (not _own_sheet(r), not r.get("cta"), -(r.get("waiting_days") or 0))):
        buckets.setdefault(r.get("module") or "other", []).append(r)
    order = [m for m in _MODULE_ORDER if m in buckets] + [m for m in buckets if m not in _MODULE_ORDER]
    return [(m, _MODULE_META.get(m, m.replace("_", " ").title()), buckets[m]) for m in order]


def _groups(rows: list) -> list:
    """The groups inside a section: by the rows' own `group` when every row
    names one (Coming Up's Time Off / Holidays), else by module."""
    if rows and all(r.get("group") for r in rows):
        out: dict = {}
        for r in rows:
            out.setdefault(r["group"], []).append(r)
        return [(rs[0].get("module") or "", label, rs) for label, rs in out.items()]
    return _group_by_module(rows)


def _group_head_html(label: str, n: int, first: bool) -> str:
    """A group's name as a small quiet line - no band, no box."""
    return (f"<tr><td class='nx-grp' style='padding:{'2px' if first else '12px'} 0 2px;font-size:12px;"
            f"font-weight:600;color:{_MUTED}'>{escape(label)}"
            f"<span style='font-weight:400'>&nbsp;&nbsp;{n}</span></td></tr>")


def _section_html(key: str, rows: list, expanded: bool = True, note: str = "", cap: int = None) -> str:
    """One section: its heading and count, an optional line of text, then the
    rows parted by hairlines - a small name over each module when there are
    several. No colored bar, no box (Neil, 11/17/2026). `expanded` is kept for
    old callers: every section is open (the checkbox collapse ran only in
    Apple Mail)."""
    heading, _, _ = _SECTION_META.get(key, (key.replace("_", " ").title(), _INK, ""))
    groups = _groups(rows)
    bare = len(groups) == 1   # one kind of thing needs no name over it
    body, first = "", True
    for module, label, grows in groups:
        if not bare:
            body += _group_head_html(label, len(grows), first)
            first = True   # the row right under a name needs no hairline
        lim = cap or _MODULE_ROW_CAP
        shown, hidden = grows[:lim], grows[lim:]
        draw = _done_row_html if key == "completed" else _item_row_html
        for i, r in enumerate(shown):
            body += draw(r, first and i == 0)
        first = False
        if hidden:
            body += _overflow_html(module, shown, hidden)
    note_html = (f"<div style='margin:0 0 4px;font-size:13px;line-height:1.5;color:{_MUTED}'>{escape(note)}</div>"
                 if note else "")
    return f"""
    <tr><td class="nx-pad" style="padding:22px 32px 0">
      <div role="heading" aria-level="2" style="font-size:16px;font-weight:600;line-height:1.3;color:{_INK};padding-bottom:6px;border-bottom:1px solid {_LINE}">{escape(heading)}<span style="font-weight:400;color:{_MUTED}">&nbsp;&nbsp;{len(rows)}</span></div>
      <div style="height:4px;line-height:4px;font-size:0">&nbsp;</div>
      {note_html}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">{body}</table>
    </td></tr>"""


# What each section's count says in the summary line under the greeting.
_COUNT_WORDS = {
    "action_required": ("need your action", "needs your action"), "pending": ("need your attention", "needs your attention"),
    "overdue": ("overdue", "overdue"), "due_week": ("due this week", "due this week"),
    "needs_to_know": ("updates", "update"), "team_overdue": ("team members behind", "team member behind"),
    "completed": ("done", "done"), "coming_up": ("coming up", "coming up"),
}


def _summary_html(sections: dict, order: list = None) -> str:
    """ONE quiet line of counts under the greeting ("9 need your action - 2
    overdue - 3 due this week") - words, not tiles (Neil, 11/17/2026: no stat
    boxes). Red only on what needs the reader."""
    parts = []
    for k in (order or _ORDER):
        if not sections.get(k) or k not in _COUNT_WORDS:
            continue
        n = len(sections[k])
        ink = "#b91c1c" if k in ("action_required", "pending", "overdue") else _INK
        many, one = _COUNT_WORDS[k]
        parts.append(f"<span style='font-weight:700;color:{ink}'>{n}</span> {escape(one if n == 1 else many)}")
    if not parts:
        return f"<div style='font-size:13.5px;color:{_MUTED}'>Nothing new since your last briefing.</div>"
    dot = f"<span style='color:{_MUTED}'>&nbsp;&nbsp;&middot;&nbsp;&nbsp;</span>"
    return f"<div style='font-size:14px;line-height:1.6;color:{_BODY}'>{dot.join(parts)}</div>"


_BODY_BUDGET = 80_000          # the sections; the frame and styles add ~15 KB -> under 95 KB
_FYI_SECTIONS = ("completed", "needs_to_know", "coming_up", "team_overdue")


def _today_html(line: str) -> str:
    """The day under the counts: your shift and its site - plain text."""
    if not line:
        return ""
    return f"<div style='font-size:13.5px;line-height:1.5;color:{_MUTED};margin-top:2px'>{escape(line)}</div>"


def _recap_html(lines) -> str:
    """Last Week (Weekly Briefing): a heading and a few plain lines."""
    if not lines:
        return ""
    body = "".join(f"<div style='font-size:13.5px;line-height:1.6;color:{_BODY}'>{escape(t)}</div>" for t in lines)
    return f"""
    <tr><td class="nx-pad" style="padding:22px 32px 0">
      <div role="heading" aria-level="2" style="font-size:16px;font-weight:600;line-height:1.3;color:{_INK};padding-bottom:6px;border-bottom:1px solid {_LINE}">Last Week</div>
      <div style="height:8px;line-height:8px;font-size:0">&nbsp;</div>
      {body}
    </td></tr>"""


def _stores_html(lines) -> str:
    """Stores (briefing_stores.py, 11/20/2026): a heading, one plain line per
    store - the name, then its figures as a sentence - and a link to
    Operations. No tiles, no table: these are five lines to read, not rows to
    act on, and they are not counted in the summary."""
    if not lines:
        return ""
    body = "".join(f"<div style='font-size:13.5px;line-height:1.6;color:{_BODY};padding:3px 0'>"
                   f"<span style='font-weight:600;color:{_INK}'>{escape(x['name'])}:</span> {escape(x['text'])}</div>" for x in lines)
    return f"""
    <tr><td class="nx-pad" style="padding:22px 32px 0">
      <div role="heading" aria-level="2" style="font-size:16px;font-weight:600;line-height:1.3;color:{_INK};padding-bottom:6px;border-bottom:1px solid {_LINE}">Stores</div>
      <div style="height:8px;line-height:8px;font-size:0">&nbsp;</div>
      {body}
      <div style="margin-top:8px">{_links([("Open Operations", f"{app_url()}/operations")])}</div>
    </td></tr>"""


_DAILY_FOOTER = ("You receive one briefing a day, before your shift starts (or at a set time on a day without "
                 "a shift). It lists what needs your attention in Nexus since your last briefing.")

_OWN_SHEET_VERBS = ("Submit", "Fix", "Resubmit", "Sign", "Check")


def daily_preheader(sections: dict) -> str:
    """The inbox preview line (hidden in the email itself), by rules from the
    rows: "Submit your Time Sheet, 7 decisions waiting, 2 tasks due today,
    3 more to do, 4 updates, 4 done." Without it the inbox showed "GREENS
    GLOBAL Monday, 11/16/2026 Daily Briefing Good morning..."."""
    act = sections.get("action_required") or []
    bits, counted = [], 0
    own = [r for r in act if r.get("module") == "timecard" and "Your" in r.get("title", "")
           and r["title"].split()[0] in _OWN_SHEET_VERBS]
    if own:
        bits.append(f"{own[0]['title'].split()[0].lower()} your Time Sheet")
        counted += len(own)
    decisions = [r for r in act if r not in own and (
        r.get("action_kind") or r.get("sub_actions") or (r.get("title") or "").startswith(("Approve", "Review ")))]
    if decisions:
        bits.append(f"{_plural(len(decisions), 'decision')} waiting")
        counted += len(decisions)
    due = [r for r in act if r.get("due_today") and r not in decisions]
    if due:
        bits.append(f"{_plural(len(due), 'task')} due today")
        counted += len(due)
    if len(act) > counted:
        bits.append(f"{len(act) - counted} more to do")
    # Updates only when nothing needs action; finished items never - the
    # preview says what needs you (11/17/2026: it ran to two lines).
    if sections.get("needs_to_know") and not act:
        bits.append(_plural(len(sections["needs_to_know"]), "update"))
    if not bits:
        return "Nothing new since your last briefing."
    line = ", ".join(bits)
    return line[:1].upper() + line[1:] + "."


def _stop_link(kind: str) -> str:
    """The one-click "Stop These Emails" line (email_optout.py, the legal
    compliance pass, 11/02/2026). Never fails a send over it."""
    if not kind:
        return ""
    try:
        import email_optout
        return email_optout.stop_link_html(kind, _MUTED)
    except Exception:
        return ""


def _brand() -> str:
    """The header band and main button: the admin's Email Appearance accent
    when one is set, else the app green. Never fails a send over styling."""
    try:
        import email_theme
        return email_theme.current().color(_BRAND)
    except Exception:
        return _BRAND


def render_email(first_name: str, briefing_date: str, sections: dict,
                 greeting: str = "Hello", logo_url: str = "", *,
                 title: str = "Daily Briefing", date_label: str = "",
                 intro: str = None, subject: str = "", preheader: str = None,
                 footer: str = _DAILY_FOOTER, order: list = None, expanded: bool = True,
                 cta_label: str = "Open My Briefing", cta_path: str = "/briefing",
                 cta_hint: str = "", notes: dict = None, stop_kind: str = "daily_briefing",
                 today_line: str = "", since_label: str = "", recap: list = None, stores: list = None) -> tuple:
    """The briefing email. The keyword-only arguments exist for the Weekly
    Digest (weekly_digest.py), which reuses this layout with its own sections;
    their defaults are the daily email exactly. `subject`, `intro` and
    `preheader` default to the daily's own (the count of what needs action);
    cta_* is the page the top link and the closing button open. `expanded`
    is accepted for old callers - every section is open. `notes` puts one
    line of text at the top of a section ({section key: text}) - the
    digest's team summary."""
    order = order or _ORDER
    brand = _brand()
    _d = datetime.strptime(briefing_date, "%Y-%m-%d")
    weekday_date = date_label or f"{_d.strftime('%A')}, {_d.strftime('%m/%d/%Y')}"
    n_act = len(sections.get(order[0]) or [])
    if not subject:
        # The inbox line says whether today's needs you (Nov 15 2026; it was
        # "Your Daily Briefing - <date>" every day).
        subject = (f"{title} - {n_act} Need{'s' if n_act == 1 else ''} Your Action - {weekday_date}" if n_act
                   else f"{title} - All Caught Up - {weekday_date}")
    if intro is None:
        # The counts are the line under it, so the greeting carries only the
        # window when it reaches past yesterday (11/17/2026).
        intro = f"Here is what changed since {since_label}." if since_label else ""
    if preheader is None:
        preheader = daily_preheader(sections)
    logo = (f"<img src='{escape(logo_url)}' alt='Greens Global' height='26' style='display:block;border:0'>"
            if logo_url else
            "<span style='color:#ffffff;font-size:14px;font-weight:700;letter-spacing:.18em'>GREENS GLOBAL</span>")
    salutation = f"{greeting}, {escape(first_name)}." if first_name else f"{greeting}."
    # Gmail clips a message past ~102 KB and hides the rest, the Stop These
    # Emails link included. Action Required always lists in full; the FYI
    # sections list fewer rows (with View All) until the email fits 95 KB.
    caps = {}

    def _body():
        return "".join(_section_html(k, sections[k], True, (notes or {}).get(k, ""), caps.get(k))
                       for k in order if sections.get(k))
    body_sections = _body()
    for lim in (10, 6, 3):
        if len(body_sections.encode()) <= _BODY_BUDGET:
            break
        caps = {k: lim for k in _FYI_SECTIONS}
        body_sections = _body()
    # The preview line, then filler so the client does not pull body text in
    # after it. Hidden everywhere, Outlook desktop included (mso-hide).
    pre = (f"<div style='display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;"
           f"color:#f3f4f6;opacity:0'>{escape(preheader)}{'&nbsp;&zwnj;' * 60}</div>") if preheader else ""
    html = f"""<div style="background:#f3f4f6;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif" lang="en">
  {pre}
  <style>
    @media (max-width:560px) {{
      .nx-wrap {{ border-left:0 !important; border-right:0 !important; }}
      .nx-pad {{ padding-left:16px !important; padding-right:16px !important; }}
      .nx-td {{ display:block !important; width:auto !important; }}
      .nx-item {{ padding-bottom:6px !important; }}
      .nx-act {{ border-top:0 !important; padding:0 0 10px !important; text-align:left !important; white-space:normal !important; }}
      .nx-none {{ display:none !important; }}
      .nx-act table {{ float:none !important; }}
      .nx-act > table {{ float:none !important; }}
      .nx-open-only {{ display:none !important; }}
      .nx-links, .nx-btns {{ display:inline-block !important; vertical-align:middle !important; text-align:left !important; }}
      .nx-links {{ white-space:normal !important; line-height:2 !important; padding:0 12px 6px 0 !important; }}
      .nx-dot {{ display:none !important; }}
      .nx-btn a {{ padding:11px 18px !important; font-size:14px !important; }}
      .nx-sub-d {{ display:block !important; padding-bottom:4px !important; }}
      .nx-sub-a {{ display:block !important; border-top:0 !important; padding:0 0 10px !important; text-align:left !important; }}
      .nx-sub-a table {{ float:none !important; }}
    }}
  </style>
  <table role="presentation" class="nx-wrap" align="center" width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#ffffff;border:1px solid {_LINE};border-collapse:collapse">
    <tr>
      <td class="nx-pad" bgcolor="{brand}" style="background:{brand};padding:12px 32px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          <td>{logo}</td>
          <td align="right" style="font-size:12.5px;color:#e8f5ec">{escape(weekday_date)}</td>
        </tr></table>
      </td>
    </tr>
    <tr>
      <td class="nx-pad" style="padding:22px 32px 0">
        <div role="heading" aria-level="1" style="font-size:20px;font-weight:600;color:{_INK}">{escape(title)}</div>
        <div style="font-size:14px;line-height:1.55;color:{_BODY};margin-top:4px">{salutation}{(' ' + escape(intro)) if intro else ''}</div>
        <div style="margin-top:6px">{_summary_html(sections, order)}</div>
        {_today_html(today_line)}
      </td>
    </tr>
    {body_sections}
    {_stores_html(stores)}
    {_recap_html(recap)}
    <tr>
      <td class="nx-pad" style="padding:24px 32px 22px">
        {_button_bar([_button(cta_label, f"{app_url()}{cta_path}", brand, pad="9px 18px", size="13px")])}
        {f'<div style="font-size:12px;color:{_MUTED};margin-top:8px">{escape(cta_hint)}</div>' if cta_hint else ''}
      </td>
    </tr>
    <tr>
      <td class="nx-pad" style="border-top:1px solid {_LINE};padding:14px 32px;font-size:11.5px;line-height:1.6;color:{_MUTED}">
        {escape(footer)}
        {_stop_link(stop_kind)}
      </td>
    </tr>
  </table>
</div>"""
    return subject, html


# ── Outlook card ────────────────────────────────────────────────────────

def _logo_url(db: Session) -> str:
    # Same logo the ticket emails carry (Ticket settings), so both read as one brand.
    try:
        import ticket_notify
        return ticket_notify.get_settings(db).get("logoUrl") or ""
    except Exception:
        return ""


def outlook_card(db: Session, email: str, first_name: str, sections: dict, briefing_date: str,
                 since_iso: str, *, greeting: str, logo_url: str, outcome: str = "") -> dict:
    """The briefing as an Outlook card (briefing_card.py). Also called by
    routers/briefing_actions.py to redraw the card after a click."""
    _d = datetime.strptime(briefing_date, "%Y-%m-%d")
    base = app_url()
    return briefing_card.build_card(
        sections=sections, first_name=first_name, greeting=greeting,
        weekday_date=f"{_d.strftime('%A')}, {_d.strftime('%m/%d/%Y')}",
        briefing_date=briefing_date, since_iso=since_iso, logo_url=logo_url, app_url=base,
        view_urls={m: f"{base}{path}" for m, path in _MODULE_VIEW_URL.items()},
        status_options=lambda project_id: task_mail_actions.status_options(db, project_id, for_email=email),
        outcome=outcome, refresh_token=briefing_mail_actions.refresh_token(email))


def quick_card(sections: dict, briefing_date: str, since_iso: str, outcome: str = "", *,
               email: str = "", always: bool = False):
    """Option A (briefing_card.build_quick_card): None when nothing needs a
    decision. With `email` it refreshes itself each time it is opened."""
    return briefing_card.build_quick_card(action_rows=sections.get("action_required") or [],
                                          briefing_date=briefing_date, since_iso=since_iso, outcome=outcome,
                                          briefing_url=f"{app_url()}/briefing", always=always,
                                          refresh_token=briefing_mail_actions.refresh_token(email) if email else "")


def with_card(html: str, card: dict) -> str:
    """Embeds the card the same way task_mail_actions.decorate() does."""
    card_json = json.dumps(card, ensure_ascii=False).replace("</", "<\\/")
    return ("<html><head><meta http-equiv='Content-Type' content='text/html; charset=utf-8'>"
            f"<script type='application/adaptivecard+json'>{card_json}</script>"
            f"</head><body>{html}</body></html>")


# ── My Briefing page (Sep 26) ───────────────────────────────────────────
# The briefing as a Nexus page (/briefing, frontend/src/views/MyBriefing.jsx):
# same content as the email, but with collapsible sections and actions that
# run in place. It covers the same window as the person's latest email,
# extended to now, so it matches what they just read and stays current.

def _page_window(db: Session, email: str) -> str:
    sent = (db.query(models.NexusDailyBriefingLog)
            .filter(models.NexusDailyBriefingLog.employee_email == email,
                    models.NexusDailyBriefingLog.sent_at != "")
            .order_by(models.NexusDailyBriefingLog.sent_at.desc()).limit(2).all())
    if len(sent) == 2:
        return sent[1].sent_at
    anchor = datetime.now(timezone.utc)
    if sent:
        try:
            anchor = datetime.strptime(sent[0].sent_at[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return (anchor - timedelta(hours=LOOKBACK_HOURS_FIRST_RUN)).strftime("%Y-%m-%dT%H:%M:%S")


def _page_row(db: Session, row: dict, status_cache: dict) -> dict:
    base = app_url()
    url = row.get("url") or ""
    out = {
        "title": row["title"], "ref": row.get("ref") or "", "detail": row.get("detail") or "",
        "module": row.get("module") or "other",
        # In-app path, so the page navigates instead of reloading the whole app.
        "path": url[len(base):] if base and url.startswith(base) else url,
        "comments": row.get("comments") or [],
    }
    if row.get("since"):
        # When the item started waiting on this person - the My Day widget
        # shows "3d" / "5h" from it and sorts oldest first.
        out["createdAt"] = row["since"]
    if row.get("cta"):
        # The row's one button (a Time Sheet to submit / sign / review).
        label, curl = row["cta"]
        out["cta"] = {"label": label, "path": curl[len(base):] if base and curl.startswith(base) else curl}
    if row.get("people"):
        out["people"] = row["people"]     # who has not signed: a line each
    if row.get("urgency"):
        out["urgency"] = row["urgency"]   # My Day: overdue / today, instead of reading the wording
    if row.get("action_kind"):
        out["decision"] = {"kind": row["action_kind"], "id": row["action_id"]}
    if row.get("sub_actions"):
        out["subDecisions"] = [{"detail": x["detail"], "kind": x["action_kind"], "id": x["action_id"],
                                **({"createdAt": x["since"]} if x.get("since") else {})}
                               for x in row["sub_actions"]]
    if row.get("task_id"):
        out["taskId"] = row["task_id"]
        # Toggle Completion (Neil, 10/01) - no Change Status on this page either.
        out["taskOpen"] = bool(row.get("task_open"))
        out["taskDone"] = bool(row.get("task_done"))
    return out


def _page_stores(db: Session, email: str, briefing_date: str) -> list:
    """The store lines for My Briefing; a failed read shows none."""
    try:
        import briefing_stores
        return briefing_stores.lines(db, email, briefing_date)
    except Exception as e:  # noqa: BLE001
        print(f"[daily-briefing] store lines skipped on My Briefing for {email}: {e!r}")
        return []


def my_briefing(db: Session, email: str) -> dict:
    email = (email or "").lower()
    local_now = _recipient_local_now(db, email)
    briefing_date = local_now.date().isoformat()
    since_iso = _page_window(db, email)
    sections = build_sections(db, email, since_iso, briefing_date)
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == email).first())
    status_cache: dict = {}
    return {
        "greeting": _greeting(local_now),
        "firstName": ((emp.first_name if emp else "") or "").strip(),
        "date": briefing_date,
        "since": since_iso,
        "reactions": task_mail_actions.REACTION_EMOJIS,
        "stores": _page_stores(db, email, briefing_date),
        "sections": [{
            "key": k, "label": _SECTION_META[k][0],
            "rows": [_page_row(db, r, status_cache) for r in sections[k]],
        } for k in _ORDER if sections.get(k)],
    }


# ── Send + scan ─────────────────────────────────────────────────────────

def _send_one(db: Session, emp: "models.NexusEmployee", cfg: dict, briefing_date: str,
              local_now: datetime = None) -> bool:
    """Build, send and log one person's briefing. False = the mail service
    refused it: nothing is logged, because a row for the day is what stops the
    next scan from trying again (12/09/2026: one bad scan cost 6 people that
    day's briefing)."""
    since_iso = ""
    last = _last_log(db, emp.work_email)
    if last and last.sent_at:
        # Never further back than LOOKBACK_DAYS_MAX: a month with the emails
        # off (or stopped by the person) must not turn into a month-long email.
        floor = (datetime.now(timezone.utc) - timedelta(days=LOOKBACK_DAYS_MAX)).strftime("%Y-%m-%dT%H:%M:%S")
        since_iso = max(last.sent_at[:19], floor)
    if not since_iso:
        since_iso = (datetime.now(timezone.utc) - timedelta(hours=LOOKBACK_HOURS_FIRST_RUN)).strftime("%Y-%m-%dT%H:%M:%S")

    built = build_sections(db, emp.work_email, since_iso, briefing_date)
    sections = built
    first_name = (emp.first_name or "").strip()
    local_now = local_now or _recipient_local_now(db, emp.work_email)
    greeting = _greeting(local_now)
    logo_url = _logo_url(db)
    mode = cfg.get("mode", "off")
    # A day with nothing to act on and no updates sends nothing (Neil,
    # 11/17/2026): its completed rows come in the next email, which starts
    # from the last one sent (_last_log).
    if not sections.get("action_required") and not sections.get("needs_to_know"):
        sections = {}
    # Monday is ONE email (Neil, 11/17/2026): the first briefing of the week
    # on or after the Weekly Briefing's send day carries the week's sections
    # and stands in for the separate one (weekly_digest.combine_into_daily).
    import weekly_digest
    week = weekly_digest.combine_into_daily(db, emp, date.fromisoformat(briefing_date), mode)
    extra = {"today_line": today_line_for(db, emp.work_email, briefing_date),
             "since_label": since_label_for(since_iso if last and last.sent_at else "", briefing_date, local_now)}
    # The stores ride along with a briefing that is going out; they never make
    # one by themselves (the quiet-day rule above). A failed read costs the
    # lines, never the briefing.
    try:
        import briefing_stores
        extra["stores"] = briefing_stores.lines(db, emp.work_email, briefing_date)
    except Exception as e:  # noqa: BLE001
        print(f"[daily-briefing] store lines skipped for {emp.work_email}: {e!r}")
    if week:
        sections, extra = weekly_digest.combined(built, week, briefing_date, extra)
    subject, html = render_email(first_name, briefing_date, sections, greeting=greeting, logo_url=logo_url, **extra)
    own = emp.work_email.lower()
    testers = list(cfg.get("test_recipients") or []) if mode == "test" else []
    others = [e for e in testers if (e or "").strip().lower() != own]
    # A test copy read by anyone else carries no link that acts as this person,
    # in any section. Stripped after the week is merged in, which needs the
    # task ids to list nothing twice.
    others_html = render_email(first_name, briefing_date, weekly_digest._without_actions(sections),
                               greeting=greeting, logo_url=logo_url, **extra)[1] if others else ""

    # Stopped from the email's own link or Profile (email_optout.py): no
    # live email for them; the page and the bell are unchanged.
    import email_optout
    if mode == "live" and email_optout.is_out(db, emp.work_email, "daily_briefing"):
        sections = {}
    # Outlook card: in live mode for everyone; in test mode only on the tester's
    # OWN briefing, since its buttons act for real and a tester must not be able
    # to approve other people's items from a preview copy.
    test_own = len(testers) > len(others)
    style = card_style(cfg)
    if style != "off" and task_mail_actions.am_enabled() and sections and (mode == "live" or test_own):
        card = (quick_card(sections, briefing_date, since_iso, email=emp.work_email) if style == "quick" else
                outlook_card(db, emp.work_email, first_name, sections, briefing_date, since_iso,
                             greeting=greeting, logo_url=logo_url))
        if card:
            html = with_card(html, card)
    sent_at = ""
    if mode in ("test", "live") and sections:
        if mode == "test":
            subject = f"[TEST -> {emp.work_email}] {subject}"
        copies = [([emp.work_email], html)] if mode == "live" or test_own else []
        if others:
            copies.append((others, others_html))
        for to, body in copies:
            try:
                graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=to, cc=None,
                                      subject=subject, html=body)
                sent_at = _now_iso()
            except graph_mail.GraphMailError as e:
                print(f"[daily-briefing] send failed for {emp.work_email}, the next scan tries again: {e}")
                db.rollback()       # also lets go of this person's lock
                return False
    if week and sent_at:
        # The week went out with this one - the separate send skips this week.
        weekly_digest.log_combined(db, emp, date.fromisoformat(briefing_date), mode, week, sent_at)

    db.add(models.NexusDailyBriefingLog(
        id=str(uuid.uuid4()), employee_email=emp.work_email, briefing_date=briefing_date,
        sent_at=sent_at, mode=mode,
        # NexusDailyBriefingLog kept its 4-column shape from the old red/amber/
        # blue/green model rather than a migration - blue_count is unused now
        # that amber+blue merged into needs_to_know.
        red_count=len(sections.get("action_required", [])), amber_count=len(sections.get("needs_to_know", [])),
        blue_count=0, green_count=len(sections.get("completed", [])),
        created_at=_now_iso(),
    ))
    db.commit()
    return True


# Two-int-form Postgres advisory lock, its own keyspace entirely separate
# from asana_sync._acquire_pull_lock's single-bigint-form lock - the two can
# never collide regardless of which constants either module picks.
_BRIEFING_LOCK_NS = 918273645


def _acquire_employee_lock(db: Session, email: str) -> None:
    """Cross-process serialization for one employee's due-check + send +
    log-insert - a transaction-scoped Postgres advisory lock keyed per
    employee, auto-released on this transaction's commit/rollback so a
    killed worker can never leave it stuck. No-op on local SQLite, where
    there's only one process.

    Without this, two dev App Service workers scanning at the same instant
    can both pass _trigger_due's _already_logged_today check before either
    commits, and both send - confirmed in NexusDailyBriefingLog as several
    rows for the same employee/date sharing the exact same sentAt second
    (Pranshu, Sep 20 - "it happened a few times in earlier days also").

    CAST(:ns AS integer) is required, not decorative - psycopg2 sends a
    plain Python int as bigint, and Postgres then has no
    pg_advisory_xact_lock(bigint, integer) overload to resolve to (only
    (bigint) and (int, int) exist), which 500'd every call here in prod
    (Sep 20 - force_resend surfaced it immediately since it's the first
    caller to run outside the background loop's own tolerant error
    handling). CAST(... AS integer), not the :ns::int shorthand - SQLAlchemy
    text()'s own ":name" bind-parameter syntax collides with Postgres's ::
    cast operator when they're adjacent with no space, so :ns::int is a
    genuine SQL syntax error, not just a style choice (confirmed via the
    force_resend error-surfacing added right after the first attempt at
    this fix still 500'd)."""
    if db.bind.dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(CAST(:ns AS integer), hashtext(:email))"),
                   {"ns": _BRIEFING_LOCK_NS, "email": email})


def _scan_once() -> int:
    if job_switch.off("daily_briefing"):   # Workflows > Automations switch
        return 0
    db = SessionLocal()
    sent = 0
    try:
        cfg = get_settings(db)
        lead = lead_minutes(cfg)
        no_shift = cfg.get("includeNoShift") is True
        employees = (db.query(models.NexusEmployee)
                     .filter(models.NexusEmployee.work_email != "").all())
        for emp in employees:
            if (emp.status or "") == "offboarded":   # usual hours outlive them; the email must not (12/22/2026)
                continue
            try:
                # Each employee gets its own short transaction so the lock is
                # held only for this employee's check, not the whole scan -
                # _send_one's own commit releases it on the due path, the
                # explicit rollback below releases it on the not-due path.
                _acquire_employee_lock(db, emp.work_email)
                due, briefing_date, local_now = _trigger_due(db, emp.work_email, lead)
                if not due and no_shift and _no_shift_eligible(emp):
                    due, briefing_date, local_now = _no_shift_due(db, emp.work_email, cfg)
                if not due:
                    db.rollback()
                    continue
                if skip_reason(db, emp, briefing_date):
                    _log_skip(db, emp, briefing_date, cfg.get("mode", "off"))
                    continue
                if _send_one(db, emp, cfg, briefing_date, local_now):
                    sent += 1
            except Exception as e:
                db.rollback()
                print(f"[daily-briefing] scan failed for {emp.work_email}: {e}")
        return sent
    finally:
        db.close()


async def daily_briefing_loop():
    await asyncio.sleep(60)
    while True:
        try:
            n = await asyncio.to_thread(_scan_once)
            if n:
                print(f"[daily-briefing] scan complete - {n} briefing(s) logged")
        except Exception as e:
            print(f"[daily-briefing] loop error: {e}")
        await asyncio.sleep(SCAN_EVERY_SEC)
