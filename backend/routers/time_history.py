"""SwipeClock history (Charmi, Neil, Visesh, 12/01/2026): "we need all the
historical data for all the past employees" before SwipeClock is canceled.

Loads one person at a time from the file made of SwipeClock's own reports:
the person (found by id, or created as someone who LEFT on their last day)
and their days, as the pairs SwipeClock paid. Super Administrators only,
dry run first, one batch per person and year, and an undo per person.

A load of history must be silent, so every row is written with plain table
statements (no ORM): the workflow hooks would otherwise run "Person Is Added"
for someone who left in 2016, the audit capture would log 150,000 rows, and
the construction stamp would cost old hours to a job. What else holds:

  - a day on or after CUTOFF, or on / after the person's first live punch,
    is never written - Nexus's own record of it stands;
  - a day inside a finalized period or one under review is never written;
  - a clock-in at the second of the clock-out before it goes one second later
    (punches are ordered by time alone);
  - a person made here has an address that can never receive mail or sign in,
    no manager, no pay, no Microsoft 365 link, and a dated last day;
  - the batch's reason starts "SwipeClock punch history", which is what keeps
    auto-lunch off these days and tools/swipeclock_overwrite.py off this load.
"""
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func, insert, update
from sqlalchemy.orm import Session

import models
from auth import require_owner
from database import get_db

router = APIRouter(prefix="/timeclock/history", tags=["time-history"])

CUTOFF = "2026-10-01"
REASON = "SwipeClock punch history, 2015 - 2026 (loaded from SwipeClock's reports before it was canceled)"
NOTE = "SwipeClock history"
CATEGORIES = ("", "Sick", "Vacation", "Holiday")
DOMAIN = "@history.invalid"
_LA = ZoneInfo("America/Los_Angeles")
_EMP = models.NexusEmployee.__table__
_TP = models.TimePunch.__table__
_TB = models.TimeEntryBatch.__table__
_AL = models.AuditLog.__table__


class DayIn(BaseModel):
    date: str
    hours_min: int
    pairs: list[tuple[int, int, str]]      # minutes from the day's midnight, category
    note: str = ""


class PersonIn(BaseModel):
    employee_id: str = ""                  # an existing person, a removed one included
    first_name: str = ""
    last_name: str = ""
    key: str = ""                          # first.last, the part before @history.invalid
    code: str = ""                         # SC-001
    company: str = ""
    mark_left: bool = False                # a removed person comes back as left, never active


class HistoryIn(BaseModel):
    dry_run: bool = True
    person: PersonIn
    days: list[DayIn]


def _at(day: date, minute: int, sec: int = 0) -> tuple[str, str, int]:
    """(UTC, local date, JS offset) of a California clock time."""
    local = datetime(day.year, day.month, day.day) + timedelta(minutes=minute, seconds=sec)
    off = -int(local.replace(tzinfo=_LA).utcoffset().total_seconds() // 60)
    return (local + timedelta(minutes=off)).strftime("%Y-%m-%dT%H:%M:%S"), local.date().isoformat(), off


def _checked(d: DayIn) -> date:
    try:
        day = date.fromisoformat(d.date)
    except ValueError:
        raise HTTPException(400, f"{d.date} is not a date.")
    last, total = 0, 0
    for a, b, c in d.pairs:
        if not 0 <= a < b <= 2880 or a < last or b - a > 16 * 60:
            raise HTTPException(400, f"{d.date}: the times overlap or do not add up.")
        if c not in CATEGORIES:
            raise HTTPException(400, f"{d.date}: {c} is not a type this loads.")
        last, total = b, total + b - a
    if total != d.hours_min:
        raise HTTPException(400, f"{d.date}: the times add up to {total} min and SwipeClock says {d.hours_min}.")
    return day


def _find(db: Session, p: PersonIn):
    q = db.query(models.NexusEmployee).execution_options(include_deleted=True)
    if p.employee_id:
        e = q.filter(models.NexusEmployee.id == p.employee_id).first()
        if e is None or not (e.work_email or "").strip():
            raise HTTPException(404, "That person is not in Nexus.")
        return e
    return q.filter(models.NexusEmployee.work_email == p.key + DOMAIN).first()


def _blocked(db: Session, email: str) -> list[tuple[str, str]]:
    """Periods already signed off or under review: their hours never move."""
    spans = [(a.period_start, a.period_end) for a in db.query(models.TimeApproval).filter(
        models.TimeApproval.employee_email == email, models.TimeApproval.revoked == 0).all()]
    spans += [(r.period_start, r.period_end) for r in db.query(models.TimesheetReview).filter(
        models.TimesheetReview.employee_email == email).all()]
    return [(a, b) for a, b in spans if a and b]


@router.post("/load")
def load(body: HistoryIn, user: dict = Depends(require_owner), db: Session = Depends(get_db)):
    p, now = body.person, datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    if len({d.date for d in body.days}) != len(body.days):
        raise HTTPException(400, "A day is in the file twice.")
    days = sorted(((_checked(d), d) for d in body.days), key=lambda x: x[0])
    if not days:
        raise HTTPException(400, "There are no days to load.")
    emp = _find(db, p)
    key = (p.key or "").strip()
    if emp is None and (not p.first_name.strip() or not key or not key.isascii() or key != key.lower()
                        or "@" in key or " " in key):
        raise HTTPException(400, "A new person needs a name and a plain lowercase key.")
    email = emp.work_email if emp is not None else key + DOMAIN
    low = email.lower()
    first = (db.query(func.min(models.TimePunch.local_date))
             .filter(func.lower(models.TimePunch.employee_email) == low, models.TimePunch.voided == 0).scalar()) or ""
    blocked = _blocked(db, low)
    doing, skipped = [], []
    for day, d in days:
        why = ("after" if d.date >= CUTOFF else "in_nexus" if first and d.date >= first else
               "signed" if any(a <= d.date <= b for a, b in blocked) else "")
        # A shift past midnight must not run into the day Nexus starts on.
        if not why and first and d.pairs and d.pairs[-1][1] > 1440 and (day + timedelta(days=1)).isoformat() >= first:
            why = "in_nexus"
        if why:
            skipped.append({"date": d.date, "why": why, "min": d.hours_min})
        else:
            doing.append((day, d))
    # A shift past midnight must end before the next day's first clock-in.
    for (a, da), (b, dbn) in zip(doing, doing[1:]):
        if da.pairs and dbn.pairs and (b - a).days == 1 and da.pairs[-1][1] - 1440 > dbn.pairs[0][0]:
            raise HTTPException(400, f"{da.date}: the shift runs into the next day's.")
    created, restored = emp is None, bool(emp is not None and (emp.deleted_at or ""))
    if restored and not p.mark_left:
        raise HTTPException(400, "This person was removed from Nexus; they can only come back as someone who left.")
    out = {"email": email, "created": created, "restored": restored, "firstNexusDay": first,
           "days": len(doing), "minutes": sum(d.hours_min for _, d in doing), "skipped": skipped}
    if body.dry_run:
        return {"dryRun": True, **out}
    first_day, last_day = days[0][1].date, days[-1][1].date
    left = {"from": "active", "to": "offboarded", "reason": "Left before Nexus (from SwipeClock)",
            "effectiveDate": last_day, "by": user["email"], "at": f"{last_day}T12:00:00+00:00"}
    if created:
        db.execute(insert(_EMP).values(
            id=str(uuid.uuid4()), employee_code=p.code, first_name=p.first_name.strip(), last_name=p.last_name.strip(),
            display_name=f"{p.first_name} {p.last_name}".strip(), work_email=email, status="offboarded",
            identity_type="internal", employment_type="full_time", company=p.company, start_date=first_day,
            status_log=[left], notes="Created from SwipeClock history. Start and last day are the first and last day "
                                     "with time in SwipeClock.", created_by=user["email"], created_at=now, updated_at=now))
    elif restored:
        # Back as someone who LEFT. The tombstone stays, so Microsoft 365 never links the row again.
        db.execute(update(_EMP).where(_EMP.c.id == emp.id).values(
            deleted_at="", deleted_by="", status="offboarded", m365_id="", manager_email="", backup_manager_email="",
            start_date=emp.start_date or first_day, status_log=[left] + list(emp.status_log or []), updated_at=now))
    batches, wrote = [], 0
    for year in sorted({day.year for day, _ in doing}):
        part = [(day, d) for day, d in doing if day.year == year and d.pairs]
        if not part:
            continue
        bid = "dup-" + str(uuid.uuid4())
        rows = []
        for day, d in part:
            prev, note = None, (f"{NOTE} - {d.note}" if d.note else NOTE)[:300]
            for a, b, c in d.pairs:
                in_at, in_day, off_in = _at(day, a, 1 if a == prev else 0)
                out_at, out_day, off_out = _at(day, b)
                for kind, at, ld, off, cat in (("in", in_at, in_day, off_in, c), ("out", out_at, out_day, off_out, "")):
                    rows.append(dict(id=str(uuid.uuid4()), employee_email=low, kind=kind, at=at, local_date=ld,
                                     tz_offset_min=off, category=cat, note=note, source="manual",
                                     entry_source="hr_record", geo_status="no_location", batch_id=bid,
                                     created_by=user["email"], created_at=now))
                prev = b
        for i in range(0, len(rows), 1000):
            db.execute(insert(_TP), rows[i:i + 1000])
        wrote += len(rows)
        minutes = sum(d.hours_min for _, d in part)
        db.execute(insert(_TB).values(id=bid, employee_email=low, kind="hr_record", reason=REASON,
                                      range_start=part[0][1].date, range_end=part[-1][1].date,
                                      days=[d.date for _, d in part], minutes=minutes,
                                      created_by=user["email"], created_at=now))
        batches.append(bid)
    unpaired = {d.date: d.note for _, d in doing if not d.pairs}
    db.execute(insert(_AL).values(
        timestamp=now, user_email=user["email"], action="Loaded SwipeClock history", resource_type="nexus_employees",
        resource_id=low, module="timeclock", kind="create",
        details=json.dumps({"created": created, "restored": restored, "days": len(doing), "minutes": out["minutes"],
                            "batches": batches, "noHours": unpaired})))
    db.commit()


    return {"dryRun": False, "punches": wrote, "batches": batches, **out}


class UndoIn(BaseModel):
    email: str


@router.post("/undo")
def undo(body: UndoIn, user: dict = Depends(require_owner), db: Session = Depends(get_db)):
    """Take one person's loaded history back out: its punches and batches, and
    the person again hidden when this load made them."""
    low, now = (body.email or "").strip().lower(), datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    ids = [i for (i,) in db.query(models.TimeEntryBatch.id).filter(
        models.TimeEntryBatch.employee_email == low, models.TimeEntryBatch.reason == REASON).all()]
    n = 0
    if ids:
        n = db.execute(_TP.delete().where(_TP.c.batch_id.in_(ids))).rowcount
        db.execute(_TB.delete().where(_TB.c.id.in_(ids)))
    gone = 0
    if low.endswith(DOMAIN):
        gone = db.execute(update(_EMP).where(func.lower(_EMP.c.work_email) == low)
                          .values(deleted_at=now, deleted_by=user["email"])).rowcount
    db.execute(insert(_AL).values(timestamp=now, user_email=user["email"], action="Undid SwipeClock history",
                                  resource_type="nexus_employees", resource_id=low, module="timeclock", kind="delete",
                                  details=json.dumps({"punches": n, "batches": ids, "removed": gone})))
    db.commit()
    return {"punches": n, "batches": len(ids), "removed": gone}
