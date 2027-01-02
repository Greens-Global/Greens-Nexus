"""Marketing location groups (Neil, 12/04/2026) - marketing_reach.py.

  GET /marketing/groups/mine   the groups and places the caller sees - the
                               filter bar on every Marketing page (Marketing
                               grant, viewer)
  GET /marketing/groups        every group, the places a group can hold and
                               the People departments (Administrators)
  PUT /marketing/groups        save the groups changed or removed (Administrators)

Only an Administrator edits the groups: a group decides who sees which
listings, so whoever is limited by one must not be the one widening it.
"""
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import marketing_reach
import models
from auth import get_current_user, require_administrator, require_module_grant
from database import get_db
from routers.task_util import now_iso

router = APIRouter(prefix="/marketing/groups", tags=["Marketing - Location Groups"],
                   dependencies=[Depends(get_current_user)])

MAX_GROUPS = 50


def _group(g) -> dict:
    return {"id": g.id, "name": g.name or "", "places": list(g.places or []), "departments": list(g.departments or [])}


@router.get("/mine", dependencies=[Depends(require_module_grant("marketing", "viewer"))])
def mine(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    places = marketing_reach.reach(user, db)
    every = marketing_reach.choices(db)
    seen = every if places is None else [p for p in every if p in places] + sorted(places - set(every))
    out = []
    for g in marketing_reach.groups_for(user, db):
        ps = [p for p in (g.places or []) if marketing_reach.sees(places, p)]
        if ps:
            out.append({"id": g.id, "name": g.name or "", "places": ps})
    return {"limited": places is not None, "groups": out, "places": seen}


def _departments(db: Session) -> list:
    names = {(n or "").strip() for (n,) in db.query(models.HrDepartment.name)}
    names |= {(n or "").strip() for (n,) in db.query(models.NexusEmployee.department).distinct()}
    by_key: dict = {}
    for n in names:
        if n:
            by_key.setdefault(n.casefold(), n)
    return sorted(by_key.values(), key=str.lower)


@router.get("", dependencies=[Depends(require_administrator)])
def list_groups(db: Session = Depends(get_db)):
    return {"groups": [_group(g) for g in marketing_reach.groups(db)],
            "places": marketing_reach.choices(db), "departments": _departments(db)}


class GroupIn(BaseModel):
    id: str = ""
    name: str = ""
    places: list = []
    departments: list = []


class GroupsIn(BaseModel):
    groups: list[GroupIn]
    # What the person did since the list was loaded: the ids they edited and
    # the ids they removed. A group in neither stays as it is stored now.
    changed: Optional[list[str]] = None
    deleted: Optional[list[str]] = None


def _clean(values, limit: int = 500) -> list:
    out, seen = [], set()
    for v in values or []:
        v = str(v or "").strip()[:120]
        if v and v.casefold() not in seen:
            seen.add(v.casefold())
            out.append(v)
    return out[:limit]


@router.put("", dependencies=[Depends(require_administrator)])
def save_groups(body: GroupsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    G = models.MarketingLocationGroup
    current = {g.id: g for g in db.query(G).order_by(G.id).with_for_update().all()}
    gone = set(body.deleted or [])
    # A group this screen never saw (somebody added it meanwhile) is in neither
    # list, and is kept. A screen from before 01/2027 sends no lists: all it
    # holds is saved, and what it left out is kept and comes back in the answer.
    edits = [g for g in body.groups if not g.id or body.changed is None or g.id in body.changed]
    if body.changed is not None:
        lost = [g for g in edits if g.id and g.id not in current]
        if lost:
            raise HTTPException(409, f'Someone else removed "{(lost[0].name or "").strip()}" meanwhile. '
                                     "Discard your changes and open this page again.")
    named = {g.id for g in edits if g.id}
    final = [(g.name or "").strip() for g in edits] + [row.name or "" for gid, row in current.items()
                                                       if gid not in named and gid not in gone]
    if len(final) > MAX_GROUPS:
        raise HTTPException(422, f"Keep it to {MAX_GROUPS} groups.")
    names = set()
    for name in final:
        if not name:
            raise HTTPException(422, "Every group needs a name.")
        if name.casefold() in names:
            raise HTTPException(422, f'Two groups are called "{name}".')
        names.add(name.casefold())
    now, actor = now_iso(), (user.get("email") or "").lower()
    last = max((row.sort_order or 0 for row in current.values()), default=-1)
    for g in edits:
        row = current.get(g.id) if g.id else None
        if row is None:
            last += 1
            row = G(id=str(uuid.uuid4()), sort_order=last)
            db.add(row)
        row.name = g.name.strip()[:120]
        row.places = _clean(g.places)
        row.departments = _clean(g.departments, 100)
        row.updated_by, row.updated_at = actor, now
    for gid in gone & set(current):
        db.delete(current[gid])
    db.commit()
    return list_groups(db)
