"""Time Sheets as an OUTCOME (Neil, 12/13/2026, plan
https://claude.ai/artifact/TnXMmzx2552d1NW9dHyQvy).

The result Time Sheets exist for is ONE thing: a Time Sheet that is final -
signed by the employee, or closed by HR under the existing rules - on time.
"On time" is the approval deadline (timesheet_approve_due, the ONE deadline
rule: the period's last day + 2 days at 5:00 PM by default) plus the
signature wait (timesheet_review.UNSIGNED_WAIT_DAYS), so a Time Sheet is
final on time when it is final five days after its period ends.

This module MEASURES that and PREPARES the work toward it. It never
approves, signs or finalizes anything - every one of those stays a person's
press through timesheet_review (Neil: only the employee signs; nothing
approves or finalizes by code).

  summary / sentence   the outcome per pay period, worked out from the
                       review rounds when it is read (no table of its own),
                       for whatever people the reader may see.
  briefing_row         the same sentence in the Daily Briefing's Updates
                       for an approver or the company's HR contact.
  needs_a_look         the RULES (no AI) that keep a Time Sheet out of
                       Review All Clean beyond its exceptions: hours well
                       past the schedule, punches someone else entered.
                       timesheet_review.review_flag reads it.
  fix_readings         a pending punch fix read against the scheduled shift
                       ("Matches the scheduled 7:00 AM start").
  waiting_signature    the approved Time Sheets the reader's people have not
                       signed, and why the signature may not be reaching
                       them (their time is entered by someone else, so the
                       clock-in question never appears).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func
from sqlalchemy.orm import Session

from models import NexusEmployee, TimePunch, TimesheetReview

# Round actions that mean "approved" and "final" (timesheet_review).
APPROVED = ("agreed", "approved")
FINAL = ("completed", "finalized_unsigned", "auto_accepted", "signed_on_paper")
# Where a Time Sheet that is not final is waiting, by its review status.
WAITING_ON = {"with_manager": "approval", "with_employee": "employee",
              "signing": "signature", "approved": "signature", "correcting": "hr"}
WAITING_WORDS = (("approval", "on approval"), ("employee", "back with the employee"),
                 ("signature", "on a signature"), ("hr", "with HR"))
PERIODS = 4              # how many closed periods the trend shows
LOOKBACK_DAYS = 120      # never read further back than this
OVER_SCHEDULE_MIN = 60   # worked this much past the schedule = Needs a Look
FIX_MATCH_MIN = 15       # a fixed punch this close to the shift's start / end "matches"
NAMES_SHOWN = 2


def _tsr():
    import timesheet_review
    return timesheet_review


def _at(iso: str) -> datetime | None:
    try:
        at = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


def _first(rounds, actions) -> datetime | None:
    stamps = [_at(e.get("at") or "") for e in (rounds or []) if e.get("action") in actions]
    stamps = [s for s in stamps if s is not None]
    return min(stamps) if stamps else None


def _hm(minutes: int) -> str:
    minutes = max(0, int(minutes or 0))
    return f"{minutes // 60}h {minutes % 60:02d}m"


def _clock(dt: datetime) -> str:
    h = dt.hour % 12 or 12
    return f"{h}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"


def _names(db: Session, emails) -> str:
    tsr = _tsr()
    names = sorted({tsr.display_name(db, e) or e for e in emails})
    if len(names) > NAMES_SHOWN:
        names = names[:NAMES_SHOWN] + [f"{len(names) - NAMES_SHOWN} more"]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


# ── Who entered the punches ─────────────────────────────────────────────────

def _punch_makers(db: Session, email: str, start: str, end: str) -> tuple[int, dict]:
    """(punches the person made themselves, {someone else: days they entered})
    for one period. A punch is someone else's when another person created it
    (a manager's or timekeeper's manual entry)."""
    em = (email or "").strip().lower()
    own, others = 0, {}
    for created_by, local_date in (db.query(TimePunch.created_by, TimePunch.local_date)
                                   .filter(func.lower(TimePunch.employee_email) == em,
                                           TimePunch.voided == 0,
                                           TimePunch.local_date >= start, TimePunch.local_date <= end).all()):
        by = (created_by or "").strip().lower()
        if not by or by == em:
            own += 1
        else:
            others.setdefault(by, set()).add(local_date or "")
    return own, others


def entered_by_others(db: Session, email: str, start: str, end: str, reader: str = "") -> dict:
    """{who: number of days} other people entered punches on - never the
    reader (what you entered yourself you have already seen)."""
    _own, others = _punch_makers(db, email, start, end)
    reader = (reader or "").strip().lower()
    return {by: len(days) for by, days in others.items() if by != reader}


# ── Needs a Look (rules, no AI) ─────────────────────────────────────────────

def scheduled_minutes(db: Session, email: str, start: str, end: str) -> int | None:
    """The minutes the person was scheduled for in the period (shift_expect,
    the ONE schedule rule), or None when nothing was scheduled at all."""
    import shift_expect
    try:
        d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        return None
    days = [d0 + timedelta(days=i) for i in range((d1 - d0).days + 1)]
    total, any_shift = 0, False
    for dd, shifts in shift_expect.expected_shifts(db, email, days).items():
        for s in shifts or []:
            a = shift_expect.start_local(dd, s)
            b = shift_expect.end_local(dd, s.get("start") or "", s.get("end") or "")
            if a is None or b is None:
                continue
            any_shift = True
            total += int((b - a).total_seconds() // 60)
    return total if any_shift else None


def needs_a_look(db: Session, email: str, start: str, end: str, worked_min: int | None = None,
                 reader: str = "") -> str:
    """Why a Time Sheet with no exception still wants a look before it is
    approved with others, in plain words; '' when nothing here applies.
    Never blocks Approve - it only keeps the sheet out of Review All Clean."""
    out = []
    try:
        if worked_min is None:
            tsr = _tsr()
            _s, _e, pay_type = tsr.period_for(db, email, start)
            card = tsr.card_for(db, email, start, end, pay_type)
            worked_min = int((card.get("totals") or {}).get("workedMin") or 0)
        sched = scheduled_minutes(db, email, start, end)
        if sched and worked_min - sched > OVER_SCHEDULE_MIN:
            out.append(f"worked {_hm(worked_min)}, scheduled {_hm(sched)}")
    except Exception as e:   # noqa: BLE001 - a reading never costs the list
        print(f"[timesheet_outcome] schedule reading skipped for {email}: {e}")
    try:
        others = entered_by_others(db, email, start, end, reader)
        if others:
            days = sum(others.values())
            out.append(f"{_names(db, others)} entered punches on {days} day{'' if days == 1 else 's'}")
    except Exception as e:   # noqa: BLE001
        print(f"[timesheet_outcome] entered-by reading skipped for {email}: {e}")
    if not out:
        return ""
    return f"Look before approving - {'; '.join(out)}."


# ── Punch fixes against the schedule ────────────────────────────────────────

def fix_reading(db: Session, row: dict, cache: dict | None = None) -> str:
    """One pending punch fix (routers.timeclock._pr_dict) read against the
    scheduled shift that day. '' for anything but an added clock-in or
    clock-out, or when it cannot be read."""
    import shift_expect
    if row.get("action") != "add" or row.get("punchKind") not in ("in", "out"):
        return ""
    at = _at(row.get("at") or "")
    try:
        dd = date.fromisoformat(row.get("localDate") or "")
    except ValueError:
        return ""
    if at is None:
        return ""
    em = (row.get("employeeEmail") or "").strip().lower()
    key = (em, dd)
    cache = {} if cache is None else cache
    if key not in cache:
        cache[key] = (shift_expect.expected_shifts(db, em, [dd]) or {}).get(dd) or []
    shifts = cache[key]
    if not shifts:
        return "No shift was scheduled that day."
    word = "start" if row["punchKind"] == "in" else "end"
    best, best_gap = None, None
    for s in shifts:
        target = shift_expect.start_utc(dd, s) if word == "start" else shift_expect.end_utc(dd, s)
        if target is None:
            continue
        gap = int(round((at - target).total_seconds() / 60))
        if best_gap is None or abs(gap) < abs(best_gap):
            best, best_gap = (s, target), gap
    if best is None:
        return ""
    s, target = best
    local = target.astimezone(shift_expect.zone(s.get("tz", "")))
    if abs(best_gap) <= FIX_MATCH_MIN:
        return f"Matches the scheduled {_clock(local)} {word}."
    return f"The scheduled {word} was {_clock(local)} - this is {_hm(abs(best_gap))} {'later' if best_gap > 0 else 'earlier'}."


def fix_readings(db: Session, rows: list) -> list:
    """Adds `scheduleNote` to each pending punch fix row, in place."""
    cache: dict = {}
    try:      # everyone's shifts in a few reads; one that cannot be read falls back to its own below
        import shift_expect
        want: dict = {}
        for r in rows:
            if r.get("status") == "pending" and r.get("action") == "add" and r.get("punchKind") in ("in", "out") and r.get("localDate"):
                want.setdefault((r.get("employeeEmail") or "").strip().lower(), set()).add(date.fromisoformat(r["localDate"]))
        cache = {(em, dd): s for em, days in shift_expect.expected_shifts_many(db, want).items() for dd, s in days.items()}
    except Exception as e:   # noqa: BLE001
        print(f"[timesheet_outcome] shifts not read together: {e}")
    for r in rows:
        if r.get("status") != "pending":
            continue
        try:
            r["scheduleNote"] = fix_reading(db, r, cache)
        except Exception as e:   # noqa: BLE001
            print(f"[timesheet_outcome] fix reading skipped for {r.get('id')}: {e}")
            r["scheduleNote"] = ""
    return rows


# ── The outcome ──────────────────────────────────────────────────────────────

def _today() -> date:
    return datetime.now(timezone.utc).date()


def _missing(db: Session, start: str, end: str, reviewed: set, scope: set | None, memo: dict) -> list:
    """People who punched in [start, end] on THAT pay period, keep a Time
    Sheet, and have no review row yet - not sent and not approved (the rule
    timesheet_review.not_reviewed lists them by)."""
    from routers.timeclock import is_time_tracking_exempt
    tsr, tc = _tsr(), _tsr()._tc()
    out = []
    punched = {(e or "").strip().lower() for (e,) in
               db.query(TimePunch.employee_email).distinct()
               .filter(TimePunch.voided == 0, TimePunch.local_date >= start, TimePunch.local_date <= end).all()}
    for em in sorted(punched - reviewed):
        if not em or (scope is not None and em not in scope):
            continue
        key = (em, start)
        if key in memo:
            if memo[key]:
                out.append(em)
            continue
        ok = False
        try:
            emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == em).first()
            if (emp is not None and (emp.status or "active") in ("active", "onboarding")
                    and tuple(tsr.period_for(db, em, start)[:2]) == (start, end)
                    and not is_time_tracking_exempt(db, em)
                    and not tsr.outside_review(db, em, emp, end)
                    and not tc._finalized_row(db, em, start, end)):
                ok = True
        except Exception as e:   # noqa: BLE001
            print(f"[timesheet_outcome] skipped {em} {start}: {e}")
        memo[key] = ok
        if ok:
            out.append(em)
    return out


def summary(db: Session, scope: set | None, *, periods: int = PERIODS, today: date | None = None) -> list:
    """The outcome for the last `periods` closed pay periods, newest first,
    over `scope` (emails; None = everyone). One dict a period:
    {start, end, sheets, final, finalOnTime, approvedOnTime, waiting:{...},
     pastWait, dueAt, finalDueAt, open, sentence}."""
    import timesheet_approve_due
    tsr = _tsr()
    today = today or _today()
    floor = max(tsr.REVIEW_LAUNCH, (today - timedelta(days=LOOKBACK_DAYS)).isoformat())
    q = (db.query(TimesheetReview)
         .filter(TimesheetReview.status.notin_(("retired", "unlocked")),
                 TimesheetReview.period_end >= floor, TimesheetReview.period_end < today.isoformat()))
    if scope is not None:
        if not scope:
            return []
        q = q.filter(TimesheetReview.employee_email.in_(sorted(scope)))
    groups: dict = {}
    outside: dict = {}
    for r in q.all():
        em = (r.employee_email or "").lower()
        ok = outside.get((em, r.period_end))
        if ok is None:
            ok = outside[(em, r.period_end)] = bool(tsr.outside_review(db, em, end=r.period_end))
        if ok:
            continue
        groups.setdefault((r.period_start, r.period_end), []).append(r)
    now = datetime.now(timezone.utc)
    cache, memo, out = {}, {}, []
    for (start, end) in sorted(groups, key=lambda k: (k[1], k[0]), reverse=True)[:periods]:
        rows = groups[(start, end)]
        reviewed = {(r.employee_email or "").lower() for r in rows}
        missing = _missing(db, start, end, reviewed, scope, memo)
        p = {"start": start, "end": end, "sheets": len(rows) + len(missing), "final": 0, "finalOnTime": 0,
             "approvedOnTime": 0, "waiting": {k: 0 for k, _w in WAITING_WORDS}, "pastWait": 0,
             "dueAt": "", "finalDueAt": ""}
        p["waiting"]["approval"] += len(missing)
        first_due, first_dl = None, None
        for r in rows:
            dl = timesheet_approve_due.deadline(db, r.employee_email, end, cache)
            due = _at(dl["dueAt"]) if dl else None
            final_due = due + timedelta(days=tsr.UNSIGNED_WAIT_DAYS) if due else None
            if due and (first_due is None or due < first_due):
                first_due, first_dl = due, dl
            appr, fin = _first(r.rounds, APPROVED), _first(r.rounds, FINAL)
            if appr and due and appr <= due:
                p["approvedOnTime"] += 1
            if r.status == "completed":
                p["final"] += 1
                if fin and final_due and fin <= final_due:
                    p["finalOnTime"] += 1
                continue
            bucket = WAITING_ON.get(r.status, "approval")
            p["waiting"][bucket] += 1
            if bucket == "signature" and not tsr.in_correction(r):
                since = _at(tsr._waiting_since(r))
                if since and (now - since).days >= tsr.UNSIGNED_WAIT_DAYS:
                    p["pastWait"] += 1
        if first_due is None and missing:
            first_dl = timesheet_approve_due.deadline(db, missing[0], end, cache)
            first_due = _at(first_dl["dueAt"]) if first_dl else None
        if first_due:
            p["dueAt"] = first_due.strftime("%Y-%m-%dT%H:%M:%SZ")
            p["finalDueAt"] = (first_due + timedelta(days=tsr.UNSIGNED_WAIT_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
            p["dueWords"] = (first_dl or {}).get("dueWords", "")
        p["open"] = bool(first_due and now < first_due + timedelta(days=tsr.UNSIGNED_WAIT_DAYS))
        p["sentence"] = sentence(p)
        out.append(p)
    return out


def sentence(p: dict) -> str:
    """One period in words - never tiles (the 11/17 rule)."""
    tsr = _tsr()
    label = f"{tsr.us_date(p['start'])} - {tsr.us_date(p['end'])}"
    n, final = p["sheets"], p["final"]
    text = f"{label}: {final} of {n} final."
    waiting = n - final
    if waiting:
        parts = [f"{p['waiting'][k]} {w}" for k, w in WAITING_WORDS if p["waiting"].get(k)]
        text += f" {waiting} waiting - {', '.join(parts)}."
        if p.get("pastWait"):
            text += (f" {p['pastWait']} {'has' if p['pastWait'] == 1 else 'have'} waited past the "
                     f"{tsr.UNSIGNED_WAIT_DAYS}-day signature wait, so HR may finalize "
                     f"{'it' if p['pastWait'] == 1 else 'them'}.")
    if p.get("open"):
        if p.get("dueWords") and p["approvedOnTime"] < n:
            text += f" Due for approval by {p['dueWords']}."
    else:
        text += f" {p['finalOnTime']} of {n} final on time."
    return text


def scope_for(db: Session, email: str) -> set:
    """Whose Time Sheets the Daily Briefing measures for `email`: the people
    they approve for (their own and backed-up reports, a live delegation),
    and everyone at a company whose HR contact they are."""
    import approval_delegation
    import backup_manager
    from models import HrEntity
    me = (email or "").strip().lower()
    people = set(backup_manager.managed_directly(db, me))
    people |= set(approval_delegation.delegated_people(db, me))
    companies = [c.id for c in db.query(HrEntity).filter(func.lower(HrEntity.hr_contact_email) == me).all()]
    if companies:
        people |= {(e.work_email or "").strip().lower() for e in
                   db.query(NexusEmployee.work_email).filter(NexusEmployee.company.in_(companies)).all()
                   if e.work_email}
    return people - {me, ""}


def briefing_row(db: Session, email: str, app_url: str = "") -> dict | None:
    """Updates for You: the newest closed period the reader is measured on
    while any of its Time Sheets is still not final. None otherwise."""
    scope = scope_for(db, email)
    if not scope:
        return None
    rows = summary(db, scope, periods=1)
    if not rows:
        return None
    p = rows[0]
    if p["final"] >= p["sheets"]:
        return None
    tsr = _tsr()
    url = f"{app_url}/hr/hr-time" if app_url else ""
    return {"title": f"Time Sheets for {tsr.us_date(p['start'])} - {tsr.us_date(p['end'])}: "
                     f"{p['final']} of {p['sheets']} Final",
            "detail": p["sentence"].split(": ", 1)[1] if ": " in p["sentence"] else p["sentence"],
            "url": url, "module": "timecard"}


# ── Waiting on a signature ──────────────────────────────────────────────────

def waiting_signature(db: Session, reader: str) -> list:
    """The approved Time Sheets the reader's people have not signed (the ONE
    list, timesheet_due.unsigned), oldest first, each with why it may not be
    reaching them. The reader: their manager side (direct or backed-up
    reports, a live delegation) or the company's HR contact."""
    import timesheet_due
    tsr = _tsr()
    me = (reader or "").strip().lower()
    scope = scope_for(db, me)
    out = []
    for u in timesheet_due.unsigned(db):
        em = u["email"]
        if em == me or (em not in scope and (u["managerEmail"] or "") != me):
            continue
        own, others = _punch_makers(db, em, u["start"], u["end"])
        entered = sorted(others)
        row = {"reviewId": u["reviewId"], "employeeEmail": em, "name": tsr.display_name(db, em),
               "periodStart": u["start"], "periodEnd": u["end"], "payType": u["payType"],
               "days": u["days"], "since": u["since"],
               "pastWait": u["days"] >= tsr.UNSIGNED_WAIT_DAYS,
               "isHr": tsr.hr_of(db, em) == me or tsr.is_hr(db, me, em),
               "enteredBy": _names(db, entered) if entered else "",
               "clocksInThemselves": own > 0}
        if entered and not own:
            row["why"] = (f"{row['name']} does not clock in - {row['enteredBy']} "
                          f"{'enters' if len(entered) == 1 else 'enter'} their time, so the sign question "
                          "after a clock-in never reaches them. Print it for them to sign on paper.")
        else:
            row["why"] = ""
        out.append(row)
    return out
