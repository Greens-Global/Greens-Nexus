"""Operations: which facilities a person sees and whether they see tenant
details (Neil, 11/17/2026). A rule that names facilities limits EVERYTHING in
Operations to them (Neil, 12/27/2026: "Yes" to "everything, not only tenant
details"): figures, reports, exports, emailed files, rates and rent changes.

Nexus keeps a read-only copy of tenant contact details (ops_tenants,
cubby_sync.py). Who reads it is decided here and nowhere else - by role (an
Access Group / job role) and by person, including which facilities each sees:

  ops_access_rules   one row per subject: a person (work email) or a group
                     (NexusGroup.id). `facility_ids` [] = every facility;
                     `tenant_details` = may see tenant contact details.

  reach(user, db)    {"facilities": None | set of ids, "tenant_details": bool}
    - Administrator and above (level 4+): every facility, tenant details.
    - Everyone else: their own rule plus the rules of every group they belong
      to. Facilities are the UNION (None = every facility, as soon as one
      matching rule says so); tenant details are on as soon as one rule has
      them on.
    - No rule at all: FAIL CLOSED on tenant details - nobody below
      Administrator sees a phone number until a rule says so. Their
      facilities stay unlimited (None), as Operations has always shown them.

  details_reach(user, db)   the same, its facilities narrowed to the rules that
                     turn tenant details on - what a screen with contact
                     details or gate codes asks.

  may_manage(user, db)   who edits the rules: Administrator and above, or an
                     Operations grant at Full - the same rule as the Push to
                     Cubby switch (routers/ops_settings.py).

How a route asks (12/27/2026) - never a second rule:

  reached      the router-level dependency of every Operations router. It
               works the caller's reach() out once and refuses (404, as if it
               were not there) a request that NAMES a facility outside it: in
               the query or the path, in the body, or through the record it is
               about (`Owner`: a batch, a change, a competitor). A route takes
               the same dependency as an argument to narrow what it lists.
  limit()      a list of facility ids a person asked for ([] = all) as the ids
               they may have.
  by_reach()   who on a mailing list gets which facilities.

The door to Operations itself is still `require_level_or_module(2,
"operations", "viewer")` on the routers.
"""
from __future__ import annotations

import json
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

import auth
from database import get_db

DENIED = "You do not have access to tenant details."


def rules_for(email: str, db) -> list:
    """The person's own rule and the rules of every Access Group / job role
    they belong to."""
    import models as m
    email = (email or "").strip().lower()
    if not email:
        return []
    R, M = m.OpsAccessRule, m.NexusGroupMember
    mine = select(M.group_id).where(M.email == email)
    return (db.query(R)
            .filter(or_(and_(R.subject_type == "person", R.subject_id == email),
                        and_(R.subject_type == "group", R.subject_id.in_(mine))))
            .all())


def reach(user: dict, db) -> dict:
    """{"facilities": None | set[str], "tenant_details": bool}. `facilities`
    None = every facility."""
    if int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"]:
        return {"facilities": None, "tenant_details": True}
    rows = rules_for(user.get("email", ""), db)
    if not rows:
        return {"facilities": None, "tenant_details": False}
    return {"facilities": _union(rows), "tenant_details": any(bool(r.tenant_details) for r in rows)}


def _union(rows: list) -> set | None:
    """Every facility the rules name between them; None = every facility."""
    ids: set = set()
    for r in rows:
        if r.facility_ids == []:
            return None
        if isinstance(r.facility_ids, list):   # anything else (a hand-edited row) grants no facility
            ids |= {str(f) for f in r.facility_ids if f}
    return ids


def details_reach(user: dict, db) -> dict:
    """reach() for a screen that shows tenant details: its `facilities` are
    only those of the rules that turn Tenant Details on, so a rule without
    them never widens where a phone number or gate code shows."""
    got = reach(user, db)
    if int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"] or not got["tenant_details"]:
        return got
    return {**got, "facilities": _union([r for r in rules_for(user.get("email", ""), db) if r.tenant_details])}


def may_manage(user: dict, db) -> bool:
    """Administrator and above, or an Operations grant at Full."""
    if int(user.get("level", 0) or 0) >= auth._LEVELS["administrator"]:
        return True
    try:
        return auth._module_level(user["email"], "operations", db) >= auth._MODULE_LEVEL_RANK["full"]
    except Exception:  # noqa: BLE001 - a flag on the screen must not 500 it; in doubt, no
        return False


def sees(reached: dict, facility_id: str) -> bool:
    """Is this facility inside a reach()?"""
    return reached["facilities"] is None or facility_id in reached["facilities"]


def narrow(reached: dict, facility_ids) -> list[str]:
    """The given facility ids that are inside a reach(), in their order."""
    return [f for f in facility_ids if sees(reached, f)]


NOT_HERE = "Facility not found"          # the same words whether it does not exist or is not theirs
_NAMES = ("facility_id", "facilityId", "facility")


@dataclass(frozen=True)
class Owner:
    """A path or body value that names a RECORD of one facility. `param` is
    the value's name, `model` the class in models.py whose id it is, `path` a
    piece of the route it applies to ("" = any)."""
    param: str
    model: str
    path: str = ""


# Every id that stands for one facility's record, in any Operations route.
OWNERS = (
    Owner("bid", "OpsRevenueBatch", "/facility-ops/revenue/batches/"),
    Owner("cid", "OpsTenantComment", "/facility-ops/revenue/tenant-comments/"),
    Owner("cid", "OpsCmaChange", "/facility-ops/cma/changes/"),
    Owner("pid", "OpsCmaChange", "/facility-ops/cma/promos/"),
    Owner("cid", "OpsCompetitor", "/facility-ops/cma/competitors/"),
    Owner("competitor_id", "OpsCompetitor"),
)


async def _body(request: Request) -> dict:
    """The JSON body, or {} - a form or a file is checked by its own route."""
    if request.method not in ("POST", "PUT", "PATCH", "DELETE"):
        return {}
    if "json" not in (request.headers.get("content-type") or ""):
        return {}
    try:
        got = json.loads(await request.body() or b"{}")
    except ValueError:
        return {}
    return got if isinstance(got, dict) else {}


def _check(user: dict, db, named: set, records: list) -> dict:
    got = reach(user, db)
    if got["facilities"] is None:
        return got
    import models as m
    for model, rid in records:
        row = db.get(getattr(m, model), rid)
        if row is not None:                          # not there at all: the route says so
            named.add(row.facility_id or "")
    if any(not sees(got, f) for f in named):
        raise HTTPException(status_code=404, detail=NOT_HERE)
    return got


async def reached(request: Request, user: dict = Depends(auth.get_current_user), db: Session = Depends(get_db)) -> dict:
    """See the module's words. The database read goes to a thread."""
    q, path, body = request.query_params, request.path_params, await _body(request)
    named = {str(v) for k in _NAMES for v in (q.get(k), path.get(k), body.get(k)) if v and v != "all"}
    records = []
    for o in OWNERS:
        if o.path and o.path not in request.url.path:
            continue
        for v in (path.get(o.param), body.get(o.param), q.get(o.param)):
            if v:
                records.append((o.model, str(v)))
    return await run_in_threadpool(_check, user, db, named, records)


def limit(got: dict, ids, every=None) -> list[str]:
    """The facility ids a person asked for as the ones they may have. [] in =
    every facility: [] back for somebody with no limit, else their own (those
    in `every`, when given). Nothing left = a 404."""
    ids = [str(i).strip() for i in ids or [] if str(i).strip()]
    if got["facilities"] is None:
        return ids
    out = narrow(got, ids) if ids else sorted(f for f in got["facilities"] if every is None or f in every)
    if not out:
        raise HTTPException(status_code=404, detail=NOT_HERE)
    return out


def cubby_only(ids) -> list[str]:
    """Without the stores another operator runs ("tp:" ids): reports read Cubby."""
    return [i for i in ids if not str(i).startswith("tp:")]


def by_reach(emails, ids, db, owner: str = "") -> list[tuple[list[str], list[str]]]:
    """[(facility ids ([] = every one), the addresses that get them)] for a
    report that is emailed: each person gets the facilities they may see, and
    never one its owner may not. People with the same facilities share one
    email; somebody who may see none of them gets nothing."""
    ids = cubby_only(ids or [])

    def of(email: str):
        return reach({"email": email, "level": auth.level_for(email, db)}, db)["facilities"]
    owned = of(owner) if owner else None
    groups: dict[tuple, list[str]] = {}
    for e in emails or []:
        mine = of(e)
        if owned is None and mine is None:
            groups.setdefault(tuple(ids), []).append(e)
            continue
        may = owned if mine is None else mine if owned is None else owned & mine
        out = [i for i in ids if i in may] if ids else sorted(cubby_only(may))
        if out:
            groups.setdefault(tuple(out), []).append(e)
    return [(list(k), v) for k, v in groups.items()]


def narrow_summary(got: dict, payload: dict) -> dict:
    """The Operations summary for one person. The payload is every reader's
    copy, so it is never changed - a new one is made when somebody is limited."""
    if got["facilities"] is None:
        return payload
    return {**payload, "facilities": [f for f in payload.get("facilities") or [] if sees(got, f.get("id"))],
            "trend": [t for t in payload.get("trend") or [] if sees(got, t.get("facilityId"))]}
