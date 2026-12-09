"""Operations > Revenue Management (Neil, Oct 20 2026): rent changes for
existing tenants. The calculation lives in `ops_revenue.py`; this is the door.

Managers and above, or an Operations grant at Full - tighter than the rest of
Operations (supervisors read the figures; only managers change rents).
Pushing to Cubby is locked behind the Operations "Push to Cubby" switch
(ops_cubby_push.py, OFF by default - Visesh, Oct 21 2026). While it is off the
push route refuses (403) and staff enter each new rent in Cubby by hand, then
mark the row Entered in Cubby here. With it on, a Manager and above (by tier,
never a grant - Neil, 12/09/2026) pushes one row, or the whole batch in
groups (Push the Whole Batch), every row audited.
Nothing here emails a tenant (CLAUDE.md) and nothing runs on a timer.
"""
import asyncio
import uuid
from datetime import date
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import cubby
import models
import ops_cubby_push
import ops_revenue as rev
from auth import get_current_user, require_level_or_module
from database import get_db

router = APIRouter(
    prefix="/facility-ops/revenue",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(3, "operations", "full"))],
)

# ── Facility rows ─────────────────────────────────────────────────────────────

def _facility_rows(facility_id: str):
    """(facility, raw rows) for one facility, from the synced Cubby tables. Blocking."""
    for fac, raw in cubby._rows():
        if fac["facilityId"] == facility_id:
            return fac, raw
    return None, None


def _history(db: Session, facility_id: str, today: date):
    """What Nexus already did per lease: the last change it applied (for
    tenants Cubby has no lastRentChangeDate for), and open batches."""
    last: dict[str, str] = {}
    pending: dict[str, dict] = {}
    q = (db.query(models.OpsRevenueChange, models.OpsRevenueBatch)
         .join(models.OpsRevenueBatch, models.OpsRevenueBatch.id == models.OpsRevenueChange.batch_id)
         .filter(models.OpsRevenueChange.facility_id == facility_id, models.OpsRevenueChange.status != "removed",
                 models.OpsRevenueBatch.status != "canceled"))
    for c, b in q.all():
        if not c.lease_id:
            continue
        eff = c.cubby_change_date or b.effective_date or ""
        upcoming = b.status in rev.OPEN_BATCH or (b.status == "applied" and eff > today.isoformat())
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
        return rev.tenant_rows(raw, last, pending)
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


def _batch_out(db: Session, b, full: bool = False) -> dict:
    changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
               .order_by(models.OpsRevenueChange.unit_name).all())
    live = [c for c in changes if c.status != "removed"]
    monthly = sum((c.new_cents or 0) - (c.current_cents or 0) for c in live)
    out = {
        "id": b.id, "facilityId": b.facility_id, "facility": b.facility_name, "strategyName": b.strategy_name,
        "strategy": b.strategy or {}, "scopeType": b.scope_type, "scopeLabel": b.scope_label,
        "effectiveDate": b.effective_date, "noticeDate": b.notice_date, "status": b.status, "note": b.note or "",
        "createdBy": b.created_by, "createdAt": b.created_at, "approvedBy": b.approved_by, "approvedAt": b.approved_at,
        "notifiedBy": b.notified_by, "notifiedAt": b.notified_at, "appliedBy": b.applied_by, "appliedAt": b.applied_at,
        "canceledBy": b.canceled_by, "canceledAt": b.canceled_at,
        "count": len(live), "monthlyIncrease": monthly, "annualIncrease": monthly * 12,
        "inCubby": sum(1 for c in live if c.status in rev.IN_CUBBY),
    }
    out.update(ops_cubby_push.status(db))   # pushOn / writeConfigured / pushReady (Oct 21 2026)
    if full:
        out["changes"] = [{
            "id": c.id, "leaseId": c.lease_id, "tenant": c.tenant_name, "unit": c.unit_name, "unitType": c.unit_type,
            "moveIn": c.move_in_date, "lastIncrease": c.last_increase_date, "rent": c.current_cents,
            "street": c.street_cents, "newRent": c.new_cents, "increase": (c.new_cents or 0) - (c.current_cents or 0),
            "status": c.status, "cubbyChangeDate": c.cubby_change_date, "cubbyNoticeDate": c.cubby_notice_date,
            "pushedBy": c.pushed_by, "pushedAt": c.pushed_at, "pushDetail": c.push_detail,
            "url": cubby._tenant_url(c.customer_id),
        } for c in changes]
        audit = (db.query(models.OpsRevenueAudit).filter(models.OpsRevenueAudit.batch_id == b.id)
                 .order_by(models.OpsRevenueAudit.created_at.desc()).all())
        out["audit"] = [{"actor": a.actor, "action": a.action, "changeId": a.change_id, "detail": a.detail or {},
                         "at": a.created_at} for a in audit]
    return out


@router.post("/batches", status_code=201)
async def create_batch(body: PlanBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Save the eligible rows of a preview as a Draft batch. The rows are
    recomputed here - the screen's numbers are never trusted."""
    fac, today, strategy, picked, effective, out = await _plan(body, db)
    ok = [r for r in out["rows"] if r["eligible"]]
    if not ok:
        raise HTTPException(status_code=422, detail="Nobody in that choice qualifies under this strategy")

    def _save():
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
        return _batch_out(db, b, full=True)
    return await asyncio.to_thread(_save)


@router.get("/batches")
def list_batches(facility_id: str = "", db: Session = Depends(get_db)):
    q = db.query(models.OpsRevenueBatch)
    if facility_id:
        q = q.filter(models.OpsRevenueBatch.facility_id == facility_id)
    return {"batches": [_batch_out(db, b) for b in q.order_by(models.OpsRevenueBatch.created_at.desc()).limit(200).all()]}


def _get_batch(db: Session, bid: str, lock: bool = False):
    q = db.query(models.OpsRevenueBatch).filter(models.OpsRevenueBatch.id == bid)
    b = (q.with_for_update() if lock else q).first()
    if not b:
        raise HTTPException(status_code=404, detail="Batch not found")
    return b


@router.get("/batches/{bid}")
def get_batch(bid: str, db: Session = Depends(get_db)):
    return _batch_out(db, _get_batch(db, bid), full=True)


class StatusBody(BaseModel):
    status: Literal["approved", "notified", "applied", "canceled"]
    note: Optional[str] = Field(default="", max_length=2000)


@router.post("/batches/{bid}/status")
def set_status(bid: str, body: StatusBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    b = _get_batch(db, bid, lock=True)
    if b.status not in rev.NEXT[body.status]:
        raise HTTPException(status_code=409, detail=f"A {b.status.title()} batch cannot be marked {body.status.title()}")
    live = [c for c in db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id).all()
            if c.status != "removed"]
    if body.status == "approved":
        if not live:
            raise HTTPException(status_code=409, detail="Every tenant was removed from this batch")
        today = cubby._facility_today({"timeZone": cubby.DEFAULT_TZ})
        days = int((b.strategy or {}).get("noticeDays") or rev.DEFAULT_NOTICE_DAYS)
        if rev._d(b.effective_date) < rev.earliest_effective(today, days):
            raise HTTPException(status_code=409, detail=(
                f"The effective date no longer leaves {days} days of notice. Cancel this batch and build a new one "
                f"with a later date."))
    if body.status == "applied":
        missing = [c for c in live if c.status not in rev.IN_CUBBY]
        if missing:
            raise HTTPException(status_code=409, detail=(
                f"{len(missing)} change(s) are not marked Entered in Cubby yet. Enter each one in Cubby, "
                f"then mark it Entered here."))
    stamp = rev.now_iso()
    b.status = body.status
    setattr(b, f"{body.status}_by", user["email"])
    setattr(b, f"{body.status}_at", stamp)
    if body.note:
        b.note = ((b.note or "") + f"\n{body.status.title()}: {body.note.strip()}").strip()
    _audit(db, b.id, user["email"], body.status, note=(body.note or "").strip())
    db.commit()
    return _batch_out(db, b, full=True)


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
    return _batch_out(db, b, full=True)


class PushBody(BaseModel):
    use_cubby_date: bool = False   # accept Cubby's next possible date when it differs from the batch's


PUSH_ALL_MAX = 25   # tenants a request; the screen sends a big batch in groups of this size


def _date_message(when: str, b) -> str:
    return (f"Cubby's next possible rent change date for this lease is {rev.us_date(when)}, not "
            f"{rev.us_date(b.effective_date)}. Push anyway to use Cubby's date.")


def _push_one(db: Session, b, c, email: str, sched: dict | None, use_cubby_date: bool) -> dict:
    """Schedule one tenant's new rent in Cubby from Cubby's own schedule for
    the lease, record it and commit. {"id", "status": "pushed" | "failed" |
    "date", "detail", ...}. "date" = Cubby's next possible date differs from
    the batch's and the person has not accepted it: nothing is written.
    Raises ops_cubby_push.PushOff when the switch went off."""
    def fail(msg):
        c.status, c.push_detail = "failed", msg[:500]
        _audit(db, b.id, email, "push_failed", change_id=c.id, unit=c.unit_name, error=msg[:500])
        db.commit()
        return {"id": c.id, "status": "failed", "detail": msg}
    if not sched or not sched.get("rentChangeDate"):
        return fail("Cubby did not give a rent change date for this lease")
    when, notice = sched["rentChangeDate"], sched.get("noticeDate") or ""
    if when != b.effective_date and not use_cubby_date:
        return {"id": c.id, "status": "date", "detail": _date_message(when, b), "cubbyDate": when,
                "cubbyNoticeDate": notice}
    try:
        ops_cubby_push.change_rent(db, c.lease_id, c.new_cents, when, notice or rev.notice_date(
            rev._d(when), int((b.strategy or {}).get("noticeDays") or rev.DEFAULT_NOTICE_DAYS)).isoformat())
    except cubby.CubbyError as e:
        return fail(f"Cubby refused the change: {e.message}")
    c.status, c.push_detail = "pushed", ""
    c.cubby_change_date, c.cubby_notice_date = when, notice
    c.pushed_by, c.pushed_at = email, rev.now_iso()
    _audit(db, b.id, email, "pushed", change_id=c.id, unit=c.unit_name, leaseId=c.lease_id,
           fromCents=c.current_cents, toCents=c.new_cents, rentChangeDate=when, noticeDate=notice)
    db.commit()
    return {"id": c.id, "status": "pushed", "detail": ""}


def _pushable(c) -> str:
    """Why this change cannot be pushed, or "" when it can."""
    if c.status in rev.IN_CUBBY:
        return "This change is already in Cubby"
    if c.status == "removed":
        return "This tenant was removed from the batch"
    if not c.lease_id:
        return "Cubby has no lease for this unit. Enter the change in Cubby by hand."
    return ""


@router.post("/batches/{bid}/changes/{cid}/push")
def push_change(bid: str, cid: str, body: PushBody, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Schedule ONE tenant's new rent in Cubby (leases/change-rents). Managers
    and above only (ops_cubby_push.may_push); refused (403) while the Push to
    Cubby switch is off - nothing is sent. Asks Cubby for the lease's next
    possible change date first and stops when it differs from the batch's
    effective date, unless the person accepts it. Every attempt is audited."""
    ops_cubby_push.require_push(db, user)
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before pushing changes to Cubby")
    c = _get_change(db, b, cid, lock=True)
    why = _pushable(c)
    if why:
        raise HTTPException(status_code=409, detail=why)
    try:
        try:
            sched = ops_cubby_push.rent_change_schedule(db, c.lease_id)
        except cubby.CubbyError as e:
            msg = f"Cubby did not give a rent change date: {e.message}"[:500]
            c.status, c.push_detail = "failed", msg
            _audit(db, b.id, user["email"], "push_failed", change_id=c.id, unit=c.unit_name, error=msg)
            db.commit()
            raise HTTPException(status_code=424, detail=msg) from e
        got = _push_one(db, b, c, user["email"], sched, body.use_cubby_date)
    except ops_cubby_push.PushOff as e:
        db.rollback()
        raise HTTPException(status_code=403, detail=str(e)) from e
    if got["status"] == "date":
        db.rollback()
        raise HTTPException(status_code=409, detail={"message": got["detail"], "cubbyDate": got["cubbyDate"],
                                                     "cubbyNoticeDate": got["cubbyNoticeDate"]})
    if got["status"] == "failed":
        raise HTTPException(status_code=424, detail=got["detail"])
    return _batch_out(db, b, full=True)


class PushAllBody(BaseModel):
    change_ids: List[str] = Field(min_length=1, max_length=PUSH_ALL_MAX)
    use_cubby_date: bool = False


@router.post("/batches/{bid}/push")
def push_batch(bid: str, body: PushAllBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Push the Whole Batch (Neil, 12/09/2026): schedule up to PUSH_ALL_MAX
    tenants' new rents in Cubby in one request - the screen sends a bigger
    batch in groups. Managers and above only, behind the Push to Cubby switch,
    the same rules as one tenant: ONE read of Cubby's next possible dates for
    the group, then one change-rents per tenant, each committed and audited by
    itself, so a refusal stays that tenant's and a lost connection loses
    nothing already done. A tenant whose Cubby date differs from the batch's
    comes back as "date" with nothing written, unless use_cubby_date. A row
    already in Cubby (another person pushed it a moment ago) is skipped -
    never pushed twice."""
    ops_cubby_push.require_push(db, user)
    email = user["email"]
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before pushing changes to Cubby")
    ids = list(dict.fromkeys(body.change_ids))
    rows = {c.id: c for c in db.query(models.OpsRevenueChange)
            .filter(models.OpsRevenueChange.batch_id == b.id, models.OpsRevenueChange.id.in_(ids)).all()}
    results, todo = [], []
    for i in ids:
        c = rows.get(i)
        why = "This change is not in this batch" if c is None else _pushable(c)
        if why:
            results.append({"id": i, "status": "skipped", "detail": why})
        else:
            todo.append(c)
    try:
        try:
            scheds = ops_cubby_push.rent_change_schedules(db, [c.lease_id for c in todo]) if todo else {}
        except cubby.CubbyError as e:
            msg = f"Cubby did not give a rent change date: {e.message}"[:500]
            for row in todo:
                c = _get_change(db, b, row.id, lock=True)
                why = _pushable(c)
                if why:
                    results.append({"id": c.id, "status": "skipped", "detail": why})
                    continue
                c.status, c.push_detail = "failed", msg
                _audit(db, b.id, email, "push_failed", change_id=c.id, unit=c.unit_name, error=msg)
                results.append({"id": c.id, "status": "failed", "detail": msg})
            db.commit()
            todo = []
        for row in todo:
            db.refresh(b)
            if b.status not in ("approved", "notified"):
                results.append({"id": row.id, "status": "skipped", "detail": f"The batch is {b.status.title()} now"})
                continue
            c = _get_change(db, b, row.id, lock=True)   # re-read under its lock: another push may have just done it
            why = _pushable(c)
            if why:
                db.commit()
                results.append({"id": c.id, "status": "skipped", "detail": why})
                continue
            results.append(_push_one(db, b, c, email, scheds.get(c.lease_id), body.use_cubby_date))
    except ops_cubby_push.PushOff as e:
        db.rollback()
        raise HTTPException(status_code=403, detail=str(e)) from e
    n = {k: sum(1 for r in results if r["status"] == k) for k in ("pushed", "failed", "date", "skipped")}
    _audit(db, b.id, email, "pushed_group", **n)
    db.commit()
    print(f"[ops-revenue] push batch {b.id}: " + ", ".join(f"{v} {k}" for k, v in n.items()))
    return {"results": results, "batch": _batch_out(db, b, full=True)}


@router.post("/batches/{bid}/changes/{cid}/entered")
def mark_entered(bid: str, cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Staff entered this change in Cubby by hand (from the checklist) - the
    way a row reaches Cubby while the Push to Cubby switch is off."""
    b = _get_batch(db, bid, lock=True)
    if b.status not in ("approved", "notified"):
        raise HTTPException(status_code=409, detail="Approve the batch before entering changes in Cubby")
    c = _get_change(db, b, cid, lock=True)
    if c.status in (*rev.IN_CUBBY, "removed"):
        raise HTTPException(status_code=409, detail="This change cannot be marked again")
    c.status, c.pushed_by, c.pushed_at = "entered", user["email"], rev.now_iso()
    _audit(db, b.id, user["email"], "entered", change_id=c.id, unit=c.unit_name, toCents=c.new_cents)
    db.commit()
    return _batch_out(db, b, full=True)


# ── Notices and the export (staff send them; Nexus never emails a tenant) ────

@router.get("/batches/{bid}/export")
def export_batch(bid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Mail-merge rows and the Cubby checklist, as columns and rows."""
    b = _get_batch(db, bid)
    changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
               .order_by(models.OpsRevenueChange.unit_name).all())
    _audit(db, b.id, user["email"], "export")
    db.commit()
    return {"title": "Rent Changes", "facility": b.facility_name, "asOf": b.effective_date,
            "columns": rev.MERGE_COLUMNS, "rows": rev.merge_rows(b, changes)}


@router.get("/batches/{bid}/letters.pdf")
def letters(bid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    b = _get_batch(db, bid)
    if b.status not in ("approved", "notified", "applied"):
        raise HTTPException(status_code=409, detail="Approve the batch before printing notices")
    changes = (db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == b.id)
               .order_by(models.OpsRevenueChange.unit_name).all())
    pdf = rev.letters_pdf(b, changes, cubby._facility_today({"timeZone": cubby.DEFAULT_TZ}))
    _audit(db, b.id, user["email"], "letters")
    db.commit()
    name = f"Rent Change Notices - {cubby._short({'name': b.facility_name})} - {rev.us_date(b.effective_date).replace('/', '-')}.pdf"
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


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
