"""Draws on a job's budget (Neil, 11/28/2026 - the development money plan) - the routes.

The rules are construction_draws.py. A draw is drawn against the job's budget
lines (construction_budget), starts from the BOOKS (posted cost through its
day by cost code, read through the accounting proxy like the Money tab) and
is never a typed cost.

WHO: the Money tab's gate. Reading needs what Money needs (a manager who may
see the job's money, with Accounting access to the entity it books to);
keeping a draw needs the commitments' gate on top (the job's own managers).
Database work runs in SYNC dependencies or asyncio.to_thread; the async
handlers only await the accounting app.

  GET   /construction/projects/{id}/draws     the job's draws and what is left to draw
  POST  /construction/projects/{id}/draws     start a draw through a day, proposed from the books
  GET   /construction/draws/{id}              one draw, line by line
  PATCH /construction/draws/{id}              its lines, day, lender, notes (a draft only)
  POST  /construction/draws/{id}/propose      a draft's lines again, from the books
  POST  /construction/draws/{id}/status       submit | reopen | fund | unfund | void
"""
from __future__ import annotations

import asyncio
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import construction_budget as budget
import construction_draws as draws
import construction_money as money
import models
from auth import get_current_user
from database import get_db
from routers import accounting as acct
from construction_field import is_day
from routers.construction import _log_activity, _may_review, _project, now_iso
from routers.construction_money import _amount, _chart, _commit_ctx, _dollars, _entity_gate, _entity_ok, _link, _lock_job, _today

router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])

_NOTE_MAX, _LENDER_MAX = 2000, 120


def _day(v, what: str) -> str:
    s = str(v or "").strip()
    if not is_day(s):
        raise HTTPException(422, f"{what} must be a date.")
    return s


async def _actual(p, through: str, allowed) -> dict | None:
    """The job's posted cost by cost code through `through`, or None when the
    job is not mapped or the books did not answer (a draw then proposes
    nothing rather than guessing)."""
    link = _link(p)
    if not (link["project"] and link["entity"]):
        return None
    if not await _entity_ok(allowed, link["entity"]):
        raise HTTPException(403, "This job books to an entity outside your accounting access.")
    try:
        data = await acct._acct_get("/api/internal/reports/buckets", {
            "to": through, "by": "item", "location": link["entity"], "project": link["project"]})
    except HTTPException:
        return None
    return money.actual_from_buckets(data.get("rows") or [], data.get("labels") or {}, await _chart())


# ── Reading ─────────────────────────────────────────────────────────────────
def _read_ctx(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    p = _project(db, project_id, user)            # 404 behind the wall
    why = money.money_gate(db, user, p)
    if why:
        return {"allowed": False, "reason": why}
    lines = budget.job_lines(db, p.id)
    rows = draws.job_draws(db, p.id)
    return {"allowed": True, "p": p, "lines": lines, "draws": rows, "allowedEntities": acct.allowed_entities(user, db),
            "canEdit": _may_review(db, user, p), "today": _today(db, p)}


@router.get("/projects/{project_id}/draws")
async def job_draws(ctx: dict = Depends(_read_ctx)):
    """The job's draws, newest first, with what was drawn, funded and is left
    of the budget lines to draw. {allowed: false, reason} to anyone who may
    not see the job's money."""
    if not ctx["allowed"]:
        return {"allowed": False, "reason": ctx["reason"]}
    ent = ctx["p"].intacct_entity or ""
    if ent and not await _entity_ok(ctx["allowedEntities"], ent):
        return {"allowed": False, "reason": "This job books to an entity outside your accounting access."}
    total = budget.total(ctx["lines"])
    live = [d for d in ctx["draws"] if d.status != "void"]
    return {"allowed": True, "canEdit": ctx["canEdit"], "hasBudget": bool(ctx["lines"]), "budget": total, "today": ctx["today"],
            "draws": [draws.row_of(d) for d in sorted(live, key=lambda d: -int(d.number or 0))],
            "hasDraft": any(d.status == "draft" for d in live), **draws.summary(live, total)}


def _draw_ctx(draw_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    d = db.get(models.ConstructionDraw, draw_id)
    if d is None:
        raise HTTPException(404, "Not found")
    p = _project(db, d.project_id, user)
    why = money.money_gate(db, user, p)
    if why:
        raise HTTPException(403, why)
    return {"d": d, "p": p, "db": db, "user": user, "lines": budget.job_lines(db, p.id), "draws": draws.job_draws(db, p.id),
            "allowed": acct.allowed_entities(user, db), "canEdit": _may_review(db, user, p), "today": _today(db, p)}


def _waivers_missing(db: Session, project_id: str, billed: dict | None) -> list:
    """Vendors that billed on the job with no lien waiver on file - what a
    lender asks for with a draw. [] when the books were not read."""
    if billed is None:
        return []
    cm = money.commitments_view(money.job_commitments(db, project_id), billed)
    seen, out = set(), []
    for r in cm["rows"]:
        if r["waiverMissing"] and r["vendorId"] not in seen:
            seen.add(r["vendorId"])
            out.append({"vendorId": r["vendorId"], "vendorName": r["vendorName"], "billed": r["billed"]})
    return out


@router.get("/draws/{draw_id}")
async def one_draw(ctx: dict = Depends(_draw_ctx)):
    """One draw, line by line: Budget, Previously Drawn, This Draw, Drawn to
    Date, Left to Draw, and the posted cost through its day beside each line."""
    d, p = ctx["d"], ctx["p"]
    await _entity_gate(ctx)
    actual = await _actual(p, d.through_on or ctx["today"], ctx["allowed"])
    billed = None
    link = _link(p)
    if actual is not None:
        try:
            data = await acct._acct_get("/api/internal/reports/buckets", {
                "to": d.through_on or ctx["today"], "by": "vendor", "location": link["entity"], "project": link["project"]})
            billed = money.billed_by_vendor(data.get("rows") or [], await _chart())
        except HTTPException:
            billed = None
    missing = await asyncio.to_thread(_waivers_missing, ctx["db"], p.id, billed)
    v = draws.view(d, ctx["lines"], ctx["draws"], actual)
    return {**draws.row_of(d), "jobId": p.id, "jobName": p.name, "canEdit": ctx["canEdit"], "booksRead": actual is not None,
            "mapped": bool(link["project"] and link["entity"]), "waiversMissing": missing, **v}


# ── Keeping ─────────────────────────────────────────────────────────────────
class DrawIn(BaseModel):
    through_on: str
    lender: Optional[str] = ""
    notes: Optional[str] = ""


def _check_day(through: str, today: str, earlier) -> None:
    if through > today:
        raise HTTPException(422, "A draw runs through today at the latest.")
    last = max((d.through_on or "" for d in earlier if d.status in draws.COUNTED), default="")
    if last and through < last:
        raise HTTPException(422, "A draw cannot run through a day before the draw ahead of it.")


def _create(ctx: dict, body: DrawIn, through: str, actual) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    _lock_job(db, p.id)                       # one draft at a time, one number each
    lines = budget.job_lines(db, p.id)
    if not lines:
        raise HTTPException(422, "Add the job's budget lines first - a draw is drawn against them.")
    rows = draws.job_draws(db, p.id)
    draft = next((d for d in rows if d.status == "draft"), None)
    if draft is not None:
        raise HTTPException(409, f"Finish or void Draw {draft.number} first.")
    _check_day(through, ctx["today"], rows)
    number = max([int(d.number or 0) for d in rows], default=0) + 1
    d = models.ConstructionDraw(
        id=str(uuid.uuid4()), project_id=p.id, number=number, through_on=through, status="draft",
        lines=draws.propose(lines, actual, draws.previously_drawn(rows, lines=lines)), lender=" ".join((body.lender or "").split())[:_LENDER_MAX],
        notes=(body.notes or "").strip()[:_NOTE_MAX], created_by=me, created_at=now_iso(), modified_at=now_iso())
    db.add(d)
    _log_activity(db, project_id=p.id, entity_kind="draw", entity_id=d.id, type="draw_started", actor_email=me,
                  detail=f"Draw {number} through {through}: {_dollars(draws.amount_of(d))} proposed from the books")
    db.commit()
    return {"ok": True, "id": d.id, "number": number, "booksRead": actual is not None}


@router.post("/projects/{project_id}/draws", status_code=201)
async def start_draw(body: DrawIn, ctx: dict = Depends(_commit_ctx)):
    """Start the job's next draw through a day. Its lines are proposed from
    the books: each coded budget line's posted cost through that day, less
    what earlier draws drew on it."""
    await _entity_gate(ctx)
    through = _day(body.through_on, "The day the draw runs through")
    actual = await _actual(ctx["p"], through, ctx["allowed"])
    return await asyncio.to_thread(_create, ctx, body, through, actual)


def _edit_ctx(draw_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    d = db.get(models.ConstructionDraw, draw_id)
    if d is None:
        raise HTTPException(404, "Not found")
    return {**_commit_ctx(d.project_id, user, db), "d": d}


def _locked(db: Session, draw_id: str):
    D = models.ConstructionDraw
    # As it is now: the request read it before its call to the accounting app.
    return db.query(D).filter(D.id == draw_id).with_for_update().populate_existing().first()


class DrawPatch(BaseModel):
    lines: Optional[list] = None
    through_on: Optional[str] = None
    lender: Optional[str] = None
    notes: Optional[str] = None


def _patch(ctx: dict, body: DrawPatch) -> dict:
    db, p = ctx["db"], ctx["p"]
    d = _locked(db, ctx["d"].id)
    if d.status == "void":
        raise HTTPException(409, "This draw is void.")
    if d.status != "draft":
        # The lender and the notes stay editable; the request itself does not.
        if body.lines is not None or body.through_on is not None:
            raise HTTPException(409, f"Draw {d.number} is {draws.STATUS_LABEL.get(d.status, d.status).lower()}. Reopen it to change it.")
    if body.through_on is not None:
        through = _day(body.through_on, "The day the draw runs through")
        _check_day(through, ctx["today"], [x for x in draws.job_draws(db, p.id) if int(x.number or 0) < int(d.number or 0)])
        d.through_on = through
    if body.lines is not None:
        try:
            d.lines = draws.merge_lines(d.lines, body.lines, budget.job_lines(db, p.id))
        except ValueError as e:
            raise HTTPException(422, str(e))
    if body.lender is not None:
        d.lender = " ".join(body.lender.split())[:_LENDER_MAX]
    if body.notes is not None:
        d.notes = body.notes.strip()[:_NOTE_MAX]
    d.modified_at = now_iso()
    db.commit()
    return {"ok": True, "id": d.id}


@router.patch("/draws/{draw_id}")
async def edit_draw(body: DrawPatch, ctx: dict = Depends(_edit_ctx)):
    """A draft's lines ([{lineId, amount}] for the lines changed) and the day
    it runs through; the lender and notes on any draw that is not void."""
    await _entity_gate(ctx)
    return await asyncio.to_thread(_patch, ctx, body)


def _propose(ctx: dict, actual) -> dict:
    db, p = ctx["db"], ctx["p"]
    d = _locked(db, ctx["d"].id)
    if d.status != "draft":
        raise HTTPException(409, "Only a draft is proposed again.")
    rows, lines = draws.job_draws(db, p.id), budget.job_lines(db, p.id)
    d.lines = draws.propose(lines, actual, draws.previously_drawn(rows, int(d.number or 0), lines=lines))
    d.modified_at = now_iso()
    db.commit()
    return {"ok": True, "id": d.id, "amount": draws.amount_of(d), "booksRead": actual is not None}


@router.post("/draws/{draw_id}/propose")
async def propose_again(ctx: dict = Depends(_edit_ctx)):
    """A draft's lines again from the books, through its day - what was typed
    over them is replaced. Refused when the books cannot be read, so a draw is
    never emptied by a failed read."""
    await _entity_gate(ctx)
    actual = await _actual(ctx["p"], ctx["d"].through_on or ctx["today"], ctx["allowed"])
    if actual is None:
        raise HTTPException(424, "The books could not be read just now, so the draw was left as it is.")
    return await asyncio.to_thread(_propose, ctx, actual)


class StatusIn(BaseModel):
    action: str
    funded_on: Optional[str] = ""
    funded_amount: Optional[float] = None


def _status(ctx: dict, body: StatusIn) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    _lock_job(db, p.id)          # a draw ahead of it or after it cannot move meanwhile
    d = _locked(db, ctx["d"].id)
    was, act = d.status or "draft", body.action
    asked = draws.amount_of(d)
    if act == "submit":
        if was != "draft":
            raise HTTPException(409, "Only a draft is submitted.")
        if asked <= 0:
            raise HTTPException(422, "There is nothing on this draw to submit.")
        d.status, d.submitted_at, d.submitted_by = "submitted", now_iso(), me
        words = f"Draw {d.number} submitted: {_dollars(asked)} through {d.through_on}"
    elif act == "reopen":
        if was != "submitted":
            raise HTTPException(409, "Only a submitted draw is reopened.")
        later = [x for x in draws.job_draws(db, p.id) if int(x.number or 0) > int(d.number or 0) and x.status != "void"]
        if later:
            raise HTTPException(409, f"Draw {later[0].number} came after this one. Void it first.")
        d.status = "draft"
        words = f"Draw {d.number} reopened"
    elif act == "fund":
        if was != "submitted":
            raise HTTPException(409, "Only a submitted draw is funded.")
        on = str(body.funded_on) if is_day(body.funded_on) else ""
        if not on:
            raise HTTPException(422, "Give the day it was funded.")
        if on > ctx["today"]:
            raise HTTPException(422, "A draw is funded today at the latest.")
        amount = _amount(asked if body.funded_amount is None else body.funded_amount, "The amount funded")
        d.status, d.funded_on, d.funded_amount = "funded", on, amount
        words = f"Draw {d.number} funded {_dollars(amount)} of {_dollars(asked)} on {on}"
    elif act == "unfund":
        if was != "funded":
            raise HTTPException(409, "This draw is not funded.")
        d.status, d.funded_on, d.funded_amount = "submitted", "", None
        words = f"Draw {d.number} is back to submitted"
    elif act == "void":
        if was == "void":
            raise HTTPException(409, "This draw is void.")
        if was == "funded":
            raise HTTPException(409, "A funded draw is kept. Take the funding off first.")
        later = [x for x in draws.job_draws(db, p.id) if int(x.number or 0) > int(d.number or 0) and x.status in draws.COUNTED]
        if was in draws.COUNTED and later:
            raise HTTPException(409, f"Draw {later[0].number} came after this one and counts it as drawn. Void that one first.")
        d.status = "void"
        words = f"Draw {d.number} voided ({_dollars(asked)})"
    else:
        raise HTTPException(422, "That is not something a draw does.")
    d.modified_at = now_iso()
    _log_activity(db, project_id=p.id, entity_kind="draw", entity_id=d.id, type=f"draw_{act}", actor_email=me, detail=words[:500])
    db.commit()
    return {"ok": True, "id": d.id, "status": d.status}


@router.post("/draws/{draw_id}/status")
async def draw_status(body: StatusIn, ctx: dict = Depends(_edit_ctx)):
    """Submit a draft (it then counts as drawn), reopen a submitted one, mark
    it funded with the day and the amount the lender paid, take the funding
    off, or void it. Nothing is deleted."""
    await _entity_gate(ctx)
    return await asyncio.to_thread(_status, ctx, body)
