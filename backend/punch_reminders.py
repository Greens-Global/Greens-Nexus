"""Punch reminders - a bell to the WORKER (not the manager) when a shift
started and they have not clocked in, or ended and they are still clocked in
(Neil, Dec 18 2026, the Workyard gap list item 1: "reminders + iPhone push").

  "Time to clock in"   - start + IN_AFTER_MIN (5) with no clock-in for the
                         shift: "Your shift at {place} started 5 minutes ago.
                         Tap to clock in."
  "Time to clock out"  - end + OUT_AFTER_MIN (30) and still clocked in on a
                         session that began for this shift: "Your shift at
                         {place} ended 30 minutes ago and you're still
                         clocked in. Tap to clock out."

{place} is the shift's jobsite (a construction project or a company site,
jobsites.py) or its team's work site; with neither, "at {place}" is dropped.

The expected shifts are shift_expect's ONE rule (expected_starts for the
whole roster, expected_shifts for a person with a split shift that day), so
the reminder agrees with the timecard's Late, My Team and the no-show scan.
Never on a full day of approved time off or a company holiday
(shift_attendance._leave_dates / _holiday_dates); the clock-in reminder is
also not sent over a partial day off (the person is starting later by
agreement) or a day with a leave punch. Never for someone who is not active,
off the schedule, or exempt from time tracking (shift_attendance._scheduled /
_exempt).

One bell per shift per kind: NexusNotification type + ref_id is the dedupe
key (timeclock_watch._already_nudged), ref_id = "<email>:<work date>:<start
HH:MM>". The bell rides the normal push pipeline (push.py's after_insert
hook), so the person's phone hears it - Web Push and the iPhone app (APNs).
A tap opens the time clock (action url "/timeclock").

Settled once they punch: routers/timeclock.punch calls settle_on_punch - a
clock-in closes the open clock-in reminders, a clock-out the clock-out ones
(bell_settle.close: actioned and into the Closed list).

Stale reminders are never sent: the clock-in reminder only inside the first
IN_STALE_HOURS (2) after the start, the clock-out one inside OUT_STALE_HOURS
(4) after the end - a restart or an outage never rings yesterday's shift.

Runs every SCAN_SEC on the elected leader (punch_reminder_loop, started in
main.py's lifespan); the DB work is synchronous and runs in a thread.
Workflows > Automations switch: `punch_reminders`.
"""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

import job_switch
import models
import shift_attendance as sa
import shift_expect
from database import SessionLocal

NOTIF_IN = "clock_in_reminder"
NOTIF_OUT = "clock_out_reminder"
IN_AFTER_MIN = 5
OUT_AFTER_MIN = 30
IN_STALE_HOURS = 2
OUT_STALE_HOURS = 4
NEXT_SHIFT_SOON_MIN = 60     # a split shift's next part starting this soon: no clock-out reminder
SCAN_SEC = 60
_SESSION_HOURS = 16          # timeclock's pairing guard: an older open punch is not an open shift
URL = "/timeclock"
ACTION = {"view": "timeclock", "url": URL, "label": "Open Time Clock"}


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def ref_id(email: str, work_date: str, start_hhmm: str) -> str:
    """The dedupe key of one shift's reminder: person + work date + start."""
    return f"{(email or '').strip().lower()}:{work_date}:{(start_hhmm or '')[:5]}"


def _ago(minutes: int) -> str:
    m = max(0, int(minutes))
    if m < 60:
        return f"{m} minute{'s' if m != 1 else ''}"
    h, r = divmod(m, 60)
    out = f"{h} hour{'s' if h != 1 else ''}"
    return out + (f" {r} minute{'s' if r != 1 else ''}" if r else "")


def _at(place: str) -> str:
    return f" at {place}" if place else ""


def in_text(place: str, minutes: int) -> tuple:
    return ("Time to clock in",
            f"Your shift{_at(place)} started {_ago(minutes)} ago. Tap to clock in.")


def out_text(place: str, minutes: int) -> tuple:
    return ("Time to clock out",
            f"Your shift{_at(place)} ended {_ago(minutes)} ago and you're still clocked in. Tap to clock out.")


# ── The expected shifts ───────────────────────────────────────────────────

def _scan_dates(now: datetime) -> list:
    d = now.date()
    return [d - timedelta(days=1), d, d + timedelta(days=1)]


def _candidates(db: Session, isos: list) -> list:
    """Everyone who may have an expected shift on these dates: a published,
    assigned placement, or an assigned shift preset (usual hours)."""
    placed = {(r[0] or "").strip().lower() for r in db.query(models.ScheduledShift.employee_email)
              .filter(models.ScheduledShift.work_date.in_(isos), models.ScheduledShift.published == 1,
                      models.ScheduledShift.employee_email != "").distinct().all()}
    preset = {(r[0] or "").strip().lower() for r in db.query(models.ShiftAssignment.employee_email)
              .join(models.Shift, models.Shift.id == models.ShiftAssignment.shift_id).distinct().all()}
    return sorted((placed | preset) - {""})


def _split_people(db: Session, emails: list, iso: str) -> set:
    """People with more than one published placement on `iso` - only those
    need expected_shifts (every part); everyone else's day is one shift."""
    if not emails:
        return set()
    rows = (db.query(func.lower(models.ScheduledShift.employee_email), func.count(models.ScheduledShift.id))
            .filter(func.lower(models.ScheduledShift.employee_email).in_(emails),
                    models.ScheduledShift.work_date == iso, models.ScheduledShift.published == 1)
            .group_by(func.lower(models.ScheduledShift.employee_email)).all())
    return {em for em, n in rows if int(n or 0) > 1}


def _shifts(db: Session, emails: list, days: list) -> dict:
    """{email: [(work_date iso, exp), ...]} - every expected shift on `days`."""
    out: dict = {}
    for dd in days:
        iso = dd.isoformat()
        firsts = shift_expect.expected_starts(db, emails, dd)
        split = _split_people(db, emails, iso)
        for em in emails:
            if em in split:
                exps = [e for e in shift_expect.expected_shifts(db, em, [dd]).get(dd, []) if e]
            else:
                exps = [firsts[em]] if firsts.get(em) else []
            for exp in exps:
                out.setdefault(em, []).append((iso, exp))
    return out


# ── Where the shift is ────────────────────────────────────────────────────

def _place(db: Session, exp: dict, cache: dict) -> str:
    """The shift's jobsite name, else its team's work site name, else ''."""
    row_id = exp.get("rowId") or ""
    if not row_id:
        return ""
    if row_id in cache:
        return cache[row_id]
    name = ""
    try:
        row = db.get(models.ScheduledShift, row_id)
        if row is not None:
            j = (row.jobsite or "").strip()
            if j.startswith("project-"):
                p = db.get(models.ConstructionProject, j[len("project-"):])
                name = (p.name or "").strip() if p is not None else ""
            elif j.startswith("site-"):
                s = db.get(models.HrWorkSite, j[len("site-"):])
                name = (s.name or "").strip() if s is not None else ""
            if not name and row.group_id:
                g = db.get(models.ShiftGroup, row.group_id)
                site_id = (getattr(g, "work_site_id", "") or "") if g is not None else ""
                if site_id:
                    s = db.get(models.HrWorkSite, site_id)
                    name = (s.name or "").strip() if s is not None else ""
    except Exception as e:   # noqa: BLE001 - a name must never cost the reminder
        print(f"[punch-reminders] place for {row_id}: {e}")
        name = ""
    cache[row_id] = name
    return name


# ── The clock ─────────────────────────────────────────────────────────────

def _sessions(db: Session, emails: list, now: datetime) -> dict:
    """{email: in_punch} for everyone whose newest live punch in the last
    _SESSION_HOURS is not an out - the clock-in that opened it."""
    if not emails:
        return {}
    rows = (db.query(models.TimePunch)
            .filter(func.lower(models.TimePunch.employee_email).in_(emails), models.TimePunch.voided == 0,
                    models.TimePunch.at >= sa._iso(now - timedelta(hours=_SESSION_HOURS)))
            .order_by(models.TimePunch.at).all())
    latest, opened = {}, {}
    for p in rows:
        em = (p.employee_email or "").lower()
        latest[em] = p
        if p.kind == "in":
            opened[em] = p
    return {em: opened[em] for em, p in latest.items() if p.kind != "out" and em in opened}


def _counts_for(t: datetime, local_date: str, work_date: str, start: datetime, first_of_day: bool) -> bool:
    """Is a clock-in at `t` the one for this shift? Stamped from two hours
    before the start on; for the day's first shift, any clock-in dated the
    work day (an early bird) counts too."""
    return t >= start - timedelta(hours=sa._PUNCH_BEFORE_HOURS) or (first_of_day and local_date == work_date)


def _already(db: Session, ntype: str, ref: str, email: str) -> bool:
    return (db.query(models.NexusNotification.id)
            .filter(models.NexusNotification.type == ntype, models.NexusNotification.ref_id == ref,
                    models.NexusNotification.recipient == email).first()) is not None


def _bell(db: Session, email: str, ntype: str, ref: str, title: str, body: str, company: str, now: datetime):
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=ntype, recipient=email, title=title, body=body, ref_id=ref,
        action=json.dumps(ACTION), company=company or "", priority=0, created_at=sa._iso(now)))


# ── The scan ──────────────────────────────────────────────────────────────

def scan(db: Session, now_utc: Optional[datetime] = None) -> dict:
    """One pass. Returns {candidates, clockIn, clockOut}: the people looked at
    and the reminders sent."""
    now = now_utc or _utcnow()
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    summary = {"candidates": 0, "clockIn": 0, "clockOut": 0}
    days = _scan_dates(now)
    isos = [d.isoformat() for d in days]
    emails = _candidates(db, isos)
    if not emails:
        return summary
    people = sa._people(db, emails)
    exempt = sa._exempt(db)
    emails = [em for em in emails if sa._scheduled(people.get(em)) and em not in exempt]
    summary["candidates"] = len(emails)
    if not emails:
        return summary
    shifts = _shifts(db, emails, days)

    # Only shifts inside a reminder window go further (an idle minute stops here).
    due_in, due_out = [], []
    for em, items in shifts.items():
        for wd, exp in items:
            start = shift_expect.start_utc(date.fromisoformat(wd), exp)
            end = shift_expect.end_utc(date.fromisoformat(wd), exp)
            if start is not None and start + timedelta(minutes=IN_AFTER_MIN) <= now < start + timedelta(hours=IN_STALE_HOURS):
                due_in.append((em, wd, exp, start))
            if end is not None and end + timedelta(minutes=OUT_AFTER_MIN) <= now < end + timedelta(hours=OUT_STALE_HOURS):
                due_out.append((em, wd, exp, start, end))
    if not due_in and not due_out:
        return summary

    who = sorted({x[0] for x in due_in} | {x[0] for x in due_out})
    off_all_day = sa._leave_dates(db, who, isos[0], isos[-1], full_day=True)
    any_leave = sa._leave_dates(db, who, isos[0], isos[-1])
    holidays = sa._holiday_dates(db, {em: people[em] for em in who if em in people}, isos[0], isos[-1])
    punches = sa._in_punches(db, who, isos, now - timedelta(hours=IN_STALE_HOURS + sa._PUNCH_BEFORE_HOURS + 24), now)
    open_now = _sessions(db, who, now)
    places: dict = {}

    def first_of_day(em: str, wd: str, start: datetime) -> bool:
        starts = [shift_expect.start_utc(date.fromisoformat(d), e) for d, e in shifts.get(em, []) if d == wd]
        return all(s is None or s >= start for s in starts)

    for em, wd, exp, start in due_in:
        if (em, wd) in any_leave or (em, wd) in holidays or sa._leave_on(punches.get(em), wd):
            continue
        if em in open_now:
            continue                       # on the clock already (an early bird, a double)
        first = first_of_day(em, wd, start)
        if any(not leave and t <= now and _counts_for(t, ld, wd, start, first)
               for t, ld, leave in punches.get(em, [])):
            continue                       # clocked in for this shift (and out again)
        ref = ref_id(em, wd, exp.get("start") or "")
        if _already(db, NOTIF_IN, ref, em):
            continue
        title, body = in_text(_place(db, exp, places), int((now - start).total_seconds() // 60))
        _bell(db, em, NOTIF_IN, ref, title, body, people[em].company if em in people else "", now)
        summary["clockIn"] += 1

    for em, wd, exp, start, end in due_out:
        if (em, wd) in off_all_day or (em, wd) in holidays:
            continue
        p = open_now.get(em)
        if p is None or sa._leave_class(p.category):
            continue                       # clocked out, or the open session is a leave punch
        t = sa._parse(p.at)
        if t is None or t > end:
            continue                       # this session began after the shift ended
        if start is not None and not _counts_for(t, p.local_date or "", wd, start, first_of_day(em, wd, start)):
            continue                       # an older session, not this shift's
        nxt = [shift_expect.start_utc(date.fromisoformat(d), e) for d, e in shifts.get(em, [])]
        if any(s is not None and end < s <= now + timedelta(minutes=NEXT_SHIFT_SOON_MIN) for s in nxt):
            continue                       # a split shift's next part: staying on is right
        ref = ref_id(em, wd, exp.get("start") or "")
        if _already(db, NOTIF_OUT, ref, em):
            continue
        title, body = out_text(_place(db, exp, places), int((now - end).total_seconds() // 60))
        _bell(db, em, NOTIF_OUT, ref, title, body, people[em].company if em in people else "", now)
        summary["clockOut"] += 1

    if summary["clockIn"] or summary["clockOut"]:
        db.commit()
    return summary


# ── Settled once they punch ───────────────────────────────────────────────

def settle_on_punch(db: Session, email: str, kind: str) -> int:
    """A clock-in settles the person's open clock-in reminders, a clock-out
    their clock-out reminders. One small query; never raises (a notice must
    never cost a punch). Does not commit - the punch's own commit does."""
    ntype = NOTIF_IN if kind == "in" else NOTIF_OUT if kind == "out" else ""
    em = (email or "").strip().lower()
    if not ntype or not em:
        return 0
    try:
        import bell_settle
        N = models.NexusNotification
        rows = bell_settle._open(db.query(N).filter(N.recipient == em, N.type == ntype), N).all()
        for row in rows:
            bell_settle.close(row)
            read = [x for x in (row.read_by or "").split(",") if x]
            if em not in read:
                row.read_by = ",".join(read + [em])
        return len(rows)
    except Exception as e:   # noqa: BLE001
        print(f"[punch-reminders] settle for {em}: {e}")
        return 0


# ── The loop ──────────────────────────────────────────────────────────────

def _tick() -> dict:
    if job_switch.off("punch_reminders"):   # Workflows > Automations switch
        return {}
    db = SessionLocal()
    try:
        return scan(db)
    except Exception as e:   # noqa: BLE001 - a bad row must not kill the loop
        db.rollback()
        print(f"[punch-reminders] scan failed: {e}")
        return {}
    finally:
        db.close()


async def punch_reminder_loop():
    """Started from main.py's lifespan on the elected leader, beside
    noshow_loop. Synchronous DB work, so it runs in a thread."""
    await asyncio.sleep(100)
    while True:
        s = await asyncio.to_thread(_tick)
        if s and (s.get("clockIn") or s.get("clockOut")):
            print(f"[punch-reminders] {s}")
        await asyncio.sleep(SCAN_SEC)
