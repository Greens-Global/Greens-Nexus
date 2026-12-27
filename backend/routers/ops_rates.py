"""Operations -> Rate Management (Oct 20 2026): the CMA screen's own records.

  GET  /facility-ops/rates            the table, the cards, the drafts
  PUT  /facility-ops/rates/draft      propose (or clear) a unit type's new rate
  GET  /facility-ops/rates/history    our recorded rate changes + competitors' rates for one unit type
  GET  /facility-ops/rates/comps      one unit type, competitor by competitor (the rates the market figures use)

Pushing is locked behind ONE switch (Visesh, Oct 21 2026: "keep the feature of
pushing but keep it locked"): Settings > Global Settings > Operations > Push to
Cubby, OFF by default. While it is off no Cubby write is ever made: staff
enter the new rates in Cubby themselves, from the review or the printable
checklist, then approve and mark them entered in Review & Push, which records
who and when in `ops_rate_pushes` (status "entered" - the table keeps its old
name), clears the draft, and is the rate history. The old POST /rates/entered
is gone (12/27/2026): it recorded a rate with no approval rule asked.

Same door as the rest of Operations to look. Proposing a rate and marking it
entered take a manager or an Operations editor grant. Market math:
routers.facility_ops._market -> ops_market.

There is NO push route here (12/09/2026, Neil: "it has to work perfectly 100%
of the time"): the old POST /facility-ops/rates/push had no read-back, no
check that Cubby still held the rates the person saw, and no screen called
it. Every rate push goes through Review & Push (routers/ops_cma.py), which
compares, sends only what changes and reads Cubby back. The view still says
whether pushing is on (`ops_cubby_push.status`) and whether this person may
push (`canPush`), for the screens that link to Review & Push.
"""
import asyncio
import uuid
from datetime import date, datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import auth
import cubby
import models
import ops_access
import ops_cma
import ops_cubby_push
import ops_market
import ops_rate_mgmt
from auth import get_current_user, require_level_or_module
from database import get_db
from routers import facility_ops

router = APIRouter(
    prefix="/facility-ops/rates",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(2, "operations", "viewer")), Depends(ops_access.reached)],
)

require_editor = require_level_or_module(3, "operations", "editor")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _can_edit(user: dict, db: Session) -> bool:
    if user.get("level", 0) >= 3:
        return True
    try:
        return auth._module_level(user["email"], "operations", db) >= auth._MODULE_LEVEL_RANK["editor"]
    except Exception:  # noqa: BLE001 - a flag on the screen must not 500 it
        return False


def _draft_dict(d: models.OpsRateDraft) -> dict:
    return {"proposed": d.proposed_cents, "proposedSet": d.proposed_set_cents, "note": d.note or "",
            "updatedBy": d.updated_by or "", "updatedAt": d.updated_at or "",
            "baseSell": d.base_sell_cents, "baseSet": d.base_set_cents, "revertOf": d.revert_of or ""}


def _push_dict(p: models.OpsRatePush) -> dict:
    return {"id": p.id, "batchId": p.batch_id, "unitType": p.unit_type, "oldSet": p.old_set_cents,
            "oldSell": p.old_sell_cents, "newSet": p.new_set_cents, "newSell": p.new_sell_cents,
            "vacant": p.vacant, "monthlyDelta": p.monthly_delta_cents, "status": p.status,
            "detail": p.detail or "", "pushedBy": p.pushed_by or "", "pushedAt": p.pushed_at or ""}


async def _groups(facility_id: str, fresh: bool = False) -> tuple[list, dict, str]:
    """(pricing groups, facility details, error). The screen still opens when
    Cubby cannot be read; Sell and Set then fall back to the rent roll."""
    try:
        groups, fac = await asyncio.to_thread(ops_rate_mgmt.pricing_groups, facility_id, fresh)
        return groups, fac, ""
    except cubby.CubbyError as e:
        print(f"[ops-rates] pricing groups unavailable: {e.status}")
        return [], {}, e.message


def _latest_surveys(db: Session, fid: str) -> dict[str, models.OpsCmaSurvey]:
    """{competitor id: its newest manual survey} - the special, admin fee and
    insurance staff last heard."""
    out: dict[str, models.OpsCmaSurvey] = {}
    for sv in (db.query(models.OpsCmaSurvey).filter(models.OpsCmaSurvey.facility_id == fid)
               .order_by(models.OpsCmaSurvey.survey_date, models.OpsCmaSurvey.created_at).all()):
        out[sv.competitor_id] = sv
    return out


def _standing(db: Session, fid: str) -> dict[str, dict]:
    """{competitor id: {"special", "adminFee", "insurance"}} - what staff last
    heard of each. A survey that says nothing of the fee or the insurance (one
    rate typed on the CMA) leaves the last ones standing. A special heard with
    prices belongs to those sizes and rides on their rates; only one from a
    survey that priced nothing speaks for the whole store (12/27/2026: "50% off
    parking" showed on its 8 x 10 storage)."""
    priced = {sid for (sid,) in db.query(models.OpsCompetitorRate.survey_id)
              .filter(models.OpsCompetitorRate.facility_id == fid, models.OpsCompetitorRate.survey_id != "").distinct()}
    out: dict[str, dict] = {}
    for sv in (db.query(models.OpsCmaSurvey).filter(models.OpsCmaSurvey.facility_id == fid)
               .order_by(models.OpsCmaSurvey.survey_date, models.OpsCmaSurvey.created_at).all()):
        s = out.setdefault(sv.competitor_id, {"special": "", "adminFee": None, "insurance": ""})
        if sv.id not in priced:
            s["special"] = sv.special or ""
        if sv.admin_fee_cents is not None:
            s["adminFee"] = sv.admin_fee_cents
        if sv.insurance:
            s["insurance"] = sv.insurance
    return out


def _obs_dict(r: models.OpsCompetitorRate) -> dict:
    return {"competitor_id": r.competitor_id, "width": r.width, "depth": r.depth, "parking": bool(r.parking),
            "rate_cents": r.rate_cents, "observed_on": r.observed_on, "created_at": r.created_at,
            "climate": r.climate, "source": r.source or "manual", "online_cents": r.online_cents,
            "promo_cents": r.promo_cents, "promo": r.promo or "", "space_type": r.space_type or "",
            "matched_unit_type": r.matched_unit_type or "", "locked_until": r.locked_until or "",
            "size_note": r.size_note or "", "drive_up": r.drive_up, "elevator": r.elevator, "survey_id": r.survey_id or "",
            "id": r.id}


def _observations(db: Session, fid: str, origin: tuple | None = None) -> tuple[list[dict], dict[str, dict]]:
    """(every competitor rate observation for the facility with the detail the
    comparison list shows, {ACTIVE competitor id: name, distance, price
    source and the special / admin fee / insurance standing}). Closed
    and removed competitors are not in it, so they count nowhere.
    `origin` is our facility's (lat, lng): a competitor with no recorded
    distance gets the straight-line one; None = not known."""
    surveys, standing = _latest_surveys(db, fid), _standing(db, fid)
    nothing = {"special": "", "adminFee": None, "insurance": ""}
    comps = {}
    for c in (db.query(models.OpsCompetitor)
              .filter(models.OpsCompetitor.facility_id == fid, models.OpsCompetitor.active == True).all()):  # noqa: E712
        sv = surveys.get(c.id)
        comps[c.id] = {"name": c.name, "distanceMiles": ops_rate_mgmt.distance_miles(c.distance_miles, origin, c.lat, c.lng),
                       "priceSource": c.price_source or "", **standing.get(c.id, nothing),
                       "surveyDate": (sv.survey_date if sv else "") or ""}
    obs = [_obs_dict(r) for r in db.query(models.OpsCompetitorRate).filter(models.OpsCompetitorRate.facility_id == fid).all()]
    return obs, comps


def _raw_rows(fid: str) -> tuple[list, list]:
    """(rent roll, leases) for one facility from the synced Cubby copy, for
    days vacant. Blocking. Empty when the copy cannot be read."""
    try:
        for fac, raw in cubby._rows():
            if fac.get("facilityId") == fid:
                return raw.get("rent_roll") or [], raw.get("leases") or []
    except Exception as e:  # noqa: BLE001 - days vacant is a nice-to-have column, never a 500
        print(f"[ops-rates] rent roll unavailable for days vacant: {type(e).__name__}")
    return [], []


def _snapshot(db: Session, fid: str, day: str, rows: list[dict]) -> None:
    """Today's CMA figures per unit type, written once a day by the first view
    (Rate History's trend lines). Never fails the screen."""
    try:
        have = {s.unit_type for s in db.query(models.OpsCmaSnapshot.unit_type)
                .filter(models.OpsCmaSnapshot.facility_id == fid, models.OpsCmaSnapshot.day == day).all()}
        added = 0
        for r in rows:
            if r["name"] in have or not r["total"]:
                continue
            db.add(models.OpsCmaSnapshot(
                id=f"{fid}:{day}:{r['name']}"[:250], facility_id=fid, day=day, unit_type=r["name"],
                sell_cents=r["sell"], standard_cents=r["set"], avg_rent_cents=r["avgRent"], total=r["total"],
                occupied=r["rented"], market_low_cents=r["marketLow"], market_high_cents=r["marketHigh"],
                market_avg_cents=r["marketAvg"], comps=r["competitors"]))
            added += 1
        if added:
            db.commit()
    except Exception as e:  # noqa: BLE001 - a second viewer racing the same insert, or a read-only replica
        db.rollback()
        print(f"[ops-rates] snapshot skipped: {type(e).__name__}")


def _view(db: Session, facility: dict, groups: list, fac: dict, groups_error: str, user: dict) -> dict:
    fid = facility["id"]
    idx = ops_rate_mgmt.group_index(groups)
    types = ops_rate_mgmt.priced_types(facility["unitTypes"], idx)
    market = facility_ops._market(db, {**facility, "unitTypes": types})
    drafts = {d.unit_type: _draft_dict(d) for d in
              db.query(models.OpsRateDraft).filter(models.OpsRateDraft.facility_id == fid).all()}
    obs, active = _observations(db, fid, (facility.get("lat"), facility.get("lng")))
    today = date.fromisoformat(facility["asOf"])
    cma = {t["name"]: ops_cma.pick_comps(t, obs, active, today) for t in types}
    rent_roll, leases = _raw_rows(fid)
    rows = ops_rate_mgmt.build_rows(types, market["rows"], idx, drafts, cma, ops_cma.days_vacant(rent_roll, leases, today))
    comps = market["competitors"]
    closed = (db.query(models.OpsCompetitor)
              .filter(models.OpsCompetitor.facility_id == fid, models.OpsCompetitor.closed == True).count())  # noqa: E712

    def kind(c):
        if (active.get(c["id"]) or {}).get("priceSource") == "manual":
            return "manual"
        if c["ratesUrl"] and c["watch"] and c["lastStatus"] == "ok":
            return "web"
        if any(r.get("source") == "stortrack" for r in c["rates"]):
            return "stortrack"
        return "manual"
    kinds = [kind(c) for c in comps]
    pushes = (db.query(models.OpsRatePush).filter(models.OpsRatePush.facility_id == fid)
              .order_by(models.OpsRatePush.pushed_at.desc()).limit(25).all())
    survey = max((r["newestObservation"] for r in rows if r["newestObservation"]), default="")
    surveys = _latest_surveys(db, fid)
    last_survey = max(surveys.values(), key=lambda x: (x.survey_date or "", x.created_at or ""), default=None)
    by_type = {t["name"]: t for t in types}
    comps_by_name = {r["name"]: ops_rate_mgmt.size_comps(by_type.get(r["name"]) or {}, obs, active, today) for r in rows}
    for r in rows:
        r["staleComps"] = sum(1 for c in comps_by_name[r["name"]] if c["stale"])
        r["comps"] = cma[r["name"]]["comps"]

    def last_seen(c):
        return max((x.get("observedOn") or "" for x in c["rates"]), default="")
    competitors = [{"id": c["id"], "name": c["name"], "ratesUrl": c["ratesUrl"], "watch": c["watch"],
                    "address": c["address"], "distanceMiles": (active.get(c["id"]) or {}).get("distanceMiles"),
                    "source": k, "lastUpdated": last_seen(c),
                    "sizes": sum(1 for x in cma.values() if any(y["competitorId"] == c["id"] for y in x["comps"]))}
                   for c, k in zip(comps, kinds)]
    competitors.sort(key=lambda c: (c["distanceMiles"] is None, c["distanceMiles"] or 0, c["name"]))
    _snapshot(db, fid, facility["asOf"], rows)
    open_changes = (db.query(models.OpsCmaChange)
                    .filter(models.OpsCmaChange.facility_id == fid, models.OpsCmaChange.status == "proposed").count())
    return {
        "facilityId": fid, "facility": facility["shortName"], "name": facility["name"], "asOf": facility["asOf"],
        "address": ops_rate_mgmt.address_of(fac), "billingCycle": (fac or {}).get("billingCycle") or "",
        "lastSurvey": (last_survey.survey_date if last_survey else "") or survey,
        "lastSurveyBy": (last_survey.surveyed_by if last_survey else "") or "",
        "cubbyGroups": {"ok": not groups_error, "count": len(groups), "error": groups_error},
        "compSet": {"active": len(comps), "web": kinds.count("web"), "stortrack": kinds.count("stortrack"),
                    "manual": kinds.count("manual"), "closed": closed},
        "kpis": ops_rate_mgmt.kpis(rows),
        "attention": ops_rate_mgmt.attention(rows, groups_error),
        "headline": ops_rate_mgmt.headline(rows),
        "gaps": ops_rate_mgmt.gaps(rows, comps_by_name, not groups_error, competitors),
        "staleDays": ops_rate_mgmt.STALE_DAYS,
        "rows": rows,
        "competitors": competitors,
        "freshDays": market["freshDays"], "minCompetitors": ops_cma.MIN_COMPS,
        "pushes": [_push_dict(p) for p in pushes],
        "proposedPromos": open_changes,
        "engine": market["engine"],      # is the reader of competitors' own websites connected on this server
        "canEdit": _can_edit(user, db), "canMark": _can_edit(user, db),
        # Push to Cubby (Oct 21 2026): only with the Operations switch on.
        **ops_cubby_push.status(db, user), "canPush": ops_cubby_push.may_push(user),
    }


@router.get("")
async def rates(facility_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    facility = await facility_ops._facility(facility_id)
    groups, fac, err = await _groups(facility_id)
    return await asyncio.to_thread(_view, db, facility, groups, fac, err, user)


class DraftBody(BaseModel):
    facility_id: str
    unit_type: str = Field(min_length=1, max_length=200)
    proposed: Optional[float] = Field(default=None, gt=0, le=100000)      # dollars; None clears the draft
    proposed_set: Optional[float] = Field(default=None, gt=0, le=100000)  # dollars; None = moves with the sell rate
    note: Optional[str] = Field(default="", max_length=500)


@router.put("/draft")
async def save_draft(body: DraftBody, user: dict = Depends(require_editor), db: Session = Depends(get_db)):
    facility = await facility_ops._facility(body.facility_id)
    if not any(t["name"] == body.unit_type for t in facility["unitTypes"]):
        raise HTTPException(status_code=404, detail="That unit type is not at this facility")
    groups, fac, err = await _groups(body.facility_id)
    group = ops_rate_mgmt.group_index(groups).get(body.unit_type) or {}
    gid = group.get("pricingGroupId") or ""

    def _save():
        d = (db.query(models.OpsRateDraft)
             .filter(models.OpsRateDraft.facility_id == body.facility_id, models.OpsRateDraft.unit_type == body.unit_type)
             .with_for_update().first())
        if body.proposed is None:
            if d:
                db.delete(d)
        else:
            if not d:
                d = models.OpsRateDraft(id=str(uuid.uuid4()), facility_id=body.facility_id, unit_type=body.unit_type,
                                        created_at=_now())
                db.add(d)
            d.pricing_group_id = gid
            d.proposed_cents = int(round(body.proposed * 100))
            d.proposed_set_cents = int(round(body.proposed_set * 100)) if body.proposed_set is not None else None
            p = ops_rate_mgmt.plan(group.get("standardRate"), ops_rate_mgmt.sell_of(group) or 0, d.proposed_cents,
                                   d.proposed_set_cents)
            if group and (ops_rate_mgmt.sell_of(group), group.get("standardRate")) != (p["newSell"], p["newSet"]):
                d.base_sell_cents, d.base_set_cents = ops_rate_mgmt.sell_of(group), group.get("standardRate")
            first = db.get(models.OpsCmaChange, d.revert_of) if d.revert_of else None
            if first is not None and (d.proposed_cents, p["newSet"]) != (first.old_web_cents, first.old_standard_cents):
                d.revert_of = ""                         # retyped: no longer the way back
            d.note = (body.note or "").strip()
            d.updated_by = user.get("email") or ""
            d.updated_at = _now()
        db.commit()
        return _view(db, facility, groups, fac, err, user)
    return await asyncio.to_thread(_save)


ENTERED_DETAIL = "Entered in Cubby by hand"


@router.get("/history")
async def history(facility_id: str, unit_type: str, db: Session = Depends(get_db)):
    """Our rate changes for one unit type (the entered log) and every competitor
    observation for its size, newest first."""
    facility = await facility_ops._facility(facility_id)
    t = next((x for x in facility["unitTypes"] if x["name"] == unit_type), None)
    if not t:
        raise HTTPException(status_code=404, detail="That unit type is not at this facility")

    def _read():
        ours = (db.query(models.OpsRatePush)
                .filter(models.OpsRatePush.facility_id == facility_id, models.OpsRatePush.unit_type == unit_type)
                .order_by(models.OpsRatePush.pushed_at.desc()).limit(200).all())
        comps = {c.id: c.name for c in db.query(models.OpsCompetitor).filter(models.OpsCompetitor.facility_id == facility_id).all()}
        key = ops_market.size_key(t.get("width"), t.get("depth"), bool(t.get("parking")))
        theirs = []
        if t.get("width") and t.get("depth"):
            for r in (db.query(models.OpsCompetitorRate).filter(models.OpsCompetitorRate.facility_id == facility_id)
                      .order_by(models.OpsCompetitorRate.observed_on.desc()).limit(2000).all()):
                if ops_market.size_key(r.width, r.depth, bool(r.parking)) == key:
                    theirs.append({"competitor": comps.get(r.competitor_id, ""), "competitorId": r.competitor_id,
                                   "rate": r.rate_cents, "observedOn": r.observed_on, "source": r.source or "manual",
                                   "promo": r.promo or ""})
        return {"unitType": unit_type, "ours": [_push_dict(p) for p in ours], "competitors": theirs[:300]}
    return await asyncio.to_thread(_read)


@router.get("/comps")
async def comps(facility_id: str, unit_type: str, db: Session = Depends(get_db)):
    """One unit type, competitor by competitor: each active competitor's newest
    rate for the size inside the market window (the same rates the low /
    median / high come from), cheapest first, with distance, online price,
    promotion, date and source."""
    facility = await facility_ops._facility(facility_id)
    t = next((x for x in facility["unitTypes"] if x["name"] == unit_type), None)
    if not t:
        raise HTTPException(status_code=404, detail="That unit type is not at this facility")

    def _read():
        obs, active = _observations(db, facility_id, (facility.get("lat"), facility.get("lng")))
        today = date.fromisoformat(facility["asOf"])
        rows = ops_rate_mgmt.size_comps(t, obs, active, today)
        return {"unitType": unit_type, "asOf": facility["asOf"], "freshDays": ops_market.FRESH_DAYS,
                "staleDays": ops_rate_mgmt.STALE_DAYS,
                "sizeKey": ops_market.size_key(t.get("width"), t.get("depth"), bool(t.get("parking")))
                if t.get("width") and t.get("depth") else "",
                "competitors": rows}
    return await asyncio.to_thread(_read)
