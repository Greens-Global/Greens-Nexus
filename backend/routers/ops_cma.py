"""Operations > Rate Management as a CMA (Miranda, Oct 21 2026) - the comp
set, manual surveys, website price overrides, CSV / XLS import, Rate History
and Review & Push. The overview table is GET /facility-ops/rates
(routers/ops_rates.py); the calculations are ops_cma.py.

  GET    /facility-ops/cma/compset                 competitors (active + closed), latest survey, rates by size
  POST   /facility-ops/cma/competitors             add one (name, address, phone, website, distance, type)
  PATCH  /facility-ops/cma/competitors/{id}        details and the price source (website | manual only)
  POST   /facility-ops/cma/competitors/{id}/close  closed (struck through, out of every average) or reopened
  POST   /facility-ops/cma/surveys                 a manual survey and its rates by unit
  POST   /facility-ops/cma/specials                a competitor's promotion for one size; its rate, date and source stand
  POST   /facility-ops/cma/overrides               use this rate instead of the website's, with a 30-day lock
  POST   /facility-ops/cma/import                  manual rates from a CSV / XLS sheet: preview, then save
  GET    /facility-ops/cma/history                 one unit type: chart points, side cards, change log
  GET    /facility-ops/cma/review                  proposed rate changes + promotions, and what was decided
  POST   /facility-ops/cma/promos                  propose a promotion (Cubby: discount) or the end of one
  DELETE /facility-ops/cma/promos/{id}             withdraw a proposed promotion
  POST   /facility-ops/cma/review/apply            approve: push (switch on) or mark Entered in Cubby
  POST   /facility-ops/cma/review/reject           return proposals to the proposer
  POST   /facility-ops/cma/changes/{id}/entered    an approved change was entered in Cubby by hand
  POST   /facility-ops/cma/changes/{id}/retry      push a queued / failed / held / unconfirmed rate change now (switch on)
  POST   /facility-ops/cma/changes/{id}/check      Check Again: read Cubby for a sent, unconfirmed change (a read only)
  POST   /facility-ops/cma/changes/{id}/withdraw   take back an approved change (a rate not yet in Cubby, or a promotion)
  POST   /facility-ops/cma/changes/{id}/revert     one-click revert to the previous rates

Doors: looking = the rest of Operations (level 2 or an Operations grant).
Surveys, overrides, imports, closing a competitor and proposing promotions =
a manager or an Operations Editor grant (the Proposed-rate door). Approving
or rejecting = an Ops Manager (level 3, or Operations Full); a change over
10% or below the market low needs the Owner (level 4 administrator, or the
Operations Owner grant). Pushing is a Manager and above by TIER only (Neil,
12/09/2026, ops_cubby_push.may_push - an Operations Full grant approves and
marks entered, never pushes) and needs the Push to Cubby switch on
(ops_cubby_push.py) - while it is off nothing here writes to Cubby and the
screen ends in Mark Entered in Cubby.

Every push is careful (12/09/2026, Neil: "it has to work perfectly 100% of
the time" - see `_send`): Cubby is read first and a change whose rates moved
in Cubby since the approval is HELD, never sent; only the rates that change
are sent; Cubby is read again and the change is Pushed only when it holds
what was sent; a send with no answer is UNKNOWN and is read, never re-sent
blind; one open change per pricing group; queued changes go out on the
facility's own day, oldest first, only while their approver is still a
Manager and above; every change commits on its own and no row lock is held
while Cubby is called.

Cubby has NO API to create, change or end a discount program (checked
against https://cubbystorage.github.io/docs/api/, Oct 21 2026: only
discounts/search, read-only), so promotions are recorded, approved and then
entered in Cubby by hand - never pushed.
"""
import asyncio
import json
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import auth
import cubby
import hb_history
import models
import ops_access
import ops_cma
import ops_cubby_push
import ops_market
import ops_rate_mgmt
from auth import get_current_user, require_level_or_module
from database import get_db
from phone_format import address_country, standard
from routers import facility_ops, ops_rates
import job_switch

router = APIRouter(
    prefix="/facility-ops/cma",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(2, "operations", "viewer")), Depends(ops_access.reached)],
)

require_editor = require_level_or_module(3, "operations", "editor")
require_approver = require_level_or_module(3, "operations", "full")

ROLES = {"ops_manager": "Ops Manager", "owner": "Owner"}
NO_DISCOUNT_API = ("Cubby's API cannot create or end a discount, so enter this promotion in Cubby "
                   "(Pricing > Discounts), then mark it Entered in Cubby here.")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(day: str) -> str:
    """YYYY-MM-DD -> MM/DD/YYYY."""
    try:
        return date.fromisoformat(day[:10]).strftime("%m/%d/%Y")
    except (TypeError, ValueError):
        return day or ""


def _usd(c) -> str:
    return "-" if c is None else f"${c / 100:z,.2f}"


def _role_ok(user: dict, role: str, db: Session) -> bool:
    # Neil, 12/09/2026: an Operations Full grant counts as the Owner. With the
    # grant "Owner" level retired (Pranshu, 11/12/2026 - a stored :owner reads
    # as Full), a Full grant passes BOTH roles below, so a Full grant holder
    # may approve a change that "needs the Owner" (over 10%, or below the
    # market low). Keep it - do not narrow the Owner to a tier without Neil.
    lvl = user.get("level", 0)
    try:
        grant = auth._module_level(user["email"], "operations", db)
    except Exception:  # noqa: BLE001
        grant = 0
    if role == "owner":
        return lvl >= 4 or grant >= auth._MODULE_LEVEL_RANK["full"]
    if role == "ops_manager":
        return lvl >= 3 or grant >= auth._MODULE_LEVEL_RANK["full"]
    return False


def _event(db: Session, fid: str, kind: str, text: str, by: str, unit_type: str = "") -> None:
    db.add(models.OpsCmaEvent(id=str(uuid.uuid4()), facility_id=fid, at=_now(), kind=kind,
                              unit_type=unit_type, text=text[:500], by=by))


def _competitor(db: Session, cid: str, active_only: bool = False) -> models.OpsCompetitor:
    c = db.get(models.OpsCompetitor, cid)
    if not c or (not c.active and not c.closed) or (active_only and not c.active):
        raise HTTPException(status_code=404, detail="Competitor not found")
    return c


async def _facility_today(fid: str) -> tuple[dict, date]:
    facility = await facility_ops._facility(fid)
    return facility, date.fromisoformat(facility["asOf"])


# ── Comp set ─────────────────────────────────────────────────────────────────

def _compset(db: Session, facility: dict) -> dict:
    fid = facility["id"]
    today = date.fromisoformat(facility["asOf"])
    origin = (facility.get("lat"), facility.get("lng"))
    comps = (db.query(models.OpsCompetitor).filter(models.OpsCompetitor.facility_id == fid)
             .filter((models.OpsCompetitor.active == True) | (models.OpsCompetitor.closed == True))  # noqa: E712
             .all())
    surveys, standing = ops_rates._latest_surveys(db, fid), ops_rates._standing(db, fid)
    rates = (db.query(models.OpsCompetitorRate).filter(models.OpsCompetitorRate.facility_id == fid)
             .order_by(models.OpsCompetitorRate.observed_on.desc(), models.OpsCompetitorRate.created_at.desc()).all())
    by_comp: dict[str, list] = {}
    for r in rates:
        by_comp.setdefault(r.competitor_id, []).append(r)
    out = []
    for c in comps:
        mine = by_comp.get(c.id, [])
        synced = max((r.observed_on for r in mine if r.source in ("web", "stortrack")), default="")
        locks = sum(1 for r in mine if r.source == "override" and (r.locked_until or "") >= today.isoformat())
        latest: dict[str, models.OpsCompetitorRate] = {}
        for r in mine:          # newest first: the first per size wins
            k = ops_market.size_key(r.width, r.depth, bool(r.parking)) + "|" + (r.space_type or "")
            latest.setdefault(k, r)
        if c.closed:
            badge = "closed"
        elif (c.price_source or "") == "manual" or not synced:
            badge = "manual"
        else:
            badge = "website"
        sv = surveys.get(c.id)
        out.append({
            "id": c.id, "name": c.name, "address": c.address or "", "phone": c.phone or "", "website": c.website or "",
            "distanceMiles": ops_rate_mgmt.distance_miles(c.distance_miles, origin, c.lat, c.lng),
            "propertyType": c.property_type or "", "closed": bool(c.closed), "closedNote": c.closed_note or "",
            "priceSource": c.price_source or "website", "badge": badge, "syncedOn": synced, "lockedOverrides": locks,
            "lastSurvey": {"id": sv.id, "date": sv.survey_date, "method": sv.method, "by": sv.surveyed_by,
                           "special": sv.special or "", "adminFee": sv.admin_fee_cents, "insurance": sv.insurance or ""}
            if sv else None,
            "standing": standing.get(c.id) or {"special": "", "adminFee": None, "insurance": ""},
            "rates": [{"id": r.id, "theirSize": r.their_size or ops_cma.size_label(r.width, r.depth),
                       "width": r.width, "depth": r.depth, "parking": bool(r.parking), "access": r.space_type or "",
                       "street": r.rate_cents, "online": r.online_cents, "promo": r.promo or "",
                       "source": r.source or "manual", "observedOn": r.observed_on,
                       "matchedUnitType": r.matched_unit_type or "", "note": r.size_note or "",
                       "lockedUntil": r.locked_until or "", "overrideReason": r.override_reason or ""}
                      for r in sorted(latest.values(), key=lambda x: (bool(x.parking), (x.width or 0) * (x.depth or 0)))],
        })
    out.sort(key=lambda c: (c["closed"], c["distanceMiles"] is None, c["distanceMiles"] or 0, c["name"]))
    types = [{"name": t["name"], "width": t.get("width") or 0, "depth": t.get("depth") or 0,
              "parking": bool(t.get("parking")), "category": ops_rate_mgmt.category(t)} for t in facility["unitTypes"]]
    return {"facilityId": fid, "facility": facility["shortName"], "name": facility["name"], "asOf": facility["asOf"],
            "competitors": out, "unitTypes": types, "methods": ops_cma.METHODS,
            "storageAccess": list(ops_cma.STORAGE_ACCESS), "parkingAccess": list(ops_cma.PARKING_ACCESS),
            "lockDays": ops_cma.LOCK_DAYS, "readerConnected": facility_ops._engine_connected(),
            "counts": {"active": sum(1 for c in out if not c["closed"]),
                       "website": sum(1 for c in out if c["badge"] == "website"),
                       "manual": sum(1 for c in out if c["badge"] == "manual"),
                       "closed": sum(1 for c in out if c["closed"])}}


@router.get("/compset")
async def compset(facility_id: str, db: Session = Depends(get_db)):
    facility = await facility_ops._facility(facility_id)
    return await asyncio.to_thread(_compset, db, facility)


class CompetitorIn(BaseModel):
    facility_id: Optional[str] = None
    name: Optional[str] = Field(default=None, max_length=120)
    address: Optional[str] = Field(default=None, max_length=240)
    phone: Optional[str] = Field(default=None, max_length=40)
    website: Optional[str] = Field(default=None, max_length=300)
    distance_miles: Optional[float] = Field(default=None, ge=0, le=500)
    property_type: Optional[str] = Field(default=None, max_length=80)
    price_source: Optional[Literal["website", "manual"]] = None


@router.post("/competitors", status_code=201)
async def add_competitor(body: CompetitorIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(status_code=422, detail="A competitor needs a name")
    facility = await facility_ops._facility(body.facility_id or "")

    def _save():
        c = models.OpsCompetitor(id=str(uuid.uuid4()), facility_id=facility["id"], name=body.name.strip(),
                                 address=(body.address or "").strip(),
                                 phone=standard((body.phone or "").strip(), address_country(body.address)),
                                 website=(body.website or "").strip(), distance_miles=body.distance_miles or 0,
                                 property_type=(body.property_type or "").strip(),
                                 price_source="manual" if body.price_source == "manual" else "",
                                 rates_url="", watch=False, active=True, closed=False,
                                 created_by=user["email"], created_at=_now())
        db.add(c)
        _event(db, facility["id"], "comp_set", f"{c.name} added to the competitive set", user["email"])
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


@router.patch("/competitors/{cid}")
async def update_competitor(cid: str, body: CompetitorIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    c = await asyncio.to_thread(_competitor, db, cid)
    facility = await facility_ops._facility(c.facility_id)

    def _save():
        data = body.model_dump(exclude_unset=True, exclude={"facility_id"})
        if "name" in data and not (data["name"] or "").strip():
            raise HTTPException(status_code=422, detail="A competitor needs a name")
        if "price_source" in data:
            new = "manual" if data.pop("price_source") == "manual" else ""
            if new != (c.price_source or ""):
                _event(db, c.facility_id, "comp_set",
                       f"{c.name}: price source set to {'Manual only' if new else 'Website'}", user["email"])
            c.price_source = new
        for k, v in data.items():
            setattr(c, k, (v.strip() if isinstance(v, str) else v) if v is not None else (0 if k == "distance_miles" else ""))
        if data.get("phone"):   # the one standard form (Neil, 12/29/2026)
            c.phone = standard(c.phone, address_country(c.address))
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


class CloseIn(BaseModel):
    closed: bool
    note: Optional[str] = Field(default="", max_length=300)


@router.post("/competitors/{cid}/close")
async def close_competitor(cid: str, body: CloseIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """Closed: kept for history, struck through, out of every average (it
    becomes inactive, so the Market screen and StorTrack leave it out too)."""
    c = await asyncio.to_thread(_competitor, db, cid)
    facility = await facility_ops._facility(c.facility_id)

    def _save():
        facility_ops.set_competitor_closed(db, c, body.closed, body.note or "", user["email"])
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


# ── Surveys, overrides, import ───────────────────────────────────────────────

class SurveyRate(BaseModel):
    their_size: str = Field(min_length=1, max_length=40)
    kind: Literal["storage", "parking"] = "storage"
    access: Optional[str] = Field(default="", max_length=60)
    street: Optional[float] = Field(default=None, gt=0, le=100000)   # dollars
    online: Optional[float] = Field(default=None, gt=0, le=100000)
    matched_unit_type: Optional[str] = Field(default="", max_length=200)
    note: Optional[str] = Field(default="", max_length=200)


class SurveyIn(BaseModel):
    facility_id: str
    competitor_id: str
    survey_date: str
    method: Literal["phone", "drive_by", "walk_in", "flyer"]
    surveyed_by: str = Field(min_length=1, max_length=80)
    special: Optional[str] = Field(default="", max_length=200)
    admin_fee: Optional[float] = Field(default=None, ge=0, le=10000)
    insurance: Optional[str] = Field(default="", max_length=120)
    rates: list[SurveyRate] = Field(default_factory=list, max_length=60)


def _check_day(day: str, today: date) -> str:
    try:
        d = date.fromisoformat((day or "")[:10])
    except ValueError:
        raise HTTPException(status_code=422, detail="The survey date must be a real calendar date") from None
    if d > today:
        raise HTTPException(status_code=422, detail="The survey date cannot be in the future")
    return d.isoformat()


@router.post("/surveys", status_code=201)
async def save_survey(body: SurveyIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """A manual survey: who / when / how, the special, admin fee and
    insurance, and their rates by unit - each size matched to one of our unit
    types (the nearest size when no exact one, said in the note)."""
    facility, today = await _facility_today(body.facility_id)
    day = _check_day(body.survey_date, today)
    types = {t["name"]: t for t in facility["unitTypes"]}
    rows = []
    for i, r in enumerate(body.rates, start=1):
        size = ops_cma.parse_size(r.their_size)
        if not size:
            raise HTTPException(status_code=422, detail=f"Row {i}: enter their size like 10 x 20")
        if r.street is None and r.online is None:
            raise HTTPException(status_code=422, detail=f"Row {i}: enter a street or online rate")
        if r.matched_unit_type and r.matched_unit_type not in types:
            raise HTTPException(status_code=422, detail=f"Row {i}: {r.matched_unit_type} is not one of our unit types")
        rows.append((r, size))

    def _save():
        c = _competitor(db, body.competitor_id, active_only=True)
        if c.facility_id != body.facility_id:
            raise HTTPException(status_code=404, detail="Competitor not found")
        sv = models.OpsCmaSurvey(id=str(uuid.uuid4()), facility_id=c.facility_id, competitor_id=c.id, survey_date=day,
                                 method=body.method, surveyed_by=body.surveyed_by.strip(), special=(body.special or "").strip(),
                                 admin_fee_cents=int(round(body.admin_fee * 100)) if body.admin_fee is not None else None,
                                 insurance=(body.insurance or "").strip(), created_by=user["email"], created_at=_now())
        db.add(sv)
        for r, (w, d) in rows:
            parking = r.kind == "parking"
            auto = ops_cma.nearest_type(w, d, parking, list(types.values()))
            matched = r.matched_unit_type or auto["name"]
            note = (r.note or "").strip() or ("" if auto["exact"] or r.matched_unit_type else auto["note"])
            street = int(round(r.street * 100)) if r.street is not None else int(round(r.online * 100))
            db.add(models.OpsCompetitorRate(
                id=str(uuid.uuid4()), competitor_id=c.id, facility_id=c.facility_id, width=w, depth=d, parking=parking,
                rate_cents=street, online_cents=int(round(r.online * 100)) if r.online is not None else None,
                promo=sv.special, observed_on=day, source="manual", entered_by=user["email"], created_at=_now(),
                space_type=(r.access or "").strip(), survey_id=sv.id, their_size=r.their_size.strip(),
                matched_unit_type=matched if (r.matched_unit_type or not auto["exact"]) else "", size_note=note))
        priced = ", ".join(f"{r.their_size.strip()} {_usd(int(round((r.street or r.online) * 100)))}" for r, _ in rows[:4])
        _event(db, c.facility_id, "manual",
               f"Manual survey saved - {c.name} ({ops_cma.METHODS[body.method]}){': ' + priced if priced else ''}",
               body.surveyed_by.strip() or user["email"])
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


class SpecialIn(BaseModel):
    facility_id: str
    competitor_id: str
    unit_type: str = Field(min_length=1, max_length=200)
    special: Optional[str] = Field(default="", max_length=200)      # "" = no promotion any more
    method: Literal["phone", "drive_by", "walk_in", "flyer"]
    surveyed_by: str = Field(min_length=1, max_length=80)


@router.post("/specials", status_code=201)
async def save_special(body: SpecialIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """A competitor's promotion for ONE size, without touching its rate: the
    rate it is on is written again with the new words, keeping the rate's own
    date, source and unit - a website price from June stays a website price
    from June. Never a survey, so the fee and insurance stand."""
    facility, today = await _facility_today(body.facility_id)
    t = next((x for x in facility["unitTypes"] if x["name"] == body.unit_type), None)
    if not t:
        raise HTTPException(status_code=422, detail=f"{body.unit_type} is not one of our unit types")

    def _save():
        c = _competitor(db, body.competitor_id, active_only=True)
        if c.facility_id != body.facility_id:
            raise HTTPException(status_code=404, detail="Competitor not found")
        obs, active = ops_rates._observations(db, c.facility_id)
        hit = next((x for x in ops_cma.pick_comps(t, obs, active, today)["comps"] if x["competitorId"] == c.id), None)
        if not hit:
            raise HTTPException(status_code=422, detail=f"Enter {c.name}'s rate for this size first; a promotion is kept with a rate")
        was = db.get(models.OpsCompetitorRate, hit["rateId"])
        special = (body.special or "").strip()
        keep = {k.name: getattr(was, k.name) for k in models.OpsCompetitorRate.__table__.columns}
        # The promotional PRICE was the old promotion's.
        db.add(models.OpsCompetitorRate(**{**keep, "id": str(uuid.uuid4()), "promo": special, "promo_cents": None,
                                           "entered_by": user["email"], "created_at": _now()}))
        size = was.their_size or ops_cma.size_label(was.width, was.depth)
        _event(db, c.facility_id, "manual",
               f"{c.name} {size}: {f'promotion {special}' if special else 'no promotion now'} ({ops_cma.METHODS[body.method]})",
               body.surveyed_by.strip() or user["email"], body.unit_type)
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


class OverrideIn(BaseModel):
    competitor_id: str
    width: float = Field(gt=0, le=200)
    depth: float = Field(gt=0, le=400)
    parking: bool = False
    rate: float = Field(gt=0, le=100000)
    reason: str = Field(min_length=1, max_length=200)
    lock: bool = True


@router.post("/overrides", status_code=201)
async def save_override(body: OverrideIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """Use this rate instead of the website's for one size. Locked = it beats
    newer website / StorTrack reads for 30 days, then unlocks by itself."""
    c = await asyncio.to_thread(_competitor, db, body.competitor_id, True)
    facility, today = await _facility_today(c.facility_id)

    def _save():
        until = (today + timedelta(days=ops_cma.LOCK_DAYS)).isoformat() if body.lock else ""
        db.add(models.OpsCompetitorRate(
            id=str(uuid.uuid4()), competitor_id=c.id, facility_id=c.facility_id, width=body.width, depth=body.depth,
            parking=body.parking, rate_cents=int(round(body.rate * 100)), observed_on=today.isoformat(),
            source="override", entered_by=user["email"], created_at=_now(), locked_until=until,
            override_reason=body.reason.strip(), their_size=ops_cma.size_label(body.width, body.depth)))
        _event(db, c.facility_id, "manual",
               f"{c.name} {ops_cma.size_label(body.width, body.depth)}{' parking' if body.parking else ''}: "
               f"using {_usd(int(round(body.rate * 100)))} instead of the website price ({body.reason.strip()})"
               f"{', locked until ' + _us(until) if until else ''}",
               user["email"])
        db.commit()
        return _compset(db, facility)
    return await asyncio.to_thread(_save)


class ImportIn(BaseModel):
    facility_id: str
    rows: list[dict] = Field(max_length=2000)
    commit: bool = False


@router.post("/import")
async def import_rates(body: ImportIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """Manual competitor rates from a CSV / XLS sheet (columns: ops_cma.
    IMPORT_COLUMNS). commit=false previews every row with its errors and
    saves nothing; commit=true saves the rows without errors as manual
    observations (one survey per competitor and date, method "Flyer /
    Signage" unless known) and reports the ones it skipped."""
    facility, today = await _facility_today(body.facility_id)

    def _run():
        comps = {c.name.strip().lower(): c.id for c in db.query(models.OpsCompetitor)
                 .filter(models.OpsCompetitor.facility_id == facility["id"], models.OpsCompetitor.active == True).all()}  # noqa: E712
        checked = ops_cma.read_import(body.rows, comps, facility["unitTypes"], today)
        good = [r for r in checked if r["ok"]]
        out = {"rows": checked, "ok": len(good), "errors": len(checked) - len(good), "saved": 0,
               "columns": ops_cma.IMPORT_COLUMNS}
        if not body.commit or not good:
            return out
        surveys: dict[tuple, models.OpsCmaSurvey] = {}
        together: dict[tuple, list] = {}
        for r in good:
            together.setdefault((r["competitorId"], r["observedOn"]), []).append(r)
        for r in good:
            k = (r["competitorId"], r["observedOn"])
            if k not in surveys:
                # The survey carries what every line of it says: one line's
                # special stays on that line, and a fee on any line counts.
                specials = {x["special"] for x in together[k]}
                fees = [x["adminFee"] for x in together[k] if x["adminFee"] is not None]
                surveys[k] = models.OpsCmaSurvey(
                    id=str(uuid.uuid4()), facility_id=facility["id"], competitor_id=r["competitorId"],
                    survey_date=r["observedOn"], method="flyer", surveyed_by=user["email"],
                    special=specials.pop() if len(specials) == 1 else "",
                    admin_fee_cents=fees[0] if fees else None, insurance="", created_by=user["email"], created_at=_now())
                db.add(surveys[k])
            db.add(models.OpsCompetitorRate(
                id=str(uuid.uuid4()), competitor_id=r["competitorId"], facility_id=facility["id"], width=r["width"],
                depth=r["depth"], parking=r["parking"], rate_cents=r["street"] or r["online"], online_cents=r["online"],
                promo=r["special"], observed_on=r["observedOn"], source="manual", entered_by=user["email"],
                created_at=_now(), space_type=r["access"], survey_id=surveys[k].id,
                their_size=ops_cma.size_label(r["width"], r["depth"]), matched_unit_type=r["matchedUnitType"],
                size_note=r["note"]))
        _event(db, facility["id"], "import", f"Imported {len(good)} manual competitor rates from a sheet"
               f"{f' ({len(checked) - len(good)} rows skipped)' if len(checked) > len(good) else ''}", user["email"])
        db.commit()
        out["saved"] = len(good)
        return out
    return await asyncio.to_thread(_run)


# ── Rate History ─────────────────────────────────────────────────────────────

def _history(db: Session, facility: dict, unit_type: str, groups: list, start: str = "", end: str = "") -> dict:
    fid = facility["id"]
    today = date.fromisoformat(facility["asOf"])
    t = next((x for x in facility["unitTypes"] if x["name"] == unit_type), None)
    if not t:
        raise HTTPException(status_code=404, detail="That unit type is not at this facility")
    g = ops_rate_mgmt.group_index(groups).get(unit_type) or {}
    gid = g.get("pricingGroupId") or ""
    sell_now = ops_rate_mgmt.sell_of(g) if g else (t.get("street") or 0)
    obs, active = ops_rates._observations(db, fid, (facility.get("lat"), facility.get("lng")))
    snaps = (db.query(models.OpsCmaSnapshot).filter(models.OpsCmaSnapshot.facility_id == fid,
                                                    models.OpsCmaSnapshot.unit_type == unit_type)
             .order_by(models.OpsCmaSnapshot.day).all())
    changes = []
    if gid:
        changes = (db.query(models.CubbyRateHistory)
                   .filter(models.CubbyRateHistory.facility_id == fid, models.CubbyRateHistory.pricing_group_id == gid)
                   .order_by(models.CubbyRateHistory.changed_at).all())
    web = [c for c in changes if c.field == "webRate"]
    std = [c for c in changes if c.field == "standardRate"]

    def at(seq, day, now):
        """A rate on `day` from its change rows (step function)."""
        before = [c for c in seq if (c.changed_on or c.changed_at[:10]) <= day]
        if before:
            return before[-1].new_value
        after = [c for c in seq if (c.changed_on or c.changed_at[:10]) > day]
        return after[0].old_value if after else now
    # The market on each day a competitor rate was seen (last 12 months), from
    # what was known by that day - the same ops_cma set the table uses.
    since = (today - timedelta(days=365)).isoformat()
    obs_days = sorted({o["observed_on"] for o in obs if (o.get("observed_on") or "") >= since})
    days = sorted(set(obs_days[-26:]) | {s.day for s in snaps} | {(c.changed_on or c.changed_at[:10]) for c in web}
                  | {today.isoformat()})
    snap = {s.day: s for s in snaps}
    points = []
    for d in days:
        if d < since:
            continue
        m = ops_cma.pick_comps(t, [o for o in obs if o["observed_on"] <= d], active, date.fromisoformat(d))
        s = snap.get(d)
        points.append({"date": d, "sell": at(web, d, sell_now) if web else (s.sell_cents if s else sell_now),
                       "standard": at(std, d, g.get("standardRate") if g else None),
                       "avgRent": s.avg_rent_cents if s else None, "occupied": s.occupied if s else None,
                       "total": s.total if s else None,
                       "marketAvg": m["avg"], "marketLow": m["low"], "marketHigh": m["high"], "comps": m["count"]})
    # Hummingbird (before Cubby, Sep 2026): a point per month-end with our
    # sell rate, in-place rent and occupancy (no market - surveys came later).
    # A market reading dated before Cubby takes our rates from that HB month,
    # not from Cubby's first-known rate.
    hb = hb_history.rate_history(db, facility.get("shortName") or "", unit_type)
    hb_month = {p["date"][:7]: p for p in hb["points"]}
    for p in points:
        h = hb_month.get(p["date"][:7]) if p["date"][:7] < hb_history.ob.CUBBY_FROM else None
        if h:
            p["sell"] = h["sell"]
            for k in ("avgRent", "occupied", "total"):
                if p.get(k) is None:
                    p[k] = h[k]
            p["source"] = "hummingbird"
    taken = {p["date"] for p in points}
    hb_points = [p for p in hb["points"] if p["date"] not in taken]
    points = sorted(hb_points + points, key=lambda p: p["date"])
    # The whole span on record, then the period asked for (Visesh, Oct 21: a
    # date filter to see the Hummingbird years). Both ends optional, inclusive.
    span = {"first": points[0]["date"] if points else "", "last": points[-1]["date"] if points else ""}
    if start or end:
        points = [p for p in points if (not start or p["date"] >= start) and (not end or p["date"] <= end)]
    cur = ops_cma.pick_comps(t, obs, active, today)
    rented = t.get("rented") or 0
    avg_rent = round((t.get("rentSum") or 0) / rented) if rented else None
    first = next((p for p in points if p["occupied"] is not None), None)
    # The trend card follows the period: with an end date it ends at the last
    # month in it, not today (Visesh, Oct 21).
    last = next((p for p in reversed(points) if p["occupied"] is not None), None) if end else None
    cards = {
        "gap": (sell_now - cur["avg"]) if cur["avg"] else None,
        "gapPct": round((sell_now - cur["avg"]) / cur["avg"], 4) if cur["avg"] else None,
        "comps": cur["count"], "asOf": facility["asOf"],
        "avgRent": avg_rent, "sell": sell_now, "rentVsSell": (avg_rent - sell_now) if avg_rent is not None else None,
        "occupiedThen": first["occupied"] if first else None, "occupiedFrom": first["date"] if first else "",
        "occupiedNow": last["occupied"] if last else rented,
        "occupiedTo": last["date"] if last else facility["asOf"],
        "total": (last.get("total") if last else None) or t.get("total") or 0,
    }
    log = []
    here = db.get(models.CubbyFacility, fid)
    zone = ((here.time_zone or (here.data or {}).get("timeZone")) if here else "") or ""

    def our_day(stamp):
        """The facility's own day of a UTC stamp (5:30 PM on 12/20 is not 12/21)."""
        return cubby.local_day(stamp or "", zone)
    for e in (db.query(models.OpsCmaEvent).filter(models.OpsCmaEvent.facility_id == fid)
              .filter((models.OpsCmaEvent.unit_type == "") | (models.OpsCmaEvent.unit_type == unit_type))
              .order_by(models.OpsCmaEvent.at.desc()).limit(150).all()):
        log.append({"at": e.at, "date": our_day(e.at), "text": e.text, "source": e.kind, "by": e.by})
    labels = {"webRate": "web (sell) rate", "standardRate": "standard rate", "walkInRate": "walk-in rate",
              "strikethroughRate": "strikethrough rate"}
    for c in changes:
        if c.field in labels:
            log.append({"at": c.changed_at, "date": c.changed_on or our_day(c.changed_at), "source": "cubby", "by": "",
                        "text": f"Our {labels[c.field]} {_usd(c.old_value)} -> {_usd(c.new_value)}"})
    key = ops_market.size_key(t.get("width"), t.get("depth"), bool(t.get("parking"))) if t.get("width") else ""
    synced: dict[str, int] = {}
    for o in obs:
        if o["source"] in ("web", "stortrack") and key and ops_market.size_key(o["width"], o["depth"], o["parking"]) == key:
            synced[o["observed_on"]] = synced.get(o["observed_on"], 0) + 1
    for d, n in synced.items():
        log.append({"at": d, "date": d, "source": "website", "by": "Nexus",
                    "text": f"Website sync - {n} competitor {'price' if n == 1 else 'prices'} for this size"})
    log += hb["log"]
    if start or end:
        log = [e for e in log if (not start or (e["date"] or "") >= start) and (not end or (e["date"] or "") <= end)]
    log.sort(key=lambda x: x["at"] or "", reverse=True)
    return {"unitType": unit_type, "asOf": facility["asOf"], "points": points, "cards": cards,
            "comps": cur["comps"], "log": log[:500], "groupId": gid, "span": span,
            "range": {"start": start, "end": end},
            "hummingbird": {"first": hb_points[0]["date"][:7] if hb_points else "",
                            "last": hb_points[-1]["date"][:7] if hb_points else ""}}


@router.get("/history")
async def history(facility_id: str, unit_type: str, start: str = "", end: str = "", db: Session = Depends(get_db)):
    for v in (start, end):
        if v and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
            raise HTTPException(status_code=400, detail="Dates must be YYYY-MM-DD")
    if start and end and start > end:
        raise HTTPException(status_code=400, detail="The start date is after the end date")
    facility = await facility_ops._facility(facility_id)
    groups, _fac, _err = await ops_rates._groups(facility_id)
    return await asyncio.to_thread(_history, db, facility, unit_type, groups, start, end)


# ── Review & Push ────────────────────────────────────────────────────────────
#
# A rate change's states (12/09/2026, Neil: "You absolutely cannot mess this
# up ... has to work perfectly 100% of the time"). Real Cubby rates, so every
# send is compared first and read back after:
#
#   approved   approved, not sent yet (queued for its effective date, or waiting)
#   pushed     sent, and Cubby read back exactly what was sent (confirmed)
#   entered    staff typed it into Cubby by hand
#   failed     Cubby refused it - nothing landed; push again or mark it entered
#   held       NOT sent: Cubby's rates changed since the approval, or the
#              approver may no longer push - someone reviews it again
#   mismatch   sent, but Cubby reads back other rates
#   unknown    sent with no answer (a timeout, a 5xx) or no read-back: it may
#              have landed. Never sent again blind - Check Again reads first
#   withdrawn  an approved change taken back before it reached Cubby
#   rejected / reverted  as before
#
# ONE open change per pricing group (OPEN): a second approval is refused while
# one is open, so a queued change can never overwrite a later one or be
# overwritten by it. Apply and revert both take the facility's lock row
# (`_lock_facility`) before they look, so two racing approvals cannot both
# find the group free. Every open change is listed in the review, however old.
OPEN = ("approved", "failed", "held", "mismatch", "unknown")
SENT_BEFORE = ("unknown", "mismatch")          # we sent it once already: it may be in Cubby
SENDING = "Sending to Cubby now. If this stays, press Check Again."
# A claim younger than this is a send under way. One send makes at most three
# Cubby calls in a row - the read before, the write, the read back - each with
# a 60 s timeout (ops_rate_mgmt._call, ops_cubby_push._write), so a live send
# can hold its claim for 180 s plus database waits. 600 s is that sum with a
# wide margin: a claim is only treated as dead (a crashed process) once no
# live send could still be holding it.
SEND_WINDOW_S = 600
UNREAD_WORDS = "Cubby could not be read before sending, so nothing was sent"
UNSENT_BELL = "ops_cma_unsent"                 # an Immediately change that waits for Push Now
FACILITY_LOCK = "ops_cma_open_lock:"          # nexus_settings row per facility (`_lock_facility`)
BELL_TYPE = "ops_cma_push"
BELL_SUB = "market-review"                     # Operations > Pricing > Review & Push
_OPEN_WORDS = {"failed": "its push failed", "held": "it is held for review",
               "mismatch": "Cubby shows different rates", "unknown": "it is waiting to be checked in Cubby"}


def _facility_date(db: Session, fid: str, stamp: str) -> str:
    """A UTC stamp as the FACILITY's calendar day (YYYY-MM-DD): a change made
    at 5:30 PM in California is that day's, not the next one's."""
    if not stamp:
        return ""
    import ops_revenue_reconcile as recon
    d = recon.local_day(stamp, recon.facility_zone(db, fid))
    return d.isoformat() if d else stamp[:10]


def _last_change_on(db: Session, fid: str, unit_type: str) -> str:
    """The facility day this pricing group last changed through Nexus (pushed,
    entered, or sent and possibly landed). Approved changes still to send are
    counted by `_open_change`, which blocks a second one outright."""
    a = (db.query(models.OpsRatePush.pushed_at)
         .filter(models.OpsRatePush.facility_id == fid, models.OpsRatePush.unit_type == unit_type,
                 models.OpsRatePush.status.in_(("ok", "entered", "unknown", "mismatch")))
         .order_by(models.OpsRatePush.pushed_at.desc()).first())
    b = (db.query(models.OpsCmaChange.done_at)
         .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.unit_type == unit_type,
                 models.OpsCmaChange.kind == "rate",
                 models.OpsCmaChange.status.in_(("pushed", "entered") + SENT_BEFORE))
         .order_by(models.OpsCmaChange.done_at.desc()).first())
    return _facility_date(db, fid, max((a[0] if a else "") or "", (b[0] if b else "") or ""))


def _open_change(db: Session, fid: str, unit_type: str, gid: str = "",
                 not_id: str = "") -> Optional[models.OpsCmaChange]:
    """The open rate change for this pricing group (by its Cubby id, or its
    name), if there is one."""
    from sqlalchemy import or_
    match = models.OpsCmaChange.unit_type == unit_type
    if gid:
        match = or_(match, models.OpsCmaChange.pricing_group_id == gid)
    q = (db.query(models.OpsCmaChange)
         .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.kind == "rate",
                 models.OpsCmaChange.status.in_(OPEN), match))
    if not_id:
        q = q.filter(models.OpsCmaChange.id != not_id)
    return q.order_by(models.OpsCmaChange.approved_at).first()


def _open_words(c: models.OpsCmaChange) -> str:
    if c.status == "approved":
        what = (f"queued for {_us(c.effective_date)}" if c.send_mode == "effective" and c.effective_date
                else "approved, not sent yet")
    else:
        what = _OPEN_WORDS.get(c.status, c.status)
    return (f"An approved change for this pricing group is still open ({what}) - push it, mark it entered "
            f"or withdraw it before approving another")


def _bad_rates(new_web, new_standard) -> str:
    """Words when the new rates cannot be sent at all ('' = fine)."""
    if new_web is None or new_standard is None:
        return "The new web or standard rate is missing - propose the rate again."
    if int(new_web) <= 0 or int(new_standard) <= 0:
        return "A new rate would be $0 or less - enter a Set and a Sell rate above $0."
    return ""


def _first_of_next_month(today: date) -> str:
    return (today.replace(day=1) + timedelta(days=32)).replace(day=1).isoformat()


def _rate_item(db: Session, r: dict, fid: str, today: date) -> dict:
    occ = round(r["occupancy"] * 100)
    if r["variancePct"] is not None and r["marketAvg"]:
        why = (f"{occ}% occupied, {abs(r['variancePct']) * 100:z.1f}% {'below' if r['variancePct'] < 0 else 'above'} "
               f"market avg ({_usd(r['marketAvg'])})")
    else:
        why = f"{occ}% occupied, no market average yet"
    draft = r.get("draft") or {}
    note = draft.get("note") or ""
    # Staff already typed these rates into Cubby: "now" is what Cubby held when they were proposed.
    typed = bool(r.get("inCubby"))
    now_web, now_std = (r["fromSell"], r["fromSet"]) if typed else (r["sell"], r["set"])
    g = ops_cma.guard(now_web, r["proposed"], now_std, r["proposedSet"], r["marketLow"],
                      _last_change_on(db, fid, r["name"]), today)
    if draft.get("revertOf"):
        # Going back to rates already approved once: the same as the one-click revert with the switch on.
        g = {"needsOwner": False, "notes": g["notes"], "blocks": []}
    elif typed:
        # It has happened. What a rule would have stopped is written down, not refused.
        g = {**g, "notes": g["notes"] + g["blocks"], "blocks": []}
    # One open change per pricing group, and never a rate of $0 or less.
    extra = [w for w in (_bad_rates(r["proposed"], r["proposedSet"]),) if w]
    other = _open_change(db, fid, r["name"], r.get("groupId") or "")
    if other is not None:
        extra.insert(0, _open_words(other))
    if extra:
        g = {**g, "blocks": extra + g["blocks"]}
    return {"type": "rate", "key": f"rate:{r['name']}", "unitType": r["name"], "groupId": r["groupId"],
            "category": r["category"], "nowWeb": now_web, "newWeb": r["proposed"], "nowStandard": now_std,
            "newStandard": r["proposedSet"], "inCubby": typed, "revertOf": draft.get("revertOf") or "", "why": note or why, "reason": r["why"],
            "change": "Revert" if draft.get("revertOf") else "Rate Increase" if r["proposed"] > now_web else "Rate Decrease" if r["proposed"] < now_web else "Rate Change",
            "effective": _first_of_next_month(today),
            "affects": f"New move-ins - {r['vacant']} vacant {'space' if r['vacant'] == 1 else 'spaces'}",
            "revDelta": (r["proposed"] - now_web) * r["rented"], "marketLow": r["marketLow"],
            "proposedBy": (r.get("draft") or {}).get("updatedBy") or "", "proposedAt": (r.get("draft") or {}).get("updatedAt") or "",
            **g}


def _change_dict(c: models.OpsCmaChange) -> dict:
    return {"id": c.id, "requestId": c.request_id, "kind": c.kind, "unitType": c.unit_type, "groupId": c.pricing_group_id,
            "oldWeb": c.old_web_cents, "newWeb": c.new_web_cents, "oldStandard": c.old_standard_cents,
            "newStandard": c.new_standard_cents, "promo": c.promo or {}, "promoText": ops_cma.promo_text(c.promo or {}) if c.kind != "rate" else "",
            "reason": c.reason or "", "effective": c.effective_date or "", "affects": c.affects or "",
            "status": c.status, "needsOwner": bool(c.needs_owner), "guardNotes": c.guard_notes or [],
            "proposedBy": c.proposed_by or "", "proposedAt": c.proposed_at or "",
            "approverRole": c.approver_role or "", "approvedBy": c.approved_by or "", "approvedAt": c.approved_at or "",
            "sendMode": c.send_mode or "", "note": c.note or "", "detail": c.cubby_detail or "",
            "readbackWeb": c.readback_web_cents, "readbackStandard": c.readback_standard_cents,
            "doneBy": c.done_by or "", "doneAt": c.done_at or "", "revertOf": c.revert_of or "",
            "revertedBy": c.reverted_by or "", "revertedAt": c.reverted_at or ""}


def _review(db: Session, facility: dict, groups: list, fac: dict, err: str, user: dict) -> dict:
    view = ops_rates._view(db, facility, groups, fac, err, user)
    today = date.fromisoformat(facility["asOf"])
    fid = facility["id"]
    rates = [_rate_item(db, r, fid, today) for r in view["rows"] if r["ready"] or r.get("inCubby")]
    # Proposals that cannot be shown for a decision because Cubby's pricing
    # groups could not be read (12/27/2026: the page said "nothing proposed").
    waiting = [r["name"] for r in view["rows"] if err and r.get("draft") and not r["ready"] and not r.get("inCubby")]
    reverting = {(r.get("draft") or {}).get("revertOf") for r in view["rows"] if r.get("draft")} - {None, ""}
    promos = (db.query(models.OpsCmaChange)
              .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.kind != "rate",
                      models.OpsCmaChange.status == "proposed")
              .order_by(models.OpsCmaChange.proposed_at).all())
    recent = (db.query(models.OpsCmaChange)
              .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.status != "proposed")
              .order_by(models.OpsCmaChange.approved_at.desc(), models.OpsCmaChange.done_at.desc()).limit(60).all())
    # Every change still open is on screen whatever its age - one that fell
    # off the last 60 would still block its pricing group with no button to
    # finish it.
    still = (db.query(models.OpsCmaChange)
             .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.status.in_(OPEN)).all())
    have = {c.id for c in recent}
    decided = sorted(recent + [c for c in still if c.id not in have],
                     key=lambda c: (c.approved_at or "", c.done_at or ""), reverse=True)
    return {"facilityId": fid, "facility": view["facility"], "name": view["name"], "asOf": view["asOf"],
            "rates": rates, "promos": [_change_dict(p) for p in promos], "decided": [{**_change_dict(c), "revertWaiting": c.id in reverting} for c in decided],
            "groupsError": err or "", "waiting": waiting,
            "unitTypes": [{"name": r["name"], "category": r["category"], "vacant": r["vacant"], "occupancy": r["occupancy"],
                           "variancePct": r["variancePct"]} for r in view["rows"]],
            "roles": {k: _role_ok(user, k, db) for k in ROLES}, "roleLabels": ROLES,
            "canPropose": view["canEdit"], "calculations": ops_cma.CALCULATIONS,
            **ops_cubby_push.status(db, user)}


@router.get("/review")
async def review(facility_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    facility = await facility_ops._facility(facility_id)
    groups, fac, err = await ops_rates._groups(facility_id)
    return await asyncio.to_thread(_review, db, facility, groups, fac, err, user)


class PromoIn(BaseModel):
    facility_id: str
    kind: Literal["promo_add", "promo_end"] = "promo_add"
    name: str = Field(min_length=1, max_length=120)
    calculation: Optional[Literal["percent", "fixed", "first_month_1"]] = "percent"
    amount: Optional[float] = Field(default=None, ge=0, le=100000)
    periods: Optional[int] = Field(default=1, ge=1, le=24)
    start: Optional[str] = ""
    end: Optional[str] = ""
    unit_types: list[str] = Field(default_factory=list, max_length=200)
    reason: Optional[str] = Field(default="", max_length=300)
    cubby_discount_id: Optional[str] = Field(default="", max_length=80)   # promo_end: the discount in Cubby


@router.post("/promos", status_code=201)
async def propose_promo(body: PromoIn, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """Propose a new promotion (Cubby: discount) on some pricing groups, or
    the end of one. Goes into Review & Push like a rate change."""
    facility, today = await _facility_today(body.facility_id)
    names = {t["name"] for t in facility["unitTypes"]}
    promo = {"name": body.name.strip(), "calculation": body.calculation, "amount": body.amount, "periods": body.periods or 1,
             "start": body.start or "", "end": body.end or "", "unitTypes": [u for u in body.unit_types if u in names],
             "cubbyDiscountId": body.cubby_discount_id or ""}
    errs = ops_cma.validate_promo(promo) if body.kind == "promo_add" else (
        [] if promo["unitTypes"] and promo["end"] else ["Pick the pricing groups and the end date"])
    if errs:
        raise HTTPException(status_code=422, detail="; ".join(errs))

    def _save():
        vac = {t["name"]: t.get("vacant") or 0 for t in facility["unitTypes"]}
        n = sum(vac.get(u, 0) for u in promo["unitTypes"])
        c = models.OpsCmaChange(id=str(uuid.uuid4()), facility_id=facility["id"], kind=body.kind,
                                unit_type=", ".join(promo["unitTypes"])[:500], promo=promo,
                                reason=(body.reason or "").strip(), effective_date=promo["start"] or promo["end"] or today.isoformat(),
                                affects=f"New move-ins only - {n} vacant {'space' if n == 1 else 'spaces'}",
                                status="proposed", proposed_by=user["email"], proposed_at=_now())
        db.add(c)
        db.commit()
        return _change_dict(c)
    return await asyncio.to_thread(_save)


@router.delete("/promos/{pid}")
def withdraw_promo(pid: str, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    c = db.get(models.OpsCmaChange, pid)
    if not c or c.kind == "rate" or c.status != "proposed":
        raise HTTPException(status_code=404, detail="Proposed promotion not found")
    db.delete(c)
    db.commit()
    return {"ok": True}


# ── Sending one rate change (compare, send only what changes, read back) ─────

def _lock(db: Session, cid: str) -> Optional[models.OpsCmaChange]:
    """The change row, locked and re-read from the database (never a copy an
    earlier statement left in the session)."""
    return (db.query(models.OpsCmaChange).filter(models.OpsCmaChange.id == cid)
            .with_for_update().populate_existing().first())


def _lock_facility(db: Session, fid: str, email: str) -> None:
    """Serialize everything that may OPEN a rate change at one facility
    (apply, revert): a nexus_settings row per facility, WRITTEN first thing
    in the transaction that checks `_open_change` and adds the change. The
    UPDATE takes the row lock on Postgres and the database write lock on
    SQLite, so a second one waits here until the first commits - then sees
    its change. ops_revenue._lock_facility is the same pattern. The row is
    made once, in its own commit (a race on that insert is harmless: the
    loser's insert fails and the row is there)."""
    key = FACILITY_LOCK + fid
    if db.get(models.NexusSetting, key) is None:
        try:
            db.add(models.NexusSetting(key=key, value="", updated_by="", updated_at=""))
            db.commit()
        except IntegrityError:
            db.rollback()
    db.query(models.NexusSetting).filter(models.NexusSetting.key == key).update(
        {"updated_by": email, "updated_at": _now()}, synchronize_session=False)


def _vacant_of(c: models.OpsCmaChange) -> int:
    """The vacant spaces the change was approved for - written on it then
    ("New move-ins - 3 vacant spaces"), so the push log's count and monthly
    figure are the approval's, whenever the change is sent."""
    m = re.search(r"(\d+) vacant", c.affects or "")
    return int(m.group(1)) if m else 0


def _mark_reverted(db: Session, c: models.OpsCmaChange, email: str, stamp: str) -> None:
    """`c` reverts another change and has now reached Cubby (pushed and
    confirmed, or entered by hand): the change it reverts reads Reverted."""
    if not c.revert_of:
        return
    first = _lock(db, c.revert_of)
    if first is not None and first.status in ("pushed", "entered") and not first.reverted_at:
        first.status, first.reverted_by, first.reverted_at = "reverted", email, stamp


def _rates(web, standard) -> str:
    return f"web {_usd(web)}, standard {_usd(standard)}"


def _holds(g: Optional[dict], web, standard) -> bool:
    """Cubby's group carries this Sell (web, else standard) and this Set rate."""
    return bool(g) and g.get("standardRate") == standard and ops_rate_mgmt.sell_of(g) == web


def _to_send(c: models.OpsCmaChange, g: dict) -> tuple[Optional[int], Optional[int]]:
    """(standard, web) to send - None = leave that rate alone in Cubby. Only a
    rate that changes is sent: an explicit webRate on a strategy-priced group
    may pin it. A group with NO web rate sells at its standard rate, so a web
    rate is sent there only when the Sell must differ from the new Set."""
    std = c.new_standard_cents if c.new_standard_cents != g.get("standardRate") else None
    if (c.promo or {}).get("leaveWebRate"):     # a revert of a group that had no web rate: never pin one
        return std, None
    if g.get("webRate") is None:
        web = None if c.new_web_cents == c.new_standard_cents else c.new_web_cents
    else:
        web = c.new_web_cents if c.new_web_cents != g.get("webRate") else None
    return std, web


def _approver_gone(db: Session, email: str) -> str:
    """Words when the person who approved a queued change may no longer push
    ('' = they still may). A queued change is sent later AS its approver, so
    their tier is read again - straight from the roles table, never a cache."""
    from sqlalchemy import func
    em = (email or "").strip().lower()
    if not em:
        return "No approver is recorded on this change, so it was not sent. Review it again."
    people = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == em).all()
    if people and all((p.status or "") == "offboarded" for p in people):
        return f"{em} approved this change and has since left, so it was not sent. Review it again."
    outside = any((p.identity_type or "internal") in ("guest", "external") for p in people)
    role = db.query(models.NexusRole).filter(models.NexusRole.email == em).first()
    level = 1 if outside else auth._LEVELS.get((role.role if role else "") or "employee", 1)
    if not ops_cubby_push.may_push({"level": level}):
        return (f"{em} approved this change but is no longer a Manager or above, so it was not sent. "
                f"A Manager or above can review it and push it now.")
    return ""


def _compare(c: models.OpsCmaChange, g: Optional[dict], prev: str):
    """What to do after a fresh read: ("send", (standard, web)) or a final
    (status, words). `prev` = the status before this attempt."""
    if not g:
        if prev in SENT_BEFORE:
            return "mismatch", "Cubby no longer has this pricing group. Check Cubby, then withdraw this change."
        return "held", ("Cubby no longer has this pricing group, so nothing was sent. Check Cubby, then withdraw "
                        "this change or propose it again.")
    now = _rates(ops_rate_mgmt.sell_of(g), g.get("standardRate"))
    new = (c.new_web_cents, c.new_standard_cents)
    old = (c.old_web_cents, c.old_standard_cents)
    if _holds(g, *new):
        if prev in SENT_BEFORE:
            return "pushed", f"Cubby shows the new rates ({_rates(*new)}), confirmed by a later read - nothing sent again"
        return "held", (f"Cubby already shows these rates ({now}), so nothing was sent. If staff typed them in Cubby, "
                        f"mark it Entered in Cubby; otherwise withdraw it.")
    if (c.promo or {}).get("leaveWebRate"):
        return _compare_no_web(c, g, prev, now)
    if not _holds(g, *old):
        if prev in SENT_BEFORE:
            return "mismatch", (f"Cubby shows {now} - not the rates sent ({_rates(*new)}) and not the rates before "
                                f"({_rates(*old)}). Check Cubby, then mark it entered or withdraw it.")
        return "held", (f"Cubby's rate changed since this was approved ({now} now, {_rates(*old)} when approved), "
                        f"so nothing was sent - review it again.")
    std, web = _to_send(c, g)
    if std is None and web is None:
        return "held", "Nothing to send: the new rates are the same as the rates in Cubby."
    return "send", (std, web)


def _compare_no_web(c: models.OpsCmaChange, g: dict, prev: str, now: str):
    """`_compare` for a revert of a group that had NO web rate before the
    change (`leaveWebRate`). Cubby's API cannot remove a web rate and Nexus
    never sets one on such a group, so only the Set rate is ever sent - and
    only once the web rate Nexus set is gone (or already equals the rate the
    revert goes back to). Sending the Set rate alone while Nexus's web rate is
    still there would leave Cubby at the old Set and the NEW Sell - neither
    rates - so the revert waits for a person instead."""
    web_now = g.get("webRate")
    set_back = g.get("standardRate") == c.new_standard_cents
    if web_now is not None and web_now != c.new_web_cents:
        then = ("mark it Entered in Cubby - the Set rate is already back" if set_back
                else "press Push Again - Nexus will send the Set rate only")
        if prev in SENT_BEFORE:
            then = "press Check Again"
        words = (f"Cubby still has the web rate Nexus set ({_usd(web_now)}). Clear the web rate for {c.unit_type} in "
                 f"Cubby, then {then}.")
        return ("mismatch" if prev in SENT_BEFORE else "held"), words
    if g.get("standardRate") != c.old_standard_cents:
        if prev in SENT_BEFORE:
            return "mismatch", (f"Cubby shows {now} - not the rates sent ({_rates(c.new_web_cents, c.new_standard_cents)}). "
                                f"Check Cubby, then mark it entered or withdraw it.")
        return "held", (f"Cubby's Set rate changed since this was approved ({now} now, standard "
                        f"{_usd(c.old_standard_cents)} when approved), so nothing was sent - review it again.")
    return "send", (c.new_standard_cents, None)


def _record(db: Session, c: models.OpsCmaChange, status: str, words: str, email: str,
            after: Optional[dict] = None, sent: bool = False, vacant: int = 0) -> None:
    """Write an attempt's result on the (locked) change, the push log and the
    facility's log. A confirmed revert marks the change it reverts."""
    stamp = _now()
    c.status, c.cubby_detail = status, (words or "")[:500]
    c.done_by, c.done_at = email, stamp
    if after is not None:
        c.readback_web_cents = ops_rate_mgmt.sell_of(after)
        c.readback_standard_cents = after.get("standardRate")
    log_status = {"pushed": "ok", "failed": "failed", "mismatch": "mismatch", "unknown": "unknown"}.get(status)
    if log_status and (sent or status == "pushed"):
        db.add(models.OpsRatePush(
            id=str(uuid.uuid4()), batch_id=c.request_id, facility_id=c.facility_id, unit_type=c.unit_type,
            pricing_group_id=c.pricing_group_id, old_set_cents=c.old_standard_cents, old_sell_cents=c.old_web_cents,
            new_set_cents=c.new_standard_cents, new_sell_cents=c.new_web_cents, vacant=vacant,
            monthly_delta_cents=((c.new_web_cents or 0) - (c.old_web_cents or 0)) * vacant,
            status=log_status, detail=c.cubby_detail, pushed_by=email, pushed_at=stamp))
    what = {"pushed": "pushed to Cubby and confirmed", "failed": "Cubby refused it",
            "held": "held - not sent", "mismatch": "Cubby shows different rates",
            "unknown": "sent, not confirmed yet"}.get(status, status)
    _event(db, c.facility_id, "cubby",
           f"{c.unit_type}: web {_usd(c.old_web_cents)} -> {_usd(c.new_web_cents)}, standard "
           f"{_usd(c.old_standard_cents)} -> {_usd(c.new_standard_cents)} - {what}", email, c.unit_type)
    if status == "pushed":
        _mark_reverted(db, c, email, stamp)
    _sync_unsent_bells(db, c.facility_id)


def _send(db: Session, cid: str, email: str, reads: dict, allowed: tuple, vacant: Optional[int] = None,
          check_approver: bool = False, tried: Optional[dict] = None) -> str:
    """Take one rate change to Cubby safely; returns its status after. Blocking.

    1. Lock the row, check its status and CLAIM it (status unknown, SENDING)
       and commit - no lock is held across a Cubby call, and a claimed row is
       never sent twice: if the process dies mid-send it stays unknown, which
       is read before anything else.
    2. Read the group fresh (read_groups, once per facility per request).
    3. Re-lock (populate_existing), make sure the claim is still ours, compare:
       Cubby must still hold the rates seen at approval, else it is held.
    4. Send ONLY the rates that change.
    5. Read the group again: pushed only when Cubby holds what was sent.
    6. Re-lock and write the result, committed per change.
    Never raises for a Cubby problem - the change says what happened.
    `tried` (run_due) is filled in only when THIS call wrote the result:
    {"done": True, "approverGone": bool} - a change another path settled or
    claimed meanwhile is left as it is and `tried` stays empty."""
    tried = tried if tried is not None else {}
    c = _lock(db, cid)
    if c is None or c.kind != "rate" or c.status not in allowed:
        status = c.status if c is not None else ""
        db.rollback()
        return status
    email = email or c.approved_by or "nexus"          # a queued change goes out as its approver
    if vacant is None:
        vacant = _vacant_of(c)
    prev, prev_detail, prev_by, prev_at = c.status, c.cubby_detail or "", c.done_by or "", c.done_at or ""
    if prev == "unknown" and prev_detail == SENDING and _age_s(prev_at) < SEND_WINDOW_S:
        db.rollback()
        raise HTTPException(status_code=409, detail="A push for this change is still under way. Check again in a minute.")
    bad = _bad_rates(c.new_web_cents, c.new_standard_cents)
    gone = _approver_gone(db, c.approved_by) if check_approver else ""
    why = gone or (f"Nothing was sent: {bad[0].lower()}{bad[1:]}" if bad else "")
    if why:
        _record(db, c, "held", why, email)
        db.commit()
        tried.update(done=True, approverGone=bool(gone))
        return "held"
    fid, gid = c.facility_id, c.pricing_group_id
    stamp = _now()
    c.status, c.cubby_detail, c.done_by, c.done_at = "unknown", SENDING, email, stamp
    db.commit()

    def restore(words: str) -> str:
        r = _lock(db, cid)
        if r is None or r.done_at != stamp:
            db.rollback()
            return r.status if r is not None else ""
        r.status, r.cubby_detail, r.done_by, r.done_at = prev, words[:500], prev_by, prev_at
        if not check_approver and prev == "approved" and r.send_mode == "immediate":
            # Pressed by hand and not sent (Neil, 12/09/2026: it waits for a
            # person and "cannot fail"): whoever pressed it gets ONE bell for
            # the facility, so it is never forgotten.
            _sync_unsent_bells(db, fid, presser=email)
        db.commit()
        return prev

    def unread(why: str) -> str:
        if prev in SENT_BEFORE:                         # sent before: it may still be in Cubby
            return restore(f"Cubby could not be read ({why}), so nothing was sent again. The earlier push may have "
                           f"landed - press Check Again once Cubby answers.")
        return restore(f"{UNREAD_WORDS} ({why}). It is still Approved - press Push Now when Cubby answers.")

    try:
        if fid not in reads:
            reads[fid] = ops_cubby_push.read_groups(fid)
        groups = reads[fid]
    except cubby.CubbyError as e:
        return unread(str(e.message or e.status))
    except Exception as e:  # noqa: BLE001 - nothing was sent; say so and keep the change as it was
        return unread(type(e).__name__)
    c = _lock(db, cid)
    if c is None or c.done_at != stamp or c.status != "unknown":
        db.rollback()
        return c.status if c is not None else ""
    g = groups.get(gid)
    decision, what = _compare(c, g, prev)
    if decision == "send" and "groupHadWebRate" not in (c.promo or {}):
        # What the group looked like before Nexus first changed it: a revert
        # of this change sends only the rates the group had then.
        c.promo = {**(c.promo or {}), "groupHadWebRate": g.get("webRate") is not None}
    if decision != "send":
        _record(db, c, decision, what, email, after=groups.get(gid) if decision == "pushed" else None)
        db.commit()
        tried.update(done=True, approverGone=False)
        return decision
    std, web = what
    new_web, new_std = c.new_web_cents, c.new_standard_cents
    leave_web = bool((c.promo or {}).get("leaveWebRate"))
    db.commit()                                         # the claim stays while Cubby is called

    after, sent = None, True
    try:
        ops_cubby_push.change_rate(db, gid, std, web)
    except ops_cubby_push.PushOff as e:                 # refused before any HTTP: nothing was sent
        return restore(str(e))
    except cubby.CubbyError as e:
        if ops_cubby_push.unknown(e):
            status, words = "unknown", (f"Cubby did not answer ({e.message or e.status}), so the change may have "
                                        f"landed. Press Check Again - Nexus will not send it again on its own.")
        else:
            status, words = "failed", f"Cubby refused the change: {e.message or e.status}"
    except Exception as e:  # noqa: BLE001 - an answer we could not read: it may have landed
        status, words = "unknown", (f"Cubby's answer could not be read ({type(e).__name__}), so the change may have "
                                    f"landed. Press Check Again - Nexus will not send it again on its own.")
    else:
        ops_rate_mgmt.forget(fid)
        try:
            reads[fid] = ops_cubby_push.read_groups(fid)
            after = reads[fid].get(gid)
        except Exception as e:  # noqa: BLE001 - Cubby took it; we just cannot see it yet
            reads.pop(fid, None)
            status, words = "unknown", (f"Cubby took the change but could not be read back "
                                        f"({getattr(e, 'message', '') or type(e).__name__}). Press Check Again.")
        else:
            if _holds(after, new_web, new_std):
                status, words = "pushed", "Cubby shows the new rates (read back)"
            elif after and web is None and leave_web and after.get("webRate") is not None:
                status = "mismatch"
                words = (f"Cubby took the standard rate, but the group still has a web rate of "
                         f"{_usd(after.get('webRate'))} that it did not have before - Nexus never sets one on it. "
                         f"Clear the web rate in Cubby, then press Check Again.")
            else:
                status = "mismatch"
                words = (f"Cubby took the change but reads back {_rates(ops_rate_mgmt.sell_of(after), after.get('standardRate'))}"
                         f" - not the rates sent ({_rates(new_web, new_std)}). Check Cubby, then "
                         f"press Check Again." if after else
                         "Cubby took the change but the pricing group is not in its read-back. Check Cubby, then press "
                         "Check Again.")
    c = _lock(db, cid)
    if c is None or c.done_at != stamp:
        db.rollback()
        print(f"[ops-cma] change {cid}: result {status} not written - the row was claimed again")
        return c.status if c is not None else ""
    _record(db, c, status, words, email, after=after, sent=sent, vacant=vacant)
    db.commit()
    tried.update(done=True, approverGone=False)
    return status


def _age_s(iso: str) -> float:
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds()
    except (TypeError, ValueError):
        return 1e9


class SeenRate(BaseModel):
    """The rates the approver had on screen, in cents."""
    nowWeb: Optional[int] = None
    newWeb: Optional[int] = None
    nowStandard: Optional[int] = None
    newStandard: Optional[int] = None


class ApplyIn(BaseModel):
    facility_id: str
    request_id: str = Field(min_length=8, max_length=80)
    rates: list[str] = Field(default_factory=list, max_length=200)
    promos: list[str] = Field(default_factory=list, max_length=200)
    seen: dict[str, SeenRate] = Field(default_factory=dict)    # {pricing group: the rates on the approver's screen}
    approver_role: Literal["ops_manager", "owner"]
    send: Literal["effective", "immediate"] = "effective"
    effective_date: Optional[str] = ""
    note: Optional[str] = Field(default="", max_length=500)
    mode: Literal["push", "entered"] = "entered"


def _not_what_was_seen(seen: Optional[SeenRate], item: dict) -> str:
    """Words when this is not the change the approver looked at ('' = it is).
    What goes to Cubby is what a person saw and approved, never whatever the
    proposal says by then (12/27/2026)."""
    if seen is None:
        return "Reload this page and look at the rates again - it did not say which rates you saw, so nothing was approved"
    if not item["inCubby"] and (seen.nowWeb, seen.nowStandard) != (item["nowWeb"], item["nowStandard"]):
        return (f"Cubby's rates changed since you opened this page: they are {_rates(item['nowWeb'], item['nowStandard'])} "
                f"now. Nothing was approved - look at it again")
    if (seen.newWeb, seen.newStandard) != (item["newWeb"], item["newStandard"]):
        return (f"The proposal changed since you opened this page: it is now {_rates(item['newWeb'], item['newStandard'])}. "
                f"Nothing was approved - look at it again")
    return ""


def _fresh(db: Session, cid: str) -> Optional[models.OpsCmaChange]:
    return db.query(models.OpsCmaChange).filter(models.OpsCmaChange.id == cid).populate_existing().first()


@router.post("/review/apply")
async def apply(body: ApplyIn, user: dict = Depends(require_approver), db: Session = Depends(get_db)):
    """Approve the ticked changes. Guardrails per change: over 10% or below
    the market low needs the Owner; .50 endings kept; no pricing group twice
    in 7 days; ONE open change per pricing group (a queued, held, failed or
    unconfirmed one blocks a second). mode "entered" (the switch off, or by
    choice): staff entered them in Cubby by hand - recorded as entered. mode
    "push": the switch must be on; rate changes go to Cubby now (Immediately,
    or the effective date is today or past) or on their effective date, each
    compared with Cubby first and read back after (`_send`); promotions are
    approved and wait for Mark Entered (Cubby has no discount API). Every
    change is committed on its own, so one that fails mid-way never loses
    what already landed. Idempotent: the same request_id returns the first
    answer."""
    if not body.rates and not body.promos:
        raise HTTPException(status_code=422, detail="Tick at least one change")
    if not _role_ok(user, body.approver_role, db):
        raise HTTPException(status_code=403, detail=f"You can't approve as {ROLES[body.approver_role]}")
    if body.mode == "push":
        await asyncio.to_thread(ops_cubby_push.require_push, db, user)
    facility, today = await _facility_today(body.facility_id)
    groups, fac, err = await ops_rates._groups(body.facility_id, fresh=body.mode == "push")
    if body.mode == "push" and err:
        raise HTTPException(status_code=424, detail=f"Cubby's pricing groups could not be read: {err}")
    eff = ""
    if body.effective_date:
        try:
            eff = date.fromisoformat(body.effective_date).isoformat()
        except ValueError:
            raise HTTPException(status_code=422, detail="The effective date must be a real calendar date") from None
    email = user["email"]

    def _run():
        seen = db.query(models.OpsCmaChange).filter(models.OpsCmaChange.request_id == body.request_id).all()
        if seen:
            return {"requestId": body.request_id, "replayed": True,
                    "results": [{"key": f"rate:{c.unit_type}" if c.kind == "rate" else f"promo:{c.id}", **_change_dict(c)} for c in seen]}
        view = ops_rates._view(db, facility, groups, fac, err, user)
        rows = {r["name"]: r for r in view["rows"]}
        results: dict[str, dict] = {}
        to_send: list[tuple[str, str, int]] = []
        stamp = _now()
        for name in dict.fromkeys(body.rates):
            key = f"rate:{name}"
            r = rows.get(name)
            _lock_facility(db, facility["id"], email)    # one opener at a time: the open-change check below holds
            d = (db.query(models.OpsRateDraft)
                 .filter(models.OpsRateDraft.facility_id == facility["id"], models.OpsRateDraft.unit_type == name)
                 .with_for_update().first())
            skip = ""
            typed = bool(r and r.get("inCubby"))
            if not r or not d or not (r["ready"] or typed):
                skip = "No proposed rate ready for this pricing group (someone may have changed it)"
            elif typed and body.mode == "push":
                skip = "Cubby already shows these rates, so there is nothing to send - use Mark Entered to record it"
            elif not typed and r["proposed"] == r["sell"] and r["proposedSet"] == r["set"]:
                skip = "Nothing to change: Cubby already has these rates, so nothing was sent"
            if skip:
                db.rollback()
                results[key] = {"key": key, "unitType": name, "status": "skipped", "detail": skip}
                continue
            item = _rate_item(db, r, facility["id"], today)
            stale = _not_what_was_seen(body.seen.get(name), item)
            if stale:
                db.rollback()
                results[key] = {"key": key, "unitType": name, "status": "skipped", "detail": stale}
                continue
            if item["blocks"] or (item["needsOwner"] and body.approver_role != "owner"):
                db.rollback()
                results[key] = {"key": key, "unitType": name, "status": "blocked",
                                "detail": "; ".join(item["blocks"]) if item["blocks"]
                                else "; ".join(item["notes"]) + ". Pick Owner as the approver."}
                continue
            ch = models.OpsCmaChange(
                id=str(uuid.uuid4()), request_id=body.request_id, facility_id=facility["id"], kind="rate", unit_type=name,
                pricing_group_id=r["groupId"], old_web_cents=item["nowWeb"], new_web_cents=r["proposed"],
                old_standard_cents=item["nowStandard"], new_standard_cents=r["proposedSet"], reason=item["why"],
                effective_date=eff or item["effective"], affects=item["affects"], needs_owner=item["needsOwner"],
                guard_notes=item["notes"], proposed_by=item["proposedBy"], proposed_at=item["proposedAt"],
                approver_role=body.approver_role, approved_by=email, approved_at=stamp, send_mode=body.send,
                note=(body.note or "").strip(), status="approved", revert_of=item["revertOf"], promo={})
            first = db.get(models.OpsCmaChange, ch.revert_of) if ch.revert_of else None
            if first is not None and (first.promo or {}).get("groupHadWebRate") is False:
                ch.promo = {"leaveWebRate": True}        # the group had no web rate before: send back only what it had
            db.add(ch)
            db.delete(d)
            if body.mode == "entered":
                ch.status, ch.cubby_detail, ch.done_by, ch.done_at = "entered", "Entered in Cubby by hand", email, stamp
                db.add(models.OpsRatePush(
                    id=str(uuid.uuid4()), batch_id=body.request_id, facility_id=facility["id"], unit_type=name,
                    pricing_group_id=r["groupId"], old_set_cents=item["nowStandard"], old_sell_cents=item["nowWeb"],
                    new_set_cents=r["proposedSet"], new_sell_cents=r["proposed"], vacant=r["vacant"],
                    monthly_delta_cents=(r["proposed"] - item["nowWeb"]) * r["vacant"], status="entered",
                    detail=ops_rates.ENTERED_DETAIL, pushed_by=email, pushed_at=stamp))
                _mark_reverted(db, ch, email, stamp)
                _event(db, facility["id"], "cubby", f"{name}: web {_usd(item['nowWeb'])} -> {_usd(r['proposed'])} approved "
                       f"({ROLES[body.approver_role]}) and entered in Cubby by hand", email, name)
            elif body.send == "immediate" or ch.effective_date <= today.isoformat():
                ch.cubby_detail = "Approved - sending to Cubby"
                to_send.append((ch.id, key, r["vacant"]))
            else:
                ch.cubby_detail = f"Queued: goes to Cubby on {_us(ch.effective_date)}"
                _event(db, facility["id"], "cubby", f"{name}: web {_usd(r['sell'])} -> {_usd(r['proposed'])} approved, "
                       f"queued for {_us(ch.effective_date)}", email, name)
            db.commit()                                   # each approval stands on its own
            results[key] = {"key": key, **_change_dict(ch)}
        for pid in dict.fromkeys(body.promos):
            key = f"promo:{pid}"
            c = (db.query(models.OpsCmaChange)
                 .filter(models.OpsCmaChange.id == pid, models.OpsCmaChange.facility_id == facility["id"])
                 .with_for_update().populate_existing().first())
            if not c or c.kind == "rate" or c.status != "proposed":
                db.rollback()
                results[key] = {"key": key, "status": "skipped", "detail": "This promotion is no longer awaiting approval"}
                continue
            c.request_id, c.approver_role, c.approved_by, c.approved_at = body.request_id, body.approver_role, email, stamp
            c.send_mode, c.note = body.send, (body.note or "").strip()
            if body.mode == "entered":
                c.status, c.cubby_detail, c.done_by, c.done_at = "entered", "Entered in Cubby by hand", email, stamp
            else:
                c.status, c.cubby_detail = "approved", NO_DISCOUNT_API
            _event(db, facility["id"], "cubby", f"Promotion {c.promo.get('name', '')} ({ops_cma.promo_text(c.promo or {})}) "
                   f"{'approved and entered in Cubby by hand' if c.status == 'entered' else 'approved - to enter in Cubby'}", email)
            db.commit()
            results[key] = {"key": key, **_change_dict(c)}
        reads: dict = {}
        for cid, key, vacant in to_send:                  # each compared, sent, read back and committed
            _send(db, cid, email, reads, ("approved",), vacant)
            c = _fresh(db, cid)
            results[key] = {"key": key, **_change_dict(c)}
        order = [f"rate:{n}" for n in dict.fromkeys(body.rates)] + [f"promo:{p}" for p in dict.fromkeys(body.promos)]
        return {"requestId": body.request_id, "replayed": False, "results": [results[k] for k in order]}

    out = await asyncio.to_thread(_run)
    groups, fac, err = await ops_rates._groups(body.facility_id)
    out["review"] = await asyncio.to_thread(_review, db, facility, groups, fac, err, user)
    print(f"[ops-cma] apply {body.request_id} ({body.mode}): "
          + ", ".join(f"{r.get('unitType') or r.get('key')}={r.get('status')}" for r in out["results"]))
    return out


class RejectIn(BaseModel):
    facility_id: str
    rates: list[str] = Field(default_factory=list, max_length=200)
    promos: list[str] = Field(default_factory=list, max_length=200)
    note: Optional[str] = Field(default="", max_length=500)


@router.post("/review/reject")
async def reject(body: RejectIn, user: dict = Depends(require_approver), db: Session = Depends(get_db)):
    """Return proposals to the proposer: the rate drafts are cleared (the
    rejection, with the note, stays in the log) and promotions are rejected."""
    facility, today = await _facility_today(body.facility_id)
    groups, fac, err = await ops_rates._groups(body.facility_id)

    def _run():
        view = ops_rates._view(db, facility, groups, fac, err, user)
        rows = {r["name"]: r for r in view["rows"]}
        stamp, note = _now(), (body.note or "").strip()
        for name in dict.fromkeys(body.rates):
            d = (db.query(models.OpsRateDraft)
                 .filter(models.OpsRateDraft.facility_id == facility["id"], models.OpsRateDraft.unit_type == name)
                 .with_for_update().first())
            r = rows.get(name)
            if not d or not r:
                continue
            db.add(models.OpsCmaChange(
                id=str(uuid.uuid4()), facility_id=facility["id"], kind="rate", unit_type=name, pricing_group_id=r["groupId"],
                old_web_cents=r["sell"], new_web_cents=r["proposed"], old_standard_cents=r["set"],
                new_standard_cents=r["proposedSet"], status="rejected", proposed_by=d.updated_by or "",
                proposed_at=d.updated_at or "", approved_by=user["email"], approved_at=stamp, note=note))
            db.delete(d)
            _event(db, facility["id"], "cubby", f"{name}: proposed web {_usd(r['proposed'])} returned to "
                   f"{d.updated_by or 'the proposer'}{f' - {note}' if note else ''}", user["email"], name)
        for pid in dict.fromkeys(body.promos):
            c = db.get(models.OpsCmaChange, pid)
            if c and c.kind != "rate" and c.status == "proposed" and c.facility_id == facility["id"]:
                c.status, c.approved_by, c.approved_at, c.note = "rejected", user["email"], stamp, note
        db.commit()
        return _review(db, facility, groups, fac, err, user)
    return await asyncio.to_thread(_run)


def _change(db: Session, cid: str) -> models.OpsCmaChange:
    c = _lock(db, cid)
    if not c:
        raise HTTPException(status_code=404, detail="Change not found")
    return c


async def _after(db: Session, fid: str, user: dict) -> dict:
    facility = await facility_ops._facility(fid)
    groups, fac, err = await ops_rates._groups(fid)
    return await asyncio.to_thread(_review, db, facility, groups, fac, err, user)


MARKABLE = ("approved", "failed", "held", "mismatch")    # never "unknown": Check Again first


@router.post("/changes/{cid}/entered")
async def change_entered(cid: str, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    """An approved (failed, held or mismatched) change was entered in Cubby by
    hand. Never an unconfirmed one - that is checked in Cubby first."""
    def _run():
        c = _change(db, cid)
        if c.status not in (MARKABLE if c.kind == "rate" else ("approved",)):
            db.rollback()
            raise HTTPException(status_code=409, detail="Only an approved change can be marked entered"
                                if c.status != "unknown" else
                                "This change was sent to Cubby and is not confirmed yet - press Check Again first")
        stamp = _now()
        c.status, c.cubby_detail, c.done_by, c.done_at = "entered", "Entered in Cubby by hand", user["email"], stamp
        if c.kind == "rate":
            db.add(models.OpsRatePush(
                id=str(uuid.uuid4()), batch_id=c.request_id, facility_id=c.facility_id, unit_type=c.unit_type,
                pricing_group_id=c.pricing_group_id, old_set_cents=c.old_standard_cents, old_sell_cents=c.old_web_cents,
                new_set_cents=c.new_standard_cents, new_sell_cents=c.new_web_cents, status="entered",
                detail=ops_rates.ENTERED_DETAIL, pushed_by=user["email"], pushed_at=stamp))
            _mark_reverted(db, c, user["email"], stamp)     # a revert entered by hand reverts its change, as a push does
        _event(db, c.facility_id, "cubby", f"{c.unit_type if c.kind == 'rate' else 'Promotion ' + (c.promo or {}).get('name', '')} "
               f"entered in Cubby by hand", user["email"], c.unit_type if c.kind == "rate" else "")
        _sync_unsent_bells(db, c.facility_id)
        db.commit()
        return c.facility_id
    fid = await asyncio.to_thread(_run)
    return await _after(db, fid, user)


RETRYABLE = ("approved", "failed", "held", "mismatch")   # never "unknown": it may have landed - Check Again reads it
# An unanswered push whose old rates Cubby still shows is given this long
# before it counts as not landed (ECRI waits the same: NOT_SENT_WAIT).
NOT_LANDED_WAIT_S = 30 * 60


@router.post("/changes/{cid}/retry")
async def change_retry(cid: str, user: dict = Depends(require_approver), db: Session = Depends(get_db)):
    """Push a queued, failed, held or mismatched rate change now
    (switch on; Managers and above only - ops_cubby_push.may_push). Cubby is
    read first every time: a change that may already be there (mismatch) is
    confirmed, never sent twice; one whose rates moved in Cubby is held. An
    unconfirmed one (unknown) is never sent from here - Check Again reads it."""
    await asyncio.to_thread(ops_cubby_push.require_push, db, user)

    def _run():
        c = _change(db, cid)
        fid, ok = c.facility_id, c.kind == "rate" and c.status in RETRYABLE
        if not ok:
            raise HTTPException(status_code=409, detail=(
                "This change was sent to Cubby and is not confirmed yet - press Check Again first" if c.status == "unknown"
                else "Only an approved rate change that has not reached Cubby can be pushed again"))
        _send(db, cid, user["email"], {}, RETRYABLE)
        return fid
    fid = await asyncio.to_thread(_run)
    return await _after(db, fid, user)


@router.post("/changes/{cid}/check")
async def change_check(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Check Again: read the pricing group in Cubby for a change that was sent
    and not confirmed (unknown, mismatch). A READ only - nothing is sent, so
    the Push to Cubby switch is not needed; a Manager and above (the people
    who push). Cubby holds the new rates = confirmed (pushed); still the old
    ones = the push did not land (failed, push it again) - but not before
    NOT_LANDED_WAIT_S has passed since it was sent: Cubby may still be
    finishing it, so until then it stays unknown; anything else = mismatch,
    in words."""
    if not ops_cubby_push.may_push(user):
        raise HTTPException(status_code=403, detail="Only a Manager and above can check a push in Cubby.")

    def _run():
        c = _change(db, cid)
        if c.kind != "rate" or c.status not in SENT_BEFORE:
            db.rollback()
            raise HTTPException(status_code=409, detail="Only a change that was sent to Cubby and not confirmed can be checked")
        if c.cubby_detail == SENDING and _age_s(c.done_at) < SEND_WINDOW_S:
            db.rollback()
            raise HTTPException(status_code=409, detail="A push for this change is still under way. Check again in a minute.")
        fid, gid = c.facility_id, c.pricing_group_id
        seen = (c.status, c.done_at or "", c.cubby_detail or "")
        db.rollback()                                       # no lock while Cubby is read
        try:
            ops_rate_mgmt.forget(fid)
            g = ops_cubby_push.read_groups(fid).get(gid)
        except cubby.CubbyError as e:
            raise HTTPException(status_code=424, detail=f"Cubby could not be read, so nothing changed: {e.message or e.status}") from None
        c = _change(db, cid)
        if (c.status, c.done_at or "", c.cubby_detail or "") != seen:
            # Settled, retried or claimed by a send while Cubby was read: this
            # read may be older than that, so it changes nothing.
            db.rollback()
            return fid
        new, old = (c.new_web_cents, c.new_standard_cents), (c.old_web_cents, c.old_standard_cents)
        if _holds(g, *new):
            _record(db, c, "pushed", f"Cubby shows the new rates ({_rates(*new)}), confirmed by a later read", user["email"], after=g)
        elif _holds(g, *old) and c.status == "unknown" and _age_s(c.done_at) < NOT_LANDED_WAIT_S:
            import ops_revenue_reconcile as recon
            sent = recon._parse(c.done_at)
            after = recon.us_time((sent + timedelta(seconds=NOT_LANDED_WAIT_S)).isoformat(),
                                  recon.facility_zone(db, fid)) if sent else "30 minutes"
            c.cubby_detail = (f"Cubby still shows the rates from before ({_rates(*old)}) and may still be finishing this "
                              f"push. Press Check Again after {after}.")[:500]     # done_at stays: the wait counts from the send
        elif _holds(g, *old):
            _record(db, c, "failed", f"Cubby still shows the rates from before ({_rates(*old)}), so the push did not "
                                     f"land. Push it again when ready.", user["email"], after=g)
        elif g:
            _record(db, c, "mismatch", f"Cubby shows {_rates(ops_rate_mgmt.sell_of(g), g.get('standardRate'))} - not the "
                                       f"rates sent ({_rates(*new)}) and not the rates before ({_rates(*old)}). Check Cubby, "
                                       f"then mark it entered or withdraw it.", user["email"], after=g)
        else:
            _record(db, c, "mismatch", "Cubby no longer has this pricing group. Check Cubby, then withdraw this change.",
                    user["email"])
        db.commit()
        return fid
    fid = await asyncio.to_thread(_run)
    return await _after(db, fid, user)


@router.post("/changes/{cid}/withdraw")
async def change_withdraw(cid: str, user: dict = Depends(require_approver), db: Session = Depends(get_db)):
    """Take back an approved change that has not reached Cubby: a rate change
    queued, failed, held or mismatched (nothing more is sent for it, and the
    pricing group is free for a new change), or an approved promotion not
    entered in Cubby yet. Never an unconfirmed rate change - Check Again."""
    def _run():
        c = _change(db, cid)
        if c.status not in (MARKABLE if c.kind == "rate" else ("approved",)):
            db.rollback()
            raise HTTPException(status_code=409, detail="Only an approved change that has not reached Cubby can be withdrawn"
                                if c.status != "unknown" else
                                "This change was sent to Cubby and is not confirmed yet - press Check Again first")
        c.status = "withdrawn"
        c.done_by, c.done_at = user["email"], _now()
        if c.kind == "rate":
            c.cubby_detail = "Withdrawn - nothing more goes to Cubby for this change"
            _event(db, c.facility_id, "cubby", f"{c.unit_type}: approved change to web {_usd(c.new_web_cents)} withdrawn",
                   user["email"], c.unit_type)
        else:
            c.cubby_detail = "Withdrawn - not to be entered in Cubby"
            _event(db, c.facility_id, "cubby", f"Promotion {(c.promo or {}).get('name', '')} withdrawn after approval",
                   user["email"])
        _sync_unsent_bells(db, c.facility_id)
        db.commit()
        return c.facility_id
    fid = await asyncio.to_thread(_run)
    return await _after(db, fid, user)


REVERT_ACTING_AS = ("Nothing is reverted while you are acting as someone - exit Act As and revert it as yourself.")


@router.post("/changes/{cid}/revert")
async def change_revert(cid: str, user: dict = Depends(require_approver), db: Session = Depends(get_db)):
    """One-click revert to the rates before this change. With Push to Cubby
    on (and a key) and a Manager and above pressing it: the old rates are
    pushed now like any change (compared, sent, read back); the change reads
    Reverted once Cubby confirms. Otherwise the old rates become a proposed
    rate in Review & Push, to push or enter in Cubby - and the change still
    reads as it did until that one is entered or confirmed (12/27/2026: it
    read Reverted while Cubby kept the new rate). Never under Act As,
    with the switch on or off: the change would read Reverted by someone
    other than the person who pressed it."""
    if (user or {}).get("acting_as"):
        raise HTTPException(status_code=403, detail=REVERT_ACTING_AS)
    status = await asyncio.to_thread(ops_cubby_push.status, db)

    def _run():
        first = db.get(models.OpsCmaChange, cid)
        if not first:
            raise HTTPException(status_code=404, detail="Change not found")
        fid0 = first.facility_id
        db.rollback()
        _lock_facility(db, fid0, user["email"])          # the facility first, then the change (apply's order)
        c = _change(db, cid)
        if c.kind != "rate" or c.status not in ("pushed", "entered") or c.reverted_at:
            db.rollback()
            raise HTTPException(status_code=409, detail="Only a rate change that reached Cubby can be reverted, once")
        stamp = _now()
        if status["pushReady"] and ops_cubby_push.may_push(user):
            other = _open_change(db, c.facility_id, c.unit_type, c.pricing_group_id)
            if other is not None:
                db.rollback()
                raise HTTPException(status_code=409, detail=_open_words(other))
            r = models.OpsCmaChange(
                id=str(uuid.uuid4()), request_id=str(uuid.uuid4()), facility_id=c.facility_id, kind="rate",
                unit_type=c.unit_type, pricing_group_id=c.pricing_group_id, old_web_cents=c.new_web_cents,
                new_web_cents=c.old_web_cents, old_standard_cents=c.new_standard_cents, new_standard_cents=c.old_standard_cents,
                reason="Revert", effective_date=stamp[:10], status="approved", proposed_by=user["email"], proposed_at=stamp,
                approver_role="ops_manager", approved_by=user["email"], approved_at=stamp, send_mode="immediate",
                revert_of=c.id, cubby_detail="Approved - sending to Cubby", affects=c.affects or "",
                # The group had no web rate before this change: send back only what it had.
                promo={"leaveWebRate": True} if (c.promo or {}).get("groupHadWebRate") is False else {})
            db.add(r)
            db.commit()
            return c.facility_id, r.id
        d = (db.query(models.OpsRateDraft)
             .filter(models.OpsRateDraft.facility_id == c.facility_id, models.OpsRateDraft.unit_type == c.unit_type)
             .with_for_update().first())
        if d and d.revert_of == c.id:
            db.rollback()
            raise HTTPException(status_code=409, detail="The revert is already waiting for approval in Review & Push")
        if not d:
            d = models.OpsRateDraft(id=str(uuid.uuid4()), facility_id=c.facility_id, unit_type=c.unit_type, created_at=stamp)
            db.add(d)
        d.pricing_group_id = c.pricing_group_id
        d.proposed_cents, d.proposed_set_cents = c.old_web_cents, c.old_standard_cents
        d.note, d.updated_by, d.updated_at = f"Revert to the rates before {_us(_facility_date(db, c.facility_id, c.done_at or stamp))}", user["email"], stamp
        d.base_sell_cents, d.base_set_cents, d.revert_of = c.new_web_cents, c.new_standard_cents, c.id
        _event(db, c.facility_id, "cubby", f"{c.unit_type}: revert to web {_usd(c.old_web_cents)} proposed", user["email"], c.unit_type)
        db.commit()
        return c.facility_id, ""
    fid, rid = await asyncio.to_thread(_run)
    if rid:
        await asyncio.to_thread(_send, db, rid, user["email"], {}, ("approved",))
    return await _after(db, fid, user)


# ── Queued pushes (the effective date came) ──────────────────────────────────

def _facility_day(db: Session, fid: str, now: Optional[datetime] = None) -> str:
    """Today at the FACILITY (its Cubby time zone, else California), as
    YYYY-MM-DD - a change effective 11/01 goes out on 11/01 there, never on
    the UTC day (cubby._facility_today is the same rule)."""
    from zoneinfo import ZoneInfo
    row = db.get(models.CubbyFacility, fid)
    tz = ((row.time_zone if row else "") or ((row.data or {}).get("timeZone") if row else "") or cubby.DEFAULT_TZ)
    try:
        zone = ZoneInfo(tz)
    except Exception:  # noqa: BLE001 - an unknown zone name falls back to California
        zone = ZoneInfo(cubby.DEFAULT_TZ)
    return (now or datetime.now(timezone.utc)).astimezone(zone).date().isoformat()


def run_due(db: Session, today: Optional[date] = None, now: Optional[datetime] = None) -> int:
    """Send every queued rate change whose effective date has come at its
    facility, oldest effective date first. Only with the switch on, a key
    and production - otherwise nothing is sent. Each change is re-locked and
    re-checked (it may have been sent, marked or withdrawn since the scan),
    runs only while its approver is still a Manager and above (it is sent as
    them), and is compared, sent, read back and committed on its own.
    `today` (tests) is every facility's day. A change that ends held,
    failed, unknown or mismatched rings ONE bell per facility for its
    approver, rewritten in place (`_bell_stuck`). The approver's tier is read
    from the roles table (`_approver_gone`), never from a user dict, so Act As
    never enters into a queued send. Returns how many it handled. Blocking."""
    if not ops_cubby_push.status(db)["pushReady"]:
        return 0
    due = (db.query(models.OpsCmaChange.id, models.OpsCmaChange.facility_id, models.OpsCmaChange.effective_date)
           .filter(models.OpsCmaChange.kind == "rate", models.OpsCmaChange.status == "approved",
                   models.OpsCmaChange.send_mode == "effective",
                   # An Immediately change is NEVER sent by the queue (Neil, 12/09/2026): one whose
                   # send did not go out (Cubby could not be read) waits for a person to press Push
                   # Now - excluded here by name, not only by the line above.
                   models.OpsCmaChange.send_mode != "immediate",
                   models.OpsCmaChange.effective_date != "")
           .order_by(models.OpsCmaChange.effective_date, models.OpsCmaChange.approved_at, models.OpsCmaChange.id)
           .all())
    db.rollback()
    days: dict[str, str] = {}
    reads: dict = {}
    handled = 0
    stuck: dict[tuple[str, str], list[tuple[str, str]]] = {}   # (facility, approver) -> [(pricing group, status)]
    for cid, fid, eff in due:
        if fid not in days:
            days[fid] = today.isoformat() if today else _facility_day(db, fid, now)
        if (eff or "") > days[fid]:
            continue
        if not ops_cubby_push.status(db)["pushReady"]:      # switched off mid-run: stop, nothing more goes
            break
        tried: dict = {}
        try:
            after = _send(db, cid, "", reads, ("approved",), check_approver=True, tried=tried)
        except HTTPException:
            continue
        if after != "approved":
            handled += 1
        if tried.get("done") and after in _NEEDS_A_LOOK:     # only what THIS run sent or held
            c = _fresh(db, cid)
            who, unit = ((c.approved_by or "").strip().lower(), c.unit_type) if c is not None else ("", "")
            db.rollback()
            if tried.get("approverGone"):                   # never the approver who can no longer act
                people, label = _who_can_act(db, fid, who), "Held - Its Approver Can No Longer Push"
            else:
                people, label = ([who] if who else []), _NEEDS_A_LOOK[after]
            for em in people:
                stuck.setdefault((fid, em), []).append((unit, label))
    for (fid, em), rows in stuck.items():
        try:
            _bell_stuck(db, fid, em, rows)
            db.commit()
        except Exception as e:  # noqa: BLE001 - a bell never undoes a push that happened
            db.rollback()
            print(f"[ops-cma] bell for {fid} not written: {type(e).__name__}")
    return handled


def needs_a_look(db: Session, fid: str) -> bool:
    """Is any rate change at this facility held, refused, mismatched or not
    confirmed? The one question behind the "Need a Look" bell."""
    return (db.query(models.OpsCmaChange.id)
            .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.kind == "rate",
                    models.OpsCmaChange.status.in_(tuple(_NEEDS_A_LOOK))).first()) is not None


def _unsent_names(db: Session, fid: str) -> list[str]:
    """The pricing groups at a facility whose Immediately change was pressed
    and not sent because Cubby could not be read - still Approved, waiting for
    Push Now. Never sent by the queue (`run_due`)."""
    rows = (db.query(models.OpsCmaChange.unit_type)
            .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.kind == "rate",
                    models.OpsCmaChange.status == "approved", models.OpsCmaChange.send_mode == "immediate",
                    models.OpsCmaChange.cubby_detail.like(UNREAD_WORDS + "%"))
            .order_by(models.OpsCmaChange.approved_at).all())
    return list(dict.fromkeys(u for (u,) in rows if u))


def _sync_unsent_bells(db: Session, fid: str, presser: str = "") -> None:
    """Keep the "Not sent to Cubby" bells of a facility in step, in place:
    every live one is rewritten with the groups still waiting (or closed -
    actioned - once none are), and `presser` gets one if they have none.
    Not committed; the caller's change and its bell commit together."""
    from auth import company_of
    import bell_settle
    db.flush()
    if not needs_a_look(db, fid):                    # the queued run's bell is done too
        bell_settle.settle(db, ref_id=fid, types=[BELL_TYPE])
    names = _unsent_names(db, fid)
    live = (db.query(models.NexusNotification)
            .filter(models.NexusNotification.type == UNSENT_BELL, models.NexusNotification.ref_id == fid,
                    models.NexusNotification.actioned == False).all())  # noqa: E712
    if not names:
        for b in live:
            bell_settle.close(b)
        return
    groups = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
    title = "Not Sent to Cubby"
    body = f"Not sent to Cubby: Cubby could not be read. Press Push Now on {groups} when Cubby answers."
    for b in live:
        b.title, b.body, b.read_by = title, body[:2000], ""
    em = (presser or "").strip().lower()
    if em and em != "nexus" and not any((b.recipient or "") == em for b in live):
        fac = db.get(models.CubbyFacility, fid)
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type=UNSENT_BELL, recipient=em, title=title, body=body[:2000], ref_id=fid,
            item_name=(fac.name if fac else "") or "", requested_by="", action=_bell_action(fid), actioned=False,
            read_by="", company=company_of(em, db), created_at=_now(), priority=0))


def _bell_action(fid: str) -> str:
    """The bell opens Review & Push ON its facility: the view and tab, plus
    the facility the screen should pick (operations/facilityChoice.js
    openFacility - the one way another module opens Operations on a
    facility)."""
    return json.dumps({"view": "operations", "sub": BELL_SUB, "facility": fid})


def _still_here(db: Session, em: str) -> bool:
    """Works here: not every People row Left, and not an outside guest."""
    from sqlalchemy import func
    people = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == em).all()
    if people and all((p.status or "") == "offboarded" for p in people):
        return False
    return not any((p.identity_type or "internal") in ("guest", "external") for p in people)


def _who_can_act(db: Session, fid: str, gone: str) -> list[str]:
    """Who hears about a queued change held because its approver may no
    longer push (left, or below Manager): the people the approve route lets
    approve at this facility as Ops Manager by GRANT - an Operations Access
    Group grant at Full (`_role_ok`) - who still work here and whose
    Operations reach (ops_access.reach) includes the facility. (The level-3
    door is every Manager in the company, so it is not used to pick bell
    recipients.) Nobody = the Super Administrators. Never the approver.
    (Neil, 12/09/2026: these are the right people.)"""
    full = auth._MODULE_LEVEL_RANK["full"]
    gids = []
    for gid, mods in db.query(models.NexusGroup.id, models.NexusGroup.allowed_modules).all():
        for part in (mods or "").split(","):
            mid, _, lvl = part.strip().partition(":")
            if mid == "operations" and auth._MODULE_LEVEL_RANK.get(lvl, 0) >= full:
                gids.append(gid)
                break
    members = sorted({(e or "").strip().lower() for (e,) in db.query(models.NexusGroupMember.email)
                      .filter(models.NexusGroupMember.group_id.in_(gids)).all() if (e or "").strip()}) if gids else []
    roles = {(r.email or "").strip().lower(): r.role for r in db.query(models.NexusRole).all()}
    out = []
    for em in members:
        if em == gone or not _still_here(db, em):
            continue
        level = auth._LEVELS.get(roles.get(em) or "employee", 1)
        if ops_access.sees(ops_access.reach({"email": em, "level": level}, db), fid):
            out.append(em)
    if not out:
        out = sorted(em for em, role in roles.items() if role == "owner" and em != gone and _still_here(db, em))
    return out


_NEEDS_A_LOOK = {"held": "Held for Review", "failed": "Push Failed", "mismatch": "Cubby Shows Different Rates",
                 "unknown": "Not Confirmed Yet"}


def _bell_stuck(db: Session, fid: str, em: str, rows: list) -> None:
    """ONE bell per facility and approver for a queued run whose changes did
    not go through cleanly - rewritten in place (unread again) while the last
    one is not acted on, never one per change or per run. Not committed."""
    from auth import company_of
    fac = db.get(models.CubbyFacility, fid)
    name = (fac.name if fac else "") or "a facility"
    n = len(rows)
    title = f"Rate Change{'s' if n != 1 else ''} at {name} Need{'s' if n == 1 else ''} a Look"
    body = (f"{n} queued rate change{'s' if n != 1 else ''} did not go through cleanly: "
            + "; ".join(f"{u} - {label}" for u, label in rows[:10]) + (" ..." if n > 10 else "")
            + ". Open Operations > Review & Push to see why.")
    live = (db.query(models.NexusNotification)
            .filter(models.NexusNotification.type == BELL_TYPE, models.NexusNotification.ref_id == fid,
                    models.NexusNotification.recipient == em,
                    models.NexusNotification.actioned == False).all())  # noqa: E712
    if live:
        for b in live:
            b.title, b.body, b.read_by = title, body[:2000], ""
        return
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=BELL_TYPE, recipient=em, title=title, body=body[:2000], ref_id=fid,
        item_name=name, requested_by="", action=_bell_action(fid), actioned=False, read_by="",
        company=company_of(em, db), created_at=_now(), priority=0))


async def cma_push_loop():
    """Hourly: queued CMA rate changes whose effective date came (Push to
    Cubby on only). The scan and the pushes run in a thread."""
    from database import SessionLocal

    def _tick():
        if job_switch.off("cma_push"):   # Workflows > Automations switch
            return
        db = SessionLocal()
        try:
            n = run_due(db)
            if n:
                print(f"[ops-cma] handled {n} queued rate change(s)")
        finally:
            db.close()
    while True:
        try:
            await asyncio.to_thread(_tick)
        except Exception as e:  # noqa: BLE001 - the loop must survive one bad tick
            print(f"[ops-cma] queued push tick failed: {type(e).__name__}")
        await asyncio.sleep(3600)
