"""Underwriting: start from one of OUR OWN facilities (12/09/2026,
underwriting_own.py). Three routes:

  GET  /underwriting/ops/own                 the facilities the caller has in Operations
  GET  /underwriting/ops/own/{id}            one facility: what New Deal starts with
  POST /underwriting/ops/own/{id}/reading    its unit mix and rents, filed on a deal as a DRAFT

Operations' own rule decides the facilities (its read gate and
`ops_access.reach`, through `routers.underwriting._ops_reach`): someone outside
it gets an empty list and a 404 for a facility, never a name. The property a
facility is (its address, the link the deal keeps) is given only to someone
who could open that property in Asset Management (`place_view`). Nothing here
writes to Operations, and nothing reaches the deal's model: the reading waits
on the Received tab like any package.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import ops_access
import ops_portfolio
import place_view
import property_links
import underwriting_own as own
from database import get_db
from routers.underwriting import _deal_or_404, _names, _ops_reach, can_edit, can_read
from routers.underwriting_packages import _one, _reading_out, add_package, file_reading

router = APIRouter(prefix="/underwriting", tags=["Underwriting"])

SENDER = "Operations"


def _facility_or_404(db: Session, user: dict, facility_id: str) -> models.CubbyFacility:
    reached = _ops_reach(user, db)
    fac = db.get(models.CubbyFacility, facility_id) if reached is not None else None
    if fac is None or not ops_access.sees(reached, facility_id):
        raise HTTPException(404, "Facility not found")
    return fac


def _place(db: Session, user: dict, fac: models.CubbyFacility) -> dict:
    """The facility's property, when THIS caller could open it in Asset Management; else only
    the state its map pin says (Cubby's address is not kept in Nexus)."""
    prop = place_view._open_property(db, user, fac.facility_id) if place_view.may_open_assets(db, user) else None
    if prop is None:
        return {"propertyAssetId": "", "address": "", "city": "", "state": ops_portfolio._state(fac.data or {})}
    pl = prop.payload or {}
    state = str(pl.get("state") or "").strip().upper()
    return {"propertyAssetId": prop.id, "propertyName": property_links.display_name(prop),
            "address": str(pl.get("address") or "").strip()[:240], "city": str(pl.get("city") or "").strip()[:120],
            "state": state if len(state) == 2 and state.isalpha() else ops_portfolio._state(fac.data or {})}


def _rows(db: Session, facility_id: str) -> list:
    return [(name, data) for name, data in
            db.query(models.CubbyUnit.unit_name, models.CubbyUnit.data)
            .filter(models.CubbyUnit.facility_id == facility_id).all()]


@router.get("/ops/own")
def own_facilities(user: dict = Depends(can_read), db: Session = Depends(get_db)):
    # `assets`: whether this person has a way into Asset Management at all, so the screen
    # offers "a property of ours" only to someone its search could answer.
    assets = bool(place_view.may_open_assets(db, user))
    reached = _ops_reach(user, db)
    if reached is None:
        return {"facilities": [], "assets": assets}
    facs = [f for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()
            if ops_access.sees(reached, f.facility_id)]
    if not facs:
        return {"facilities": [], "assets": assets}
    ids = [f.facility_id for f in facs]
    total = dict(db.query(models.CubbyUnit.facility_id, func.count(models.CubbyUnit.id))
                 .filter(models.CubbyUnit.facility_id.in_(ids)).group_by(models.CubbyUnit.facility_id).all())
    rented = dict(db.query(models.CubbyUnit.facility_id, func.count(models.CubbyUnit.id))
                  .filter(models.CubbyUnit.facility_id.in_(ids), func.upper(models.CubbyUnit.status) == "RENTED")
                  .group_by(models.CubbyUnit.facility_id).all())
    out = [{"id": f.facility_id, "name": f.name or "A facility", "units": int(total.get(f.facility_id, 0)),
            "rented": int(rented.get(f.facility_id, 0)), "state": ops_portfolio._state(f.data or {}),
            "asOf": own.local_day(f.synced_at or "", f.time_zone or "")} for f in facs]
    return {"facilities": sorted(out, key=lambda r: r["name"].lower()), "assets": assets}


def _reading(db: Session, user: dict, fac: models.CubbyFacility, place: dict) -> dict:
    name = fac.name or "A facility"
    return own.reading(name, _rows(db, fac.facility_id), synced_at=fac.synced_at or "", place=place,
                       zone=fac.time_zone or "")


@router.get("/ops/own/{facility_id}")
def own_facility(facility_id: str, user: dict = Depends(can_read), db: Session = Depends(get_db)):
    fac = _facility_or_404(db, user, facility_id)
    place = _place(db, user, fac)
    r = _reading(db, user, fac, place)
    return {"facility": {"id": fac.facility_id, "name": fac.name or "A facility",
                         "asOf": own.local_day(fac.synced_at or "", fac.time_zone or "")},
            "place": place, "summary": r["summary"], "unitTypes": len(r["units"])}


class OwnReadingIn(BaseModel):
    dealId: str = Field(min_length=1, max_length=80)


@router.post("/ops/own/{facility_id}/reading")
def file_own_reading(facility_id: str, body: OwnReadingIn, user: dict = Depends(can_edit),
                     db: Session = Depends(get_db)):
    """The facility's unit mix and rents as they stand, filed on the deal as a DRAFT reading.
    Asked for twice on one day with nothing changed, it is the same reading (`again`)."""
    fac = _facility_or_404(db, user, facility_id)
    _deal_or_404(db, body.dealId, user, lock=True)          # one at a time on a deal, so a double press makes one package
    data = _reading(db, user, fac, _place(db, user, fac))
    if not data["units"]:
        raise HTTPException(400, "Operations has no units for this facility yet")
    name = f"{fac.name or 'A facility'} - Operations, {own.today(fac.time_zone or '')}"[:200]
    pkg = (db.query(models.UwPackage)
           .filter(models.UwPackage.deal_id == body.dealId, models.UwPackage.removed_at == "",
                   models.UwPackage.name == name, models.UwPackage.sender == SENDER).first())
    if pkg is None:
        pkg = add_package(db, user, deal_id=body.dealId, name=name, sender=SENDER,
                          note="The unit mix and rents Operations held when this was brought in. No file was uploaded.")
        db.flush()
    row, _dropped, again = file_reading(db, user, pkg, "operations", data)
    db.commit()
    names = _names(db, [row.reader, row.decided_by])
    return {"package": _one(db, pkg), "reading": _reading_out(row, names), "again": again}
