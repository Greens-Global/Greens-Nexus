"""A job's budget lines (Neil, 11/28/2026 - the development money plan) - the routes.

The rules are construction_budget.py. The lines are READ with the job's Money
(GET /construction/projects/{id}/money -> `budgetLines`, each with Committed
and Actual beside it), so this file only keeps them.

Kept by the job's managers who may also see its money and hold Accounting
access to the entity it books to - the commitments' gate
(routers/construction_money._commit_ctx / _entity_gate), because a budget
line is a dollar figure. Database work runs in asyncio.to_thread.

  POST  /construction/projects/{id}/budget-lines        one line
  POST  /construction/projects/{id}/budget-lines/bulk   several, from a pasted list
  PATCH /construction/budget-lines/{id}                 edit; a new amount needs a reason; Void
"""
from __future__ import annotations

import asyncio
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import construction_budget as budget
import models
from auth import get_current_user
from database import get_db
from routers.construction import _log_activity, now_iso
from routers.construction_money import _amount, _commit_ctx, _cost_code, _dollars, _entity_gate, _lock_job

router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])

_LABEL_MAX, _NOTE_MAX, _REASON_MAX = 120, 1000, 300


class LineIn(BaseModel):
    cost_code: Optional[str] = ""
    label: Optional[str] = ""
    amount: float
    notes: Optional[str] = ""


def _words(v, cap: int) -> str:
    return " ".join(str(v or "").split())[:cap]


def _clean(body: LineIn) -> dict:
    code = _cost_code(body.cost_code)
    label = _words(body.label, _LABEL_MAX) or code
    if not label:
        raise HTTPException(422, "A budget line needs a name or a cost code.")
    return {"cost_code": code, "label": label, "amount": _amount(body.amount, "The budget"),
            "notes": str(body.notes or "").strip()[:_NOTE_MAX]}


def _taken(db: Session, project_id: str, code: str, but: str = "") -> bool:
    """Is `code` already a live line on the job? One line per cost code."""
    if not code:
        return False
    B = models.ConstructionBudgetLine
    q = db.query(B.id).filter(B.project_id == project_id, B.status != "void", B.cost_code == code)
    if but:
        q = q.filter(B.id != but)
    return q.first() is not None


def _add(ctx: dict, rows: list) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    B = models.ConstructionBudgetLine
    _lock_job(db, p.id)          # one line per cost code, however many add at once
    live = budget.job_lines(db, p.id)
    if len(live) + len(rows) > budget.MAX_LINES:
        raise HTTPException(422, f"A job keeps {budget.MAX_LINES} budget lines at most.")
    codes = {b.cost_code for b in live if b.cost_code}
    top = max([int(b.sort or 0) for b in live], default=0)
    made = []
    for r in rows:
        if r["cost_code"] and r["cost_code"] in codes:
            raise HTTPException(422, f"Cost code {r['cost_code']} already has a budget line.")
        if r["cost_code"]:
            codes.add(r["cost_code"])
        top += 1
        b = B(id=str(uuid.uuid4()), project_id=p.id, cost_code=r["cost_code"], label=r["label"], original_amount=r["amount"],
              amount=r["amount"], notes=r["notes"], sort=top, status="active", created_by=me, created_at=now_iso(),
              modified_at=now_iso())
        db.add(b)
        made.append(b)
    if len(made) == 1:
        b = made[0]
        _log_activity(db, project_id=p.id, entity_kind="budget_line", entity_id=b.id, type="budget_line_added", actor_email=me,
                      detail=f"{b.label}: {_dollars(b.amount)}"[:500])
    elif made:
        _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id, type="budget_lines_added", actor_email=me,
                      detail=f"{len(made)} budget lines, {_dollars(sum(b.amount for b in made))} in all")
    db.commit()
    return {"ok": True, "ids": [b.id for b in made]}


@router.post("/projects/{project_id}/budget-lines", status_code=201)
async def add_budget_line(body: LineIn, ctx: dict = Depends(_commit_ctx)):
    """One budget line: a cost code (optional), a name and an amount."""
    await _entity_gate(ctx)
    out = await asyncio.to_thread(_add, ctx, [_clean(body)])
    return {"ok": True, "id": out["ids"][0]}


class BulkIn(BaseModel):
    lines: list[LineIn] = []


@router.post("/projects/{project_id}/budget-lines/bulk", status_code=201)
async def add_budget_lines(body: BulkIn, ctx: dict = Depends(_commit_ctx)):
    """Several lines in one save (a budget pasted from a spreadsheet): all of
    them or none - one bad row refuses the lot, naming it."""
    await _entity_gate(ctx)
    if not body.lines:
        raise HTTPException(422, "There is no line to add.")
    rows = []
    for i, line in enumerate(body.lines, start=1):
        try:
            rows.append(_clean(line))
        except HTTPException as e:
            raise HTTPException(422, f"Line {i}: {e.detail}")
    seen = set()
    for i, r in enumerate(rows, start=1):
        if r["cost_code"] and r["cost_code"] in seen:
            raise HTTPException(422, f"Line {i}: cost code {r['cost_code']} is in the list twice.")
        seen.add(r["cost_code"])
    return await asyncio.to_thread(_add, ctx, rows)


class LinePatch(BaseModel):
    cost_code: Optional[str] = None
    label: Optional[str] = None
    amount: Optional[float] = None
    reason: Optional[str] = ""
    notes: Optional[str] = None
    status: Optional[str] = None


def _found_ctx(line_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    b = db.get(models.ConstructionBudgetLine, line_id)
    if b is None:
        raise HTTPException(404, "Not found")
    return {**_commit_ctx(b.project_id, user, db), "b": b}


def _patch(ctx: dict, body: LinePatch) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    B = models.ConstructionBudgetLine
    _lock_job(db, p.id)
    b = db.query(B).filter(B.id == ctx["b"].id).with_for_update().populate_existing().first()   # as it is now, not as the request first read it
    if b.status == "void":
        raise HTTPException(409, "This budget line is void.")
    if body.cost_code is not None:
        code = _cost_code(body.cost_code)
        if _taken(db, p.id, code, but=b.id):
            raise HTTPException(422, f"Cost code {code} already has a budget line.")
        b.cost_code = code
    if body.label is not None:
        label = _words(body.label, _LABEL_MAX) or b.cost_code
        if not label:
            raise HTTPException(422, "A budget line needs a name or a cost code.")
        b.label = label
    if body.amount is not None:
        new = _amount(body.amount, "The budget")
        if new != round(float(b.amount or 0), 2):
            reason = _words(body.reason, _REASON_MAX)
            if len(reason) < 3:
                raise HTTPException(422, "Say why the budget changed.")
            db.add(models.ConstructionActivity(
                id=str(uuid.uuid4()), project_id=p.id, entity_kind="budget_line", entity_id=b.id,
                type="budget_line_changed", actor_email=me, at=now_iso(),
                detail=f"{b.label} {_dollars(b.amount)} -> {_dollars(new)}: {reason}"[:500],
                before={"amount": b.amount}, after={"amount": new, "reason": reason}))
            b.amount = new
    if body.notes is not None:
        b.notes = body.notes.strip()[:_NOTE_MAX]
    if body.status is not None and body.status != b.status:
        if body.status not in budget.STATUSES:
            raise HTTPException(422, "A budget line is Active or Void.")
        _log_activity(db, project_id=p.id, entity_kind="budget_line", entity_id=b.id, type=f"budget_line_{body.status}",
                      actor_email=me, detail=f"{b.label} {_dollars(b.amount)}: {b.status} -> {body.status}"[:500])
        b.status = body.status
    b.modified_at = now_iso()
    db.commit()
    return {"ok": True, "id": b.id}


@router.patch("/budget-lines/{line_id}")
async def edit_budget_line(body: LinePatch, ctx: dict = Depends(_found_ctx)):
    """Edit a budget line. A new amount needs a reason (kept with before and
    after on the job's activity); Void takes it out of the budget. Never
    deleted."""
    await _entity_gate(ctx)
    return await asyncio.to_thread(_patch, ctx, body)
