"""Who may open dev (Neil, call of 12/18/2026: "they should not have access to
dev by default ... it should be like an access control ... linked to a role";
plan https://claude.ai/artifact/PLVN511e18kSZ8v9QXxQsQ, step 2).

Dev Access is its OWN access, the way Build Mode is: only an Access Group
granting the `dev-access` module opens the dev site - no tier does by itself,
Super Administrator included, and never a new role. On the Azure dev API the
sign-in check (`auth.get_current_user`) asks `check(email)` for the REAL
person, before Act As: anyone without the grant gets a 403 with REFUSAL
(never a 401 - the app would read that as a dead sign-in and loop to
Microsoft). Production and a laptop are never gated.

The list is DEV'S OWN (Sagar, 12/22/2026): it is set in Settings > People &
Access on the dev site itself, and the weekly copy from production keeps it
(`dev_copy.py` keeps every dev group that grants `dev-access` and gives no
production group the grant). A change counts at once. `apply_once` made the
"Dev Access" group once, ON DEV ONLY, with the people already in Build Mode
(the IT development team and Neil) - anyone else is added there by a Super
Administrator, never in code. Production never gets the group.
"""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone

from fastapi import HTTPException

import dev_guard

MODULE_ID = "dev-access"
MARK = "dev_access.set_2026_12_21"
GROUP_NAME = "Dev Access"
GROUP_DESCRIPTION = ("Dev Access: may sign in to the dev site, which carries a weekly copy of production. "
                     "The IT development team and Neil (Neil, 12/18/2026).")
REFUSAL = "You don't have access to the dev site. Ask IT if you need it."
CACHE_SEC = 60.0

_cache: dict = {}


def gated() -> bool:
    """Only the Azure dev API asks for the grant."""
    return dev_guard.dev_site()


def may_open(email: str, db=None) -> bool:
    """The person's own `dev-access` grant, at any level."""
    email = (email or "").strip().lower()
    if not email:
        return False
    hit = _cache.get(email)
    now = time.monotonic()
    if hit and now - hit[0] < CACHE_SEC:
        return hit[1]
    import auth
    own = db is None
    if own:
        import database
        db = database.SessionLocal()
    try:
        ok = auth._module_level(email, MODULE_ID, db) >= auth._MODULE_LEVEL_RANK["viewer"]
    finally:
        if own:
            db.close()
    _cache[email] = (now, ok)
    return ok


def invalidate() -> None:
    _cache.clear()


def check(email: str) -> None:
    """Raise the 403 when the dev site is gated and this person has no grant."""
    if gated() and not may_open(email):
        raise HTTPException(status_code=403, detail=REFUSAL)


def _grants(allowed_modules: str, module_id: str) -> bool:
    return any(p.strip().partition(":")[0] == module_id for p in (allowed_modules or "").split(","))


def apply_once(db) -> dict | None:
    """On the dev site only: make the Dev Access group with Build Mode's people
    in it, then write the mark. None elsewhere, or when the mark is there (nothing touched); `group` is '' when a
    group already grants Dev Access (left exactly as it is). Commits."""
    from models import NexusGroup, NexusGroupMember, NexusSetting
    import cache

    if not gated() or db.get(NexusSetting, MARK):
        return None
    now = datetime.now(timezone.utc).isoformat()
    out = {"group": "", "added": []}
    groups = db.query(NexusGroup).all()
    if not any(_grants(g.allowed_modules, MODULE_ID) for g in groups):
        build_ids = [g.id for g in groups if _grants(g.allowed_modules, "build-mode")]
        people = sorted({(m.email or "").strip().lower() for m in db.query(NexusGroupMember)
                         .filter(NexusGroupMember.group_id.in_(build_ids)).all() if m.email} if build_ids else set())
        gid = str(uuid.uuid4())
        db.add(NexusGroup(id=gid, name=GROUP_NAME, department="", allowed_modules=f"{MODULE_ID}:full",
                          created_by="dev_access", created_at=now, is_job_role=0, tier="",
                          description=GROUP_DESCRIPTION, company_id=""))
        for email in people:
            db.add(NexusGroupMember(group_id=gid, email=email, added_by="dev_access", added_at=now))
        out = {"group": GROUP_NAME, "added": people}
    db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
    db.commit()
    cache.module_grants.invalidate()
    invalidate()
    return out
