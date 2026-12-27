"""Operations > Revenue Management (Neil, Oct 20 2026): rent changes for
existing tenants. The calculation lives in `ops_revenue.py`; this is the door.

Managers and above, or an Operations grant at Full - tighter than the rest of
Operations (supervisors read the figures; only managers change rents).
Pushing to Cubby is locked behind the Operations "Push to Cubby" switch
(ops_cubby_push.py, OFF by default - Visesh, Oct 21 2026). While it is off the
push route refuses (403) and staff enter each new rent in Cubby by hand, or
import Cubby's Tenant rates file (Import File, Managers and above, any server),
then mark the row Entered in Cubby here. With it on, a Manager and above (by
tier, never a grant - Neil, 12/09/2026), on the production API only, pushes one
row, or the whole batch in groups (Push the Whole Batch), every row audited:
the lease is read live first, a row that must not go is HELD, and every send
is read back from Cubby (confirmed / mismatch / unknown -
ops_revenue_reconcile.py, which the 15-minute sync also runs). Check reads a
row back without sending. An unknown row never goes back to Pending by
itself: only Not Sent, pressed by a Manager at least 30 minutes after the
send, on a fresh read showing nothing, reopens it. A batch with a row in
Cubby or in an import file cannot be canceled, and such a row keeps its
lease out of every new batch whatever its own batch's status. Nothing here
emails a tenant (CLAUDE.md), and nothing changes a batch's status by itself.
"""
import asyncio
import re
import uuid
from datetime import date, datetime, timezone
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import cubby
import models
import ops_access
import ops_cubby_push
import ops_revenue as rev
import ops_revenue_reconcile as recon
from auth import get_current_user, require_level_or_module
from database import get_db

router = APIRouter(
    prefix="/facility-ops/revenue",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(3, "operations", "full")), Depends(ops_access.reached)],
)

# ── Facility rows ─────────────────────────────────────────────────────────────

def _facility_rows(facility_id: str):
    """(facility, raw rows) for one facility, from the synced Cubby tables. Blocking."""
    for fac, raw in cubby._rows():
        if fac["facilityId"] == facility_id:
            return fac, raw
    return None, None


def _history(db: Session, facility_id: str, today: date, fresh: bool = False):
    """What Nexus already did per lease: the last change it applied (for
    tenants Cubby has no lastRentChangeDate for), and the leases that may not
    go into a new batch ("pending"): every row of an open batch, a row of an
    Applied batch whose day is still ahead, and - whatever the batch's status,
    a canceled one included - a row in Cubby or in an import file
    (rev.IN_CUBBY_OR_FILE) until it is a confirmed change whose day has
    passed - and a withdrawn row (left out of an import file) until its old
    file is no longer watched (recon.watch_end). `fresh`: re-read rows this
    session already holds (the check under the create lock)."""
    C, B = models.OpsRevenueChange, models.OpsRevenueBatch
    last: dict[str, str] = {}
    pending: dict[str, dict] = {}
    q = (db.query(C, B).join(B, B.id == C.batch_id)
         .filter(C.facility_id == facility_id, C.status != "removed",
                 or_(B.status != "canceled", C.status.in_((*rev.IN_CUBBY_OR_FILE, "withdrawn")))))
    if fresh:
        q = q.populate_existing()
    today_s = today.isoformat()
    zone = None
    for c, b in q.all():
        if not c.lease_id:
            continue
        if c.status == "withdrawn":
            zone = zone or recon.facility_zone(db, facility_id)
            end = recon.watch_end(c, zone)
            if end is not None and today <= end:
                made = recon.local_day(c.pushed_at, zone)
                pending[c.lease_id] = {
                    "batchId": b.id, "status": b.status, "effective": b.effective_date or "",
                    "reason": (f"Left out of a Cubby import file on {recon.us(made)} - Nexus is watching that file "
                               f"until {recon.us(end)}")}
            continue
        eff = rev.change_day(c, b)
        if b.status == "canceled":
            if c.status in rev.DONE and eff and eff <= today_s:
                upcoming = False          # a change Cubby made and that took effect: the last increase
            else:
                upcoming = True
        else:
            upcoming = (b.status in rev.OPEN_BATCH or (b.status == "applied" and eff > today_s)
                        or (c.status in rev.IN_CUBBY_OR_FILE and c.status not in rev.DONE))
        if upcoming:
            pending[c.lease_id] = {"batchId": b.id, "status": b.status, "effective": eff}
        elif c.status in rev.IN_CUBBY and eff > last.get(c.lease_id, ""):
            last[c.lease_id] = eff
    return last, pending


async def _tenants(db: Session, facility_id: str):
    try:
        fac, raw = await asyncio.to_thread(_facility_rows, facility_id)
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=f"Cubby did not answer: {e.message}") from e
    if not fac:
        raise HTTPException(status_code=404, detail="Facility not found")

    def _build():
        last, pending = _history(db, facility_id, raw["today"])
        return rev.tenant_rows(raw, last, pending, recon.holds(db, facility_id))
    rows = await asyncio.to_thread(_build)
    return fac, raw["today"], rows


@router.get("/tenants")
async def tenants(facility_id: str, db: Session = Depends(get_db)):
    fac, today, rows = await _tenants(db, facility_id)
    return {
        "facilityId": facility_id, "facility": cubby._short(fac), "asOf": today.isoformat(),
        "tenants": rows, "unitTypes": sorted({t["unitType"] for t in rows}),
        "defaults": rev.DEFAULT_STRATEGY,
        "writeEnabled": await asyncio.to_thread(lambda: ops_cubby_push.status(db)["pushReady"]),
    }


# ── Strategies ────────────────────────────────────────────────────────────────

class StrategyBody(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    method: Literal["percent", "amount"] = "percent"
    increase_pct: float = Field(default=0, ge=0, le=100)
    increase_cents: int = Field(default=0, ge=0, le=1_000_000)
    cap_mode: Literal["street", "street_plus", "none"] = "street"
    cap_pct: float = Field(default=0, ge=0, le=100)
    round_dollar: bool = True
    min_months_in: int = Field(default=12, ge=0, le=240)
    min_months_since: int = Field(default=12, ge=0, le=240)
    skip_balance: bool = True
    notice_days: int = Field(default=rev.DEFAULT_NOTICE_DAYS, ge=1, le=rev.MAX_NOTICE_DAYS)


def _check_step(body: StrategyBody):
    if (body.method == "percent" and body.increase_pct <= 0) or (body.method == "amount" and body.increase_cents <= 0):
        raise HTTPException(status_code=422, detail="The increase must be more than zero")


def _apply(m, body: StrategyBody):
    m.name = body.name.strip()
    m.method = body.method
    m.increase_pct = body.increase_pct
    m.increase_cents = body.increase_cents
    m.cap_mode = body.cap_mode
    m.cap_pct = body.cap_pct
    m.round_dollar = body.round_dollar
    m.min_months_in = body.min_months_in
    m.min_months_since = body.min_months_since
    m.skip_balance = body.skip_balance
    m.notice_days = body.notice_days


def _strategy_from_body(body: StrategyBody) -> dict:
    m = models.OpsRevenueStrategy(id="", active=True)
    _apply(m, body)
    return rev.strategy_dict(m)


@router.get("/strategies")
def list_strategies(db: Session = Depends(get_db)):
    rows = (db.query(models.OpsRevenueStrategy).filter(models.OpsRevenueStrategy.active == True)  # noqa: E712
            .order_by(models.OpsRevenueStrategy.name).all())
    return {"strategies": [{**rev.strategy_dict(m), "summary": rev.describe(rev.strategy_dict(m))} for m in rows]}


@router.post("/strategies", status_code=201)
def create_strategy(body: StrategyBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _check_step(body)
    m = models.OpsRevenueStrategy(id=str(uuid.uuid4()), active=True, created_by=user["email"], created_at=rev.now_iso())
    _apply(m, body)
    db.add(m)
    db.commit()
    return rev.strategy_dict(m)


@router.put("/strategies/{sid}")
def update_strategy(sid: str, body: StrategyBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _check_step(body)
    m = db.get(models.OpsRevenueStrategy, sid)
    if not m or not m.active:
        raise HTTPException(status_code=404, detail="Strategy not found")
    _apply(m, body)
    m.updated_by, m.updated_at = user["email"], rev.now_iso()
    db.commit()
    return rev.strategy_dict(m)


@router.delete("/strategies/{sid}")
def archive_strategy(sid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Archived, not deleted: batches built from it keep its name and rule."""
    m = db.get(models.OpsRevenueStrategy, sid)
    if not m or not m.active:
        raise HTTPException(status_code=404, detail="Strategy not found")
    m.active = False
    m.updated_by, m.updated_at = user["email"], rev.now_iso()
    db.commit()
    return {"ok": True}


# ── Preview and batches ───────────────────────────────────────────────────────

class ScopeBody(BaseModel):
    type: Literal["unit_type", "tenants", "tenant"]
    unitType: Optional[str] = Field(default=None, max_length=200)
    keys: List[str] = Field(default_factory=list, max_length=2000)


class PlanBody(BaseModel):
    facility_id: str = Field(min_length=1, max_length=100)
    strategy_id: Optional[str] = None
    strategy: Optional[StrategyBody] = None      # an unsaved rule, to try before saving it
    scope: ScopeBody
    effective_date: str
    note: Optional[str] = Field(default="", max_length=2000)


async def _plan(body: PlanBody, db: Session):
    if body.strategy_id:
        m = await asyncio.to_thread(lambda: db.get(models.OpsRevenueStrategy, body.strategy_id))
        if not m or not m.active:
            raise HTTPException(status_code=404, detail="Strategy not found")
        strategy = rev.strategy_dict(m)
    elif body.strategy:
        _check_step(body.strategy)
        strategy = _strategy_from_body(body.strategy)
    else:
        raise HTTPException(status_code=422, detail="Choose a strategy")
    if body.scope.type == "tenant" and len(body.scope.keys) != 1:
        raise HTTPException(status_code=422, detail="Pick one tenant")
    if body.scope.type == "unit_type" and not (body.scope.unitType or "").strip():
        raise HTTPException(status_code=422, detail="Pick a unit type")
    fac, today, rows = await _tenants(db, body.facility_id)
    effective = rev._d(body.effective_date)
    if effective is None:
        raise HTTPException(status_code=422, detail="The effective date must be a real calendar date")
    first = rev.earliest_effective(today, strategy["noticeDays"])
    if effective < first:
        raise HTTPException(status_code=422, detail=(
            f"This strategy needs {strategy['noticeDays']} days of written notice, so the earliest effective date "
            f"is {rev.us_date(first.isoformat())}."))
    picked = rev.in_scope(rows, body.scope.model_dump())
    if not picked:
        raise HTTPException(status_code=422, detail="No current tenants match that choice")
    out = rev.preview(strategy, picked, effective)
    return fac, today, strategy, picked, effective, out


@router.post("/preview")
async def preview(body: PlanBody, db: Session = Depends(get_db)):
    """The proposed new rents and the revenue impact. Saves nothing."""
    fac, today, strategy, picked, effective, out = await _plan(body, db)
    return {**out, "strategy": {**strategy, "summary": rev.describe(strategy)},
            "effectiveDate": effective.isoformat(),
            "noticeDate": rev.notice_date(effective, strategy["noticeDays"]).isoformat(),
            "scopeLabel": rev.scope_label(body.scope.model_dump(), picked), "asOf": today.isoformat()}


def _audit(db, batch_id, actor, action, change_id="", **detail):
    db.add(models.OpsRevenueAudit(id=str(uuid.uuid4()), batch_id=batch_id, change_id=change_id, actor=actor,
                                  action=action, detail=detail, created_at=rev.now_iso()))


def _batch_out(db: Session, b, full: bool = False, user: dict | None = None, changes: list | None = None,
               push: dict | None = None) -> dict:
    """`changes` / `push`: already read by a list of batches, so forty of them
    are not eighty reads."""
    if changes is None:
        changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
                   .order_by(models.OpsRevenueChange.unit_name).all())
    live = [c for c in changes if c.status not in rev.OUT]
    monthly = sum((c.new_cents or 0) - (c.current_cents or 0) for c in live)
    counts: dict[str, int] = {}
    for c in changes:
        counts[c.status or "pending"] = counts.get(c.status or "pending", 0) + 1
    out = {
        "id": b.id, "facilityId": b.facility_id, "facility": b.facility_name, "strategyName": b.strategy_name,
        "strategy": b.strategy or {}, "scopeType": b.scope_type, "scopeLabel": b.scope_label,
        "effectiveDate": b.effective_date, "noticeDate": b.notice_date, "status": b.status, "note": b.note or "",
        "createdBy": b.created_by, "createdAt": b.created_at, "approvedBy": b.approved_by, "approvedAt": b.approved_at,
        "notifiedBy": b.notified_by, "notifiedAt": b.notified_at, "appliedBy": b.applied_by, "appliedAt": b.applied_at,
        "canceledBy": b.canceled_by, "canceledAt": b.canceled_at,
        "lettersPrintedAt": b.letters_printed_at or "", "lettersPrintedBy": b.letters_printed_by or "",
        "count": len(live), "monthlyIncrease": monthly, "annualIncrease": monthly * 12,
        "inCubby": sum(1 for c in live if c.status in rev.IN_CUBBY),
        "done": sum(1 for c in live if c.status in rev.DONE),
        "counts": counts,
    }
    # pushOn / writeConfigured / pushHere / pushReady (Oct 21 2026), and mayPush for the person (12/09/2026)
    out.update(push if push is not None else ops_cubby_push.status(db, user))
    out["mayPush"] = ops_cubby_push.may_push(user)
    if full:
        zone = recon.facility_zone(db, b.facility_id) if any(c.status == "withdrawn" for c in changes) else None
        out["changes"] = [{
            "id": c.id, "leaseId": c.lease_id, "tenant": c.tenant_name, "unit": c.unit_name, "unitType": c.unit_type,
            "moveIn": c.move_in_date, "lastIncrease": c.last_increase_date, "rent": c.current_cents,
            "street": c.street_cents, "newRent": c.new_cents, "increase": (c.new_cents or 0) - (c.current_cents or 0),
            "status": c.status, "cubbyChangeDate": c.cubby_change_date, "cubbyNoticeDate": c.cubby_notice_date,
            "cubbySeenDate": c.cubby_seen_date or "",
            "withdrawnUntil": _until(c, zone) if c.status == "withdrawn" else "",
            "pushedBy": c.pushed_by, "pushedAt": c.pushed_at, "pushDetail": c.push_detail,
            "checkedAt": c.checked_at or "", "statusLabel": rev.CHANGE_STATUS.get(c.status, c.status),
            "url": cubby._tenant_url(c.customer_id),
        } for c in changes]
        audit = (db.query(models.OpsRevenueAudit).filter(models.OpsRevenueAudit.batch_id == b.id)
                 .order_by(models.OpsRevenueAudit.created_at.desc()).all())
        out["audit"] = [{"actor": a.actor, "action": a.action, "changeId": a.change_id, "detail": a.detail or {},
                         "at": a.created_at} for a in audit]
    return out


def _until(c, zone) -> str:
    end = recon.watch_end(c, zone)
    return end.isoformat() if end else ""


@router.post("/batches", status_code=201)
async def create_batch(body: PlanBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Save the eligible rows of a preview as a Draft batch. The rows are
    recomputed here - the screen's numbers are never trusted."""
    fac, today, strategy, picked, effective, out = await _plan(body, db)
    ok = [r for r in out["rows"] if r["eligible"]]
    if not ok:
        raise HTTPException(status_code=422, detail="Nobody in that choice qualifies under this strategy")

    def _save():
        # One creation at a time per facility, and the leases checked again
        # under that lock: a double-click or a second tab never puts one
        # lease in two batches.
        _lock_facility(db, body.facility_id, user["email"])
        _, busy = _history(db, body.facility_id, today, fresh=True)
        clash = [r for r in ok if r["leaseId"] and r["leaseId"] in busy]
        if clash:
            db.rollback()
            units = ", ".join(r["unit"] for r in clash[:10]) + (" ..." if len(clash) > 10 else "")
            raise HTTPException(status_code=409, detail=(
                f"{len(clash)} tenant{'s' if len(clash) != 1 else ''} in this choice "
                f"{'are' if len(clash) != 1 else 'is'} already in another rent change batch (Unit {units}). "
                f"Nothing was saved. Look at the batches, then build this one again."))
        b = models.OpsRevenueBatch(
            id=str(uuid.uuid4()), facility_id=body.facility_id, facility_name=fac.get("name") or "",
            strategy_id=strategy.get("id") or "", strategy_name=strategy["name"],
            strategy={k: v for k, v in strategy.items() if k not in ("createdBy", "createdAt", "updatedBy", "updatedAt")},
            scope_type=body.scope.type, scope_label=rev.scope_label(body.scope.model_dump(), picked),
            effective_date=effective.isoformat(),
            notice_date=rev.notice_date(effective, strategy["noticeDays"]).isoformat(),
            status="draft", created_by=user["email"], created_at=rev.now_iso(), note=(body.note or "").strip())
        db.add(b)
        for r in ok:
            db.add(models.OpsRevenueChange(
                id=str(uuid.uuid4()), batch_id=b.id, facility_id=body.facility_id, lease_id=r["leaseId"],
                unit_id=r["unitId"], customer_id=r["customerId"], tenant_name=r["tenant"], unit_name=r["unit"],
                unit_type=r["unitType"], move_in_date=r["moveIn"], last_increase_date=r["lastIncrease"],
                current_cents=r["rent"], street_cents=r["street"], new_cents=r["newRent"], status="pending"))
        _audit(db, b.id, user["email"], "created", tenants=len(ok), monthlyIncrease=out["totals"]["monthlyIncrease"])
        db.commit()
        return _batch_out(db, b, full=True, user=user)
    return await asyncio.to_thread(_save)


LOCK_KEY = "ops_revenue_batch_lock:"


def _lock_facility(db: Session, facility_id: str, email: str) -> None:
    """Serialize batch creation for one facility: a nexus_settings row per
    facility, WRITTEN first thing in the creating transaction. The UPDATE
    takes the row lock on Postgres and the database write lock on SQLite, so
    a second creation waits here until the first commits - then reads its
    rows. The row is made once, in its own commit (a race on that insert is
    harmless: the loser's insert fails and the row is there)."""
    key = LOCK_KEY + facility_id
    if db.get(models.NexusSetting, key) is None:
        try:
            db.add(models.NexusSetting(key=key, value="", updated_by="", updated_at=""))
            db.commit()
        except IntegrityError:
            db.rollback()
    db.query(models.NexusSetting).filter(models.NexusSetting.key == key).update(
        {"updated_by": email, "updated_at": rev.now_iso()}, synchronize_session=False)


@router.get("/batches")
def list_batches(facility_id: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                 reached: dict = Depends(ops_access.reached)):
    q = db.query(models.OpsRevenueBatch)
    if reached["facilities"] is not None:
        q = q.filter(models.OpsRevenueBatch.facility_id.in_(reached["facilities"]))
    if facility_id:
        q = q.filter(models.OpsRevenueBatch.facility_id == facility_id)
    batches = q.order_by(models.OpsRevenueBatch.created_at.desc()).limit(200).all()
    C = models.OpsRevenueChange
    rows: dict[str, list] = {b.id: [] for b in batches}
    if rows:
        for c in db.query(C).filter(C.batch_id.in_(list(rows))).order_by(C.unit_name).all():
            rows[c.batch_id].append(c)
    push = ops_cubby_push.status(db, user)
    return {"batches": [_batch_out(db, b, user=user, changes=rows[b.id], push=push) for b in batches]}


def _get_batch(db: Session, bid: str, lock: bool = False):
    q = db.query(models.OpsRevenueBatch).filter(models.OpsRevenueBatch.id == bid)
    # populate_existing on a locked read: see what another request committed.
    b = (q.with_for_update().populate_existing() if lock else q).first()
    if not b:
        raise HTTPException(status_code=404, detail="Batch not found")
    return b


@router.get("/batches/{bid}")
def get_batch(bid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _batch_out(db, _get_batch(db, bid), full=True, user=user)


class StatusBody(BaseModel):
    status: Literal["approved", "notified", "applied", "canceled"]
    note: Optional[str] = Field(default="", max_length=2000)


@router.post("/batches/{bid}/status")
def set_status(bid: str, body: StatusBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    b = _get_batch(db, bid, lock=True)
    if b.status not in rev.NEXT[body.status]:
        raise HTTPException(status_code=409, detail=f"A {b.status.title()} batch cannot be marked {body.status.title()}")
    live = [c for c in db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id).all()
            if c.status not in rev.OUT]
    if body.status == "approved":
        if not live:
            raise HTTPException(status_code=409, detail="Every tenant was removed from this batch")
        today = recon.facility_today(recon.facility_zone(db, b.facility_id))
        days = int((b.strategy or {}).get("noticeDays") or rev.DEFAULT_NOTICE_DAYS)
        if rev._d(b.effective_date) < rev.earliest_effective(today, days):
            raise HTTPException(status_code=409, detail=(
                f"The effective date no longer leaves {days} days of notice. Cancel this batch and build a new one "
                f"with a later date."))
    if body.status == "notified":
        _notice_still_fits(db, b, live)
    if body.status == "canceled":
        # A canceled batch must never leave a change behind in Cubby, or in
        # an import file on someone's computer, that nobody tracks.
        busy = [c for c in live if c.status in rev.IN_CUBBY_OR_FILE]
        if busy:
            n = len(busy)
            raise HTTPException(status_code=409, detail=(
                f"{n} change{'s' if n != 1 else ''} {'are' if n != 1 else 'is'} in Cubby or in a Cubby import file - "
                f"{'they' if n != 1 else 'it'} must be checked first, so this batch is not canceled. Press Check on "
                f"each one; a change Cubby holds stays in this batch until the batch is Applied, one that is wrong in "
                f"Cubby is fixed there and marked Entered in Cubby, and one marked Entered in Cubby by mistake is "
                f"put back with Not Entered."))
    if body.status == "applied":
        # Applied only when Cubby holds every row: confirmed from Cubby's own
        # copy, or typed there by hand (12/09/2026). Nothing sets it by itself.
        missing = [c for c in live if c.status not in rev.DONE]
        if missing:
            raise HTTPException(status_code=409, detail=(
                f"{len(missing)} change(s) are not in Cubby yet: each one must be confirmed from Cubby or marked "
                f"Entered in Cubby before the batch is Applied."))
    stamp = rev.now_iso()
    b.status = body.status
    setattr(b, f"{body.status}_by", user["email"])
    setattr(b, f"{body.status}_at", stamp)
    if body.note:
        b.note = ((b.note or "") + f"\n{body.status.title()}: {body.note.strip()}").strip()
    _audit(db, b.id, user["email"], body.status, note=(body.note or "").strip())
    db.commit()
    return _batch_out(db, b, full=True, user=user)


def _notice_still_fits(db: Session, b, live: list) -> None:
    """Mark Notified says the tenants were given notice - on the day their
    letters were printed here, else today. Refused when that leaves fewer
    days than the batch promises (12/27/2026: a batch for 12/01 printed on
    11/24 went to Cubby with 7 days of notice)."""
    zone, today = _zone_today(db, b)
    told = recon.Notices(db, b, zone)
    skip = recon.not_to_tell(db, b, live, today)
    rows = [c for c in rev.letter_rows(live) if c.id not in skip]
    if told.printed:
        rows = [c for c in rows if c.id in told.printed]
    if any(recon.short_notice(b, c, told.day(c) or today) for c in rows):
        raise HTTPException(status_code=409, detail=_too_late(b))


def _too_late(b) -> str:
    days = recon.notice_days(b)
    return (f"The last day to give {days} days of notice for {rev.us_date(b.effective_date)} was "
            f"{rev.us_date(b.notice_date)}. Cancel this batch and build a new one with a later date, or push it to "
            f"Cubby first and print the letters with the date Cubby gives.")


def _get_change(db: Session, b, cid: str, lock: bool = False):
    q = db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.id == cid,
                                                 models.OpsRevenueChange.batch_id == b.id)
    # populate_existing: a locked re-read must see what another request just
    # committed, not the copy this session loaded earlier - without it a row
    # pushed a moment ago still reads "pending" and would be pushed twice.
    c = (q.with_for_update().populate_existing() if lock else q).first()
    if not c:
        raise HTTPException(status_code=404, detail="Change not found")
    return c


@router.delete("/batches/{bid}/changes/{cid}")
def remove_change(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take one tenant out of a Draft batch."""
    b = _get_batch(db, bid, lock=True)
    if b.status != "draft":
        raise HTTPException(status_code=409, detail="Only a Draft batch can be edited")
    c = _get_change(db, b, cid, lock=True)
    c.status = "removed"
    _audit(db, b.id, user["email"], "removed", change_id=c.id, unit=c.unit_name)
    db.commit()
    return _batch_out(db, b, full=True, user=user)


class PushBody(BaseModel):
    # Kept so an older screen's body still validates; ignored (Neil,
    # 12/09/2026): Cubby's date is used whenever it is not earlier than the
    # floor, and a row whose date is earlier is HELD - there is no prompt.
    use_cubby_date: bool = False


PUSH_ALL_MAX = 25   # tenants a request; the screen sends a big batch in groups of this size
NO_LEASE = "Cubby has no lease for this unit, so nothing was sent. Enter the change in Cubby by hand."
NOT_SENT_YET = "Nothing has been sent to Cubby for this change yet, so there is nothing to check."
CHECK_FIRST = ("Nexus sent this change to Cubby and has not read it back yet. Press Check first, so it is never "
               "entered twice.")


def _result(c_or_id, status: str, message: str = "") -> dict:
    """One row's outcome, the shape every push / check answer uses."""
    if isinstance(c_or_id, str):
        return {"id": c_or_id, "status": status, "message": message, "cubbyDate": "", "cubbyNoticeDate": ""}
    c = c_or_id
    # cubbyDate: the date Nexus sent, else (an import-file row) the date Cubby shows.
    return {"id": c.id, "status": status, "message": message if message else (c.push_detail or ""),
            "cubbyDate": c.cubby_change_date or c.cubby_seen_date or "", "cubbyNoticeDate": c.cubby_notice_date or ""}


def _why_not_pushable(c) -> str:
    """Why this row is not sent (or re-read) by a push, or "" when it is."""
    if c.status in recon.PUSHABLE or c.status == "unknown":
        return ""
    if c.status == "removed":
        return "This tenant was removed from the batch"
    if c.status == "withdrawn":
        return "This tenant was left out of the batch. Nexus is watching the old import file - it is never sent."
    if c.status == "entered":
        return "This change was entered in Cubby by hand"
    if c.status == "in_file":
        return "This change is in a Tenant rates import file. Import the file in Cubby, or press Check."
    if c.status == "confirmed":
        return "This change is already confirmed in Cubby"
    if c.status == "pushed":
        return "This change was already sent to Cubby. Press Check to read it back - it is never sent twice."
    if c.status == "mismatch":
        return ("This change was already sent and does not match Cubby. Check it in Cubby, then mark it Entered "
                "in Cubby - it is never sent twice.")
    return f"A change that is {c.status} cannot be pushed"


def _zone_today(db: Session, b):
    zone = recon.facility_zone(db, b.facility_id)
    return zone, recon.facility_today(zone)


def _relock(db: Session, bid: str, cid: str, prev_status: str, prev_stamp: str, batch_ok=("approved", "notified")):
    """(batch, row) re-read under their locks, or (batch, None) when the row
    changed since it was looked at (another person, the sync) or the batch is
    no longer open - then nothing may be written for it."""
    b = _get_batch(db, bid, lock=True)
    c = (db.query(models.OpsRevenueChange)
         .filter(models.OpsRevenueChange.id == cid, models.OpsRevenueChange.batch_id == bid)
         .with_for_update().populate_existing().first())
    if c is None or (batch_ok and b.status not in batch_ok):
        return b, None
    ok = prev_status if isinstance(prev_status, tuple) else (prev_status,)
    if c.status not in ok or (c.pushed_at or "") != (prev_stamp or ""):
        return b, None
    return b, c


def _changed_meanwhile(cid: str, b) -> dict:
    if b.status not in ("approved", "notified"):
        return _result(cid, "skipped", f"The batch is {b.status.title()} now, so nothing was sent")
    return _result(cid, "skipped", "Someone changed this row a moment ago, so nothing was sent. Look at it again.")


def _hold(db: Session, b, c, email: str, words: str) -> dict:
    c.status, c.push_detail = "held", words[:500]
    recon.audit(db, b.id, email, "push_held", change_id=c.id, unit=c.unit_name, reason=words[:500])
    return _result(c, "held", words)


def _reread(db: Session, bid: str, ids: list, live: dict, email: str, action: str) -> dict:
    """Read rows back from `live` (Cubby's leases, just read): sent, unknown
    and in-file rows confirm or flag - an unknown row Cubby shows nothing for
    stays unknown (never pending from here). Each row re-locked and checked
    unchanged first. {id: result}."""
    out = {}
    for cid, prev, stamp in ids:
        b, c = _relock(db, bid, cid, prev, stamp, batch_ok=None)
        if c is None:
            db.commit()
            out[cid] = _result(cid, "skipped", "Someone changed this row a moment ago. Look at it again.")
            continue
        zone, today = _zone_today(db, b)
        status, words, seen, notice = recon.read_back(c, live.get(c.lease_id), recon.row_floor(b, c, today, zone),
                                                      today, prev, zone=zone, letters=recon.letters_date(db, b, c))
        recon.record(c, status, words, seen, notice, rev.now_iso())
        recon.audit(db, b.id, email, action, change_id=c.id, unit=c.unit_name, was=prev, now=status, detail=words)
        if prev == "mismatch" and status != "mismatch":
            recon.settle_mismatch(db, b.id)
        db.commit()
        out[cid] = _result(c, status, words)
    return out


def _push_rows(db: Session, bid: str, ids: list, email: str) -> list:
    """The one push: for each row - read Cubby's lease LIVE (one read for the
    request), hold what must not go, take Cubby's next possible date and its
    own notice date when they clear the floor, send ONE lease per call, then
    read every sent lease back (one read) and record confirmed or mismatch.
    No lock is held across a Cubby call: a row is claimed ("pushed", stamped)
    under its lock and committed BEFORE its send, so a second request, a
    crash or the sync can never send it again. A send with no answer is
    "unknown" - read before anything else, never resent."""
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before pushing changes to Cubby")
    facility_id = b.facility_id
    rows = {c.id: c for c in db.query(models.OpsRevenueChange)       # the batch, then its rows by id
            .filter(models.OpsRevenueChange.batch_id == bid, models.OpsRevenueChange.id.in_(ids))
            .order_by(models.OpsRevenueChange.id).with_for_update().populate_existing().all()}
    results: dict[str, dict] = {}
    plan = []                                    # (id, status, pushed_at, lease id)
    for i in ids:
        c = rows.get(i)
        why = "This change is not in this batch" if c is None else _why_not_pushable(c)
        if why:
            results[i] = _result(i, "skipped", why)
        elif not c.lease_id:
            results[i] = _hold(db, b, c, email, NO_LEASE)
        else:
            plan.append((c.id, c.status, c.pushed_at or "", c.lease_id))
    db.commit()                                  # the locks go before Cubby is called
    if plan:
        try:
            live = ops_cubby_push.read_leases(facility_id, [p[3] for p in plan])
        except cubby.CubbyError as e:
            raise HTTPException(status_code=424, detail=(
                f"Cubby did not answer the live check, so nothing was sent: {e.message}")[:500]) from e
        # Rows that got no answer before: READ, never send.
        results.update(_reread(db, bid, [(p[0], p[1], p[2]) for p in plan if p[1] == "unknown"], live, email,
                               "rechecked"))
        go = []
        on_hold = recon.holds(db, facility_id)
        for cid, prev, stamp, lease_id in (p for p in plan if p[1] != "unknown"):
            b, c = _relock(db, bid, cid, prev, stamp)
            if c is None:
                results[cid] = _changed_meanwhile(cid, b)
            else:
                why = (f"{rev.hold_words(on_hold[lease_id])}, so nothing was sent." if lease_id in on_hold
                       else recon.live_problem(c, live.get(lease_id), _zone_today(db, b)[1]))
                if why:
                    results[cid] = _hold(db, b, c, email, why)
                else:
                    go.append((cid, prev, stamp, lease_id))
            db.commit()
        _send(db, bid, go, email, results)
    return [results[i] for i in ids if i in results]


def _send(db: Session, bid: str, go: list, email: str, results: dict) -> None:
    if not go:
        return
    try:
        scheds = ops_cubby_push.rent_change_schedules(db, [p[3] for p in go])
    except ops_cubby_push.PushOff as e:
        for p in go:
            results[p[0]] = _result(p[0], "skipped", f"{e} Nothing was sent.")
        return
    except cubby.CubbyError as e:
        for p in go:
            results[p[0]] = _result(p[0], "skipped", (
                f"Cubby did not give a rent change date, so nothing was sent: {e.message}")[:500])
        return
    sent = []                                    # (id, claim stamp)
    stop = ""
    for cid, prev, stamp, lease_id in go:
        if stop:
            results[cid] = _result(cid, "skipped", stop)
            continue
        b, c = _relock(db, bid, cid, prev, stamp)
        if c is None:
            results[cid] = _changed_meanwhile(cid, b)
            db.commit()
            continue
        zone, today = _zone_today(db, b)
        days = recon.notice_days(b)
        floor = recon.floor_for(b, today)
        sched = scheds.get(lease_id)
        # Once this tenant's letter is out, Cubby's date must be its date.
        told = recon.Notices(db, b, zone)
        why = recon.schedule_problem(sched, floor, today, days, rev.CUBBY_SENDS_NOTICE, exact=told.date(c),
                                     noticed=told.day(c))
        if why:
            results[cid] = _hold(db, b, c, email, why)
            db.commit()
            continue
        when = ops_cubby_push.day(sched["rentChangeDate"])
        notice = ops_cubby_push.day(sched["noticeDate"])
        before = (c.status, c.push_detail, c.cubby_change_date, c.cubby_notice_date, c.pushed_by, c.pushed_at)
        claim = rev.now_iso()
        c.status, c.push_detail = "pushed", "Sent to Cubby; reading it back."
        c.cubby_change_date, c.cubby_notice_date = when, notice
        c.pushed_by, c.pushed_at = email, claim
        recon.audit(db, b.id, email, "pushed", change_id=c.id, unit=c.unit_name, leaseId=c.lease_id,
                    fromCents=c.current_cents, toCents=c.new_cents, rentChangeDate=when, noticeDate=notice)
        db.commit()                              # claimed: never sent twice, whatever happens next
        lease, new_cents = c.lease_id, int(c.new_cents or 0)
        try:
            ops_cubby_push.change_rent(db, lease, new_cents, when, notice)
        except ops_cubby_push.PushOff as e:
            # Refused before any HTTP (the switch went off): put the row back.
            b, c = _relock(db, bid, cid, "pushed", claim, batch_ok=None)
            if c is not None:
                c.status, c.push_detail, c.cubby_change_date, c.cubby_notice_date, c.pushed_by, c.pushed_at = before
                recon.audit(db, b.id, email, "push_failed", change_id=c.id, unit=c.unit_name, error=str(e)[:500])
            db.commit()
            stop = f"{e} Nothing was sent."
            results[cid] = _result(cid, "skipped", stop)
            continue
        except cubby.CubbyError as e:
            b, c = _relock(db, bid, cid, "pushed", claim, batch_ok=None)
            if ops_cubby_push.unknown(e):
                words = (f"Cubby did not answer ({e.message}). The change may have landed, so it is never sent "
                         f"again: press Check to read it from Cubby.")[:500]
                if c is not None:
                    c.status, c.push_detail = "unknown", words
                    recon.audit(db, b.id, email, "push_unknown", change_id=c.id, unit=c.unit_name, error=e.message[:500])
                results[cid] = _result(c if c is not None else cid, "unknown", words)
            else:
                words = f"Cubby refused the change: {e.message}"[:500]
                if c is not None:
                    c.status, c.push_detail = "failed", words
                    c.cubby_change_date, c.cubby_notice_date = before[2], before[3]
                    c.pushed_by, c.pushed_at = before[4], before[5]
                    recon.audit(db, b.id, email, "push_failed", change_id=c.id, unit=c.unit_name, error=words)
                results[cid] = _result(c if c is not None else cid, "failed", words)
            db.commit()
            continue
        except Exception as e:  # noqa: BLE001 - anything else after the claim: it may have landed
            b, c = _relock(db, bid, cid, "pushed", claim, batch_ok=None)
            words = (f"Nexus lost track of Cubby's answer ({type(e).__name__}). The change may have landed, so it is "
                     f"never sent again: press Check to read it from Cubby.")
            if c is not None:
                c.status, c.push_detail = "unknown", words
                recon.audit(db, b.id, email, "push_unknown", change_id=c.id, unit=c.unit_name, error=type(e).__name__)
            db.commit()
            results[cid] = _result(c if c is not None else cid, "unknown", words)
            continue
        sent.append((cid, claim, lease))
        results[cid] = _result(cid, "pushed", "Sent to Cubby; reading it back.")
    if not sent:
        return
    b = _get_batch(db, bid)
    try:
        back = ops_cubby_push.read_leases(b.facility_id, [s[2] for s in sent])
    except cubby.CubbyError as e:
        words = (f"Sent to Cubby, but reading it back did not work ({e.message}). Press Check to confirm it - it is "
                 f"never sent twice.")[:500]
        for cid, claim, _lease in sent:
            b, c = _relock(db, bid, cid, "pushed", claim, batch_ok=None)
            if c is not None:
                c.push_detail = words
            db.commit()
            results[cid] = _result(c if c is not None else cid, "pushed", words)
        return
    for cid, claim, _lease in sent:
        # A Check pressed while the send was on its way may have read it too soon.
        b, c = _relock(db, bid, cid, ("pushed", "mismatch"), claim, batch_ok=None)
        if c is None:
            db.commit()
            continue                             # changed by someone else meanwhile
        zone, today = _zone_today(db, b)
        status, words, seen, notice = recon.read_back(c, back.get(c.lease_id), recon.row_floor(b, c, today, zone),
                                                      today, "pushed", zone=zone, letters=recon.letters_date(db, b, c))
        recon.record(c, status, words, seen, notice, rev.now_iso())
        recon.audit(db, b.id, c.pushed_by or "", status, change_id=c.id, unit=c.unit_name, detail=words)
        db.commit()
        results[cid] = _result(c, status, words)


@router.post("/batches/{bid}/changes/{cid}/push")
def push_change(bid: str, cid: str, body: PushBody = PushBody(), user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Schedule ONE tenant's new rent in Cubby (leases/change-rents). Managers
    and above, the Push to Cubby switch on, the production API only - else
    refused (403/503) with nothing sent. Reads the lease live first and HOLDS
    it (nothing sent) when it moved out, its rent changed, a change is
    already scheduled, or Cubby's next possible date is earlier than the
    floor; otherwise sends Cubby's date and Cubby's own notice date, then
    reads it back. A row that got no answer before is READ, never resent.
    200 {"result": {...}, "batch": {...}} - a held, failed, unknown or
    mismatch row is a 200 with that status."""
    ops_cubby_push.require_push(db, user)
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before pushing changes to Cubby")
    c = _get_change(db, b, cid, lock=True)
    why = _why_not_pushable(c)
    if why:
        raise HTTPException(status_code=409, detail=why)
    db.commit()
    got = _push_rows(db, bid, [cid], user["email"])
    b = _get_batch(db, bid)
    return {"result": got[0], "batch": _batch_out(db, b, full=True, user=user)}


class PushAllBody(BaseModel):
    change_ids: List[str] = Field(min_length=1, max_length=PUSH_ALL_MAX)
    use_cubby_date: bool = False   # accepted, ignored (see PushBody)


@router.post("/batches/{bid}/push")
def push_batch(bid: str, body: PushAllBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Push the Whole Batch (Neil, 12/09/2026): up to PUSH_ALL_MAX tenants a
    request - the screen sends a bigger batch in groups. The same rules as
    one tenant, with ONE live read of the facility's leases, ONE read of
    Cubby's next possible dates and ONE read-back for the group, and one
    change-rents call per lease, each row claimed and committed by itself.
    A row that is not pushable (already sent, entered, removed...) comes back
    "skipped" with the reason - never sent twice."""
    ops_cubby_push.require_push(db, user)
    ids = list(dict.fromkeys(body.change_ids))
    results = _push_rows(db, bid, ids, user["email"])
    b = _get_batch(db, bid)
    n: dict[str, int] = {}
    for r in results:
        n[r["status"]] = n.get(r["status"], 0) + 1
    recon.audit(db, b.id, user["email"], "pushed_group", **n)
    db.commit()
    print(f"[ops-revenue] push batch {b.id}: " + (", ".join(f"{v} {k}" for k, v in sorted(n.items())) or "nothing"))
    return {"results": results, "batch": _batch_out(db, b, full=True, user=user)}


@router.post("/batches/{bid}/changes/{cid}/check")
def check_change(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Read ONE row back from Cubby without sending anything: a sent, unknown,
    mismatched, in-file or confirmed row is confirmed or flagged. An unknown
    row Cubby shows nothing for STAYS unknown (Cubby may still be finishing
    it) - Not Sent is the only way back to Pending. A read, so it needs a
    Manager and above and Cubby connected - not the Push to Cubby switch,
    and it works on any server."""
    if not ops_cubby_push.may_push(user):
        raise HTTPException(status_code=403, detail=ops_cubby_push.NOT_MANAGER)
    if not cubby.configured():
        raise HTTPException(status_code=503, detail="Cubby is not connected on this server, so Nexus cannot read it.")
    b = _get_batch(db, bid, lock=True)
    c = _get_change(db, b, cid, lock=True)
    if c.status not in recon.CHECKABLE:
        raise HTTPException(status_code=409, detail=NOT_SENT_YET if c.status in recon.PUSHABLE else
                            f"A change that is {rev.CHANGE_STATUS.get(c.status, c.status)} has nothing to check")
    if not c.lease_id:
        raise HTTPException(status_code=409, detail="Cubby has no lease for this unit to read")
    snap = (c.id, c.status, c.pushed_at or "")
    lease_id, facility_id = c.lease_id, b.facility_id
    db.commit()
    try:
        live = ops_cubby_push.read_leases(facility_id, [lease_id])
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=f"Cubby did not answer, so nothing changed: {e.message}"[:500]) from e
    got = _reread(db, bid, [snap], live, user["email"], "checked")
    b = _get_batch(db, bid)
    return {"result": got[cid], "batch": _batch_out(db, b, full=True, user=user)}


def _check_ready(user: dict) -> None:
    if not ops_cubby_push.may_push(user):
        raise HTTPException(status_code=403, detail=ops_cubby_push.NOT_MANAGER)
    if not cubby.configured():
        raise HTTPException(status_code=503, detail="Cubby is not connected on this server, so Nexus cannot read it.")


@router.post("/batches/{bid}/changes/{cid}/not-sent")
def mark_not_sent(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A person says an unknown row never landed (12/09/2026): the only way an
    unknown row goes back to Pending. A Manager and above (may_push), Cubby
    connected; a read, so not behind the Push to Cubby switch. Only on an
    unknown row, and only NOT_SENT_WAIT (30 minutes) after it was sent.
    Nexus reads Cubby FRESH here itself: only when Cubby still shows no
    scheduled change and the rent unchanged does the row go back to Pending
    (audited: who and when); otherwise it is confirmed or flagged as the
    read says. 200 {"result": {...}, "batch": {...}} like Check."""
    _check_ready(user)
    b = _get_batch(db, bid, lock=True)
    c = _get_change(db, b, cid, lock=True)
    if c.status != "unknown":
        raise HTTPException(status_code=409, detail=(
            "Only a change Nexus sent without an answer from Cubby can be marked Not Sent. This one is "
            f"{rev.CHANGE_STATUS.get(c.status, c.status)}."))
    if not c.lease_id:
        raise HTTPException(status_code=409, detail="Cubby has no lease for this unit to read")
    zone, _ = _zone_today(db, b)
    sent_at = recon._parse(c.pushed_at)
    now = recon._parse(rev.now_iso()) or datetime.now(timezone.utc)
    if sent_at is None or now - sent_at < recon.NOT_SENT_WAIT:
        after = recon.us_time((sent_at + recon.NOT_SENT_WAIT).isoformat(), zone) if sent_at else ""
        raise HTTPException(status_code=409, detail=(
            "Cubby may still be finishing this change. Press Check, and mark it Not Sent "
            + (f"after {after}, " if after else "")
            + "30 minutes after it was sent, only if Cubby still shows nothing."))
    snap = (c.id, c.status, c.pushed_at or "")
    lease_id, facility_id = c.lease_id, b.facility_id
    db.commit()
    try:
        live = ops_cubby_push.read_leases(facility_id, [lease_id])
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=f"Cubby did not answer, so nothing changed: {e.message}"[:500]) from e
    b, c = _relock(db, bid, cid, snap[1], snap[2], batch_ok=None)
    if c is None:
        db.commit()
        return {"result": _result(cid, "skipped", "Someone changed this row a moment ago. Look at it again."),
                "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}
    lease = live.get(lease_id)
    email, stamp = user["email"], rev.now_iso()
    nothing = (lease is not None and recon.nothing_scheduled(lease, recon.facility_today(zone))
               and recon._int(lease.get("monthlyRentalAmount")) == int(c.current_cents or 0))
    if nothing:
        who = user.get("name") or email
        words = (f"Marked Not Sent by {who} on {recon.us_time(stamp, zone)}: Cubby showed no rent change and the rent "
                 f"unchanged. It may be pushed again - the live check runs first.")
        recon.record(c, "pending", words, "", "", stamp)
        recon.audit(db, b.id, email, "marked_not_sent", change_id=c.id, unit=c.unit_name, was="unknown",
                    sentAt=snap[2], at=stamp)
        status = "pending"
    else:
        today = recon.facility_today(zone)
        status, words, seen, notice = recon.read_back(c, lease, recon.row_floor(b, c, today, zone), today, "unknown",
                                                      zone=zone, letters=recon.letters_date(db, b, c))
        recon.record(c, status, words, seen, notice, stamp)
        recon.audit(db, b.id, email, "checked", change_id=c.id, unit=c.unit_name, was="unknown", now=status,
                    detail=words)
    db.commit()
    out = _result(c, status, words)
    return {"result": out, "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}


class LeaveOutBody(BaseModel):
    reason: Optional[str] = Field(default="", max_length=500)


LEAVE_OUT_NEVER = {
    "pushed": "This change was sent to Cubby. Press Check - a change Nexus sent is never left out.",
    "unknown": ("This change was sent to Cubby without an answer. Press Check, or mark it Not Sent once it has "
                "stayed missing - it is never left out."),
    "mismatch": ("Cubby holds something for this change. Fix it in Cubby and mark it Entered in Cubby - it is never "
                 "left out."),
    "confirmed": "Cubby holds this change, so it stays in the batch.",
    "entered": "This change was entered in Cubby by hand, so it stays in the batch.",
    "removed": "This tenant is already out of the batch.",
    "withdrawn": "This tenant is already out of the batch.",
}


@router.post("/batches/{bid}/changes/{cid}/leave-out")
def leave_out(bid: str, cid: str, body: LeaveOutBody = LeaveOutBody(), user: dict = Depends(get_current_user),
              db: Session = Depends(get_db)):
    """Take one tenant out of an Approved or Notified batch, so a batch never
    gets stuck (12/09/2026): it can be neither canceled while a row is in
    Cubby or in a file, nor Applied while a row is not in Cubby. A Manager
    and above (may_push); not behind the Push to Cubby switch. A pending,
    held or failed row (nothing in Cubby from us) becomes "removed" at once
    (it frees the lease and no longer counts toward Applied). An in-file row
    is read FRESH from Cubby first: when Cubby already shows the file's
    amount (scheduled or in effect) it is recorded as the read says;
    otherwise - whatever else the read shows, so a batch is never stuck - it
    becomes "withdrawn": out of the batch, but its old file may still be
    imported, so the sync keeps watching the lease until recon.watch_end and
    the lease stays out of new batches until then. Never a row Nexus sent,
    Cubby holds or a person entered. Audited "left_out" with who, when and
    the reason. 200 {"result", "batch"}."""
    if not ops_cubby_push.may_push(user):
        raise HTTPException(status_code=403, detail=ops_cubby_push.NOT_MANAGER)
    email, reason = user["email"], (body.reason or "").strip()
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail=(
            "Only an Approved or Notified batch has tenants to leave out. In a Draft batch, remove the tenant."))
    c = _get_change(db, b, cid, lock=True)
    if c.status in LEAVE_OUT_NEVER:
        raise HTTPException(status_code=409, detail=LEAVE_OUT_NEVER[c.status])
    zone, today = _zone_today(db, b)

    def _remove(words: str, to: str = "removed", **more) -> dict:
        was = c.status
        c.status, c.push_detail = to, words[:500]
        recon.audit(db, b.id, email, "left_out", change_id=c.id, unit=c.unit_name, was=was, now=to, reason=reason,
                    at=rev.now_iso(), **more)
        db.commit()
        return {"result": _result(c, to, words), "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}

    if c.status in recon.PUSHABLE:
        stamp = rev.now_iso()
        return _remove(f"Left out by {user.get('name') or email} on {recon.us_time(stamp, zone)}"
                       + (f": {reason}" if reason else "."))
    if c.status != "in_file":
        raise HTTPException(status_code=409, detail=f"A change that is {c.status} cannot be left out")
    if not cubby.configured():
        raise HTTPException(status_code=503, detail=(
            "Cubby is not connected on this server, so Nexus cannot check this lease before leaving it out."))
    if not c.lease_id:
        raise HTTPException(status_code=409, detail="Cubby has no lease for this unit to read")
    snap = (c.status, c.pushed_at or "")
    lease_id, facility_id = c.lease_id, b.facility_id
    db.commit()
    try:
        live = ops_cubby_push.read_leases(facility_id, [lease_id])
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=f"Cubby did not answer, so nothing changed: {e.message}"[:500]) from e
    b, c = _relock(db, bid, cid, snap[0], snap[1])
    if c is None:
        db.commit()
        return {"result": _result(cid, "skipped", "Someone changed this row a moment ago. Look at it again."),
                "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}
    zone, today = _zone_today(db, b)
    lease = live.get(lease_id)
    stamp = rev.now_iso()
    if recon.shows_file_amount(c, lease):
        # The file already landed: what Cubby holds is recorded, nothing left out.
        status, words, seen, notice = recon.read_back(c, lease, recon.row_floor(b, c, today, zone), today, "in_file",
                                                      zone=zone, letters=recon.letters_date(db, b, c))
        recon.record(c, status, words, seen, notice, stamp)
        recon.audit(db, b.id, email, "checked", change_id=c.id, unit=c.unit_name, was="in_file", now=status,
                    detail=words)
        db.commit()
        return {"result": _result(c, status, words), "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}
    made, end = recon.local_day(c.pushed_at, zone), recon.watch_end(c, zone)
    c.checked_at = stamp
    return _remove(
        f"Left out by {user.get('name') or email} on {recon.us_time(stamp, zone)}. Cubby showed "
        f"{recon.what_cubby_showed(lease, today)}. Throw away the import file from "
        f"{recon.us(made) if made else 'earlier'} or delete this tenant's row from it - Nexus keeps watching this "
        f"lease until {recon.us(end) if end else 'the file is old'}." + (f" Reason: {reason}" if reason else ""),
        to="withdrawn", watchUntil=end.isoformat() if end else "")


IMPORT_NOT_HERE = "Only the production Nexus makes Cubby import files - a file made here would never be confirmed."


class ImportFileBody(BaseModel):
    change_ids: Optional[List[str]] = Field(default=None, max_length=2000)


def _slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    return s or "facility"


@router.post("/batches/{bid}/import-file")
def import_file(bid: str, body: ImportFileBody = ImportFileBody(), user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Cubby's "Tenant rates" import file for this batch's rows waiting for
    Cubby (Pending, or In the Import File again when downloaded again). Sends
    NOTHING to Cubby, so it needs a Manager and above but not the Push to
    Cubby switch, and works on any server. Each lease is read LIVE first:
    a lease that moved out, whose rent changed or that already has a change
    scheduled is HELD and left out. Rows in the file become In the Import
    File. Cubby's import has no date column - Cubby uses the lease's ECRI
    plan and notice rules - so the 15-minute sync's read-back
    (ops_revenue_reconcile) is what confirms the date and the amount, and
    flags a date earlier than the floor (the batch's effective date and the
    strategy's notice days from the day the file was downloaded) - or, once
    the batch was Notified, any date but the letters' date. Production only,
    like the push (12/09/2026): only production's sync confirms a file.
    Downloaded again, a row already in a file whose live check now fails
    STAYS In the Import File with a note (the earlier file is on someone's
    computer) - it is never held or pushable from there."""
    if not ops_cubby_push.may_push(user):
        raise HTTPException(status_code=403, detail=ops_cubby_push.NOT_MANAGER)
    if not ops_cubby_push.writes_allowed_here():
        raise HTTPException(status_code=403, detail=IMPORT_NOT_HERE)
    if not cubby.configured():
        raise HTTPException(status_code=503, detail=(
            "Cubby is not connected on this server, so Nexus cannot check each lease before the file is made."))
    email = user["email"]
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before making the Cubby import file")
    q = db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == bid,
                                                 models.OpsRevenueChange.status.in_(("pending", "in_file")))
    if body.change_ids is not None:
        q = q.filter(models.OpsRevenueChange.id.in_(list(dict.fromkeys(body.change_ids))))
    rows = q.order_by(models.OpsRevenueChange.id).with_for_update().populate_existing().all()   # batch, then rows by id
    held = 0
    plan = []
    for c in rows:
        if not c.lease_id:
            _hold(db, b, c, email, NO_LEASE.replace("so nothing was sent", "so it was left out of the import file"))
            held += 1
        else:
            plan.append((c.id, c.status, c.pushed_at or "", c.lease_id))
    facility_id = b.facility_id
    db.commit()
    if not plan:
        raise HTTPException(status_code=409, detail=(
            "No change in this batch is waiting for Cubby" + (f" ({held} held: see each row)." if held else ".")))
    try:
        live = ops_cubby_push.read_leases(facility_id, [p[3] for p in plan])
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=(
            f"Cubby did not answer the live check, so no file was made: {e.message}")[:500]) from e
    stamp = rev.now_iso()
    on_hold = recon.holds(db, facility_id)
    in_file, other, kept = [], 0, 0
    for cid, prev, pstamp, lease_id in plan:
        b, c = _relock(db, bid, cid, prev, pstamp)
        if c is None:
            db.commit()
            continue
        lease = live.get(lease_id)
        if prev == "in_file" and lease is not None and (
                not recon.nothing_scheduled(lease, _zone_today(db, b)[1])
                or recon._int(lease.get("monthlyRentalAmount")) == int(c.new_cents or 0)):
            # Cubby already shows something for a row in an earlier file: read it, never file it twice.
            zone, today = _zone_today(db, b)
            status, words, seen, notice = recon.read_back(c, lease, recon.row_floor(b, c, today, zone), today, prev,
                                                          zone=zone, letters=recon.letters_date(db, b, c))
            recon.record(c, status, words, seen, notice, stamp)
            recon.audit(db, b.id, email, "checked", change_id=c.id, unit=c.unit_name, was=prev, now=status, detail=words)
            other += 1
            continue
        why = (f"{rev.hold_words(on_hold[lease_id])}, so nothing was sent." if lease_id in on_hold
               else recon.live_problem(c, lease, _zone_today(db, b)[1]))
        if why and prev == "in_file":
            # Already in a file on someone's computer: it stays In the Import
            # File (the sync still reads it), left out of this one, with why.
            note = (why.replace("so nothing was sent", "so it was left out of the new import file")
                    .replace("Nothing was sent", "It was left out of the new import file"))
            c.push_detail = (f"In an earlier Tenant rates import file. {note} If that earlier file is imported, "
                             f"Cubby will still make this change - check it in Cubby.")[:500]
            recon.audit(db, b.id, email, "kept_in_file", change_id=c.id, unit=c.unit_name, reason=why[:500])
            kept += 1
            continue
        if why:
            _hold(db, b, c, email, why.replace("so nothing was sent", "so it was left out of the import file")
                  .replace("Nothing was sent", "It was left out of the import file"))
            held += 1
            continue
        c.status, c.pushed_by, c.pushed_at, c.checked_at = "in_file", email, stamp, stamp
        c.cubby_change_date, c.cubby_notice_date = "", ""
        today = _zone_today(db, b)[1]
        c.push_detail = (f"In the Tenant rates import file made {rev.us_date(today.isoformat())}. Nexus confirms it "
                         f"once Cubby shows the change.")
        in_file.append(c)
    if not in_file:
        db.commit()
        raise HTTPException(status_code=409, detail=(
            f"Nothing went into the file: {held} change(s) held, {other} already showing in Cubby"
            + (f" and {kept} left in an earlier file" if kept else "") + ". See each row."))
    in_file.sort(key=lambda c: (c.unit_name or "", c.id))
    data = rev.tenant_rates_xlsx(in_file)
    recon.audit(db, b.id, email, "import_file", inFile=len(in_file), held=held, alreadyInCubby=other, keptInFile=kept)
    db.commit()
    today = _zone_today(db, b)[1]
    name = f"tenant-rates-{_slug(cubby._short({'name': b.facility_name}) or b.facility_name)}-{today.strftime('%m-%d-%Y')}.xlsx"
    return Response(content=data,
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"',
                             "X-Nexus-In-File": str(len(in_file)), "X-Nexus-Held": str(held),
                             "X-Nexus-Kept-In-File": str(kept)})


@router.post("/batches/{bid}/changes/{cid}/entered")
def mark_entered(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Staff entered this change in Cubby by hand (from the checklist) - the
    way a row reaches Cubby while the Push to Cubby switch is off, and the
    way out of a held, refused or mismatched row once it is right in Cubby.
    Never on a row Nexus sent and has not read back (Check first)."""
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before entering changes in Cubby")
    c = _get_change(db, b, cid, lock=True)
    if c.status in ("pushed", "unknown"):
        raise HTTPException(status_code=409, detail=CHECK_FIRST)
    if c.status not in recon.ENTERABLE:
        raise HTTPException(status_code=409, detail="This change cannot be marked again")
    was = c.status
    c.status, c.pushed_by, c.pushed_at = "entered", user["email"], rev.now_iso()
    recon.audit(db, b.id, user["email"], "entered", change_id=c.id, unit=c.unit_name, toCents=c.new_cents, was=was)
    recon.settle_mismatch(db, b.id)
    db.commit()
    return _batch_out(db, b, full=True, user=user)


@router.post("/batches/{bid}/changes/{cid}/not-entered")
def mark_not_entered(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Entered in Cubby was pressed by mistake (12/27/2026: an entered row now
    keeps its batch from being canceled, so there has to be a way back). A
    Manager and above; Cubby is read FRESH first, and only when it shows no
    rent change and the rent unchanged does the row go back to Pending.
    Nothing is sent. 200 {"result", "batch"}."""
    _check_ready(user)
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail=f"This batch is {b.status.title()}, so its rows do not change")
    c = _get_change(db, b, cid, lock=True)
    if c.status != "entered":
        raise HTTPException(status_code=409, detail="Only a change marked Entered in Cubby can be put back")
    if not c.lease_id:
        raise HTTPException(status_code=409, detail="Cubby has no lease for this unit to read")
    snap = (c.status, c.pushed_at or "")
    lease_id, facility_id = c.lease_id, b.facility_id
    db.commit()
    try:
        live = ops_cubby_push.read_leases(facility_id, [lease_id])
    except cubby.CubbyError as e:
        raise HTTPException(status_code=424, detail=f"Cubby did not answer, so nothing changed: {e.message}"[:500]) from e
    b, c = _relock(db, bid, cid, snap[0], snap[1])
    if c is None:
        db.commit()
        out = _result(cid, "skipped", "Someone changed this row a moment ago. Look at it again.")
        return {"result": out, "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}
    zone, today = _zone_today(db, b)
    lease = live.get(lease_id)
    if (lease is None or not recon.nothing_scheduled(lease, today)
            or recon._int(lease.get("monthlyRentalAmount")) != int(c.current_cents or 0)):
        db.commit()
        raise HTTPException(status_code=409, detail=(
            f"Cubby shows {recon.what_cubby_showed(lease, today).removesuffix(' - not the change in the file')}, so this "
            f"row stays Entered in Cubby. Undo the change in Cubby first."))
    stamp = rev.now_iso()
    words = (f"Entered in Cubby taken back by {user.get('name') or user['email']} on {recon.us_time(stamp, zone)}: Cubby "
             f"showed no rent change.")
    recon.record(c, "pending", words, "", "", stamp)
    recon.audit(db, b.id, user["email"], "not_entered", change_id=c.id, unit=c.unit_name, was="entered")
    db.commit()
    return {"result": _result(c, "pending", words), "batch": _batch_out(db, _get_batch(db, bid), full=True, user=user)}


# ── Notices and the export (staff send them; Nexus never emails a tenant) ────

def _left_out(changes, skip: dict) -> list[dict]:
    """The tenants left out of the letters or the merge, and why."""
    return [{"unit": c.unit_name or "", "tenant": c.tenant_name or "", "why": skip[c.id]} for c in changes if c.id in skip]


@router.get("/batches/{bid}/export")
def export_batch(bid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Mail-merge rows and the Cubby checklist, as columns and rows. A tenant
    on hold or leaving is not in it (`leftOut` says who and why): they get no
    letter and no new rent is typed for them."""
    b = _get_batch(db, bid)
    changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
               .order_by(models.OpsRevenueChange.unit_name).all())
    skip = recon.not_to_tell(db, b, changes, _zone_today(db, b)[1])
    ids = [c.id for c in changes if c.status not in rev.OUT and c.id not in skip]
    _audit(db, b.id, user["email"], "export", changeIds=ids)
    db.commit()
    return {"title": "Rent Changes", "facility": b.facility_name, "asOf": b.effective_date,
            "columns": rev.MERGE_COLUMNS, "rows": rev.merge_rows(b, changes, skip), "leftOut": _left_out(changes, skip)}


LEFT_OUT_HEADER = "X-Nexus-Left-Out"   # rows with no letter; needs CORS expose_headers


@router.get("/batches/{bid}/letters.pdf")
def letters(bid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The notice letters. A tenant's FIRST letter must leave the batch's
    notice days (12/27/2026) - a copy of one already given may be printed
    any day. No letter for a tenant on hold or leaving, for a row Cubby
    holds differently, or for one that may not have landed."""
    b = _get_batch(db, bid)
    if b.status not in ("approved", "notified", "applied"):
        raise HTTPException(status_code=409, detail="Approve the batch before printing notices")
    changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
               .order_by(models.OpsRevenueChange.unit_name).all())
    zone, today = _zone_today(db, b)
    skip = recon.not_to_tell(db, b, changes, today)
    told = recon.Notices(db, b, zone)
    due = [c for c in rev.letter_rows(changes) if c.id not in skip]
    rows = [c for c in due if told.day(c) is not None or not recon.short_notice(b, c, today)]
    late = len(due) - len(rows)
    if late and not rows:
        raise HTTPException(status_code=409, detail=_too_late(b))
    odd = sum(1 for c in changes if c.status in rev.NO_LETTER)
    left = odd + len(skip) + late
    if not rows:
        raise HTTPException(status_code=409, detail="No tenant in this batch needs a letter from Nexus" + (
            f" ({odd} left out: {'they do' if odd != 1 else 'it does'} not match Cubby or may not have landed - "
            f"check {'them' if odd != 1 else 'it'} first)." if odd else
            f" ({len(skip)} left out: on hold, or Cubby shows the lease changed)." if skip else ""))
    pdf = rev.letters_pdf(b, rows, today)
    _audit(db, b.id, user["email"], "letters", letters=len(rows), leftOut=left, changeIds=[c.id for c in rows])
    if not (b.letters_printed_at or ""):
        # The first print, for the line on screen; who was in it is the audit row's changeIds.
        locked = _get_batch(db, bid, lock=True)
        if not (locked.letters_printed_at or ""):
            locked.letters_printed_at, locked.letters_printed_by = rev.now_iso(), user["email"]
    db.commit()
    name = f"Rent Change Notices - {cubby._short({'name': b.facility_name})} - {rev.us_date(b.effective_date).replace('/', '-')}.pdf"
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', LEFT_OUT_HEADER: str(left)})


# ── A tenant's rate history and comments log (Oct 28 2026 call, B16) ─────────
#
# Opened from any tenant in Revenue Management. The history is read per call
# (ops_revenue.rate_history); Cubby's own notes on the lease are read live
# from Cubby (notes/search - Cubby keeps no note on a rent change itself, so
# the lease's notes are where its staff write about one) and never stored;
# Nexus's comments are their own table, kept so the ECRI rules can read them.

import hb_models as hm  # noqa: E402 - the B16 section's own imports
from auth import level_for  # noqa: E402

MAX_CUBBY_NOTES = 50
MAX_NOTE_LEN = 2000


def _hb_months(db: Session, facility_short: str, t: dict) -> tuple[list, str]:
    """The tenant's Hummingbird lease (same site, unit and move-in day) and its months."""
    import hb_history
    prop = hb_history.property_for(db, facility_short)
    if prop is None:
        for p in db.query(hm.HbProperty).all():
            if p.short_name and p.short_name.lower() in (facility_short or "").lower():
                prop = p
                break
    if prop is None or not t.get("unit") or not t.get("moveIn"):
        return [], ""
    unit_ids = [u.id for u in db.query(hm.HbUnit).filter(hm.HbUnit.property_id == prop.id).all()
                if (u.number or "").strip().upper() == t["unit"].strip().upper()]
    if not unit_ids:
        return [], ""
    lease = (db.query(hm.HbLease).filter(hm.HbLease.property_id == prop.id, hm.HbLease.unit_id.in_(unit_ids),
                                         hm.HbLease.start_date == t["moveIn"][:10], hm.HbLease.status == 1).first())
    if lease is None:
        return [], ""
    months = db.query(hm.HbLeaseMonth).filter(hm.HbLeaseMonth.lease_id == lease.id).all()
    return [(m.month, m.rent) for m in months], lease.start_date or ""


def _nexus_changes(db: Session, facility_id: str, lease_id: str) -> list[dict]:
    if not lease_id:
        return []
    q = (db.query(models.OpsRevenueChange, models.OpsRevenueBatch)
         .join(models.OpsRevenueBatch, models.OpsRevenueBatch.id == models.OpsRevenueChange.batch_id)
         .filter(models.OpsRevenueChange.facility_id == facility_id, models.OpsRevenueChange.lease_id == lease_id,
                 models.OpsRevenueChange.status.in_(rev.IN_CUBBY), models.OpsRevenueBatch.status != "canceled"))
    return [{"date": c.cubby_change_date or b.effective_date or "", "from": c.current_cents, "to": c.new_cents}
            for c, b in q.all()]


def _cubby_notes(lease_id: str, customer_id: str) -> tuple[list[dict], str]:
    """The lease's notes in Cubby (else the tenant's). Blocking; ([], why) when Cubby does not answer."""
    if not cubby.configured():
        return [], "Cubby is not connected on this server."
    where = {"leaseId": lease_id} if lease_id else {"customerId": customer_id} if customer_id else None
    if where is None:
        return [], ""
    try:
        got = cubby._post("notes/search", where)
    except cubby.CubbyError as e:
        return [], f"Cubby did not answer: {e.message}"
    out = []
    for n in (got.get("notes") or [])[:MAX_CUBBY_NOTES]:
        text = str(n.get("text") or "").strip()[:MAX_NOTE_LEN]
        if text:
            out.append({"text": text, "createdAt": str(n.get("createdAt") or ""), "createdBy": str(n.get("createdBy") or "")[:120]})
    out.sort(key=lambda n: n["createdAt"], reverse=True)
    return out, ""


def _comments(db: Session, facility_id: str, t: dict) -> list[dict]:
    q = db.query(models.OpsTenantComment).filter(models.OpsTenantComment.facility_id == facility_id)
    q = q.filter(models.OpsTenantComment.lease_id == t["leaseId"]) if t.get("leaseId") else \
        q.filter(models.OpsTenantComment.customer_id == t.get("customerId", ""), models.OpsTenantComment.unit_id == t.get("unitId", ""))
    return [{"id": c.id, "text": c.text, "hold": bool(c.hold), "author": c.author_name or c.author_email, "authorEmail": c.author_email,
             "createdAt": c.created_at, "withdrawn": bool(c.withdrawn_at), "withdrawnAt": c.withdrawn_at}
            for c in sorted(q.all(), key=lambda c: c.created_at or "", reverse=True)]


async def _one_tenant(db: Session, facility_id: str, key: str):
    fac, today, rows = await _tenants(db, facility_id)
    t = next((r for r in rows if r["key"] == key), None)
    if t is None:
        raise HTTPException(status_code=404, detail="That tenant is not renting at this facility now")
    return fac, today, t


@router.get("/tenant-history")
async def tenant_history(facility_id: str, key: str, db: Session = Depends(get_db)):
    fac, today, t = await _one_tenant(db, facility_id, key)
    short = cubby._short(fac)

    def _build():
        months, start = _hb_months(db, short, t)
        nexus = _nexus_changes(db, facility_id, t["leaseId"])
        strategies = [rev.strategy_dict(s) for s in db.query(models.OpsRevenueStrategy)
                      .filter(models.OpsRevenueStrategy.active.is_(True)).all()]
        history = rev.rate_history(t, months, start, nexus, today)
        return {"history": history, "fromHummingbird": bool(months), "eligibility": rev.eligibility(t, strategies, today),
                "comments": _comments(db, facility_id, t)}
    built = await asyncio.to_thread(_build)
    notes, notes_error = await asyncio.to_thread(_cubby_notes, t["leaseId"], t["customerId"])
    return {"facilityId": facility_id, "facility": short, "asOf": today.isoformat(), "tenant": t,
            "upcoming": rev.upcoming(t), "cubbyNotes": notes, "cubbyNotesError": notes_error, **built}


class TenantCommentBody(BaseModel):
    facility_id: str = Field(min_length=1, max_length=80)
    key: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=MAX_NOTE_LEN)
    hold: bool = False


@router.post("/tenant-comments", status_code=201)
async def add_tenant_comment(body: TenantCommentBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    text = body.text.strip()
    if not text:
        raise HTTPException(status_code=422, detail="Write the comment first")
    _, _, t = await _one_tenant(db, body.facility_id, body.key)

    def _save():
        db.add(models.OpsTenantComment(
            id=str(uuid.uuid4()), facility_id=body.facility_id, lease_id=t["leaseId"], unit_id=t["unitId"],
            customer_id=t["customerId"], text=text, hold=body.hold, author_email=(user.get("email") or "").lower(),
            author_name=user.get("name") or user.get("email") or "", created_at=rev.now_iso()))
        db.commit()
        return _comments(db, body.facility_id, t)
    return {"comments": await asyncio.to_thread(_save)}


@router.post("/tenant-comments/{cid}/withdraw")
def withdraw_tenant_comment(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Takes a comment back (its author, or an Administrator). It stays in the log, struck through."""
    c = db.get(models.OpsTenantComment, cid)
    if c is None:
        raise HTTPException(status_code=404, detail="Comment not found")
    me = (user.get("email") or "").lower()
    if c.author_email != me and level_for(me, db) < 4:
        raise HTTPException(status_code=403, detail="Only the person who wrote it can take it back")
    if not c.withdrawn_at:
        c.withdrawn_at, c.withdrawn_by = rev.now_iso(), me
        db.commit()
    return {"ok": True}
