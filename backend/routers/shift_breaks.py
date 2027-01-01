"""A shift's breaks, changed as one (Neil, 12/23/2026: "Adjusting breaks in the
time card was not working properly and removing them. It kept bugging out").

The break form could only ADD a punch or void one. A new start for a 12:00
break was a second start beside the first; the card counts one break at a time
and never showed the other, and it came back when its neighbor was deleted.
Here the caller sends the breaks a shift SHOULD have. Each punch that has a
place keeps its row and moves (its original time stays on record), a new time
is a new punch, and every other break punch inside the shift comes off.

  PUT  /timeclock/worked-shifts/{in_id}/breaks         a manager or HR: now
  POST /timeclock/worked-shifts/{in_id}/break-request  the employee: asks
  POST /timeclock/worked-shifts/{in_id}/delete         the shift and its breaks

One transaction each - all of it or none of it - and one notice.

`seen` is every break punch the sheet showed. One that is on the shift now and
was not among them was pressed while the sheet was open: that is a 409, never
a punch quietly taken off.

An employee's ask is kept in the rows it always was (a PunchRequest to add or
remove, a proposed time on the punch) so every list that reads them still
does, tied together by `fix_id`: approving or rejecting any part decides the
whole change (`decide`), and asking again about the same shift replaces what
was asked before. Half a break change is what made the mess in the first place.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from auth import get_current_user
from database import get_db
from models import PunchRequest, TimePunch
from routers import timeclock as T

router = APIRouter(prefix="/timeclock", tags=["Time Clock"])

BREAKS = ("break_start", "break_end")
STALE = "These breaks changed while you had them open. Close this and open it again."
GONE = "That shift is no longer on the time sheet. Close this and open it again."


class BreakWindowIn(BaseModel):
    start: str                         # UTC ISO
    end: Optional[str] = ""            # UTC ISO; '' only for a break running right now
    start_id: Optional[str] = ""       # the punch this time belongs to; '' = a new one
    end_id: Optional[str] = ""


class ShiftBreaksIn(BaseModel):
    breaks: List[BreakWindowIn] = []
    seen: Optional[List[str]] = None   # every break punch the sheet showed
    out_id: Optional[str] = None       # the clock-out it showed the shift with ('' = none)
    note: Optional[str] = ""


class DeleteShiftIn(BaseModel):
    out_id: Optional[str] = None


class BreakRequestIn(ShiftBreaksIn):
    confirm_long: Optional[bool] = False   # the AM / PM guard, as on any punch request


@dataclass
class Shift:
    email: str
    tz: int
    day: str
    in_at: str
    out_at: str = ""
    next_in: str = ""                  # the clock-in that ends a shift with no clock-out
    out: object = None
    row: object = None
    brks: list = field(default_factory=list)

    def end(self) -> datetime:
        """The last moment a break may touch."""
        if self.out_at:
            return T._parse_iso(self.out_at)
        ends = [datetime.now(timezone.utc) + timedelta(minutes=5),
                T._parse_iso(self.in_at) + timedelta(minutes=T._MAX_SHIFT_MIN)]
        if self.next_in:
            ends.append(T._parse_iso(self.next_in))
        return min(ends)


def _around(db: Session, email: str, day: str, lock: bool = False) -> list:
    """The punches a shift of `day` can reach. `lock`: held, and read as they
    are now, so an approval landing at the same moment waits its turn."""
    d = date.fromisoformat(day[:10])
    if lock:
        return (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                                           TimePunch.local_date >= d.isoformat(),
                                           TimePunch.local_date <= (d + timedelta(days=2)).isoformat())
                .order_by(TimePunch.at, TimePunch.id).with_for_update().populate_existing().all())
    return T._live_punches(db, email, d.isoformat(), (d + timedelta(days=2)).isoformat())


def _bounds(points: list, in_id: str, in_at: str):
    """The clock-out this clock-in is paired with (None when the card pairs
    none) and the next clock-in or clock-out after it. A clock-out at the very
    second of the clock-in closes the shift BEFORE it, never this one."""
    after = [p for p in points if p.kind in ("in", "out") and p.id != in_id and p.at > in_at]
    nxt = min(after, key=lambda p: p.at, default=None)
    if nxt is None or nxt.kind != "out":
        return None, nxt
    span = (T._parse_iso(nxt.at) - T._parse_iso(in_at)).total_seconds() / 60
    return (nxt if span <= T._MAX_SHIFT_MIN else None), nxt


def _shift(row, points: list, live: list, email: str) -> Shift:
    out, nxt = _bounds(points, row.id, row.at)
    brks = [p for p in live if p.kind in BREAKS and p.at >= row.at
            and (nxt is None or (p.at <= nxt.at if out is not None else p.at < nxt.at))]
    return Shift(email=email, tz=row.tz_offset_min or 0, day=row.local_date, in_at=row.at[:19],
                 out_at=out.at[:19] if out is not None else "",
                 next_in=nxt.at[:19] if out is None and nxt is not None else "",
                 out=out, row=row, brks=brks)


def _same_shift(sh: Shift, out_id: Optional[str]) -> None:
    if out_id is not None and out_id != (sh.out.id if sh.out is not None else ""):
        raise HTTPException(409, "This shift's times changed while you had it open. Close this and open it again.")


def _managed(db: Session, user: dict, in_id: str):
    """(the shift a manager or HR is editing, with adjust_punch's reach; what
    its employee has asked for). Requests are locked before punches here, in
    the employee's own ask and in the decision, so no two wait on each other."""
    who = db.query(TimePunch.employee_email).filter(TimePunch.id == in_id).scalar()
    if who:
        T._lock_time_sheet(db, who)        # the person first, as every route that changes hours does
    asks = _asks(db, who) if who else []
    row = (db.query(TimePunch).filter(TimePunch.id == in_id, TimePunch.voided == 0).with_for_update()
           .populate_existing().first())
    if not row or row.kind != "in":
        raise HTTPException(404, GONE)
    scope = T._visible_emails(db, user)
    if scope is not None and row.employee_email not in scope:
        raise HTTPException(403, "You can only adjust your own team's punches.")
    T._refuse_own_time(user, row.employee_email, T._OWN_EDIT)
    live = _around(db, row.employee_email, row.local_date, lock=True)
    return _shift(row, live, live, row.employee_email), asks


def _asks(db: Session, email: str) -> list:
    return (db.query(PunchRequest).filter(PunchRequest.employee_email == email, PunchRequest.status == "pending")
            .order_by(PunchRequest.id).with_for_update().populate_existing().all())


def _own(db: Session, email: str, in_id: str, asks: list) -> Shift:
    """The employee's own shift. Its clock-in, its clock-out or both may
    still be waiting for approval: a break can be asked for inside it."""
    pending = [SimpleNamespace(id=r.id, kind=r.punch_kind, at=r.at[:19], local_date=r.local_date,
                               tz_offset_min=r.tz_offset_min or 0)
               for r in asks if r.action == "add" and r.at and r.punch_kind in ("in", "out")]
    row = (db.query(TimePunch).filter(TimePunch.id == in_id, TimePunch.employee_email == email, TimePunch.voided == 0)
           .with_for_update().first()) or next((p for p in pending if p.id == in_id), None)
    if row is None or row.kind != "in":
        raise HTTPException(404, GONE)
    live = _around(db, email, row.local_date, lock=True)
    return _shift(row, [*live, *pending], live, email)


# ── What the caller wants, against what is there ─────────────────────────────

@dataclass
class Plan:
    want: list                         # [(start, end or '')] as UTC ISO, in order
    moves: list                        # [(punch, new at)]
    adds: list                         # [(kind, at)]
    gone: list                         # [punch]

    def any(self) -> bool:
        return bool(self.moves or self.adds or self.gone)


def _plan(sh: Shift, body: ShiftBreaksIn) -> Plan:
    if body.seen is not None and {p.id for p in sh.brks} - set(body.seen):
        raise HTTPException(409, STALE)
    by_id = {p.id: p for p in sh.brks}
    rows, kept = [], set()
    for b in body.breaks:
        ends = []
        for kind, pid, at in (("break_start", b.start_id, b.start), ("break_end", b.end_id, b.end)):
            at, pid = (at or "").strip()[:19], (pid or "").strip()
            t = T._parse_iso(at) if at else None
            if (at and t is None) or (kind == "break_start" and t is None):
                raise HTTPException(400, "Type a start and an end time for every break.")
            p = by_id.get(pid) if pid and t is not None else None
            if pid and t is not None and (p is None or p.kind != kind or p.id in kept):
                raise HTTPException(409, STALE)
            if p is not None:
                kept.add(p.id)
            ends.append((kind, p, at, t))
        rows.append(ends)
    rows.sort(key=lambda r: r[0][3])

    never_ended = _open_start(sh.brks)

    def same(r) -> bool:
        """Left exactly as it was: what the clock recorded is never argued
        with - a break the clock-out closed included (fixing lunch must not
        make anyone invent an end for the one before they left)."""
        (_k, a, a_at, _t), (_k2, z, z_at, _t2) = r
        if a is None or a.at[:19] != a_at:
            return False
        return z.at[:19] == z_at if z is not None else (not z_at and a.id == never_ended)

    lo, hi = T._parse_iso(sh.in_at), sh.end()
    prev = None
    for i, r in enumerate(rows):
        a, z = r[0][3], r[1][3]
        said = T._us_time(r[0][2], sh.tz)
        if z is None and i < len(rows) - 1:
            raise HTTPException(400, f"Say when the break that started at {said} ended.")
        if not same(r):
            if a <= lo:
                raise HTTPException(400, f"The break at {said} has to start after the clock-in at {T._us_time(sh.in_at, sh.tz)}.")
            if z is None and sh.out_at:
                raise HTTPException(400, f"Say when the break that started at {said} ended.")
            if z is not None and z <= a:
                raise HTTPException(400, f"The break at {said} has to end after it starts.")
            if max(a, z or a) >= hi:
                if sh.out_at:
                    raise HTTPException(400, f"The break at {said} has to end before the clock-out at "
                                             f"{T._us_time(sh.out_at, sh.tz)}. If they never came back from it, "
                                             "move the clock-out instead.")
                if sh.next_in and T._parse_iso(sh.next_in) == hi:
                    raise HTTPException(400, f"The break at {said} has to end before the next shift at "
                                             f"{T._us_time(sh.next_in, sh.tz)}.")
                raise HTTPException(400, "A break can't be in the future." if hi > datetime.now(timezone.utc)
                                         else f"The break at {said} is too long after the clock-in at "
                                              f"{T._us_time(sh.in_at, sh.tz)}. Add the missing clock-out first.")
        if prev is not None and not (same(r) and same(prev)) and (prev[1][3] is None or a <= prev[1][3]):
            raise HTTPException(400, f"The breaks at {T._us_time(prev[0][2], sh.tz)} and {said} overlap. "
                                     "Change their times, or make them one break.")
        prev = r
    plan = Plan(want=[(r[0][2], r[1][2]) for r in rows], moves=[], adds=[], gone=[p for p in sh.brks if p.id not in kept])
    for r in rows:
        for kind, p, at, t in r:
            if t is None:
                continue
            if p is None:
                plan.adds.append((kind, at))
            elif p.at[:19] != at:
                plan.moves.append((p, at))
    return plan


def _open_start(punches: list) -> str:
    """The id of the break start that has no end of its own, else ''."""
    start = None
    for p in sorted(punches, key=lambda p: p.at or ""):
        if p.kind == "break_start" and start is None:
            start = p
        elif p.kind == "break_end":
            start = None
    return start.id if start is not None else ""


def _counted(punches: list) -> list:
    """[(start, end or '')] as the card counts them, from one shift's break punches."""
    out, start = [], None
    for p in sorted(punches, key=lambda p: p.at or ""):
        if p.kind == "break_start" and start is None:
            start = p.at
        elif p.kind == "break_end" and start is not None:
            out.append((start, p.at))
            start = None
    if start is not None:
        out.append((start, ""))
    return out


def _words(rows: list, sh: Shift) -> str:
    """'12:00 PM - 12:30 PM and 3:00 PM - 3:10 PM'; 'no breaks'."""
    open_word = "not ended" if sh.out_at else "now"
    return " and ".join(f"{T._us_time(a, sh.tz)} - {T._us_time(z, sh.tz) if z else open_word}" for a, z in rows) or "no breaks"


def _days(sh: Shift, plan: Plan) -> list:
    """Every date the change touches: each has to be open to changes."""
    return sorted({sh.day, *(p.local_date for p, _at in plan.moves), *(p.local_date for p in plan.gone),
                   *(T._local_date(at, p.tz_offset_min or 0) for p, at in plan.moves),
                   *(T._local_date(at, sh.tz) for _k, at in plan.adds)})


def _write(db: Session, email: str, tz: int, plan: Plan, actor: str, now: str, note: str) -> dict:
    """Put a plan on the card. {request-free add index: new punch id}."""
    touched = [p.local_date for p in [*(p for p, _at in plan.moves), *plan.gone]]
    sick = T._open_sick(db, email, touched[0]) if touched else 0.0
    for p, at in plan.moves:
        if not p.original_at:
            p.original_at = p.at
        p.at, p.local_date = at, T._local_date(at, p.tz_offset_min or 0)
    for p in plan.gone:
        p.voided = 1
    for p in [*(p for p, _at in plan.moves), *plan.gone]:
        p.adjusted_by, p.adjusted_at = actor, now
        if note:
            p.adjust_note = note[:300]
    made = {}
    for i, (kind, at) in enumerate(plan.adds):
        made[i] = str(uuid.uuid4())
        db.add(TimePunch(id=made[i], employee_email=email, kind=kind, at=at, local_date=T._local_date(at, tz),
                         tz_offset_min=tz, geo_status="no_location", note=(note or "payroll edit")[:300], source="manual",
                         created_by=actor, created_at=now))
    if touched:       # a shorter break makes a sick block longer
        db.flush()
        T._guard_sick_left(db, email, touched[0], sick)
    return made


# ── What the employee already asked for on this shift ────────────────────────

def _asked_here(sh: Shift, asks: list):
    """(requests, punches with a proposed time) about this shift's breaks -
    never the ones of a later shift, on the card or still asked for."""
    ids = {p.id for p in sh.brks}
    later = [r.at[:19] for r in asks if r.action == "add" and r.punch_kind == "in" and r.at and r.at[:19] > sh.in_at]
    lo, hi = sh.in_at, min([sh.end().strftime("%Y-%m-%dT%H:%M:%S"), *later])
    mine = [r for r in asks if (r.action == "remove" and r.target_punch_id in ids)
            or (r.action == "add" and r.punch_kind in BREAKS and lo <= (r.at or "")[:19] <= hi)]
    return mine, [p for p in sh.brks if p.edit_status == "pending" and p.pending_at]


def _settle(db: Session, sh: Shift, asks: list, actor: str, now: str) -> bool:
    """A manager set these breaks: what the employee had asked about them is
    answered, so an old ask can never be approved over the new times."""
    reqs, edits = _asked_here(sh, asks)
    if not reqs and not edits:
        return False
    db.flush()
    said = f"Breaks set by {T._display_name(db, actor)}."
    on_card = {(p.kind, p.at[:16]) for p in _around(db, sh.email, sh.day)}
    for r in reqs:
        if r.action == "add":
            met = (r.punch_kind, r.at[:16]) in on_card
        else:
            met = any(p.id == r.target_punch_id and p.voided for p in sh.brks)
        r.status = "approved" if met else "rejected"
        r.decided_by, r.decided_at, r.decision_note = actor, now, said
    for p in edits:
        p.edit_status = "approved" if not p.voided and p.at[:16] == p.pending_at[:16] else "rejected"
        p.edit_requested_at, p.edit_note, p.pending_at = p.pending_at[:19], said, ""
        p.edit_reviewed_by, p.edit_reviewed_at = actor, now
    T._close_approver_notices(db, [*(r.id for r in reqs), *(p.id for p in edits)], sh.email)
    return True


def _withdraw(db: Session, reqs: list, edits: list, email: str, now: str) -> None:
    for r in reqs:
        r.status = "cancelled"
        r.decided_by, r.decided_at, r.decision_note = email, now, "Cancelled by the employee"
        r.employee_dismissed_at = now
    for p in edits:
        p.pending_at, p.edit_status, p.edit_reason, p.fix_id, p.fix_text = "", "", "", "", ""
    T._close_approver_notices(db, [*(r.id for r in reqs), *(p.id for p in edits)], email)


# ── A manager or HR ───────────────────────────────────────────────────────────

@router.put("/worked-shifts/{in_id}/breaks")
def set_shift_breaks(in_id: str, body: ShiftBreaksIn, user: dict = Depends(T.require_team_write),
                     db: Session = Depends(get_db)):
    sh, asks = _managed(db, user, in_id)
    _same_shift(sh, body.out_id)
    plan = _plan(sh, body)
    if not plan.any():
        return {"changed": False, "moved": 0, "added": 0, "removed": 0}
    for day in _days(sh, plan):
        T._guard_not_finalized(db, sh.email, day)
    for day in _days(sh, plan):
        T._guard_review(db, sh.email, day, user["email"])
    was, now, note = _words(_counted(sh.brks), sh), T._now_iso(), (body.note or "").strip()[:300]
    _write(db, sh.email, sh.tz, plan, user["email"], now, note)
    answered = _settle(db, sh, asks, user["email"], now)
    is_now = _words(plan.want, sh)
    day, who, told = T._us_day(sh.day), T._display_name(db, user["email"]), f": {note[:200]}" if note else "."
    tail = " This answers the change you asked for." if answered else ""
    if was != is_now:
        mine = f"Your breaks were changed on {day} from {was} to {is_now}{told}{tail}"
        theirs = f"{who} changed {T._display_name(db, sh.email)}'s breaks on {day} from {was} to {is_now}{told}"
    else:
        mine = f"Break punches that never counted were taken off {day}{told} {f'Your breaks are still {is_now}.' if plan.want else 'That shift still has no breaks.'}{tail}"
        theirs = f"{who} took break punches that never counted off {T._display_name(db, sh.email)}'s time sheet on {day}{told}"
    T._tell_employee_timecard(db, sh.email, sh.day, mine)
    T._notify_timecard_change(db, employee_email=sh.email, actor_email=user["email"], local_date=sh.day, body=theirs,
                              ref_id=in_id)
    db.commit()
    return {"changed": True, "moved": len(plan.moves), "added": len(plan.adds), "removed": len(plan.gone)}


@router.post("/worked-shifts/{in_id}/delete")
def delete_worked_shift(in_id: str, body: Optional[DeleteShiftIn] = None, user: dict = Depends(T.require_team_write),
                        db: Session = Depends(get_db)):
    """The clock-in, its clock-out and every break between them, together.
    Deleting only the pair left its breaks behind with no shift: off the
    screen, and back again as soon as the shift was added back."""
    sh, asks = _managed(db, user, in_id)
    _same_shift(sh, body.out_id if body is not None else None)
    going = [sh.row, *([sh.out] if sh.out is not None else []), *sh.brks]
    days = sorted({p.local_date for p in going})
    for day in days:
        T._guard_not_finalized(db, sh.email, day)
    for day in days:
        T._guard_review(db, sh.email, day, user["email"])
    now = T._now_iso()
    for p in going:
        p.voided, p.adjusted_by, p.adjusted_at = 1, user["email"], now
    _settle(db, sh, asks, user["email"], now)
    said = f"{T._us_time(sh.in_at, sh.tz)} - {T._us_time(sh.out_at, sh.tz) if sh.out_at else 'no clock-out'}"
    day = T._us_day(sh.day)
    T._tell_employee_timecard(db, sh.email, sh.day, f"Your shift on {day} ({said}) was taken off by a manager.")
    T._notify_timecard_change(
        db, employee_email=sh.email, actor_email=user["email"], local_date=sh.day, ref_id=in_id,
        body=f"{T._display_name(db, user['email'])} took {T._display_name(db, sh.email)}'s shift on {day} ({said}) off the time sheet.")
    db.commit()
    return {"removed": len(going)}


# ── The employee asks ─────────────────────────────────────────────────────────

@router.post("/worked-shifts/{in_id}/break-request")
def request_shift_breaks(in_id: str, body: BreakRequestIn, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    email = (user.get("email") or "").strip().lower()
    reason = (body.note or "").strip()
    asks = _asks(db, email)
    sh = _own(db, email, in_id, asks)
    _same_shift(sh, body.out_id)
    plan = _plan(sh, body)
    if plan.adds and T._parse_iso(sh.in_at) < datetime.now(timezone.utc) - timedelta(days=45):
        raise HTTPException(400, "That date is too far back - ask HR to add it for you.")      # as create_punch_request
    reqs, edits = _asked_here(sh, asks)
    now = T._now_iso()
    if not plan.any():
        # Put back the way the card reads: whatever was asked before is off.
        if reqs or edits:
            _withdraw(db, reqs, edits, email, now)
            db.commit()
        return {"asked": False, "withdrawn": bool(reqs or edits)}
    if not reason:
        raise HTTPException(400, "Please give a reason so your approver can review it.")
    for day in _days(sh, plan):
        T._guard_not_finalized(db, email, day)
    for day in _days(sh, plan):
        T._guard_review(db, email, day, email, employee_request=True)
    if not sh.out_at:
        # AM / PM guard (Charmi, Oct 21): only an open shift can run long here -
        # a closed one already holds every break between its own two punches.
        extra = [(r.punch_kind, r.at) for r in asks if r.action == "add" and r.at and r.punch_kind in ("in", "out")]
        issues = [T._long_shift_issue(db, email, kind=k, at=at, tz_offset_min=sh.tz, punch_id=pid, extra=extra)
                  for k, at, pid in [*((k, at, "") for k, at in plan.adds), *((p.kind, at, p.id) for p, at in plan.moves)]]
        issue = next((x for x in issues if x), None)
        T._guard_long_shift(issue, bool(body.confirm_long), reason)
        reason += T._long_note(issue)
    _withdraw(db, reqs, edits, email, now)
    db.flush()
    was, is_now = _words(_counted(sh.brks), sh), _words(plan.want, sh)
    fix, text = str(uuid.uuid4()), f"{was} to {is_now}"
    name = T._display_name(db, email)
    made = []
    for kind, at in plan.adds:
        made.append(PunchRequest(id=str(uuid.uuid4()), employee_email=email, employee_name=name, action="add",
                                 punch_kind=kind, at=at, local_date=T._local_date(at, sh.tz), tz_offset_min=sh.tz,
                                 reason=reason, status="pending", created_at=now, fix_id=fix, fix_text=text))
    for p in plan.gone:
        made.append(PunchRequest(id=str(uuid.uuid4()), employee_email=email, employee_name=name, action="remove",
                                 punch_kind=p.kind, local_date=p.local_date, tz_offset_min=p.tz_offset_min or 0,
                                 target_punch_id=p.id, reason=reason, status="pending", created_at=now,
                                 fix_id=fix, fix_text=text))
    db.add_all(made)
    for p, at in plan.moves:
        p.pending_at, p.edit_reason, p.edited_by, p.edited_at = at, reason[:300], email, now
        p.edit_status, p.edit_reviewed_by, p.edit_reviewed_at = "pending", "", ""
        p.fix_id, p.fix_text = fix, text
    action = T._timecard_action(db, email, sh.day)
    if made:
        action = {**action, "sub": "hr-time-requests", "punchRequestId": made[0].id}
    T._notify_approvers(db, employee_email=email, title="Break Change Requested",
                        body=f"{name} asked to change their breaks on {T._us_day(sh.day)} from {text}.\nReason: {reason}",
                        ref_id=made[0].id if made else plan.moves[0][0].id, action=action)
    db.commit()
    return {"asked": True, "withdrawn": False, "fixId": fix}


# ── Deciding it ───────────────────────────────────────────────────────────────

def _parts(db: Session, fix_id: str, email: str):
    reqs = (db.query(PunchRequest).filter(PunchRequest.employee_email == email, PunchRequest.fix_id == fix_id,
                                          PunchRequest.status == "pending").order_by(PunchRequest.id)
            .with_for_update().populate_existing().all())
    edits = (db.query(TimePunch).filter(TimePunch.employee_email == email, TimePunch.fix_id == fix_id,
                                        TimePunch.edit_status == "pending", TimePunch.voided == 0).order_by(TimePunch.at)
             .with_for_update().populate_existing().all())
    return reqs, [p for p in edits if p.pending_at]


def touches_punches(db: Session, fix_id: str, email: str) -> bool:
    """The change moves or removes punches already on the card, so its new
    ones may not go in without the rest."""
    reqs, edits = _parts(db, fix_id, email)
    return bool(edits) or any(r.action == "remove" for r in reqs)


def decided_whole(db: Session, fix_id: str, email: str, decision: str) -> bool:
    """False only for new breaks inside a shift that is itself still waiting:
    approving those goes through the ordinary chain, which puts the clock-in
    and clock-out in with them (and refuses a break left outside a shift)."""
    if decision == "rejected" or touches_punches(db, fix_id, email):
        return True
    reqs, _edits = _parts(db, fix_id, email)
    lo = min((r.local_date for r in reqs), default="")
    if not lo:
        return True
    d = date.fromisoformat(lo)
    card = T._live_punches(db, email, (d - timedelta(days=1)).isoformat(), (d + timedelta(days=2)).isoformat())
    after = [*card, *(SimpleNamespace(id=r.id, kind=r.punch_kind, at=r.at[:19]) for r in reqs)]
    if not any(T._break_outside_shift(after, r.id) for r in reqs):
        return True
    waiting = [SimpleNamespace(id=q.id, kind=q.punch_kind, at=q.at[:19]) for q in db.query(PunchRequest).filter(
        PunchRequest.employee_email == email, PunchRequest.status == "pending", PunchRequest.action == "add",
        PunchRequest.punch_kind.in_(("in", "out"))).all() if q.at]
    # Outside even with the shifts still asked for: refused in words by decide().
    return any(T._break_outside_shift([*after, *waiting], r.id) for r in reqs)


def is_split(db: Session, fix_id: str, email: str, ids: set) -> bool:
    """Part of the change is in `ids` and part is not."""
    reqs, edits = _parts(db, fix_id, email)
    return bool(edits) or not {r.id for r in reqs} <= ids


def decide(db: Session, fix_id: str, email: str, user: dict, decision: str, note: str = "") -> None:
    """Approve or reject the whole change. The caller checked who may."""
    reqs, edits = _parts(db, fix_id, email)
    if not reqs and not edits:
        return
    now, actor, note = T._now_iso(), user["email"], (note or "").strip()
    text = (reqs[0].fix_text if reqs else edits[0].fix_text) or ""
    day = min([r.local_date for r in reqs] + [p.local_date for p in edits])
    if decision == "approved":
        targets = {p.id: p for p in db.query(TimePunch).filter(
            TimePunch.id.in_([r.target_punch_id for r in reqs if r.action == "remove"]),
            TimePunch.employee_email == email, TimePunch.voided == 0).with_for_update().all()}
        adds = [r for r in reqs if r.action == "add"]
        plan = Plan(want=[], moves=[(p, p.pending_at[:19]) for p in edits], adds=[(r.punch_kind, r.at[:19]) for r in adds],
                    gone=list(targets.values()))
        tz = (adds[0].tz_offset_min if adds else edits[0].tz_offset_min if edits else 0) or 0
        day = _shift_day(db, email, [at for _p, at in plan.moves] + [at for _k, at in plan.adds] + [p.at for p in plan.gone]) or day
        days = _days(SimpleNamespace(day=day, tz=tz), plan)
        for x in days:
            T._guard_not_finalized(db, email, x)
        _still_fits(db, email, plan, days)
        T._recall_signing_for_fix(db, email, day, actor, f"break change approved on {T._us_day(day)}")
        for x in days:
            T._guard_review(db, email, x, actor, employee_request=True)
        kept = {p.id: (p.adjusted_by, p.adjust_note) for p in edits}
        made = _write(db, email, tz, plan, actor, now,
                      f"Approved break change by {T._display_name(db, actor)}" + (f": {reqs[0].reason}" if reqs and reqs[0].reason else ""))
        for p in edits:
            # As decide_punch_edit: the employee's own time, approved - the
            # decision fields say who, never "changed by the approver".
            p.adjusted_by, p.adjust_note = kept[p.id]
        for i, r in enumerate(adds):
            r.applied_punch_id = made[i]
        for r in reqs:
            if r.action == "remove" and r.target_punch_id in targets:
                r.applied_punch_id = r.target_punch_id
    said = T._decided_note(db, user, email, note)
    for r in reqs:
        r.status, r.decided_by, r.decided_at, r.decision_note = decision, actor, now, said
        T._audit_delegated(db, user, email, f"{decision.title()} break change", "punch_requests", r.id)
    for p in edits:
        p.edit_requested_at, p.edit_note, p.pending_at = p.pending_at[:19], note[:500], ""
        p.edit_status, p.edit_reviewed_by, p.edit_reviewed_at = decision, actor, now
        T._audit_delegated(db, user, email, f"{decision.title()} break change", "time_punches", p.id)
    T._close_approver_notices(db, [*(r.id for r in reqs), *(p.id for p in edits)], email)
    good = decision == "approved"
    T._hr_notify(db, email, "Break Change Approved" if good else "Break Change Rejected",
                 (f"Your breaks on {T._us_day(day)} were changed from {text}, as you asked." if good else
                  f"Your request to change your breaks on {T._us_day(day)} from {text} was not approved; your time sheet is unchanged.")
                 + (f" {'Note' if good else 'Reason'}: {note}" if note else ""),
                 ref_id=reqs[0].id if reqs else edits[0].id, action={"view": "timeclock", "sub": "timesheet"})
    db.commit()


def _shift_day(db: Session, email: str, times: list) -> str:
    """The day the hours belong to: the clock-in's, which for a break after
    midnight is the day before - the one that may be finalized or signed."""
    first = min(t[:19] for t in times)
    row = (db.query(TimePunch.local_date).filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                                                 TimePunch.kind == "in", TimePunch.at <= first)
           .order_by(TimePunch.at.desc()).first())
    return row[0] if row else ""


def _still_fits(db: Session, email: str, plan: Plan, days: list) -> None:
    """The card may have changed since it was asked: approving must never
    leave a break punch that counts for nothing."""
    lo = (date.fromisoformat(days[0]) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(days[-1]) + timedelta(days=1)).isoformat()
    card = T._live_punches(db, email, lo, hi)
    moved, gone = {p.id: at for p, at in plan.moves}, {p.id for p in plan.gone}
    after = [SimpleNamespace(id=p.id, kind=p.kind, at=moved.get(p.id, p.at)) for p in card if p.id not in gone]
    new = [SimpleNamespace(id=f"new{i}", kind=k, at=at) for i, (k, at) in enumerate(plan.adds)]
    after += new
    lost = set(T._uncounted_breaks(after)) - set(T._uncounted_breaks(card))
    if lost or any(T._break_outside_shift(after, x) for x in [*moved, *(n.id for n in new)]):
        raise HTTPException(409, f"{T._first_name(db, email)}'s time sheet changed after they asked, so this no longer fits it. "
                                 "Reject it, then set the breaks yourself with Edit Breaks.")


def overtaken(db: Session, row, actor: str, now: str) -> None:
    """A manager changed or removed one punch by hand while the employee's
    proposed time for it waited: that answers it, and the rest of the break
    change it was part of - approving it later would undo the manager."""
    if row.edit_status != "pending" or not row.pending_at:
        return
    db.flush()
    reqs, edits = _parts(db, row.fix_id, row.employee_email) if row.fix_id else ([], [])
    said = f"Time set by {T._display_name(db, actor)}."
    for r in reqs:
        r.status, r.decided_by, r.decided_at, r.decision_note = "rejected", actor, now, said
    edits = {p.id: p for p in [row, *edits]}.values()
    for p in edits:
        met = p.id == row.id and not p.voided and p.at[:16] == p.pending_at[:16]
        p.edit_status = "approved" if met else "rejected"
        p.edit_requested_at, p.edit_note, p.pending_at = p.pending_at[:19], said, ""
        p.edit_reviewed_by, p.edit_reviewed_at = actor, now
    T._close_approver_notices(db, [*(r.id for r in reqs), *(p.id for p in edits)], row.employee_email)


def take_back(db: Session, fix_id: str, email: str) -> None:
    """The employee cancels: every part of the change goes."""
    reqs, edits = _parts(db, fix_id, email)
    _withdraw(db, reqs, edits, email, T._now_iso())
