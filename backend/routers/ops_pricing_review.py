"""Operations > Pricing Review (Neil, 11/29/2026): one line per unit type -
our web rate, how full we are, what the rate plan says and where the market
is - for one facility. READ ONLY: no route here changes a rate, saves a
proposal or calls Cubby.

OFF until `ops_pricing_switch.on(db, "reviewScreen")`: while the flag is off
the data route answers 404 exactly as if it did not exist, and `/status`
tells the app not to show the screen. Turn it on only with Neil's written
permission.

Everything is read from what Nexus already holds: the facility and its unit
counts from the Cubby copy (facility_ops._facility), the pricing groups and
their feature tags from cubby_pricing_groups (the 15-minute sync), the
competitor listings from ops_competitor_listings. The numbers are
ops_pricing_review.build - one calculation, no second path.
"""
import asyncio
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import models
import ops_access
import ops_competitor_listings
import ops_market_web
import ops_pricing_review
import ops_pricing_switch
from auth import require_level_or_module
from database import get_db
from routers import facility_ops

router = APIRouter(
    prefix="/facility-ops/pricing-review",
    tags=["Operations"],
    dependencies=[Depends(require_level_or_module(2, "operations", "viewer")), Depends(ops_access.reached)],
)

FLAG = "reviewScreen"
_GROUP_FIELDS = ("pricing_group_id", "name", "width", "depth", "parking", "vehicle_storage", "climate",
                 "features", "standard_cents", "web_cents", "walk_in_cents")


def _view(db: Session, facility: dict) -> dict:
    """Blocking (database). Call it in a thread."""
    fid = facility["id"]
    today = date.fromisoformat(facility["asOf"])
    G = models.CubbyPricingGroup
    groups = [{f: getattr(g, f) for f in _GROUP_FIELDS}
              for g in db.query(G).filter(G.facility_id == fid, G.active == True).all()]  # noqa: E712
    counts = {(t.get("name") or "").strip(): t for t in facility.get("unitTypes") or []}
    since = (today - timedelta(days=ops_market_web.FRESH_DAYS)).isoformat()
    listings = ops_competitor_listings.load(db, fid, since)
    out = ops_pricing_review.build(groups, counts, listings, today)
    return {
        "facility": {"id": fid, "name": facility.get("name") or "", "asOf": facility["asOf"]},
        "listings": {"saved": len(listings), "newestDay": max((x["day"] for x in listings), default=""),
                     "captureOn": ops_competitor_listings.capture_on(db)},
        **out,
    }


@router.get("/status")
async def status(db: Session = Depends(get_db)):
    """Whether the app should show the screen at all."""
    return {"reviewScreen": await asyncio.to_thread(ops_pricing_switch.on, db, FLAG)}


@router.get("")
async def review(facility_id: str, db: Session = Depends(get_db)):
    if not await asyncio.to_thread(ops_pricing_switch.on, db, FLAG):
        raise HTTPException(status_code=404, detail="Not Found")
    facility = await facility_ops._facility(facility_id)
    return await asyncio.to_thread(_view, db, facility)
