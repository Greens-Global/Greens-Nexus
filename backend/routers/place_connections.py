"""Property Connections (Neil, 12/05/2026, One Place - place_links.py has the
rules; plan https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).

The screen where a person confirms which property each Cubby facility, work
site and investor deal is (Settings > Companies > Property Connections), and
the pick lists the property's own Details use.

  GET  /property-assets/connections            every facility, work site and deal: what it is
                                               connected to, what Nexus uses today, what fits
  GET  /property-assets/connections/options    the facilities and work sites a property may pick
  POST /property-assets/connections/facility   connect, move or disconnect one facility
  POST /property-assets/connections/work-site  connect, move or disconnect one work site

Nothing connects by itself: a suggestion is only ever shown. Each POST is ONE
confirmed pick and is written through Asset Management's own per-row save
(property_assets._apply_changes: the saver's reach, the row's `_rev`, the
place check, one Activity entry per property) - never a second write path.
A deal's property stays on the deal: the screen saves it through Investor
Relations' own PATCH /investor-relations/funds/{id}.

Reading takes the Asset Management grant; a pick takes its Editor grant. A
private property, or one outside the caller's asset scope, is never named:
what it holds reads "a property you cannot open" and cannot be moved from
here. Deals are listed only for someone who may open Investor Relations.
"""
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models
import place_links
import property_links
from auth import get_current_user, require_level_or_module
from database import get_db
from routers import property_assets as PA

router = APIRouter(prefix="/property-assets/connections", tags=["Asset Management"])
# The place lines of one property's page (place_view.py). Its own router: the
# path sits beside the asset's other single-record reads.
place_router = APIRouter(prefix="/property-assets", tags=["Asset Management"])

HIDDEN = {"id": "", "name": "A property you cannot open", "hidden": True}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _name(p) -> str:
    return property_links.display_name(p) or "Unnamed"


class _View:
    """What one caller may see, read once per request."""

    def __init__(self, db: Session, user: dict):
        self.db, self.user = db, user or {}
        self.props = place_links.live_properties(db)
        self.by_id = {p.id: p for p in self.props}
        allowed = property_links.asset_scope(db, self.user)
        self.open = {p.id for p in self.props if property_links.is_listed(p, self.user, allowed=allowed)}
        self.may_edit = property_links.is_asset_editor(db, self.user)

    def ref(self, p):
        """{id, name} of a property the caller may open, HIDDEN for one they
        may not, None for none."""
        if p is None:
            return None
        if p.id not in self.open:
            return dict(HIDDEN)
        return {"id": p.id, "name": _name(p)}

    def fits(self, hits) -> list:
        return [{"id": p.id, "name": _name(p), "why": why} for p, why in hits if p.id in self.open]


def _ir_access(db: Session, user: dict) -> tuple:
    """(may see deals, may change a deal) - Investor Relations' own gates."""
    from auth import _MODULE_LEVEL_RANK, _module_level
    from routers import investor_relations as ir
    try:
        ir.require_ir_view(user, db)
    except HTTPException:
        return False, False
    level = int(user.get("level", 0) or 0)
    edit = level >= 3 or _module_level(user.get("email", ""), "investor-relations", db) >= _MODULE_LEVEL_RANK["editor"]
    return True, edit


def _facility_rows(v: "_View") -> list:
    db = v.db
    overrides = place_links._override_map(db)
    site_models = place_links._site_models()
    out = []
    for f in db.query(models.CubbyFacility).order_by(models.CubbyFacility.name).all():
        owner = place_links.facility_owner(db, f.facility_id, v.props)
        if owner is None and not f.enabled:
            continue                      # gone from Cubby and never connected: nothing to settle
        row = {"id": f.facility_id, "name": f.name or f.facility_id, "enabled": bool(f.enabled),
               "property": v.ref(owner), "uses": None, "fits": []}
        if owner is None:
            used, _how = place_links.matched_property(db, f.facility_id, v.props, overrides, site_models)
            row["uses"] = v.ref(used)
            row["fits"] = v.fits(place_links.facility_fits(db, f, v.props, site_models, overrides))
        out.append(row)
    return out


def _site_rows(v: "_View") -> list:
    out = []
    for s in v.db.query(models.HrWorkSite).order_by(models.HrWorkSite.name).all():
        owner = place_links.property_for_site(v.db, s.id, v.props)
        out.append({"id": s.id, "name": s.name or "", "address": s.address or "",
                    "property": v.ref(owner),
                    "fits": [] if owner is not None else v.fits(place_links.site_fits(v.db, s, v.props))})
    return out


def _deal_rows(v: "_View") -> list:
    out = []
    for f in v.db.query(models.IrFund).order_by(models.IrFund.name).all():
        pid = (f.property_asset_id or "").strip()
        owner = v.by_id.get(pid)
        out.append({"id": f.id, "name": f.name or "", "typed": f.property_name or "",
                    "property": v.ref(owner),
                    "fits": [] if owner is not None else v.fits(place_links.deal_fits(v.db, f, v.props))})
    return out


def _overview(db: Session, user: dict) -> dict:
    v = _View(db, user)
    mine = [p for p in v.props if p.id in v.open]
    see_deals, edit_deals = _ir_access(db, user)
    return {
        "mayEdit": v.may_edit,
        "properties": sorted(({"id": p.id, "name": _name(p), "leadId": place_links.lead_id(p)} for p in mine),
                             key=lambda x: x["name"].lower()),
        "facilities": _facility_rows(v),
        "workSites": _site_rows(v),
        "deals": _deal_rows(v) if see_deals else None,
        "mayEditDeals": bool(see_deals and edit_deals),
        "gaps": {
            "properties": len(mine),
            "noCompany": sum(1 for p in mine if not str((p.payload or {}).get("companyId") or "").strip()),
            "noEntity": sum(1 for p in mine if not place_links.entity_code(db, p, v.by_id)),
        },
    }


@router.get("")
def overview(db: Session = Depends(get_db), user=Depends(PA.require_asset_read)):
    # A plain `def`: FastAPI runs it in its thread pool, never on the loop.
    return _overview(db, user)


@router.get("/options")
def options(db: Session = Depends(get_db), user=Depends(PA.require_asset_read)):
    """The Cubby facilities and work sites a property's Details may pick,
    each with the property that holds it now."""
    v = _View(db, user)
    facs = []
    for f in db.query(models.CubbyFacility).order_by(models.CubbyFacility.name).all():
        owner = place_links.facility_owner(db, f.facility_id, v.props)
        if owner is None and not f.enabled:
            continue
        facs.append({"id": f.facility_id, "name": f.name or f.facility_id, "holder": v.ref(owner)})
    sites = [{"id": s.id, "name": s.name or "", "address": s.address or "",
              "holder": v.ref(place_links.property_for_site(db, s.id, v.props))}
             for s in db.query(models.HrWorkSite).order_by(models.HrWorkSite.name).all()]
    return {"facilities": facs, "workSites": sites}


@place_router.get("/place-index")
def place_index(db: Session = Depends(get_db), user=Depends(PA.require_asset_read)):
    """Which facility, work site, Marketing site and ledger entity each
    property the caller may open is - what makes a place's name a link in
    another module (`place_view.index`)."""
    import place_view
    return place_view.index(db, user)


@place_router.get("/{pid}/place")
def place_of(pid: str, db: Session = Depends(get_db), user=Depends(PA.require_asset_read)):
    """What the property is connected to, and one line per module that knows
    the place (Operations, who is on site today, the tasks filed there,
    Marketing) - each read by that module's own access rule and left out
    (null) for a caller it would not let in. An asset outside the caller's
    privacy or scope answers 404, as if it were not there."""
    import place_view
    prop = db.get(models.PropertyAsset, (pid or "").strip())
    if prop is None or prop.id not in PA._visible_ids(db, user) or property_links.asset_kind(prop) != "property":
        raise HTTPException(404, "That property is not here.")
    return place_view.for_property(db, user, prop)


# ── One confirmed pick ───────────────────────────────────────────────────────

class PickIn(BaseModel):
    id: str                 # the facility or work site
    propertyId: str = ""    # the property it is; '' disconnects it
    expect: str = ""        # the property the screen showed it on ('' = none): a pick made on a stale list is refused


def _row(p, patch: dict) -> dict:
    """The asset's whole row as the per-row save takes it, with one change."""
    row = {**(p.payload or {}), "id": p.id, "_rev": p.updated_at or None}
    # The row save mirrors these onto the columns: a payload that never
    # carried one must not blank it.
    for key, col in (("name", p.name), ("manager", p.manager), ("assetType", p.asset_type), ("parentId", p.parent_id)):
        if key not in row and col:
            row[key] = col
    row.update(patch)
    return row


def _person(db: Session, user: dict) -> str:
    import construction_company
    email = (user.get("email") or "").strip().lower()
    return construction_company.people_names(db, [email]).get(email, "") or email


def _apply(db: Session, user: dict, rows: list, field: str) -> None:
    """Send the changed rows through the one row save and turn what it would
    not take into an answer. rows: [(asset, patch, from words, to words)]."""
    who, now = _person(db, user), _now()
    ch = PA.Changes()
    for p, patch, was, to in rows:
        ch.properties.upsert.append(_row(p, patch))
        ch.logs.append.append({"id": str(uuid.uuid4()), "ts": now, "user": who, "section": "Property",
                               "property": _name(p), "propertyId": p.id, "action": "edited", "item": _name(p),
                               "changes": [{"field": field, "from": was, "to": to}]})
    res = PA._apply_changes(ch, db, user)
    if res.get("refused"):
        first = res["refused"][0]
        raise HTTPException(int(first.get("status") or 400), first.get("message") or "That could not be saved.")
    if res.get("conflicts"):
        raise HTTPException(409, "Someone changed that property a moment ago - the list has been read again, pick once more.")


def _target(v: "_View", property_id: str):
    pid = (property_id or "").strip()
    if not pid:
        return None
    p = v.by_id.get(pid)
    if p is None or pid not in v.open:
        raise HTTPException(404, "That property is not in Asset Management, or not one you can open.")
    return p


def _expect(owner, expect: str) -> None:
    if (owner.id if owner is not None else "") != (expect or "").strip():
        raise HTTPException(409, "That changed since you opened this list - it has been read again.")


def _movable(v: "_View", owner) -> None:
    if owner is not None and owner.id not in v.open:
        raise HTTPException(403, "It is connected to a property you cannot open - someone who can open it has to disconnect it.")


@router.post("/facility")
def pick_facility(body: PickIn, db: Session = Depends(get_db), user=Depends(PA.require_asset_write)):
    fac = db.get(models.CubbyFacility, (body.id or "").strip())
    if fac is None:
        raise HTTPException(404, "That facility is not in Cubby.")
    v = _View(db, user)
    owner = place_links.facility_owner(db, fac.facility_id, v.props)
    _expect(owner, body.expect)
    target = _target(v, body.propertyId)
    if (owner.id if owner else "") == (target.id if target else ""):
        return _overview(db, user)
    _movable(v, owner)
    label = fac.name or fac.facility_id
    rows = []
    if owner is not None:
        rows.append((owner, {place_links.FACILITY_KEY: ""}, label, ""))
    if target is not None:
        had = place_links.confirmed_facility(target)
        if had:
            other = db.get(models.CubbyFacility, had)
            raise HTTPException(409, f"{_name(target)} is already connected to "
                                     f"{(other.name if other is not None else '') or 'another facility'} - disconnect that first.")
        rows.append((target, {place_links.FACILITY_KEY: fac.facility_id}, "", label))
    _apply(db, user, rows, "Cubby Facility")
    return _overview(db, user)


@router.post("/work-site")
def pick_site(body: PickIn, db: Session = Depends(get_db), user=Depends(PA.require_asset_write)):
    site = db.get(models.HrWorkSite, (body.id or "").strip())
    if site is None:
        raise HTTPException(404, "That work site is not in the Location Library.")
    v = _View(db, user)
    owner = place_links.property_for_site(db, site.id, v.props)
    _expect(owner, body.expect)
    target = _target(v, body.propertyId)
    if (owner.id if owner else "") == (target.id if target else ""):
        return _overview(db, user)
    _movable(v, owner)
    label = site.name or "Work Site"
    rows = []
    if owner is not None:
        rows.append((owner, {place_links.SITES_KEY: [s for s in place_links.site_ids(owner) if s != site.id]}, label, ""))
    if target is not None:
        rows.append((target, {place_links.SITES_KEY: place_links.site_ids(target) + [site.id]}, "", label))
    _apply(db, user, rows, "Work Site")
    return _overview(db, user)


# ── From Operations: a facility's place (One Place, merge 3) ─────────────────
# Operations' own door, then `ops_access.reach` per facility inside place_view.


ops_place_router = APIRouter(prefix="/facility-ops", tags=["Operations"],
                             dependencies=[Depends(require_level_or_module(2, "operations", "viewer"))])


@ops_place_router.get("/places")
def facility_places(ids: str = "", db: Session = Depends(get_db), user=Depends(get_current_user)):
    """For each facility asked for (comma separated): its property, open
    tickets and jobs, tasks and who is on site - each by its own module's
    rule, null when the caller could not open it there."""
    import place_view
    return {"places": place_view.for_facilities(db, user, [x for x in (ids or "").split(",")][:400])}
