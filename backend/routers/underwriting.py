"""Underwriting (Neil, 12/08/2026, docs/Underwriting.md): deal analysis for
storage, RV and boat storage and the other income a storage property can
carry, with construction and phase planning.

The engine is in the browser (frontend/src/underwriting/engine) so a change
shows its effect as it is typed; this file is the store. A deal has
scenarios; a scenario is the whole input model plus the few headline figures
the engine worked out at the last save (so the deals list and Compare never
run a model). The server computes neither - it keeps them, guards them with
a rev (a save against an older rev is a conflict, never an overwrite) and
keeps the Library of saved pieces.

Access is the `underwriting` grant, like Investor Relations: Viewer reads,
Editor builds and saves, Full also deletes from the Trash and keeps the
shared Library. An Administrator needs no grant. Never an outside guest.
Nothing here calls Intacct or writes to another module. The only read from
another module is the competitor bring-in, which follows Operations' own rule.

The market study (competitors, their rate surveys, new supply, the trade
area) belongs to the DEAL, not a scenario - the competitors are the same
whatever strategy is tried - and saves by itself with its own rev.

The AI helpers (underwriting_ai.py) are DORMANT until Nexus AI is on, the one
switch in ai_switch.py. Off: `/me` says `ai: false` and each route answers
424. On: each returns a DRAFT for a person to review; nothing is saved here.

  GET    /underwriting/me
  GET    /underwriting/deals                    live deals, each with its base scenario's headline
  POST   /underwriting/deals                    a deal and its first scenario
  GET    /underwriting/deals/{id}               the deal, its scenarios (with models) and its trail
  PATCH  /underwriting/deals/{id}               name, status, address... (rev)
  POST   /underwriting/deals/{id}/trash | /restore
  DELETE /underwriting/deals/{id}               forever, from the Trash only (Full)
  GET    /underwriting/trash
  POST   /underwriting/deals/{id}/scenarios     a new scenario (a copy, usually)
  PUT    /underwriting/scenarios/{sid}          save a model (rev)
  POST   /underwriting/scenarios/{sid}/base     make it the deal's base case
  DELETE /underwriting/scenarios/{sid}          never the base case
  GET    /underwriting/library                  shared items and the caller's own
  POST   /underwriting/library
  PUT    /underwriting/library/{id}
  DELETE /underwriting/library/{id}
  PUT    /underwriting/deals/{id}/market        save the market study (its own rev)
  GET    /underwriting/ops/facilities           our facilities with competitors on file (Operations' reach)
  GET    /underwriting/ops/competitors          one facility's competitors and their latest rates
  POST   /underwriting/ai/memo | /competitors | /offering    drafts; 424 while AI is off
"""
import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import false, func, or_
from sqlalchemy.orm import Session

import models
import ops_access
import place_view
import property_links
import underwriting_ai
from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, get_current_user
from database import get_db

router = APIRouter(prefix="/underwriting", tags=["Underwriting"], dependencies=[Depends(get_current_user)])

MODULE = "underwriting"
KINDS = ("acquisition", "development", "expansion", "conversion", "refinance")
STATUSES = ("screening", "underwriting", "loi", "contract", "closed", "passed")
# The words for a kind and a stage, for the places outside Underwriting that name a deal
# (header search, a property's page). The same words as the browser's DEAL_KINDS and
# DEAL_STATUSES (frontend/src/underwriting/engine/defaults.js) - test_underwriting keeps them in step.
KIND_LABELS = {"acquisition": "Acquisition", "development": "Ground-Up Development",
               "expansion": "Expansion or Modification", "conversion": "Conversion",
               "refinance": "Refinance or Hold Review"}
STATUS_LABELS = {"screening": "Screening", "underwriting": "Underwriting", "loi": "LOI Out",
                 "contract": "Under Contract", "closed": "Closed", "passed": "Passed"}
LIBRARY_KINDS = ("playbook", "unit_mix", "income", "expenses", "build", "capital", "rules", "logic", "comp_set")
MAX_MODEL_BYTES = 600_000       # a big model is ~60 KB; this is a ceiling, not a target
MAX_RESULTS_BYTES = 8_000
MAX_SCENARIOS = 40
MAX_MARKET_BYTES = 400_000      # 60 competitors with two years of monthly surveys is ~150 KB
# A deal's key dates. `other` carries a label of its own; the rest are named here and by the
# screen (frontend/src/underwriting/dealDates.js DATE_KINDS - test_underwriting.py keeps them equal).
DATE_LABELS = {"offers_due": "Offers Due", "loi": "LOI Sent", "psa": "Contract Signed", "dd_end": "Due Diligence Ends",
               "deposit_hard": "Deposit Goes Hard", "financing": "Financing Deadline", "closing": "Closing", "other": "Other"}
DATE_KINDS = tuple(DATE_LABELS)
MAX_DATES = 30


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def _rank(user: dict, db: Session) -> int:
    """0 none, 1 viewer, 2 editor, 3 full. An Administrator is Full."""
    if user.get("external"):
        return 0
    if user.get("level", 0) >= _LEVELS["administrator"]:
        return _MODULE_LEVEL_RANK["full"]
    return _module_level(user["email"], MODULE, db)


def _require(min_level: str):
    need = _MODULE_LEVEL_RANK[min_level]

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        rank = _rank(user, db)
        if rank < need:
            raise HTTPException(403, "You don't have access to this screen" if rank == 0
                                else "Your Underwriting access does not allow this")
        user["uw_rank"] = rank
        return user
    return _check


can_read = _require("viewer")
can_edit = _require("editor")
can_full = _require("full")


def _sized(value: Any, limit: int, what: str) -> dict:
    if not isinstance(value, dict):
        raise HTTPException(422, f"{what} must be an object")
    if len(json.dumps(value, separators=(",", ":"))) > limit:
        raise HTTPException(413, f"{what} is too large to save")
    return value


def _names(db: Session, emails) -> dict:
    """Display names for a set of work emails, in ONE statement."""
    wanted = sorted({(e or "").lower() for e in emails if e})
    if not wanted:
        return {}
    rows = (db.query(models.NexusEmployee.work_email, models.NexusEmployee.first_name, models.NexusEmployee.last_name)
            .filter(models.NexusEmployee.work_email.in_(wanted)).all())
    return {(e or "").lower(): f"{f or ''} {l or ''}".strip() for e, f, l in rows}


def _who(names: dict, email: str) -> str:
    return names.get((email or "").lower()) or (email or "").split("@")[0]


def _log(db: Session, deal_id: str, user: dict, action: str, detail: str = "") -> None:
    db.add(models.UwActivity(id=str(uuid.uuid4()), deal_id=deal_id, at=_now(), by=user["email"],
                             action=action, detail=detail[:300]))


_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _clean_dates(rows: Any) -> list:
    """A deal's key dates as they are kept: known kinds, a real day or none, bounded words.
    A row with neither a day nor a label says nothing and is dropped."""
    out = []
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict) or len(out) >= MAX_DATES:
            continue
        kind = r.get("kind") if r.get("kind") in DATE_KINDS else "other"
        on = str(r.get("on") or "").strip()[:10]
        if on:
            try:
                datetime.strptime(on, "%Y-%m-%d")
            except ValueError:
                on = ""
            if on and not _DAY_RE.match(on):
                on = ""
        label = str(r.get("label") or "").strip()[:80]
        if not on and not label and kind == "other":
            continue
        out.append({"id": str(r.get("id") or uuid.uuid4())[:40], "kind": kind, "label": label, "on": on,
                    "note": str(r.get("note") or "").strip()[:240], "done": bool(r.get("done"))})
    return out


def date_label(row: dict) -> str:
    """What a key date is called: its own words for "Other", the kind's otherwise."""
    if row.get("kind") == "other" or row.get("kind") not in DATE_LABELS:
        return row.get("label") or "Other"
    return DATE_LABELS[row["kind"]]


def _deal_out(d: models.UwDeal, names: dict, headline: Optional[dict] = None, scenario_count: int = 0) -> dict:
    return {
        "dates": d.dates or [],
        "id": d.id, "name": d.name, "kind": d.kind, "status": d.status, "address": d.address, "city": d.city,
        "state": d.state, "propertyAssetId": d.property_asset_id, "facilityId": d.facility_id or "", "source": d.source,
        "baseScenarioId": d.base_scenario_id, "rev": d.rev,
        "createdBy": d.created_by, "createdByName": _who(names, d.created_by), "createdAt": d.created_at,
        "updatedBy": d.updated_by, "updatedByName": _who(names, d.updated_by), "updatedAt": d.updated_at,
        "deletedAt": d.deleted_at, "deletedByName": _who(names, d.deleted_by) if d.deleted_by else "",
        "headline": headline or {}, "scenarioCount": scenario_count, "demo": bool(d.demo),
    }


def _scenario_out(s: models.UwScenario, names: dict, with_model: bool = True) -> dict:
    out = {
        "id": s.id, "dealId": s.deal_id, "name": s.name, "note": s.note, "results": s.results or {},
        "sort": s.sort, "rev": s.rev, "updatedBy": s.updated_by, "updatedByName": _who(names, s.updated_by),
        "updatedAt": s.updated_at, "createdAt": s.created_at,
    }
    if with_model:
        out["model"] = s.model or {}
    return out


def _mine_or_real(d: models.UwDeal, user: dict) -> bool:
    """A demo deal is its adder's alone (Neil, 12/10/2026): nobody else lists, finds or
    opens it, so a demo never stands in the pipeline beside a real deal."""
    return not d.demo or (d.created_by or "").lower() == (user.get("email") or "").lower()


def _deal_or_404(db: Session, deal_id: str, user: dict, lock: bool = False,
                 trashed: Optional[bool] = False) -> models.UwDeal:
    q = db.query(models.UwDeal).filter(models.UwDeal.id == deal_id)
    if lock:
        q = q.with_for_update()
    d = q.first()
    if (d is None or (trashed is False and d.deleted_at) or (trashed is True and not d.deleted_at)
            or not _mine_or_real(d, user)):
        raise HTTPException(404, "Deal not found")
    return d


def visible_deals(q, user: dict):
    """A query over UwDeal narrowed to what the caller may see: every real deal and
    their own demos. Every list of deals goes through it."""
    return q.filter(or_(models.UwDeal.demo.is_(false()), models.UwDeal.demo.is_(None),
                        func.lower(models.UwDeal.created_by) == (user.get("email") or "").lower()))


def _touch(d: models.UwDeal, user: dict) -> None:
    d.updated_by = user["email"]
    d.updated_at = _now()


# ── Who am I here ──────────────────────────────────────────────────────────

@router.get("/me")
def me(user: dict = Depends(can_read)):
    rank = user["uw_rank"]
    return {"level": {1: "viewer", 2: "editor", 3: "full"}[rank], "canEdit": rank >= 2, "canFull": rank >= 3,
            "email": user["email"], "ai": underwriting_ai.configured()}


# ── Deals ──────────────────────────────────────────────────────────────────

def _list(db: Session, user: dict, trashed: bool) -> list:
    q = visible_deals(db.query(models.UwDeal), user)
    q = q.filter(models.UwDeal.deleted_at != "") if trashed else q.filter(models.UwDeal.deleted_at == "")
    deals = q.order_by(models.UwDeal.updated_at.desc()).all()
    if not deals:
        return []
    ids = [d.id for d in deals]
    # Every deal's scenarios in ONE statement, without the models.
    rows = (db.query(models.UwScenario.id, models.UwScenario.deal_id, models.UwScenario.results)
            .filter(models.UwScenario.deal_id.in_(ids)).all())
    by_id = {sid: res for sid, _deal, res in rows}
    counts: dict = {}
    for _sid, deal_id, _res in rows:
        counts[deal_id] = counts.get(deal_id, 0) + 1
    names = _names(db, [e for d in deals for e in (d.created_by, d.updated_by, d.deleted_by)])
    return [_deal_out(d, names, by_id.get(d.base_scenario_id) or {}, counts.get(d.id, 0)) for d in deals]


@router.get("/deals")
def list_deals(user: dict = Depends(can_read), db: Session = Depends(get_db)):
    return {"deals": _list(db, user, trashed=False)}


@router.get("/trash")
def list_trash(user: dict = Depends(can_read), db: Session = Depends(get_db)):
    return {"deals": _list(db, user, trashed=True)}


class DealIn(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    kind: str = "acquisition"
    status: str = "screening"
    address: str = Field(default="", max_length=240)
    city: str = Field(default="", max_length=120)
    state: str = Field(default="", max_length=2)
    propertyAssetId: str = Field(default="", max_length=80)
    facilityId: str = Field(default="", max_length=80)
    source: str = Field(default="", max_length=200)
    scenarioName: str = Field(default="Base Case", max_length=120)
    model: dict = Field(default_factory=dict)
    results: dict = Field(default_factory=dict)
    demo: bool = False


NO_PLACE_ON_DEMO = "A demo deal cannot be tied to one of our places"


@router.post("/deals")
def create_deal(body: DealIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    if body.kind not in KINDS or body.status not in STATUSES:
        raise HTTPException(422, "Unknown deal kind or status")
    if body.demo and (body.propertyAssetId.strip() or body.facilityId.strip()):
        raise HTTPException(422, NO_PLACE_ON_DEMO)
    _check_places(db, user, body.propertyAssetId.strip(), body.facilityId.strip())
    now = _now()
    deal = models.UwDeal(
        id=str(uuid.uuid4()), name=body.name.strip(), kind=body.kind, status=body.status, address=body.address.strip(),
        city=body.city.strip(), state=body.state.strip().upper(), property_asset_id=body.propertyAssetId.strip(),
        facility_id=body.facilityId.strip(), source=body.source.strip(), rev=1, created_by=user["email"], created_at=now, updated_by=user["email"],
        updated_at=now, deleted_at="", deleted_by="", demo=bool(body.demo))
    sc = models.UwScenario(
        id=str(uuid.uuid4()), deal_id=deal.id, name=body.scenarioName.strip() or "Base Case", note="",
        model=_sized(body.model, MAX_MODEL_BYTES, "The model"), results=_sized(body.results, MAX_RESULTS_BYTES, "The results"),
        sort=0, rev=1, created_by=user["email"], created_at=now, updated_by=user["email"], updated_at=now)
    deal.base_scenario_id = sc.id
    db.add(deal)
    db.add(sc)
    _log(db, deal.id, user, "demo_added" if deal.demo else "created", deal.name)
    db.commit()
    names = _names(db, [user["email"]])
    return {"deal": _deal_out(deal, names, sc.results, 1), "scenarios": [_scenario_out(sc, names)]}


def _check_places(db: Session, user: dict, property_id: str, facility_id: str) -> None:
    """A deal is tied to one of our places only by someone who could open that place: a
    property by Asset Management's own rule, a facility by Operations' (`_ops_reach`).
    Refused with the same words whether the place is missing or not theirs."""
    if property_id:
        prop = db.get(models.PropertyAsset, property_id)
        if (prop is None or not place_view.may_open_assets(db, user)
                or not property_links.is_listed(prop, user, db)):
            raise HTTPException(400, "That property is not one you can open in Asset Management")
    if facility_id:
        reached = _ops_reach(user, db)
        if (reached is None or not ops_access.sees(reached, facility_id)
                or db.get(models.CubbyFacility, facility_id) is None):
            raise HTTPException(400, "That facility is not one you can open in Operations")


def received_counts(db: Session, deal_id: str) -> dict:
    """How many packages the deal has received and how many readings wait to be gone
    through (routers/underwriting_packages.py) - one statement."""
    rows = (db.query(models.UwPackage.id, models.UwReading.status)
            .outerjoin(models.UwReading, models.UwReading.package_id == models.UwPackage.id)
            .filter(models.UwPackage.deal_id == deal_id, models.UwPackage.removed_at == "").all())
    return {"packages": len({pid for pid, _ in rows}), "drafts": sum(1 for _, st in rows if st == "draft")}


@router.get("/deals/{deal_id}")
def get_deal(deal_id: str, user: dict = Depends(can_read), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, trashed=None)
    scs = (db.query(models.UwScenario).filter(models.UwScenario.deal_id == d.id)
           .order_by(models.UwScenario.sort, models.UwScenario.created_at).all())
    trail = (db.query(models.UwActivity).filter(models.UwActivity.deal_id == d.id)
             .order_by(models.UwActivity.at.desc()).limit(60).all())
    names = _names(db, [d.created_by, d.updated_by, d.deleted_by] + [s.updated_by for s in scs] + [a.by for a in trail])
    base = next((s for s in scs if s.id == d.base_scenario_id), None)
    return {
        "deal": _deal_out(d, names, (base.results if base else {}) or {}, len(scs)),
        "scenarios": [_scenario_out(s, names) for s in scs],
        "market": d.market or {}, "marketRev": d.market_rev or 0,
        "received": received_counts(db, d.id),
        "activity": [{"id": a.id, "at": a.at, "by": a.by, "byName": _who(names, a.by), "action": a.action,
                      "detail": a.detail} for a in trail],
    }


class DealPatch(BaseModel):
    rev: int
    name: Optional[str] = Field(default=None, max_length=160)
    kind: Optional[str] = None
    status: Optional[str] = None
    address: Optional[str] = Field(default=None, max_length=240)
    city: Optional[str] = Field(default=None, max_length=120)
    state: Optional[str] = Field(default=None, max_length=2)
    propertyAssetId: Optional[str] = Field(default=None, max_length=80)
    facilityId: Optional[str] = Field(default=None, max_length=80)
    source: Optional[str] = Field(default=None, max_length=200)
    dates: Optional[list] = None


@router.patch("/deals/{deal_id}")
def patch_deal(deal_id: str, body: DealPatch, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, lock=True)
    if body.rev != d.rev:
        raise HTTPException(409, "Someone else changed this deal. Reload to see their change.")
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(422, "A deal needs a name")
        d.name = body.name.strip()
    if body.kind is not None:
        if body.kind not in KINDS:
            raise HTTPException(422, "Unknown deal kind")
        d.kind = body.kind
    if body.status is not None and body.status != d.status:
        if body.status not in STATUSES:
            raise HTTPException(422, "Unknown status")
        _log(db, d.id, user, "status", f"{d.status} -> {body.status}")
        d.status = body.status
    # A place is checked only when it CHANGES: someone with no way into Operations or Asset
    # Management still renames a deal that is tied to one.
    pid = body.propertyAssetId.strip() if body.propertyAssetId is not None else d.property_asset_id
    fid = body.facilityId.strip() if body.facilityId is not None else (d.facility_id or "")
    if d.demo and (pid or fid):
        raise HTTPException(422, NO_PLACE_ON_DEMO)
    _check_places(db, user, pid if pid != d.property_asset_id else "", fid if fid != (d.facility_id or "") else "")
    for field, col in (("address", "address"), ("city", "city"), ("source", "source"),
                       ("propertyAssetId", "property_asset_id"), ("facilityId", "facility_id")):
        v = getattr(body, field)
        if v is not None:
            setattr(d, col, v.strip())
    if body.state is not None:
        d.state = body.state.strip().upper()
    if body.dates is not None:
        dates = _clean_dates(body.dates)
        if dates != (d.dates or []):
            # The dates save as they are typed: one line on the trail an hour per person.
            last = (db.query(models.UwActivity.at)
                    .filter(models.UwActivity.deal_id == d.id, models.UwActivity.action == "dates",
                            models.UwActivity.by == user["email"])
                    .order_by(models.UwActivity.at.desc()).first())
            hour_ago = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S")
            if last is None or (last[0] or "") < hour_ago:
                n = sum(1 for r in dates if r["on"])
                _log(db, d.id, user, "dates", f"{n} date{'' if n == 1 else 's'} on file")
            d.dates = dates
    d.rev += 1
    _touch(d, user)
    db.commit()
    return {"deal": _deal_out(d, _names(db, [d.created_by, d.updated_by]))}


@router.post("/deals/{deal_id}/trash")
def trash_deal(deal_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, lock=True)
    d.deleted_at = _now()
    d.deleted_by = user["email"]
    _log(db, d.id, user, "trashed")
    db.commit()
    return {"ok": True}


@router.post("/demos/trash")
def trash_my_demos(user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    """Remove Demo Deals: every demo the caller added goes to the Trash (they come back
    from there like any deal). Nobody else's demo is touched - nobody else's is seen."""
    mine = (db.query(models.UwDeal)
            .filter(models.UwDeal.demo.is_(True), models.UwDeal.deleted_at == "",
                    func.lower(models.UwDeal.created_by) == user["email"].lower())
            .with_for_update().all())
    now = _now()
    for d in mine:
        d.deleted_at, d.deleted_by = now, user["email"]
        _log(db, d.id, user, "trashed", "demo")
    db.commit()
    return {"trashed": [d.id for d in mine]}


@router.post("/deals/{deal_id}/restore")
def restore_deal(deal_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, lock=True, trashed=True)
    d.deleted_at = ""
    d.deleted_by = ""
    _log(db, d.id, user, "restored")
    db.commit()
    return {"ok": True}


@router.delete("/deals/{deal_id}")
def delete_deal(deal_id: str, user: dict = Depends(can_full), db: Session = Depends(get_db)):
    """Forever, and only from the Trash - a live deal is moved there first."""
    d = _deal_or_404(db, deal_id, user, lock=True, trashed=True)
    db.query(models.UwScenario).filter(models.UwScenario.deal_id == d.id).delete(synchronize_session=False)
    db.query(models.UwActivity).filter(models.UwActivity.deal_id == d.id).delete(synchronize_session=False)
    db.delete(d)
    db.commit()
    return {"ok": True}


# ── Scenarios ──────────────────────────────────────────────────────────────

class ScenarioIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    note: str = Field(default="", max_length=2000)
    model: dict = Field(default_factory=dict)
    results: dict = Field(default_factory=dict)


@router.post("/deals/{deal_id}/scenarios")
def add_scenario(deal_id: str, body: ScenarioIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, lock=True)
    existing = db.query(models.UwScenario.sort).filter(models.UwScenario.deal_id == d.id).all()
    if len(existing) >= MAX_SCENARIOS:
        raise HTTPException(409, f"A deal holds {MAX_SCENARIOS} scenarios at most. Remove one first.")
    now = _now()
    sc = models.UwScenario(
        id=str(uuid.uuid4()), deal_id=d.id, name=body.name.strip(), note=body.note.strip(),
        model=_sized(body.model, MAX_MODEL_BYTES, "The model"), results=_sized(body.results, MAX_RESULTS_BYTES, "The results"),
        sort=max([s for (s,) in existing] + [-1]) + 1, rev=1, created_by=user["email"], created_at=now,
        updated_by=user["email"], updated_at=now)
    db.add(sc)
    _log(db, d.id, user, "scenario_added", sc.name)
    _touch(d, user)
    db.commit()
    return {"scenario": _scenario_out(sc, _names(db, [user["email"]]))}


class ScenarioSave(BaseModel):
    rev: int
    name: Optional[str] = Field(default=None, max_length=120)
    note: Optional[str] = Field(default=None, max_length=2000)
    model: Optional[dict] = None
    results: Optional[dict] = None


def _scenario_locked(db: Session, sid: str) -> models.UwScenario:
    sc = db.query(models.UwScenario).filter(models.UwScenario.id == sid).with_for_update().first()
    if sc is None:
        raise HTTPException(404, "Scenario not found")
    return sc


@router.put("/scenarios/{sid}")
def save_scenario(sid: str, body: ScenarioSave, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    sc = _scenario_locked(db, sid)
    d = _deal_or_404(db, sc.deal_id, user)
    if body.rev != sc.rev:
        names = _names(db, [sc.updated_by])
        raise HTTPException(409, detail={"message": "This scenario was changed somewhere else.",
                                         "current": _scenario_out(sc, names)})
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(422, "A scenario needs a name")
        if body.name.strip() != sc.name:
            _log(db, d.id, user, "scenario_renamed", f"{sc.name} -> {body.name.strip()}")
        sc.name = body.name.strip()
    if body.note is not None:
        sc.note = body.note.strip()
    if body.model is not None:
        sc.model = _sized(body.model, MAX_MODEL_BYTES, "The model")
    if body.results is not None:
        sc.results = _sized(body.results, MAX_RESULTS_BYTES, "The results")
    sc.rev += 1
    sc.updated_by = user["email"]
    sc.updated_at = _now()
    _touch(d, user)
    db.commit()
    return {"scenario": _scenario_out(sc, _names(db, [user["email"]]), with_model=False)}


@router.post("/scenarios/{sid}/base")
def make_base(sid: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    sc = _scenario_locked(db, sid)
    d = _deal_or_404(db, sc.deal_id, user, lock=True)
    if d.base_scenario_id != sc.id:
        d.base_scenario_id = sc.id
        d.rev += 1
        _log(db, d.id, user, "base_changed", sc.name)
        _touch(d, user)
        db.commit()
    return {"ok": True, "baseScenarioId": sc.id, "dealRev": d.rev}


@router.delete("/scenarios/{sid}")
def delete_scenario(sid: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    sc = _scenario_locked(db, sid)
    d = _deal_or_404(db, sc.deal_id, user, lock=True)
    if d.base_scenario_id == sc.id:
        raise HTTPException(409, "This is the base case. Make another scenario the base case first.")
    _log(db, d.id, user, "scenario_removed", sc.name)
    db.delete(sc)
    _touch(d, user)
    db.commit()
    return {"ok": True}


# ── Library ────────────────────────────────────────────────────────────────

def _item_out(i: models.UwLibraryItem, names: dict, me_email: str, with_data: bool = True) -> dict:
    out = {
        "id": i.id, "kind": i.kind, "name": i.name, "description": i.description, "shared": bool(i.shared),
        "isDefault": bool(i.is_default), "defaultFor": i.default_for, "owner": i.owner, "ownerName": _who(names, i.owner),
        "mine": (i.owner or "").lower() == me_email.lower(), "updatedAt": i.updated_at,
        "updatedByName": _who(names, i.updated_by),
    }
    if with_data:
        out["data"] = i.data or {}
    return out


def _item_for_write(db: Session, item_id: str, user: dict) -> models.UwLibraryItem:
    """An item its owner may change; a shared one, also anyone with Full.
    Someone else's private item is simply not there."""
    i = db.query(models.UwLibraryItem).filter(models.UwLibraryItem.id == item_id).with_for_update().first()
    mine = i is not None and (i.owner or "").lower() == user["email"].lower()
    if i is None or (not mine and not i.shared):
        raise HTTPException(404, "Library item not found")
    if not mine and user["uw_rank"] < _MODULE_LEVEL_RANK["full"]:
        raise HTTPException(403, "Only its owner, or someone with Full access, changes a shared item")
    return i


@router.get("/library")
def list_library(kind: str = "", user: dict = Depends(can_read), db: Session = Depends(get_db)):
    q = db.query(models.UwLibraryItem).filter(
        (models.UwLibraryItem.shared.is_(True)) | (models.UwLibraryItem.owner == user["email"].lower()))
    if kind:
        q = q.filter(models.UwLibraryItem.kind == kind)
    items = q.order_by(models.UwLibraryItem.kind, models.UwLibraryItem.name).all()
    names = _names(db, [e for i in items for e in (i.owner, i.updated_by)])
    return {"items": [_item_out(i, names, user["email"]) for i in items]}


class ItemIn(BaseModel):
    kind: str
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=600)
    data: dict = Field(default_factory=dict)
    shared: bool = False
    isDefault: bool = False
    defaultFor: str = Field(default="", max_length=40)


def _one_default(db: Session, item: models.UwLibraryItem) -> None:
    """One default playbook per deal kind among the shared ones, and one per
    person among their own."""
    if not item.is_default:
        return
    q = db.query(models.UwLibraryItem).filter(
        models.UwLibraryItem.kind == item.kind, models.UwLibraryItem.default_for == item.default_for,
        models.UwLibraryItem.id != item.id, models.UwLibraryItem.is_default.is_(True),
        models.UwLibraryItem.shared.is_(bool(item.shared)))
    if not item.shared:
        q = q.filter(models.UwLibraryItem.owner == item.owner)
    for other in q.all():
        other.is_default = False


@router.post("/library")
def add_item(body: ItemIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    if body.kind not in LIBRARY_KINDS:
        raise HTTPException(422, "Unknown kind of library item")
    if body.defaultFor and body.defaultFor not in KINDS:
        raise HTTPException(422, "Unknown deal kind")
    now = _now()
    item = models.UwLibraryItem(
        id=str(uuid.uuid4()), kind=body.kind, name=body.name.strip(), description=body.description.strip(),
        data=_sized(body.data, MAX_MODEL_BYTES, "The item"), shared=body.shared, is_default=body.isDefault,
        default_for=body.defaultFor, owner=user["email"].lower(), created_at=now, updated_by=user["email"], updated_at=now)
    db.add(item)
    db.flush()
    _one_default(db, item)
    db.commit()
    return {"item": _item_out(item, _names(db, [user["email"]]), user["email"])}


class ItemPatch(BaseModel):
    name: Optional[str] = Field(default=None, max_length=120)
    description: Optional[str] = Field(default=None, max_length=600)
    data: Optional[dict] = None
    shared: Optional[bool] = None
    isDefault: Optional[bool] = None
    defaultFor: Optional[str] = Field(default=None, max_length=40)


@router.put("/library/{item_id}")
def save_item(item_id: str, body: ItemPatch, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    item = _item_for_write(db, item_id, user)
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(422, "A library item needs a name")
        item.name = body.name.strip()
    if body.description is not None:
        item.description = body.description.strip()
    if body.data is not None:
        item.data = _sized(body.data, MAX_MODEL_BYTES, "The item")
    if body.shared is not None:
        item.shared = body.shared
    if body.defaultFor is not None:
        if body.defaultFor and body.defaultFor not in KINDS:
            raise HTTPException(422, "Unknown deal kind")
        item.default_for = body.defaultFor
    if body.isDefault is not None:
        item.is_default = body.isDefault
    item.updated_by = user["email"]
    item.updated_at = _now()
    db.flush()
    _one_default(db, item)
    db.commit()
    return {"item": _item_out(item, _names(db, [item.owner, user["email"]]), user["email"])}


@router.delete("/library/{item_id}")
def delete_item(item_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    item = _item_for_write(db, item_id, user)
    db.delete(item)
    db.commit()
    return {"ok": True}


# ── The market study ───────────────────────────────────────────────────────

class MarketSave(BaseModel):
    rev: int
    market: dict


def _market_out(d: models.UwDeal) -> dict:
    return {"market": d.market or {}, "marketRev": d.market_rev or 0}


@router.put("/deals/{deal_id}/market")
def save_market(deal_id: str, body: MarketSave, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    d = _deal_or_404(db, deal_id, user, lock=True)
    if body.rev != (d.market_rev or 0):
        raise HTTPException(409, detail={"message": "The market study was changed somewhere else.",
                                         "current": _market_out(d)})
    d.market = _sized(body.market, MAX_MARKET_BYTES, "The market study")
    d.market_rev = (d.market_rev or 0) + 1
    _touch(d, user)
    # The study saves as it is typed: one line on the trail an hour per person, not one a keystroke.
    last = (db.query(models.UwActivity.at)
            .filter(models.UwActivity.deal_id == d.id, models.UwActivity.action == "market_updated",
                    models.UwActivity.by == user["email"])
            .order_by(models.UwActivity.at.desc()).first())
    hour_ago = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S")
    if last is None or (last[0] or "") < hour_ago:
        comps = body.market.get("competitors")
        n = len(comps) if isinstance(comps, list) else 0
        _log(db, d.id, user, "market_updated", f"{n} competitor{'' if n == 1 else 's'} on file")
    db.commit()
    return {"marketRev": d.market_rev}


# ── Bring competitors in from Operations ───────────────────────────────────
# Operations > Market Rates already keeps the competitors around OUR
# facilities. An expansion or a deal next door starts from those instead of
# retyping them. Read only, a COPY into the deal's study (the deal never
# changes Operations), and by Operations' own rule: its read gate (a
# Supervisor and above, or the Operations grant) and `ops_access.reach` for
# which facilities. Someone outside that gets an empty list, never an error -
# the Market tab then simply shows no bring-in.

OPS_RATE_DAYS = 400


def _ops_reach(user: dict, db: Session) -> Optional[dict]:
    if user.get("level", 0) < 2 and _module_level(user["email"], "operations", db) < _MODULE_LEVEL_RANK["viewer"]:
        return None
    return ops_access.reach(user, db)


@router.get("/ops/facilities")
def ops_facilities(user: dict = Depends(can_read), db: Session = Depends(get_db)):
    reached = _ops_reach(user, db)
    if reached is None:
        return {"facilities": []}
    counts = dict(db.query(models.OpsCompetitor.facility_id, func.count(models.OpsCompetitor.id))
                  .filter(models.OpsCompetitor.active.is_(True)).group_by(models.OpsCompetitor.facility_id).all())
    counts = {f: n for f, n in counts.items() if ops_access.sees(reached, f)}
    if not counts:
        return {"facilities": []}
    rows = (db.query(models.CubbyFacility.facility_id, models.CubbyFacility.name)
            .filter(models.CubbyFacility.facility_id.in_(sorted(counts))).all())
    out = [{"id": fid, "name": name or "A facility", "competitors": counts[fid]} for fid, name in rows]
    return {"facilities": sorted(out, key=lambda r: r["name"].lower())}


def _ops_label(r: models.OpsCompetitorRate) -> str:
    size = f"{r.width:g}x{r.depth:g}"
    if r.parking:
        return f"{size} Parking"
    if r.climate:
        return f"{size} Climate"
    if r.drive_up:
        return f"{size} Drive-Up"
    return size


@router.get("/ops/competitors")
def ops_competitors(facility_id: str, user: dict = Depends(can_read), db: Session = Depends(get_db)):
    reached = _ops_reach(user, db)
    if reached is None or not ops_access.sees(reached, facility_id):
        raise HTTPException(404, "Facility not found")
    comps = (db.query(models.OpsCompetitor)
             .filter(models.OpsCompetitor.facility_id == facility_id, models.OpsCompetitor.active.is_(True))
             .order_by(models.OpsCompetitor.distance_miles, models.OpsCompetitor.name).all())
    if not comps:
        return {"competitors": []}
    since = (datetime.now(timezone.utc) - timedelta(days=OPS_RATE_DAYS)).strftime("%Y-%m-%d")
    rates = (db.query(models.OpsCompetitorRate)
             .filter(models.OpsCompetitorRate.competitor_id.in_([c.id for c in comps]),
                     models.OpsCompetitorRate.observed_on >= since)
             .order_by(models.OpsCompetitorRate.observed_on.desc(), models.OpsCompetitorRate.created_at.desc()).all())
    newest: dict = {}                         # competitor -> {label: row}; rows arrive newest first
    for r in rates:
        if (r.rate_cents or 0) <= 0 or not r.width or not r.depth:
            continue
        newest.setdefault(r.competitor_id, {}).setdefault(_ops_label(r), r)
    out = []
    for c in comps:
        rows = sorted(newest.get(c.id, {}).items(), key=lambda kv: (kv[1].width * kv[1].depth, kv[0]))
        out.append({
            "opsId": c.id, "name": c.name or "", "address": c.address or "",
            "distanceMiles": round(c.distance_miles, 2) if c.distance_miles else None,
            "website": c.website or "", "notes": (c.notes or "")[:600],
            "rates": [{"label": label, "sf": round(r.width * r.depth), "rate": round(r.rate_cents / 100, 2),
                       "date": r.observed_on or "", "promo": r.promo or ""} for label, r in rows],
        })
    return {"competitors": out}


# ── AI helpers (dormant) ───────────────────────────────────────────────────
# Off until Nexus AI is on - see underwriting_ai.py. A helper answers 424
# ("not connected") while it is off, never a 401 (the app reads a 401 as a
# dead sign-in). Each returns a draft and saves NOTHING: the screen shows it
# and a person keeps what they want. The session is handed back before the
# model is called, so a slow answer never holds a database connection.

class AiMemoIn(BaseModel):
    facts: str = Field(min_length=40, max_length=underwriting_ai.FACTS_MAX)


class AiTextIn(BaseModel):
    text: str = Field(min_length=40, max_length=underwriting_ai.TEXT_MAX)


def _ai(helper: str, user: dict, db: Session, run):
    if not underwriting_ai.configured():
        raise HTTPException(424, "AI is not connected")
    if not underwriting_ai.allow(helper, user["email"]):
        raise HTTPException(429, "That is a lot of requests in a minute - try again shortly")
    db.close()
    try:
        return run()
    except underwriting_ai.AiUnavailable:
        raise HTTPException(424, "AI could not answer just now - nothing was changed. Try again in a minute.")


@router.post("/ai/memo")
def ai_memo(body: AiMemoIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    return _ai("memo", user, db, lambda: underwriting_ai.memo(body.facts))


@router.post("/ai/competitors")
def ai_competitors(body: AiTextIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    return _ai("competitors", user, db, lambda: underwriting_ai.competitors(body.text))


@router.post("/ai/offering")
def ai_offering(body: AiTextIn, user: dict = Depends(can_edit), db: Session = Depends(get_db)):
    return _ai("offering", user, db, lambda: underwriting_ai.offering(body.text))
