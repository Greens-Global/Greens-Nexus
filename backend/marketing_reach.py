"""Which Marketing places a person sees (Neil, 12/04/2026).

"Access to specific locations should be restricted to departments. Someone
that has access to marketing and ops as an editor should be able to see all
the storage locations, but should not see the non-storage locations." - and
"it cannot be that Amy can respond to reviews for Darshana or Kadakia."

A PLACE is a name Marketing files figures under:
  - a property (a Cubby site, as google_ads.properties names it),
  - a Google Business Profile listing mapped to no property (its shown name,
    gbp.place_names),
  - "Unassigned" - Google Ads campaigns given no property.

A location group (models.MarketingLocationGroup, Settings > Marketing >
Location Groups) lists places and the People departments that see them.

  reach(user, db)  None = every place, else the set of place names.
    - Administrator and above: every place.
    - No group set up at all: every place (Marketing as it always was).
    - Everyone else: the places of every group naming their People
      department (case-blind). No department, or no group naming it: none.
      A place in no group is then an Administrator's alone.

This only narrows WHAT a person sees inside Marketing; the door and what
they may do there are still the Marketing grant (viewer / editor / full).
Every Marketing read and write passes its places through here - the screens'
filter bar only narrows further, never widens.
"""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

import auth
import models

NOT_YOURS = "That location is not in your Marketing location groups."


def _admin(user: dict) -> bool:
    return int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"]


def groups(db: Session) -> list:
    G = models.MarketingLocationGroup
    return db.query(G).order_by(G.sort_order, G.name).all()


def department_of(email: str, db: Session) -> str:
    from sqlalchemy import func
    E = models.NexusEmployee
    row = db.query(E.department).filter(func.lower(E.work_email) == (email or "").strip().lower()).first()
    return (row[0] if row else "") or ""


def _names(values) -> set:
    return {str(v).strip().casefold() for v in (values or []) if str(v or "").strip()}


def groups_for(user: dict, db: Session) -> list:
    """The groups this person sees: every one for an Administrator, else the
    ones naming their department."""
    rows = groups(db)
    if _admin(user):
        return rows
    dept = department_of(user.get("email", ""), db).strip().casefold()
    if not dept:
        return []
    return [g for g in rows if dept in _names(g.departments)]


def reach(user: dict, db: Session):
    """None = every place, else the set of place names this person sees."""
    if _admin(user):
        return None
    if not db.query(models.MarketingLocationGroup.id).first():
        return None
    out: set = set()
    for g in groups_for(user, db):
        out |= {str(p) for p in (g.places or []) if p}
    return out


def sees(places, name: str) -> bool:
    return places is None or (name or "") in places


def narrow(places, db: Session, facility: str = "", group: str = ""):
    """What a screen asks for (one place, or one group) inside what the
    person reaches. None = every place. A place or group outside the reach
    narrows to nothing - never wider than `places`."""
    want = None
    if group:
        g = db.get(models.MarketingLocationGroup, group)
        want = {str(p) for p in (g.places or []) if p} if g else set()
    if facility:
        want = {facility} if want is None else (want & {facility})
    if want is None:
        return places
    return want if places is None else (want & places)


def place_of_location(loc, places: dict) -> str:
    """The place a Google listing counts under: its property, else the
    Cubby site its own name spells, else its name. `places` is
    gbp.places(db) - read it once per request."""
    return loc.facility_name or places.get(loc.id) or loc.title or ""


def hidden_locations(db: Session, places) -> list:
    """Google listing ids outside `places` ([] when every place is seen)."""
    if places is None:
        return []
    import gbp
    where_is = gbp.places(db)
    return [loc.id for loc in db.query(models.MarketingGbpLocation).all()
            if place_of_location(loc, where_is) not in places]


def assert_location(db: Session, places, location_id: str) -> None:
    """404 (never 403 - it does not say the listing exists) for a listing
    outside the person's places."""
    if places is None:
        return
    if location_id in set(hidden_locations(db, places)):
        raise HTTPException(404, NOT_YOURS)


def assert_review(db: Session, places, review_id: str) -> None:
    if places is None:
        return
    r = db.get(models.MarketingReview, review_id)
    if r is not None:
        assert_location(db, places, r.location_id)


def choices(db: Session) -> list:
    """Every place a group can hold: the properties, the listings mapped to
    none, and Unassigned while a campaign has no property."""
    import gbp
    import google_ads
    out = list(google_ads.properties(db))
    seen = set(out)
    where_is = gbp.places(db)
    for loc in db.query(models.MarketingGbpLocation).all():
        p = place_of_location(loc, where_is)
        if p and p not in seen:
            out.append(p)
            seen.add(p)
    C = models.MarketingAdsCampaign
    if google_ads.UNASSIGNED not in seen and db.query(C.id).filter(C.status != "REMOVED", C.facility_name == "").first():
        out.append(google_ads.UNASSIGNED)
    return out


def people_reaching(db: Session, emails: list, place: str) -> list:
    """Of `emails`, those who see `place` - for bells about one place (a new
    low-star review must not reach someone outside its group)."""
    if not db.query(models.MarketingLocationGroup.id).first():
        return list(emails)
    out = []
    for email in emails:
        user = {"email": email, "level": auth.level_for(email, db)}
        if sees(reach(user, db), place):
            out.append(email)
    return out
