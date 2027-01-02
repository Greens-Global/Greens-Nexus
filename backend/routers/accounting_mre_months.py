"""Accounting > MRE: one month of a recurring expense (Neil, 12/02/2026).

"There should be a notes option when you click on the monthly payment that
can be added so that we can explain why the cost was higher or lower for that
period", and an Exceptions review "for what needs to be actioned or followed
up on which would eventually create a task directly to handle the issue".

What is kept, one row per line and month (models.RecurringExpenseMonthNote):
  - the note and an optional reason, with who wrote it and when;
  - Reviewed, with who and when and the figure they saw - the screen puts a
    month back on the list when the ledger no longer shows that figure;
  - the task made for it from Exceptions (the ordinary New Task form made it;
    this only remembers which one).

Nothing here judges a month: the grid does (accounting_mre.grid), and the
Exceptions list is worked out on the screen from the grid's own cells
(frontend/src/components/accounting/mreExceptions.js). The amounts are never
stored. No AI anywhere.

Reading is the Accounting grant at Viewer, writing at Editor, and every call
is held to the caller's entity access through the line's entity.
"""
import asyncio
import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

import company_time
import models
from auth import require_module_grant
from database import SessionLocal
from routers import accounting_mre
from routers.accounting import entity_scope
from routers.accounting_mre import VARIANCES, _edit, _must_reach, _picked, _reach, clean_changes

router = APIRouter(prefix="/accounting/mre", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])

_MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# Why a month was higher or lower. Optional; it is what lets the Exceptions
# report group the notes.
REASONS = ("usage", "rate_change", "one_time", "timing", "billing_error")
NOTE_MAX = 1000
MONTHS_MAX = 36       # one note may go on several months at once


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _name(db, email: str) -> str:
    from ticket_notify import _name_of
    try:
        return _name_of(db, email or "") or (email or "")
    except Exception:
        return email or ""


def _out(r: models.RecurringExpenseMonthNote, tasks: Optional[dict] = None) -> dict:
    t = (tasks or {}).get(r.task_id or "")
    return {
        "lineId": r.line_id, "month": r.month, "reason": r.reason or "", "note": r.note or "",
        "noteBy": r.note_by_name or r.note_by or "", "noteAt": r.note_at or "",
        "reviewedBy": (r.reviewed_by_name or r.reviewed_by or "") if r.reviewed_at else "", "reviewedAt": r.reviewed_at or "",
        "reviewedPaid": float(r.reviewed_paid or 0) if r.reviewed_at else None,
        "taskId": r.task_id or "", "task": t,
    }


def _tasks(db, ids: set) -> dict:
    """{task id: its state} for the tasks that still exist - a task in the
    Trash reads as no task. The state only: done or not, and when it is due."""
    ids = {i for i in ids if i}
    if not ids:
        return {}
    out = {}
    for t in db.query(models.Task).filter(models.Task.id.in_(sorted(ids))).all():
        if (getattr(t, "deleted_at", "") or ""):
            continue
        out[t.id] = {"id": t.id, "code": t.code or "", "done": bool(t.completed), "dueOn": t.due_on or ""}
    return out


def _months(raw) -> list[str]:
    months = sorted({str(m) for m in (raw or []) if _MONTH.match(str(m))})
    if not months:
        raise HTTPException(status_code=400, detail="Pick at least one month.")
    if len(months) > MONTHS_MAX:
        raise HTTPException(status_code=400, detail=f"At most {MONTHS_MAX} months at once.")
    return months


def _line(db, line_id: str) -> models.RecurringExpense:
    row = db.query(models.RecurringExpense).filter(models.RecurringExpense.id == line_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Recurring expense not found.")
    return row


def _rows(db, line_id: str, months: list[str]) -> dict:
    """The line's rows for these months, locked while they are written."""
    N = models.RecurringExpenseMonthNote
    found = db.query(N).filter(N.line_id == line_id, N.month.in_(months)).with_for_update().all()
    return {r.month: r for r in found}


def _empty(r: models.RecurringExpenseMonthNote) -> bool:
    return not (r.note or "").strip() and not (r.reason or "") and not (r.reviewed_at or "") and not (r.task_id or "")


# ── Read ─────────────────────────────────────────────────────────────────────
@router.get("/months")
async def list_months(year: Optional[int] = None, entities: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """Every note, review mark and task kept on a month of `year`, for the
    lines the caller may read (and the entities picked)."""
    reach = await _reach(scope)
    picked = await _picked(scope, entities)
    y = int(year or company_time.today().year)

    def work():
        db = SessionLocal()
        try:
            N, L = models.RecurringExpenseMonthNote, models.RecurringExpense
            q = (db.query(N, L.entity_code).join(L, L.id == N.line_id)
                 .filter(N.month >= f"{y}-01", N.month <= f"{y}-12"))
            found = [n for n, code in q.all()
                     if (reach is None or (code or "") in reach) and (picked is None or (code or "") in picked)]
            tasks = _tasks(db, {n.task_id for n in found})
            return {"year": y, "months": [_out(n, tasks) for n in found]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── The note ─────────────────────────────────────────────────────────────────
class NoteBody(BaseModel):
    months: list[str]
    note: Optional[str] = ""
    reason: Optional[str] = ""


@router.put("/lines/{line_id}/months")
async def save_note(line_id: str, body: NoteBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """One note on one month or on several ("also the other 5 months that are
    Over"). An empty note with no reason takes the note off."""
    months = _months(body.months)
    note = (body.note or "").strip()[:NOTE_MAX]
    reason = (body.reason or "").strip()
    if reason and reason not in REASONS:
        raise HTTPException(status_code=400, detail="That reason is not one of the choices.")
    await _must_reach(scope, await asyncio.to_thread(accounting_mre._entity_of, line_id))

    def work():
        db = SessionLocal()
        try:
            _line(db, line_id)
            have = _rows(db, line_id, months)
            now, who = _now(), _name(db, user["email"])
            kept = []
            for m in months:
                r = have.get(m)
                if r is None:
                    if not note and not reason:
                        continue
                    r = models.RecurringExpenseMonthNote(id=str(uuid.uuid4()), line_id=line_id, month=m)
                    db.add(r)
                r.note, r.reason = note, reason
                r.note_by, r.note_by_name, r.note_at = (user["email"], who, now) if (note or reason) else ("", "", "")
                if _empty(r):
                    db.delete(r)
                else:
                    kept.append(r)
            db.commit()
            tasks = _tasks(db, {r.task_id for r in kept})
            return {"lineId": line_id, "asked": months, "months": [_out(r, tasks) for r in kept]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── Reviewed ─────────────────────────────────────────────────────────────────
class ReviewMonth(BaseModel):
    month: str
    paid: float = 0


class ReviewBody(BaseModel):
    months: list[ReviewMonth]
    reviewed: bool = True


@router.post("/lines/{line_id}/months/review")
async def review(line_id: str, body: ReviewBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Mark months Reviewed (or back To Review). `paid` is the figure on the
    screen when the person pressed it; the month returns to the list by itself
    when the ledger shows another."""
    paid = {m.month: float(m.paid or 0) for m in body.months}
    months = _months(list(paid))
    await _must_reach(scope, await asyncio.to_thread(accounting_mre._entity_of, line_id))

    def work():
        db = SessionLocal()
        try:
            _line(db, line_id)
            have = _rows(db, line_id, months)
            now, who = _now(), _name(db, user["email"])
            kept = []
            for m in months:
                r = have.get(m)
                if r is None:
                    if not body.reviewed:
                        continue
                    r = models.RecurringExpenseMonthNote(id=str(uuid.uuid4()), line_id=line_id, month=m)
                    db.add(r)
                if body.reviewed:
                    r.reviewed_by, r.reviewed_by_name, r.reviewed_at, r.reviewed_paid = user["email"], who, now, round(paid[m], 2)
                else:
                    r.reviewed_by, r.reviewed_by_name, r.reviewed_at, r.reviewed_paid = "", "", "", 0
                if _empty(r):
                    db.delete(r)
                else:
                    kept.append(r)
            db.commit()
            tasks = _tasks(db, {r.task_id for r in kept})
            return {"lineId": line_id, "asked": months, "months": [_out(r, tasks) for r in kept]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── The task ─────────────────────────────────────────────────────────────────
class TaskBody(BaseModel):
    months: list[str]
    taskId: str


@router.post("/lines/{line_id}/months/task")
async def set_task(line_id: str, body: TaskBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Remember the task the person just made for these months. The task is
    made by the ordinary New Task form (TaskCreate); only one the caller made
    can be put here, so nobody learns another task's state through it."""
    months = _months(body.months)
    task_id = (body.taskId or "").strip()
    await _must_reach(scope, await asyncio.to_thread(accounting_mre._entity_of, line_id))

    def work():
        db = SessionLocal()
        try:
            _line(db, line_id)
            t = db.query(models.Task).filter(models.Task.id == task_id).first() if task_id else None
            if t is None or (t.created_by or "").lower() != (user["email"] or "").lower():
                raise HTTPException(status_code=404, detail="That task was not found.")
            have = _rows(db, line_id, months)
            kept = []
            for m in months:
                r = have.get(m)
                if r is None:
                    r = models.RecurringExpenseMonthNote(id=str(uuid.uuid4()), line_id=line_id, month=m)
                    db.add(r)
                r.task_id = task_id
                kept.append(r)
            db.commit()
            tasks = _tasks(db, {task_id})
            return {"lineId": line_id, "asked": months, "months": [_out(r, tasks) for r in kept]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.get("/lines/{line_id}/assignees")
async def assignees(line_id: str, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Who a task about this line is suggested to: the accountants set for the
    line's entity (Settings of Ask My Accountant; the same people a Possibly
    Ended task goes to). A suggestion - the person changes it before Create."""
    entity = await asyncio.to_thread(accounting_mre._entity_of, line_id)
    await _must_reach(scope, entity)

    def work():
        import recurring_stale
        db = SessionLocal()
        try:
            return {"emails": recurring_stale.accountants_for(db, entity)}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── Fix The Line ─────────────────────────────────────────────────────────────
class FixBody(BaseModel):
    variancePct: Optional[int] = None
    amount: Optional[float] = None
    amountFrom: Optional[str] = None      # YYYY-MM-DD, the day the new amount starts


@router.post("/lines/{line_id}/fix")
async def fix_line(line_id: str, body: FixBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Exceptions > Fix The Line: apply the one change the screen suggested -
    a wider variance, or a new amount from a month - and nothing else on the
    line. The amount goes in as an amount change (accounting_mre.amount_in),
    so the months before it keep the amount they had."""
    if body.variancePct is None and body.amount is None:
        raise HTTPException(status_code=400, detail="Nothing to change.")
    fields: dict = {}
    if body.variancePct is not None:
        if body.variancePct not in VARIANCES:
            raise HTTPException(status_code=400, detail="Variance is 0% to 50% in steps of 5%.")
        fields["variance_pct"] = int(body.variancePct)
    if body.amount is not None:
        if not (body.amount > 0) or not _DAY.match(body.amountFrom or ""):
            raise HTTPException(status_code=400, detail="A new amount needs the amount and the day it starts.")
    await _must_reach(scope, await asyncio.to_thread(accounting_mre._entity_of, line_id))

    def work():
        # One session, the line locked from read to write, so two fixes at once
        # both land, and a new amount that cannot be kept is refused, never
        # dropped while the screen says it saved.
        db = SessionLocal()
        try:
            row = db.query(models.RecurringExpense).filter(models.RecurringExpense.id == line_id).with_for_update().first()
            if not row:
                raise HTTPException(status_code=404, detail="Recurring expense not found.")
            if body.amount is not None:
                day = body.amountFrom[:10]
                have = clean_changes(row.amount_changes or [])
                if len({c["from"] for c in have} | {day}) > 60:      # clean_changes keeps 60 - one would be cut
                    raise HTTPException(status_code=400, detail="This line already has 60 amount changes. Remove an older one on the line, then try again.")
                fields["amount_changes"] = clean_changes([*have, {"from": day, "amount": body.amount}])
            for k, v in fields.items():
                setattr(row, k, v)
            row.updated_by, row.updated_at = user["email"], accounting_mre._now()
            db.commit()
            return accounting_mre._line_out(row)
        finally:
            db.close()
    return await asyncio.to_thread(work)
