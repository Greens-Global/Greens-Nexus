"""Start the Raise: an Underwriting deal becomes an Investor Relations deal (Neil, 12/10/2026).

Plan https://claude.ai/artifact/7iqqnPCdnAi6oDWDxL6FNn, phase 1. Neil's calls:

  * The raise is offered once the Underwriting deal is Under Contract (and
    still once it has Closed) - never a demo deal, never twice: ONE Investor
    Relations deal per Underwriting deal (`ir_funds.uw_deal_id`, a unique index).
  * Starting one needs Investor Relations at Editor AND the Underwriting grant.
  * The PLAN kept on the IR deal - the scenario's headline figures and its
    year-by-year income, debt service and cash to investors - is read only by
    someone who ALSO holds the Underwriting grant. Investor Relations without
    it sees that the deal came from Underwriting and when, and nothing more.
    The investor portal never sees it.
  * The deal's waterfall is the deal's own: copied from the scenario's tiers
    as a starting point and kept as editable tiers (`ir_funds.waterfall`),
    because operating agreements read differently.

Nothing happens by itself. The browser works the figures out with
Underwriting's own engine (the server computes nothing there); this file
checks who may do it, cleans what is sent, keeps it and writes one line on the
Underwriting deal's trail. The headline figures are the scenario's own, as
Underwriting saved them, and the scenario's rev must be the one the person
looked at - a scenario changed since is a 409, never a stale plan.
"""
import math
import uuid
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import models
from auth import _MODULE_LEVEL_RANK, _module_level, get_current_user
from database import get_db
from routers import investor_relations as ir
from routers import underwriting as uw

router = APIRouter(prefix="/investor-relations", tags=["Investor Relations"],
                   dependencies=[Depends(get_current_user)])

RAISE_STATUSES = ("contract", "closed")
MAX_YEARS = 40
MAX_TIERS = 6
_TERM_KEYS = ("targetRaise", "minimumInvestment", "preferredReturnPct", "gpPromotePct",
              "targetIrrPct", "targetMultiple", "holdPeriodYears")
_YEAR_KEYS = ("noi", "debtService", "cashFlow", "toInvestors", "toSponsor")


# ── who may ──────────────────────────────────────────────────────────────────

def ir_view(user: dict, db: Session) -> bool:
    """Investor Relations' own read gate (investor_relations.require_ir_view)."""
    try:
        ir.require_ir_view(user, db)
        return True
    except HTTPException:
        return False


def ir_edit(user: dict, db: Session) -> bool:
    """Reads the GP side AND may change it (require_ir_edit's rule)."""
    if not ir_view(user, db):
        return False
    return (user.get("level", 0) >= ir._LEVELS["manager"]
            or _module_level(user["email"], "investor-relations", db) >= _MODULE_LEVEL_RANK["editor"])


def uw_read(user: dict, db: Session) -> bool:
    return uw._rank(user, db) >= _MODULE_LEVEL_RANK["viewer"]


def _need_both(user: dict, db: Session, edit: bool) -> None:
    if not (ir_edit(user, db) if edit else ir_view(user, db)):
        raise HTTPException(403, "Your Investor Relations access does not allow this" if edit
                            else "You don't have access to Investor Relations")
    if not uw_read(user, db):
        raise HTTPException(403, "This needs Underwriting access too")


# ── cleaning what the browser sends ───────────────────────────────────────────

def _num(v: Any, lo: float = -1e12, hi: float = 1e12) -> Optional[float]:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    if not math.isfinite(f):
        return None
    return round(min(hi, max(lo, f)), 4)


def clean_waterfall(w: Any) -> Optional[dict]:
    """{lpPct, tiers: [{hurdlePct | None, promotePct}]}: the investors' share of
    the money in, then the tiers in order of hurdle, the last with none. Each
    figure a percent as typed (8 = 8%)."""
    if not isinstance(w, dict):
        return None
    lp = _num(w.get("lpPct"), 0, 100)
    tiers = []
    for t in (w.get("tiers") or [])[:MAX_TIERS]:
        if not isinstance(t, dict):
            continue
        promote = _num(t.get("promotePct"), 0, 100)
        hurdle = None if t.get("hurdlePct") is None else _num(t.get("hurdlePct"), 0, 100)
        if promote is None or (t.get("hurdlePct") is not None and hurdle is None):
            raise HTTPException(422, "A waterfall tier needs a hurdle and a promote as percents")
        tiers.append({"hurdlePct": hurdle, "promotePct": promote})
    if lp is None or not tiers:
        raise HTTPException(422, "The waterfall needs the investors' share and at least one tier")
    if sum(1 for t in tiers if t["hurdlePct"] is None) > 1:
        raise HTTPException(422, "Only the last tier of a waterfall goes without a hurdle")
    tiers.sort(key=lambda t: (t["hurdlePct"] is None, t["hurdlePct"] or 0))
    return {"lpPct": lp, "tiers": tiers}


def clean_years(rows: Any) -> list:
    out = []
    for r in (rows if isinstance(rows, list) else [])[:MAX_YEARS]:
        if not isinstance(r, dict):
            continue
        y = r.get("y")
        if isinstance(y, bool) or not isinstance(y, int) or not 1 <= y <= MAX_YEARS:
            continue
        out.append({"y": y, **{k: (_num(r.get(k)) or 0.0) for k in _YEAR_KEYS}})
    out.sort(key=lambda r: r["y"])
    return out


def _plan(d: models.UwDeal, s: models.UwScenario, body_plan: dict, user: dict) -> dict:
    """What Underwriting planned, frozen: the scenario's own headline figures
    (as Underwriting saved them) and the years the browser's engine worked out."""
    p = body_plan if isinstance(body_plan, dict) else {}
    return {
        "dealName": d.name or "", "scenarioId": s.id, "scenarioName": s.name or "", "scenarioRev": s.rev or 0,
        "headline": dict(s.results or {}),
        "lpEquity": _num(p.get("lpEquity")) or 0.0, "sponsorEquity": _num(p.get("sponsorEquity")) or 0.0,
        "lpIrr": _num(p.get("lpIrr"), -10, 10), "lpMultiple": _num(p.get("lpMultiple"), 0, 100),
        "years": clean_years(p.get("years")),
        "keptAt": uw._now(), "keptBy": user["email"],
    }


# ── the Underwriting deal's line ──────────────────────────────────────────────

@router.get("/underwriting/{deal_id}")
def raise_for_deal(deal_id: str, user: dict = Depends(uw.can_read), db: Session = Depends(get_db)):
    """What the Underwriting deal's page says about the raise. Someone without
    Investor Relations hears nothing - not even whether one has started."""
    d = uw._deal_or_404(db, deal_id, user, trashed=None)
    if not ir_view(user, db):
        return {"irView": False, "fund": None, "canStart": False}
    f = db.query(models.IrFund).filter(models.IrFund.uw_deal_id == d.id).first()
    fund = None
    if f is not None:
        committed, _, _ = ir._fund_rollups(db, fund_id=f.id)
        cm, cnt = committed.get(f.id, (0.0, 0))
        fund = {"id": f.id, "name": f.name, "status": f.status or "raising", "targetRaise": float(f.target_raise or 0),
                "totalCommitted": round(cm, 2), "investorCount": cnt}
    can_start = (f is None and not d.demo and not d.deleted_at and d.status in RAISE_STATUSES and ir_edit(user, db))
    return {"irView": True, "fund": fund, "canStart": can_start}


# ── Start the Raise ───────────────────────────────────────────────────────────

class RaiseIn(BaseModel):
    scenarioId: str = Field(max_length=80)
    scenarioRev: int
    name: str = Field(max_length=160)
    strategy: Optional[str] = Field(default=None, max_length=120)
    propertyName: Optional[str] = Field(default=None, max_length=240)
    terms: dict = Field(default_factory=dict)       # only the ticked lines: _TERM_KEYS
    waterfall: Optional[dict] = None                # None = not ticked
    plan: dict = Field(default_factory=dict)


def _scenario(db: Session, d: models.UwDeal, sid: str, rev: int) -> models.UwScenario:
    s = db.query(models.UwScenario).filter(models.UwScenario.id == sid, models.UwScenario.deal_id == d.id).first()
    if s is None:
        raise HTTPException(404, "Scenario not found")
    if int(s.rev or 0) != int(rev):
        raise HTTPException(409, "The scenario changed since you opened this. Look again before you keep it.")
    return s


@router.post("/underwriting/{deal_id}/raise", status_code=201)
def start_raise(deal_id: str, body: RaiseIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _need_both(user, db, edit=True)
    uw._sized(body.plan, 120_000, "The plan")
    d = uw._deal_or_404(db, deal_id, user, lock=True)
    if d.demo:
        raise HTTPException(409, "A demo deal is made up, so it never starts a raise")
    if d.status not in RAISE_STATUSES:
        raise HTTPException(409, "A raise starts once the deal is Under Contract")
    if db.query(models.IrFund).filter(models.IrFund.uw_deal_id == d.id).first() is not None:
        raise HTTPException(409, "This deal is already raising in Investor Relations")
    s = _scenario(db, d, body.scenarioId, body.scenarioRev)
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "Name the deal")

    terms = body.terms if isinstance(body.terms, dict) else {}
    t = {k: _num(terms.get(k), 0, 1e11) for k in _TERM_KEYS if k in terms}
    if any(v is None for v in t.values()):
        raise HTTPException(422, "Every term kept must be a number")
    for k in ("preferredReturnPct", "gpPromotePct", "targetIrrPct"):
        if k in t and t[k] > 100:
            raise HTTPException(422, "A percent must be 100 or less")
    now = ir._now_iso()
    f = models.IrFund(
        id=str(uuid.uuid4()), name=name, entity_name="",
        strategy=(body.strategy or "").strip(), property_name=(body.propertyName or "").strip(),
        property_asset_id=d.property_asset_id or "", status="raising",
        target_raise=t.get("targetRaise", 0.0), minimum_investment=t.get("minimumInvestment", 0.0),
        preferred_return_pct=t.get("preferredReturnPct", 8.0), gp_promote_pct=t.get("gpPromotePct", 20.0),
        target_irr_pct=t.get("targetIrrPct", 0.0), target_multiple=t.get("targetMultiple", 0.0),
        hold_period_years=t.get("holdPeriodYears", 0.0),
        inception_date="", close_date="", exit_date="", fund_manager_email=user["email"].lower(),
        description="", thesis="", created_by=user["email"], created_at=now, updated_at=now,
        uw_deal_id=d.id, uw_scenario_id=s.id, underwritten=_plan(d, s, body.plan, user),
        waterfall=({**clean_waterfall(body.waterfall), "from": "underwriting"} if body.waterfall is not None else None),
    )
    db.add(f)
    uw._log(db, d.id, user, "raise_started", f"{name} ({s.name})")
    db.commit()
    return {"id": f.id, "name": f.name}


# ── the plan, on the Investor Relations deal ──────────────────────────────────

def _fund_or_404(db: Session, fund_id: str, lock: bool = False) -> models.IrFund:
    q = db.query(models.IrFund).filter(models.IrFund.id == fund_id)
    if lock:
        q = q.with_for_update()
    f = q.first()
    if f is None:
        raise HTTPException(404, "Deal not found")
    return f


@router.get("/funds/{fund_id}/underwritten")
def underwritten(fund_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The plan kept from Underwriting - for Investor Relations readers who ALSO
    hold the Underwriting grant (Neil). The Underwriting deal is named only
    while it can still be opened there."""
    _need_both(user, db, edit=False)
    f = _fund_or_404(db, fund_id)
    if not f.uw_deal_id:
        raise HTTPException(404, "This deal did not start in Underwriting")
    d = db.query(models.UwDeal).filter(models.UwDeal.id == f.uw_deal_id).first()
    open_ = d is not None and not d.deleted_at and uw._mine_or_real(d, user)
    deal = ({"id": d.id, "name": d.name, "status": d.status, "statusLabel": uw.STATUS_LABELS.get(d.status, "")}
            if open_ else None)
    names = uw._names(db, [(f.underwritten or {}).get("keptBy", "")])
    plan = dict(f.underwritten or {})
    plan["keptByName"] = uw._who(names, plan.get("keptBy", ""))
    return {"plan": plan, "deal": deal, "canUpdate": open_ and ir_edit(user, db)}


class UpdateIn(BaseModel):
    scenarioId: str = Field(max_length=80)
    scenarioRev: int
    plan: dict = Field(default_factory=dict)


@router.post("/funds/{fund_id}/underwritten")
def update_underwritten(fund_id: str, body: UpdateIn, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Update From Underwriting: keep the plan again from a scenario as it is
    now. Only the plan changes - the deal's terms and waterfall are Investor
    Relations' own once the raise has started."""
    _need_both(user, db, edit=True)
    uw._sized(body.plan, 120_000, "The plan")
    f = _fund_or_404(db, fund_id, lock=True)
    if not f.uw_deal_id:
        raise HTTPException(404, "This deal did not start in Underwriting")
    d = uw._deal_or_404(db, f.uw_deal_id, user)
    s = _scenario(db, d, body.scenarioId, body.scenarioRev)
    f.underwritten = _plan(d, s, body.plan, user)
    f.uw_scenario_id = s.id
    f.updated_at = ir._now_iso()
    uw._log(db, d.id, user, "raise_updated", f"{f.name} ({s.name})")
    db.commit()
    return {"ok": True, "keptAt": f.underwritten["keptAt"]}
