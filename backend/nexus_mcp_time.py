"""Time Sheets and who is out, on the Nexus MCP server (Neil, 12/31/2026: "mark
this person as did not show today and it should show on their time card ...
Manager should be able to edit through the mcp easily too"; docs/Nexus-MCP.md).

Who: exactly the people who do this in Nexus (`timeclock.require_team_write`, a
Manager and up or an HR Editor), for exactly their own people
(`_visible_emails`), never themselves. Anyone may read their OWN card.

How: every change is the Time Sheet's own route, called as the person, so a
locked period, a card in review, sick hours and the bells behave as they do on
the screen. Each is previewed first and needs the one-use confirm code, whose
print stops it when the card changed meanwhile: the employee is told at once.

Never from here: a pay rate or a dollar, approving or signing a Time Sheet,
unlocking a finalized one, deciding a punch fix, a manager's private note.
Times are read and said on the EMPLOYEE'S clock.
"""
from __future__ import annotations

import hashlib
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy.orm import Session

import nexus_mcp_areas as H
import nexus_mcp_source as SRC
import time_off_marks as marks

AREA = H.TIME
NOT_YOURS = "Only a manager or HR can do that, and only for their own people."
REASONS = {"sick": "sick", "did_not_show": marks.DID_NOT_SHOW, "personal": "personal", "vacation": "vacation",
           "medical_appointment": "Medical Appointment", "other": "other"}
CATEGORY = {"work": "", "sick": "Sick", "vacation": "Vacation", "personal": "Personal"}
KIND = {"in": "clock-in", "out": "clock-out", "break_start": "break start", "break_end": "break end"}
FLAGS = {"missing_out": "No clock-out", "out_without_in": "Clock-out with no clock-in",
         "missing_break_end": "Break never ended", "unusually_long": "Unusually long shift",
         "long_break": "Unusually long break", "auto_clock_out": "No clock-out"}

_DATE = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "maxLength": 10, "description": "YYYY-MM-DD."}
_TIME = {"type": "string", "pattern": r"^([01]\d|2[0-3]):[0-5]\d$", "maxLength": 5,
         "description": "HH:MM, 24-hour, on the employee's own clock."}
_WHO = {"type": "string", "minLength": 1, "maxLength": 200, "description": "The employee's name or work email."}
_WHY = {"type": "string", "minLength": 3, "maxLength": 250,
        "description": "Why, in the manager's own words: it stays on the Time Sheet. Ask for it, never make one up."}
_CONFIRM = {"type": "string", "minLength": 10, "maxLength": 600,
            "description": "Leave out to get a preview. To go ahead, send the confirm code the preview gave, "
                           "with exactly the same other arguments - only after the person has agreed."}


def _tool(name: str, title: str, description: str, required: list, props: dict, write: bool = True) -> dict:
    return {"name": name, "title": title, "description": description, **({"level": 2} if write else {}),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": required,
                            "properties": {**props, **({"confirm": _CONFIRM} if write else {})}},
            "annotations": {"readOnlyHint": not write, "destructiveHint": False, "idempotentHint": not write,
                            "openWorldHint": False}}


READ_TOOLS = [_tool(
    "time_sheet", "Time Sheet",
    "One person's Time Sheet: each day's punches, hours, breaks, what is missing and whether they were marked out. Your "
    "own, or one of your people's if you are their manager or HR. Hours only, never pay. Read it before changing a "
    "punch: it gives the punch ids.", [],
    {"person": {**_WHO, "description": "A name or work email. Leave out for your own."}, "start": _DATE,
     "end": {**_DATE, "description": f"YYYY-MM-DD, {H.TIME_DAYS} days at most. Leave both out for the last 7 days."}},
    write=False)]
WRITE_TOOLS = [
    _tool("mark_out", "Mark Someone Out",
          "For a manager or HR: mark one of their people out for a day, some days or part of a day. It is final, shows on "
          "their Time Sheet and the schedule, and they are told at once. `reason`: did_not_show when they never came and "
          "nobody knows why (attendance counts it as a no-show), sick when they are sick, or personal, vacation, "
          "medical_appointment, other. It pays nothing by itself. Call without `confirm` for a preview.",
          ["person", "reason"],
          {"person": _WHO, "reason": {"type": "string", "enum": list(REASONS), "maxLength": 30},
           "start": {**_DATE, "description": "YYYY-MM-DD. Leave out for today."},
           "end": {**_DATE, "description": "YYYY-MM-DD. Leave out for one day."},
           "start_time": {**_TIME, "description": "HH:MM, for part of ONE day. Send with end_time."}, "end_time": _TIME,
           "note": {"type": "string", "maxLength": 380, "description": "The manager's own words, if any. The employee, "
                                                                        "their manager and HR can read it."}}),
    _tool("undo_mark_out", "Take Back a Mark Out",
          "For a manager or HR: take back a Mark Out of one of their people on a day. Time off the employee asked for "
          "themselves is changed in Nexus. Call without `confirm` for a preview.",
          ["person", "date"], {"person": _WHO, "date": _DATE, "why": {**_WHY, "description": "Why, if they say."}}),
    _tool("time_sheet_add", "Add Time",
          "For a manager or HR: add a missed shift to one of their people's Time Sheet, or the missing clock-in or "
          "clock-out of a day (send only the one that is missing). `type` work, or sick / vacation / personal hours to be "
          "paid from their balance. Never for a day ahead. Call without `confirm` for a preview.",
          ["person", "date", "why"],
          {"person": _WHO, "date": _DATE, "start": _TIME,
           "end": {**_TIME, "description": "HH:MM on the employee's own clock. Earlier than the start = the next morning."},
           "break_minutes": {"type": "integer", "minimum": 0, "maximum": 240},
           "type": {"type": "string", "enum": list(CATEGORY), "maxLength": 12},
           "second_shift": {"type": "boolean", "description": "true only to put another shift on a day that has time."},
           "why": _WHY}),
    _tool("time_sheet_fix", "Fix a Punch",
          "For a manager or HR: move one punch on one of their people's Time Sheet to another time, or remove it. The "
          "punch id comes from time_sheet. Call without `confirm` for a preview.",
          ["punch_id", "why"],
          {"punch_id": {"type": "string", "minLength": 1, "maxLength": 100}, "time": _TIME,
           "date": {**_DATE, "description": "YYYY-MM-DD, only when the punch belongs on another day."},
           "remove": {"type": "boolean"}, "why": _WHY}),
    _tool("time_sheet_breaks", "Set a Shift's Breaks",
          "For a manager or HR: set ALL the breaks of one shift on one of their people's Time Sheet. What you send "
          "replaces what is there; an empty list removes them. Call without `confirm` for a preview.",
          ["person", "date", "breaks", "why"],
          {"person": _WHO, "date": {**_DATE, "description": "YYYY-MM-DD, the day the shift started."},
           "breaks": {"type": "array", "maxItems": 8, "items": {
               "type": "object", "additionalProperties": False, "required": ["start", "end"],
               "properties": {"start": _TIME, "end": _TIME}}},
           "shift_start": {**_TIME, "description": "HH:MM the shift started, only when the day has more than one."},
           "why": _WHY})]
READS = {t["name"] for t in READ_TOOLS}
WRITES = {t["name"] for t in WRITE_TOOLS}


# ── who ──────────────────────────────────────────────────────────────────────
def _tc():
    from routers import timeclock
    return timeclock


def _manager(user: dict, db: Session) -> dict:
    """The caller as the Time Sheet's own routes see them, else a refusal."""
    H.require_on(AREA)
    try:
        return _tc().require_team_write(user={**user, "email": (user.get("email") or "").strip().lower()}, db=db)
    except HTTPException:
        raise HTTPException(403, NOT_YOURS)


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the ones this person must not be shown."""
    mine = {n for n in names if n in READS or n in WRITES}
    if not mine or not H.is_on(AREA):
        return mine
    if not mine & WRITES:
        return set()
    try:
        _manager(user, db)
        return set()
    except HTTPException:
        return mine & WRITES


def level(user: dict, db: Session) -> int:
    """0 the area is off, 1 their own card, 2 their people's too, with changes."""
    gone = hidden(READS | WRITES, user, db)
    return 0 if READS <= gone else 1 if gone else 2


def _person(user: dict, db: Session, asked: str) -> str:
    """The employee meant, looked for among the caller's own people first: a
    first name is how a manager says it. Never the caller, never out of reach."""
    import models
    import nexus_mcp_tools as T
    tc, me = _tc(), user["email"]
    scope = tc._visible_emails(db, user)
    if scope is not None and "@" not in asked:
        E, words = models.NexusEmployee, T._words(asked)
        team = [(e.work_email.lower(), f"{e.first_name or ''} {e.last_name or ''}".strip())
                for e in db.query(E).filter(E.work_email.in_(sorted(scope)), E.deleted_at == "").all()]
        hits = [t for t in team if T._name_hit(words, t[1])]
        hits = [t for t in hits if T._words(t[1]) == words] or hits
        if len(hits) > 1:
            raise HTTPException(422, f"\"{asked}\" could be more than one of your people: "
                                     + "; ".join(f"{n} ({e})" for e, n in hits[:8]) + ". Use the email.")
        em = hits[0][0] if hits else T.who_is(user, db, asked)
    else:
        em = T.who_is(user, db, asked)
    if em == me:
        raise HTTPException(403, "That is your own Time Sheet. Your manager or HR changes it, or you ask for a punch "
                                 "fix in Workday > Time Sheet.")
    if scope is not None and em not in scope:
        raise HTTPException(403, NOT_YOURS)
    return em


# ── their clock ──────────────────────────────────────────────────────────────
def _zone(db: Session, email: str) -> ZoneInfo:
    return ZoneInfo(_tc()._employee_tz(db, email))


def _utc(d: date, hhmm: str, zone: ZoneInfo) -> tuple:
    """(UTC ISO as a punch is stored, the browser-style offset) of a time on their clock."""
    local = datetime.combine(d, datetime.strptime(hhmm, "%H:%M").time(), zone)
    off = -int(local.utcoffset().total_seconds() // 60)
    return local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S"), off


def _local(at: str, off: int) -> datetime:
    return datetime.fromisoformat(at[:19]) - timedelta(minutes=int(off or 0))


def _clock(at: str, off: int) -> str:
    return _local(at, off).strftime("%I:%M %p").lstrip("0")


def _hours(mins: int) -> str:
    return f"{int(mins) // 60}h {int(mins) % 60:02d}m"


def _past(d: date, today: date, what: str) -> None:
    if d > today:
        raise HTTPException(422, f"{H.us(d)} has not happened yet, so there is nothing to {what}.")
    if d < today - timedelta(days=H.TIME_DAYS):
        raise HTTPException(422, f"{H.us(d)} is more than {H.TIME_DAYS} days ago. Change it in Nexus, People > Time.")


def _today(db: Session, email: str) -> date:
    return datetime.now(_zone(db, email)).date()


# ── what the preview saw ─────────────────────────────────────────────────────
def _print(db: Session, email: str, a: date, b: date) -> str:
    """The card and the time off around these days: a confirm code carries it, so a change since stops this one."""
    import models
    tc, R = _tc(), models.TimeOffRequest
    lo, hi = (a - timedelta(days=1)).isoformat(), (b + timedelta(days=1)).isoformat()
    punches = [[p.id, p.kind, p.at, p.category or ""] for p in tc._live_punches(db, email, lo, hi)]
    off = [[r.id, r.status, r.start_date, r.end_date] for r in db.query(R).filter(
        R.employee_email == email, R.status.in_(["pending", "approved"]), R.start_date <= hi, R.end_date >= lo)
        .order_by(R.id).all()]
    return hashlib.sha256(json.dumps([punches, off]).encode()).hexdigest()[:32]


def _same(go: bool, state: str, now: str) -> None:
    import nexus_mcp_write as W
    if go and state != now:
        raise W.Stale(409, "The Time Sheet changed after the preview, so nothing was changed.")


def _leave_pays(db: Session, email: str, kind: str, a: date, b: date) -> list:
    """The days of this leave that are paid with no punch: an India contractor's
    Vacation and Sick (timeclock._guard_leave_pay's own rule)."""
    import india_contractor_pay as icp
    import models
    if icp.request_class(kind) not in icp.PAID_LEAVE:
        return []
    rate = db.query(models.PayrollRate).filter(models.PayrollRate.employee_email == email).first()
    days = [a + timedelta(days=n) for n in range((b - a).days + 1)]
    return [d for d in days if icp.scope(db, email, rate, d.replace(day=1).isoformat())]


def _open_days(db: Session, email: str, days, me: str) -> str:
    """Refuses a locked day in the route's own words; else what changing it does to a card in review ('' = nothing)."""
    import timesheet_review
    tc, words = _tc(), ""
    for d in sorted({x.isoformat() if isinstance(x, date) else x for x in days}):
        tc._guard_not_finalized(db, email, d)
        tc._guard_review(db, email, d, me, dry_run=True)
        r = timesheet_review.review_covering(db, email, d)
        if r is not None and r.status in ("approved", "signing"):
            words = "That Time Sheet is already approved: this change opens it again, to be approved and signed again."
    return words


def _check(db: Session, user: dict) -> None:
    H.check(db, user["email"], tuple(WRITES), 1, H.TIME_DAILY, "Time Sheet changes")


def _finish(db: Session, user: dict, tool: str, rid: str, text: str, **more) -> dict:
    import nexus_mcp_write as W
    W._record(db, user, tool, rid, 1, None, area=AREA)
    return W._done(text, undo_hint=False, **more)


# ── reading ──────────────────────────────────────────────────────────────────
def time_sheet(args: dict, user: dict, db: Session) -> dict:
    H.require_on(AREA)
    tc = _tc()
    me = (user.get("email") or "").strip().lower()
    asked = (args.get("person") or "").strip()
    import nexus_mcp_tools as T
    own = not asked or asked.lower() in ("me", me) or ("@" not in asked and T._words(asked) == T._words(tc._display_name(db, me)))
    if own:
        em = me
    else:
        try:
            u = tc.require_team_read(user={**user, "email": me}, db=db)
        except HTTPException:
            raise HTTPException(403, NOT_YOURS)
        em = _person(u, db, asked)
    today = _today(db, em)
    end = args.get("end") or (args.get("start") if args.get("start") else today.isoformat())
    a, b = H.span(args.get("start") or (H.day(end) - timedelta(days=6)).isoformat(), end, H.TIME_DAYS, "Time Sheet")
    lo, hi = a.isoformat(), b.isoformat()
    card = tc._compute_timecard(db, em, lo, hi)
    by_day = {d["date"]: d for d in card.get("days") or []}
    flags: dict = {}
    for x in tc._period_exceptions(db, em, lo, hi):
        flags.setdefault(x["date"], []).append(FLAGS.get(x["type"], x["label"]))
    live = tc._clocked_in_now(db, em)
    punches: dict = {}
    # A punch stands under the day its shift started, as the card draws it: an overnight clock-out included.
    day = ""
    for p in tc._live_punches(db, em, (a - timedelta(days=1)).isoformat(), (b + timedelta(days=1)).isoformat()):
        if p.kind == "in" or not day or p.local_date > (date.fromisoformat(day) + timedelta(days=1)).isoformat():
            day = p.local_date
        off = p.tz_offset_min or 0
        punches.setdefault(day, []).append({
            "id": p.id, "what": KIND.get(p.kind, p.kind), "time": _clock(p.at, off),
            **({"onDate": _local(p.at, off).date().isoformat()} if _local(p.at, off).date().isoformat() != day else {}),
            **({"type": p.category} if p.category else {})})
        if p.kind == "out":
            day = ""
    out_marks = marks.by_day(db, em, lo, hi)
    days = []
    for n in range((b - a).days + 1):
        ds = (a + timedelta(days=n)).isoformat()
        d, missing = by_day.get(ds) or {}, [] if ds == live else flags.get(ds, [])
        if punches.get(ds) or out_marks.get(ds) or missing:
            days.append({"date": ds, "day": H.us(ds), "worked": _hours(d.get("workedMin") or 0),
                         "punches": punches.get(ds, []),
                         **({"markedOut": out_marks[ds]} if ds in out_marks else {}),
                         **({"problems": missing} if missing else {}), **({"clockedInNow": True} if ds == live else {})})
    return {"person": tc._display_name(db, em), "email": em, "start": lo, "end": hi, "days": days,
            "totalWorked": _hours(sum((by_day.get(d["date"]) or {}).get("workedMin") or 0 for d in days)),
            "fixesWaiting": tc._pending_fixes(db, em, lo, hi),
            "note": "Times are on the employee's own clock. A day that is not listed has no punches.",
            "source": SRC.where("Workday > Time Sheet" if own else "People > Time > Time Sheets", period=f"{H.us(a)} - {H.us(b)}")}


RUN = {"time_sheet": time_sheet}


# ── who is out ───────────────────────────────────────────────────────────────
def mark_out(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import nexus_mcp_write as W
    u, tc = _manager(user, db), _tc()
    em = _person(u, db, args["person"])
    today = _today(db, em)
    a = H.day(args.get("start") or today.isoformat(), "start date")
    b = H.day(args.get("end") or a.isoformat(), "end date")
    if b < a:
        raise HTTPException(422, "The end date is before the start date.")
    if (b - a).days + 1 > H.TIME_DAYS:
        raise HTTPException(422, f"Mark out {H.TIME_DAYS} days at most here. A longer leave is added in Nexus, Time Off.")
    if a < today - timedelta(days=H.TIME_DAYS) or b > today + timedelta(days=H.AHEAD_DAYS):
        raise HTTPException(422, "That is too far from today. Mark it in Nexus, People > Time.")
    kind = REASONS[args["reason"]]
    no_show = marks.is_no_show(kind)
    if no_show and b > today:
        raise HTTPException(422, "Did Not Show is for a day that is here or has passed. For a day ahead, pick why they are out.")
    note = (args.get("note") or "").strip()
    body = tc.TimeOffOnBehalfIn(employee_email=em, type=kind, start_date=a.isoformat(), end_date=b.isoformat(),
                                start_time=args.get("start_time") or "", end_time=args.get("end_time") or "",
                                note=f"{note} {W.MARK}" if note else "", confidential=True, mark_out=True)
    st, et = tc._timeoff_times(body)
    if no_show and st:
        raise HTTPException(422, "Did Not Show is a whole day. For part of a day, pick why they are out.")
    now = _print(db, em, a, b)
    _same(go, state, now)
    if tc._timeoff_overlaps(db, em, body.start_date, body.end_date, st, et):
        raise HTTPException(409, f"{tc._display_name(db, em)} already has time off asked for or marked on those days, so "
                                 "nothing was marked. time_sheet shows it; undo_mark_out takes back a Mark Out.")
    if no_show:
        d = a
        while d <= b:
            if any(p.kind == "in" and not tc._leave_class(p.category or "")
                   for p in tc._live_punches(db, em, d.isoformat(), d.isoformat())):
                raise HTTPException(409, f"{tc._display_name(db, em)} clocked in on {H.us(d)}, so Did Not Show is not right. "
                                         "Nothing was marked.")
            d += timedelta(days=1)
    paid = _leave_pays(db, em, kind, a, b)
    reopens = _open_days(db, em, paid, u["email"]) if paid else ""
    _check(db, u)
    name, label = tc._display_name(db, em), marks.DID_NOT_SHOW if no_show else kind.title()
    when = (H.us(a) if a == b else f"{H.us(a)} - {H.us(b)}") + tc._timeoff_window(st, et)
    if not go:
        words = [f"Marks {name} out: {label}, {when}{'' if st or a != b else ', the whole day'}.",
                 f"It shows on {name}'s Time Sheet and the schedule. {name} is told at once, and so are the people who "
                 "follow their time off.",
                 "Attendance counts it as a no-show." if no_show else "They no longer read as late or a no-show.",
                 "Nothing is paid for it." if no_show
                 else f"{name} is an India contractor: it is paid from their {label.lower()} balance, while there is some." if paid
                 else "It pays nothing by itself. Sick or vacation hours to be paid are added with time_sheet_add."]
        if reopens:
            words.append(reopens)
        if note:
            words.append(f"Your note: \"{note}\"")
        return W._preview(user, "mark_out", args, "\n\n".join(words), state=now)
    got = tc.request_timeoff_on_behalf(body, user=u, db=db)
    return _finish(db, u, "mark_out", got["id"], f"Marked {name} out: {label}, {when}. {name} has been told, and it is on "
                                                 "their Time Sheet. undo_mark_out takes it back.", id=got["id"])


def undo_mark_out(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import models
    import nexus_mcp_write as W
    u, tc, R = _manager(user, db), _tc(), models.TimeOffRequest
    em, d = _person(u, db, args["person"]), H.day(args["date"])
    name, ds = tc._display_name(db, em), d.isoformat()
    rows = (db.query(R).filter(R.employee_email == em, R.status == "approved", R.start_date <= ds, R.end_date >= ds)
            .order_by(R.created_at.desc()).all())
    row = next((r for r in rows if marks.is_mark_out(r)), None)
    if row is None:
        raise HTTPException(404, f"{name} has no Mark Out on {H.us(d)}."
                                 + (" They have time off they asked for: change that in Nexus." if rows else ""))
    now = _print(db, em, d, d)
    _same(go, state, now)
    paid = _leave_pays(db, em, row.type or "", date.fromisoformat(row.start_date), date.fromisoformat(row.end_date))
    reopens = _open_days(db, em, paid, u["email"]) if paid else ""
    _check(db, u)
    label = f"{(row.type or 'time off').title()}, {tc._us_span(row.start_date, row.end_date)}"
    if not go:
        return W._preview(user, "undo_mark_out", args,
                          f"Takes back {name}'s Mark Out ({label}). {name} is told."
                          + (" All of its days come off." if row.start_date != row.end_date else "")
                          + (f"\n\n{reopens}" if reopens else ""), state=now)
    got = tc.manager_cancel_timeoff(row.id, tc.ManagerCancelIn(reason=(args.get("why") or "").strip(), whole=True), bg, user=u, db=db)
    return _finish(db, u, "undo_mark_out", got["id"], f"Took back {name}'s Mark Out ({label}). {name} has been told.")


# ── changing the card ────────────────────────────────────────────────────────
def time_sheet_add(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import nexus_mcp_write as W
    u, tc = _manager(user, db), _tc()
    em, d = _person(u, db, args["person"]), H.day(args["date"])
    _past(d, _today(db, em), "add")
    start, end = args.get("start") or "", args.get("end") or ""
    if not start and not end:
        raise HTTPException(422, "Say when the shift started and ended, or the one time that is missing.")
    zone = _zone(db, em)
    in_at, off = _utc(d, start, zone) if start else ("", None)
    day_state = tc._add_time_day_state(db, em, d.isoformat())
    open_in = day_state["openIn"]
    first = start or (_local(open_in, _utc(d, "12:00", zone)[1]).strftime("%H:%M") if open_in else "")
    out_at = ""
    if first and end:
        from nexus_mcp_schedule import _hours_meant
        _hours_meant(start or first, end)               # "11:00 to 3:00" is not sixteen hours
    if end:
        out_at, out_off = _utc(d + timedelta(days=1) if first and end <= first else d, end, zone)
        off = out_off if off is None else off
    for at in (in_at, out_at):
        if at and datetime.fromisoformat(at).replace(tzinfo=timezone.utc) > datetime.now(timezone.utc) + timedelta(minutes=5):
            raise HTTPException(422, f"{_clock(at, off)} on {H.us(_local(at, off).date())} has not happened yet.")
    cat = CATEGORY[args.get("type") or "work"]
    body = tc.AddTimeIn(employee_email=em, reason=f"{args['why'].strip()} {W.MARK}", category=cat, dry_run=True,
                        tz_offset_min=off, days=[tc.AddTimeDay(
                            date=d.isoformat(), in_at=in_at, out_at=out_at, break_min=int(args.get("break_minutes") or 0),
                            force=bool(args.get("second_shift")), tz_offset_min=off)])
    now = _print(db, em, d, d)
    _same(go, state, now)
    plan = tc.add_time(body, user=u, db=db)["days"][0]
    name = tc._display_name(db, em)
    if plan["action"] == "skip":
        raise HTTPException(409, f"Nothing was added for {name} on {H.us(d)}: {plan['reason']}")
    reopens = _open_days(db, em, {d.isoformat(), tc._local_date(plan["outAt"], off) if plan["outAt"] else d.isoformat()}, u["email"])
    _check(db, u)
    span = f"{_clock(plan['inAt'], off)} - {_clock(plan['outAt'], off)}"
    what = {"fill_out": f"the missing clock-out at {_clock(plan['outAt'], off)}",
            "fill_in": f"the missing clock-in at {_clock(plan['inAt'], off)}"}.get(plan["action"], f"{span}")
    brk = f", with a {plan['breakMin']}-minute break" if plan.get("breakMin") else ""
    said = f"{what}{brk} on {H.us(d)}" + (f" as {cat}" if cat else "") + f" ({_hours(plan['minutes'])})"
    if not go:
        return W._preview(user, "time_sheet_add", args, "\n\n".join(filter(None, [
            f"Adds {said} to {name}'s Time Sheet.", f"Why: \"{args['why'].strip()}\"", reopens,
            f"{name} is told at once."])), state=now)
    body.dry_run = False
    got = tc.add_time(body, user=u, db=db)
    if not got["added"]:
        raise HTTPException(409, f"Nothing was added for {name}: {got['days'][0]['reason']}")
    return _finish(db, u, "time_sheet_add", got["batchId"], f"Added {said} to {name}'s Time Sheet. {name} has been told.")


def time_sheet_fix(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import models
    import nexus_mcp_write as W
    u, tc = _manager(user, db), _tc()
    P = models.TimePunch
    row = db.query(P).filter(P.id == args["punch_id"], P.voided == 0).first()
    scope = tc._visible_emails(db, u)
    if row is None or (scope is not None and row.employee_email not in scope):
        raise HTTPException(404, "That punch is not on one of your people's Time Sheets. Read it again with time_sheet.")
    em, name = row.employee_email, tc._display_name(db, row.employee_email)
    tc._refuse_own_time(u, em, tc._OWN_EDIT)
    remove, t = bool(args.get("remove")), args.get("time") or ""
    if remove == bool(t):
        raise HTTPException(422, "Send the new time, or remove=true, not both.")
    was = _local(row.at, row.tz_offset_min)
    d = H.day(args.get("date") or was.date().isoformat())
    _past(was.date(), _today(db, em), "change")
    what, before = KIND.get(row.kind, row.kind), f"{_clock(row.at, row.tz_offset_min)} on {H.us(was.date())}"
    at = ""
    if not remove:
        # The punch keeps the offset it was made with, so its new time is read on the same clock.
        at = (datetime.combine(d, datetime.strptime(t, "%H:%M").time())
              + timedelta(minutes=row.tz_offset_min or 0)).strftime("%Y-%m-%dT%H:%M:%S")
        if at[:16] == row.at[:16]:
            raise HTTPException(422, f"That {what} is already at {before}.")
        if datetime.fromisoformat(at).replace(tzinfo=timezone.utc) > datetime.now(timezone.utc) + timedelta(minutes=5):
            raise HTTPException(422, "That time has not happened yet.")
    now = _print(db, em, min(d, was.date()), max(d, was.date()))
    _same(go, state, now)
    reopens = _open_days(db, em, {d.isoformat(), *tc._time_days(db, em, row.at, row.local_date, row.tz_offset_min or 0),
                                 *(tc._time_days(db, em, at, d.isoformat(), row.tz_offset_min or 0) if at else ())}, u["email"])
    if at:
        tc._guard_punch_order(db, em, kind=row.kind, at=at, punch_id=row.id, local_date=d.isoformat())
    _check(db, u)
    does = (f"{name}'s {what} at {before}" if remove
            else f"{name}'s {what} from {before} to {_clock(at, row.tz_offset_min)}" + (f" on {H.us(d)}" if d != was.date() else ""))
    if not go:
        return W._preview(user, "time_sheet_fix", args, "\n\n".join(filter(None, [
            f"{'Removes' if remove else 'Moves'} {does}.", f"Why: \"{args['why'].strip()}\"", reopens,
            f"{name} is told at once."])), state=now)
    note = f"{args['why'].strip()} {W.MARK}"
    tc.adjust_punch(row.id, tc.PunchAdjust(void=True, adjust_note=note) if remove else tc.PunchAdjust(at=at, adjust_note=note),
                    user=u, db=db)
    return _finish(db, u, "time_sheet_fix", row.id, f"{'Removed' if remove else 'Moved'} {does}. {name} has been told.")


def time_sheet_breaks(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import nexus_mcp_write as W
    from routers import shift_breaks as B
    u, tc = _manager(user, db), _tc()
    em, d = _person(u, db, args["person"]), H.day(args["date"])
    _past(d, _today(db, em), "change")
    name, live = tc._display_name(db, em), B._around(db, em, d.isoformat())
    ins = [p for p in live if p.kind == "in" and p.local_date == d.isoformat()]
    if args.get("shift_start"):
        ins = [p for p in ins if _local(p.at, p.tz_offset_min).strftime("%H:%M") == args["shift_start"]]
    if len(ins) != 1:
        raise HTTPException(422, f"{name} has " + ("no shift like that" if not ins else "more than one shift")
                            + f" on {H.us(d)}." + (" Say which with shift_start: "
                                                   + ", ".join(_clock(p.at, p.tz_offset_min) for p in ins) + "." if ins else ""))
    sh = B._shift(ins[0], live, live, em)
    began, rows = _local(sh.in_at, sh.tz), []
    for x in args["breaks"]:
        a = datetime.combine(d, datetime.strptime(x["start"], "%H:%M").time())
        a += timedelta(days=1) if a < began else timedelta()          # after midnight on an overnight shift
        z = datetime.combine(a.date(), datetime.strptime(x["end"], "%H:%M").time())
        z += timedelta(days=1) if z <= a else timedelta()
        rows.append((a, z))
    rows.sort()
    starts, ends = ([p for p in sh.brks if p.kind == k] for k in ("break_start", "break_end"))
    iso = lambda t: (t + timedelta(minutes=sh.tz)).strftime("%Y-%m-%dT%H:%M:%S")  # noqa: E731
    body = B.ShiftBreaksIn(
        seen=[p.id for p in sh.brks], out_id=sh.out.id if sh.out is not None else "", note=f"{args['why'].strip()} {W.MARK}",
        breaks=[B.BreakWindowIn(start=iso(a), end=iso(z), start_id=starts[i].id if i < len(starts) else "",
                                end_id=ends[i].id if i < len(ends) else "") for i, (a, z) in enumerate(rows)])
    plan = B._plan(sh, body)                                           # the sheet's own rules, in its own words
    if not plan.any():
        raise HTTPException(422, f"{name}'s breaks on {H.us(d)} already read like that.")
    now = _print(db, em, d, d)
    _same(go, state, now)
    reopens = _open_days(db, em, B._days(sh, plan), u["email"])
    _check(db, u)
    does = f"{name}'s breaks on {H.us(d)} from {B._words(B._counted(sh.brks), sh)} to {B._words(plan.want, sh)}"
    if not go:
        return W._preview(user, "time_sheet_breaks", args, "\n\n".join(filter(None, [
            f"Changes {does}.", f"Why: \"{args['why'].strip()}\"", reopens, f"{name} is told at once."])), state=now)
    B.set_shift_breaks(ins[0].id, body, user=u, db=db)
    return _finish(db, u, "time_sheet_breaks", ins[0].id, f"Changed {does}. {name} has been told.")


CONFIRMED = {"mark_out": mark_out, "undo_mark_out": undo_mark_out, "time_sheet_add": time_sheet_add,
             "time_sheet_fix": time_sheet_fix, "time_sheet_breaks": time_sheet_breaks}
