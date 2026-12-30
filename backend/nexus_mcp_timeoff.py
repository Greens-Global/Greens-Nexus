"""A person's own time off on the Nexus MCP server (Neil, 12/26/2026: a
person's own AI assistant may file THEIR OWN time off request; docs/Nexus-MCP.md).

Reading: `my_time_off` is the caller's own requests (the last 60 days and
everything ahead) and their own balances, as Workday shows them - never
anybody else's, never pay, never a note.

Asking: `request_time_off` files the ordinary request to their manager through
the Request Time Off form's own route (`timeclock.request_timeoff`), as the
caller, so its rules are the form's: self-service on or off for the company,
a request already on those days, the manager's bell (and the manager's
manager), Second Approval By HR. It is previewed first and needs the one-use
confirm code, whose print stops it when the person's time off on those days
changed since. Nothing here approves anything.

Never from here, on purpose: another person's request; Bereavement and
Reproductive Loss leave (confidential, and they ask for the relative and the
day of the loss, which do not pass through an assistant); a request kept
confidential; a reason the form does not offer the person; a day that has
passed (the form's Request for a Past Date). `REQUESTS_DAILY` a day, counted
apart, and off with the approvals area (`NEXUS_MCP_AREAS_OFF=approvals`).
"""
from __future__ import annotations

import hashlib
import json
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy.orm import Session

import nexus_mcp_areas as H

AREA = H.APPROVALS            # one switch for everything about time off through an assistant
REQUESTS_DAILY = 10           # requests a person may file through an assistant in a day
PAST_DAYS = 60                # how far back my_time_off looks
NOTE_MAX = 380                # the route keeps 400: room for the "(via AI assistant)" mark
IN_NEXUS = "Workday > Time Off in Nexus"
OFF = "Time off requests are turned off for your company. Ask your manager to add your time off."
PROTECTED = (f"Bereavement and Reproductive Loss leave are requested in {IN_NEXUS}: they are confidential and ask "
             "for details that do not pass through an AI assistant.")
# The request form's own list (Neil, Oct 1: Personal, Sick, Vacation, Medical Appointment "and that's it" -
# frontend/src/lib/timeOffReasons.js REQUEST_TIMEOFF_TYPES). A company's other reasons are a manager's to use.
FORM_TYPES = ("personal", "sick", "vacation")
STATES = {"rejected": "declined", "canceled": "cancelled"}
BUCKETS = {"vacation": "Vacation", "sick": "Sick / Personal"}

_DATE = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "maxLength": 10, "description": "YYYY-MM-DD."}
_TIME = {"type": "string", "pattern": r"^([01]\d|2[0-3]):[0-5]\d$", "maxLength": 5,
         "description": "HH:MM, 24-hour. Part of ONE day: send start_time and end_time together; leave both out for whole days."}
_CONFIRM = {"type": "string", "minLength": 10, "maxLength": 600,
            "description": "Leave out to get a preview. To go ahead, send the confirm code the preview gave, "
                           "with exactly the same other arguments - only after the person has agreed."}

READ_TOOLS = [{
    "name": "my_time_off", "title": "My Time Off",
    "description": "The caller's OWN time off: requests from the last 60 days and everything ahead (type, dates, hours, "
                   "state), leave balances where Nexus shows them, and the reasons they may request. Never anybody else's.",
    "inputSchema": {"type": "object", "properties": {}, "required": [], "additionalProperties": False},
    "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}}]
WRITE_TOOLS = [{
    "name": "request_time_off", "title": "Request Time Off", "level": 2,
    "description": "File the caller's OWN time off request; their manager is told at once and decides it. Never for "
                   "another person. `type`: Personal, Sick, Vacation or Medical Appointment. The note is the person's "
                   "own words: ask them, never write one yourself, and leave it out if they give none. Bereavement, "
                   "Reproductive Loss, a confidential request and a day that has passed are requested in Nexus. It "
                   "cannot be undone from here, only cancelled in Nexus. Call without `confirm` for a "
                   "preview, show it, and send the code only if the person agrees.",
    "inputSchema": {"type": "object", "additionalProperties": False, "required": ["type", "start"], "properties": {
        "type": {"type": "string", "minLength": 1, "maxLength": 60},
        "start": _DATE, "end": {**_DATE, "description": "YYYY-MM-DD. Leave out for one day."},
        "start_time": _TIME, "end_time": _TIME,
        "note": {"type": "string", "maxLength": NOTE_MAX}, "confirm": _CONFIRM}},
    "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False}}]
READS = {t["name"] for t in READ_TOOLS}
WRITES = {t["name"] for t in WRITE_TOOLS}


# ── who ──────────────────────────────────────────────────────────────────────
def _tc():
    from routers import timeclock
    return timeclock


def _me(user: dict) -> dict:
    """The caller as the form's route sees them: their own address, nobody else's."""
    return {**user, "email": (user.get("email") or "").strip().lower()}


def _may_ask(db: Session, email: str) -> bool:
    """The form's own switch: self-service requests, by the person's company."""
    return _tc()._timeoff_requests_on(db, email)


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the time off ones this person must not be shown."""
    mine = {n for n in names if n in READS or n in WRITES}
    if not mine or not H.is_on(AREA):
        return mine
    # Requests turned off for their company: asking is hidden, their own time off is still theirs to read.
    return set() if _may_ask(db, _me(user)["email"]) else mine & WRITES


def _types() -> dict:
    """What the form offers this person: the typed word, lowercased -> the key the form stores."""
    return {t.lower(): t for t in FORM_TYPES + tuple(_tc()._REQUEST_FORM_TYPES)}


def _words(text: str) -> str:
    return " ".join((text or "").replace("_", " ").split())


# ── reading ──────────────────────────────────────────────────────────────────
def _amount(hours: float, pol: dict) -> str:
    """Hours as Workday writes a balance: "12h 30m", or days on a policy kept in days."""
    if pol.get("unit") == "days":
        d = round(hours / (float(pol.get("hoursPerDay") or 8) or 8), 2)
        return f"{d:g} day{'' if d == 1 else 's'}"
    mins = round(abs(hours) * 60)
    return ("-" if hours < 0 else "") + f"{mins // 60}h" + (f" {mins % 60}m" if mins % 60 else "")


def _balances(db: Session, email: str) -> list:
    """The rows Workday's Time Off card shows the person (LeaveBalanceCard):
    nothing until HR set balances up, nothing for someone with no paid leave."""
    import leave_balances
    b = leave_balances.balances(db, email)
    if not b.get("live") or b.get("benefitExempt"):
        return []
    pol, rows = b["policy"], []

    def line(name, x, tracked=False):
        left = float(x.get("available") or 0) - float(x.get("upcoming") or 0)
        rows.append({"name": name, "left": "As taken" if tracked else _amount(left, pol),
                     **({"waitingForApproval": _amount(float(x["pending"]), pol)} if (x.get("pending") or 0) > 0 else {})})
    for key, name in BUCKETS.items():
        if (b.get(key) or {}).get("method", "none") != "none":
            line(name, b[key])
    for t in b.get("extraTypes") or []:
        tracked = t.get("method") == "tracked_only"
        if t.get("method") != "none" and (tracked or t.get("grant") or t.get("eligible") or any(
                (t.get(k) or 0) > 0 for k in ("available", "upcoming", "pending"))):
            line(t.get("name") or t["id"], t, tracked)
    return rows


def _row(t: dict) -> dict:
    tc, part = _tc(), bool(t.get("startTime") and t.get("endTime"))
    state = "acknowledged" if t.get("protected") and t["status"] == "approved" else STATES.get(t["status"], t["status"])
    return {"type": _words(t.get("type") or "time off").title(), "start": t["startDate"][:10],
            "end": (t.get("endDate") or t["startDate"])[:10], "wholeDay": not part,
            **({"hours": f"{tc._hhmm12(t['startTime'])} - {tc._hhmm12(t['endTime'])}"} if part else {}),
            "state": state, **({"waitingOn": "HR's approval"} if t.get("awaitingHr") else {})}


def my_time_off(args: dict, user: dict, db: Session) -> dict:
    H.require_on(AREA)
    u = _me(user)
    floor = (H.today() - timedelta(days=PAST_DAYS)).isoformat()
    rows = [t for t in _tc().my_timeoff(user=u, db=db) if (t.get("endDate") or t["startDate"])[:10] >= floor]
    on = _may_ask(db, u["email"])
    return {"requests": [_row(t) for t in sorted(rows, key=lambda t: t["startDate"])],
            "balances": _balances(db, u["email"]),
            "canRequestFromHere": on, "reasons": [_words(t).title() for t in _types().values()] if on else [],
            "note": (f"Dates are YYYY-MM-DD. Notes, who decided, cancelling a request and protected leave: {IN_NEXUS}."
                     + ("" if on else f" {OFF}"))}


RUN = {"my_time_off": my_time_off}


# ── asking ───────────────────────────────────────────────────────────────────
def _type(args: dict) -> str:
    """The form's key for the reason asked for, else a refusal that lists what may be picked."""
    import bereavement
    asked, types = _words(args["type"]), _types()
    if bereavement.kind_of(asked):
        raise HTTPException(403, PROTECTED)
    if asked.lower() not in types:
        raise HTTPException(422, f"\"{asked}\" is not a reason you can request from here. Pick one of: "
                                 + ", ".join(_words(t).title() for t in types.values())
                                 + f". Anything else is requested in {IN_NEXUS}.")
    return types[asked.lower()]


def _touching(db: Session, email: str, a: str, b: str) -> list:
    """The caller's own live requests on these days (what the form's overlap rule reads)."""
    R = _tc().TimeOffRequest
    return (db.query(R).filter(R.employee_email == email, R.status.in_(["pending", "approved"]),
                               R.start_date <= b, R.end_date >= a).order_by(R.id).all())


def state_of(rows: list) -> str:
    """What the preview saw of the person's time off on those days. The confirm
    code carries it, so a request made, changed or cancelled since stops this one."""
    body = [[r.id, r.status, r.start_date, r.end_date, r.start_time or "", r.end_time or ""] for r in rows]
    return hashlib.sha256(json.dumps(body).encode()).hexdigest()[:32]


def _told(db: Session, email: str) -> tuple:
    """(who decides it, everyone the route's bell reaches), by name - read as the route reads them."""
    tc = _tc()
    told = tc._team_alert_recipients(db, email, email, owners_as_fallback=True)
    for e in (*tc._approver_stand_ins(db, email, email), *tc._skip_level_manager(db, email)):
        e = (e or "").strip().lower()
        if e and e != email and e not in told:
            told.append(e)
    deciders = tc._TimeoffPrivacy(db, email).approvers(email)
    return [tc._display_name(db, e) for e in deciders], [tc._display_name(db, e) for e in told]


def _names(names: list) -> str:
    return ", ".join(names[:-1]) + (" and " if len(names) > 1 else "") + names[-1] if names else ""


def request_time_off(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import nexus_mcp_write as W
    H.require_on(AREA)
    u, tc = _me(user), _tc()
    email = u["email"]
    if not _may_ask(db, email):
        raise HTTPException(403, OFF)
    key = _type(args)
    a = H.day(args["start"], "start date")
    b = H.day(args.get("end") or args["start"], "end date")
    if b < a:
        raise HTTPException(422, "The end date is before the start date.")
    import item_due
    if a < item_due.local_today(item_due.zone_for(db, email)):       # the person's own day, not Pacific (12/28/2026)
        raise HTTPException(422, f"{H.us(a)} has passed. Time off for a day that has passed is requested in "
                                 f"{IN_NEXUS} (Request for a Past Date), never through an AI assistant.")
    note = (args.get("note") or "").strip()                           # the person's own words, as given
    body = tc.TimeOffIn(type=key, start_date=a.isoformat(), end_date=b.isoformat(),
                        start_time=args.get("start_time") or "", end_time=args.get("end_time") or "",
                        note=f"{note} {W.MARK}" if note else "")      # never confidential, never protected leave
    st, et = tc._timeoff_times(body)                                  # the form's own rule for part of a day
    now = state_of(_touching(db, email, body.start_date, body.end_date))
    if go and now != state:
        raise HTTPException(409, "Your time off on those days changed after the preview, so nothing was requested. "
                                 "Ask for a new preview.")
    if tc._timeoff_overlaps(db, email, body.start_date, body.end_date, st, et):
        raise HTTPException(409, "You already have time off pending or approved on those days, so nothing was "
                                 f"requested. Cancel or change it in {IN_NEXUS} first.")
    H.check(db, email, ("request_time_off",), 1, REQUESTS_DAILY, "time off requests")
    kind = _words(key).title()
    when = (H.us(a) if a == b else f"{H.us(a)} - {H.us(b)}") + tc._timeoff_window(st, et)
    deciders, told = _told(db, email)
    if not go:
        words = [f"Requests {kind} time off for you, {when}"
                 + (", the whole day." if a == b and not st else f", {(b - a).days + 1} days." if not st else "."),
                 (f"It goes to {_names(deciders)} to decide. " if deciders else "")
                 + (f"Told by bell at once: {_names(told)}." if told
                    else "Nexus has nobody on file to tell: let your manager or HR know yourself.")]
        words.append(f"Your note, as they will read it: \"{note}\"" if note
                     else "No note goes with it. If you want one, say it in your own words.")
        import leave_balances
        from types import SimpleNamespace
        pay = leave_balances.pay_options(db, email, SimpleNamespace(
            type=key, employee_email=email, start_date=body.start_date, end_date=body.end_date, start_time=st, end_time=et))
        if pay:
            split = next(o["split"] for o in pay["options"] if o["key"] == pay["suggested"])
            words.append(f"It would be paid as {leave_balances.split_words(split)}. To use vacation hours instead, "
                         f"send it from {IN_NEXUS}.")
        if tc._second_hr_on(db, email):
            words.append("Your company asks for a second approval: after your manager, it goes to HR.")
        words.append(f"It cannot be undone from here. You can cancel it in {IN_NEXUS}.")
        return W._preview(user, "request_time_off", args, "\n\n".join(words), state=now)
    got = tc.request_timeoff(body, user=u, db=db)
    W._record(db, user, "request_time_off", got["id"], 1, None, area=AREA)
    return W._done(f"Requested: {kind} time off, {when}. It is pending"
                   + (f" until {_names(deciders)} decides" if deciders else "")
                   + (f"; {_names(told)} {'has' if len(told) == 1 else 'have'} been told." if told else ".")
                   + f" You can cancel it in {IN_NEXUS}.", undo_hint=False, id=got["id"])


CONFIRMED = {"request_time_off": request_time_off}
