"""
Act As (Jul 2026) - lets a Manager/IT Admin/Global Admin temporarily operate
Nexus as another, always lower-role, employee: same screens, same data, same
permissions - approvals/submissions/uploads made while acting are attributed
to the employee, exactly as if they'd done it themselves.

Real identity is always the verified Entra ID token - auth.py never changes
that. Act As is a pure OVERLAY on top of it: once a session is active,
get_current_user returns the TARGET's {email, role, level} to every router,
so all existing permission checks, notification targeting, and ownership
fields apply completely unchanged, just scoped to whatever the target could
do. start_session only ever allows acting as someone strictly below the real
actor's own role, so the overlay can narrow what they can do, never grant
anything extra.

The real actor is never lost: audit.py reads the raw bearer token independently
of get_current_user, so every audit-log row still shows who was really at the
keyboard; it additionally records who they were acting as (see
resolve_target's use in audit.py) so the trail reads as e.g.
"pranshu@x.com (acting as jane@x.com) approved requisition REQ-12".

Permission gate reuses the existing Access-Group grant system rather than a
bespoke one: require_level_or_module admits Manager/IT Admin/Global Admin by
role today; adding 'act-as' to the frontend's MODULES list later lets a Global
Admin grant it to specific other employees via an Access Group, no backend
change needed.

Reach (Pranshu, 11/12/2026): a caller at the Manager tier or below - the role
or the act-as grant - may act only as people in their own reporting line
(auth.team_emails), so the manager tier never sees a stranger's pay through
their Time Sheet; an Administrator and above keep their company scope.
"""
import time
import uuid
from datetime import datetime, timezone, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
import auth
from auth import get_current_user, require_level_or_module, _role_for, _LEVELS, tier_of
from models import ActAsSession, NexusRole, NexusEmployee, HrEntity
import security_config as _sec

router = APIRouter(prefix="/act-as", tags=["Act As"])

# Default Act As lifetime. Sep 2026: the live value is the Security setting
# `actAsMinutes` (security_config.py, 15 minutes to 8 hours), read when a
# session starts; this constant is only what applies when nothing is saved.
SESSION_TTL_HOURS = 4
# Mirrors auth.py's _role_cache pattern: an impersonating admin's every request
# carries the session header, so without a short cache this would add a DB
# round trip to every single request for the whole time they're acting.
_SESSION_CACHE_TTL = 20.0
_session_cache: dict[str, tuple[Optional[dict], float, str]] = {}   # (identity, read at, the session's end)

# A request that carries a session which is over is REFUSED (Neil, 12/30/2026:
# "it still looks like you are acting as but you are actually being served your
# own account"). It used to be answered as the real person: a tab left open past
# the end kept the bar with the employee's name while everything it saved was
# the administrator's own. The screen knows this refusal by these words
# (frontend/src/lib/actAsEnd.js; test_act_as_expiry.py keeps the two in step).
ENDED = "Your Act As session has ended. Reload the page to go on as yourself."
STOP_PATH = "/act-as/stop"          # the one request an ended session may still make

_act_as_gate = require_level_or_module(_LEVELS["manager"], "act-as", "viewer")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _client_meta(request: Request) -> tuple[str, str]:
    ip = (request.headers.get("x-forwarded-for", "").split(",")[0].strip()
          or (request.client.host if request.client else ""))
    return ip[:60], (request.headers.get("user-agent", "") or "")[:300]


def _display_name(email: str, display_name: str = "") -> str:
    if display_name:
        return display_name
    return " ".join(p.capitalize() for p in email.split("@")[0].replace("_", ".").split(".") if p)


def invalidate_session_cache(session_id: str) -> None:
    prefix = f"{session_id}:"
    for key in [k for k in _session_cache if k.startswith(prefix)]:
        _session_cache.pop(key, None)


def resolve_target(session_id: str, real_email: str, db: Session) -> Optional[dict]:
    """Return the impersonated identity dict for an active, unexpired session
    bound to `real_email`, or None. Cached briefly so an impersonating admin's
    every request doesn't hit the DB - a stale cache means /act-as/stop can
    take up to _SESSION_CACHE_TTL to fully apply, the same trade-off auth.py's
    role cache already makes for role changes. Cache key includes real_email
    (not just session_id): a session only ever proves ownership together with
    the caller's own verified identity, so a cache keyed on session_id alone
    would let a second caller who guesses/reuses the id skip that check
    entirely on a cache hit within the TTL window.

    Both people are asked about again, not only at the start (01/01/2027): a
    real person who has left is over at once, and so is a session whose
    target is no longer strictly below them - a target promoted half way
    would otherwise hand the actor the new tier."""
    if not session_id or auth.has_left(real_email):
        return None
    cache_key = f"{session_id}:{real_email.lower()}"
    cached = _session_cache.get(cache_key)
    if cached and time.time() - cached[1] < _SESSION_CACHE_TTL:
        # Kept only for as long as the session itself: never a few seconds past its end.
        # A copy, never the kept dict: auth.module_owner_acts_as raises the level
        # on a request's own user, and that lift must not reach the next request.
        return dict(cached[0]) if cached[0] and cached[2] > _iso(_now()) else None

    row = db.query(ActAsSession).filter(ActAsSession.id == session_id).first()
    result, role = None, None
    if row and not row.ended_at and row.real_email == real_email.lower() and row.expires_at > _iso(_now()):
        role, level = _role_for(row.target_email, db)
        real_level = _role_for(row.real_email, db)[1]
    if row and role is not None and level < real_level:
        # real_level travels with the identity so auth.company_scope caps the
        # target's reach at the real actor's (Neil, 11/02/2026).
        result = {
            "email": row.target_email, "role": role, "level": level,
            "acting_as": True, "real_email": row.real_email,
            "real_level": real_level,
        }
    _session_cache[cache_key] = (result, time.time(), row.expires_at if result else "")
    return dict(result) if result else None


def _reporting_line(user: dict, db: Session):
    """Manager tier and below (Pranshu, 11/12/2026): only their own reports,
    all the way down. None = no such limit (Administrator and above)."""
    if user["level"] > _LEVELS["manager"]:
        return None
    return auth.team_emails(db, user["email"])


class StartIn(BaseModel):
    target_email: str


class StopIn(BaseModel):
    session_id: str


@router.get("/eligible-targets")
def eligible_targets(user: dict = Depends(_act_as_gate), db: Session = Depends(get_db)):
    """People this caller is allowed to act as - sourced from the curated Nexus
    People list (nexus_employees), NOT nexus_roles: a role row gets created for
    anyone who has ever logged in via M365/Entra, so querying it directly (as
    this used to) offered the whole ~150-account GAL instead of just real
    Nexus users. Only people strictly below the caller's own role are
    eligible (a Manager cannot act as another Manager or an admin; a Global
    Admin can act as anyone else)."""
    employees = (db.query(NexusEmployee)
                   .filter(NexusEmployee.status != "offboarded")
                   .filter(NexusEmployee.work_email != "")
                   .order_by(NexusEmployee.first_name, NexusEmployee.last_name).all())
    roles = {r.email: r for r in db.query(NexusRole).all()}
    # Company names, so the header's Act As search can match "india" or
    # "greens" as well as a name (Neil, Oct 25 2026: 100+ people).
    companies = {c.id: c.name for c in db.query(HrEntity.id, HrEntity.name).all()}
    # Below a Super Administrator, only people inside the caller's companies
    # (or with no company - a guest / external): an Administrator is walled
    # whether or not the switch is on (Neil, 11/02/2026).
    scope = auth.company_scope(user, db)
    team = _reporting_line(user, db)
    out = []
    for e in employees:
        email = (e.work_email or "").lower().strip()
        if not email or email == user["email"]:
            continue
        if not auth.company_ok(e.company or "", scope, shared_when_blank=auth.admits_blank(scope)):
            continue
        if team is not None and email not in team:
            continue
        role_row = roles.get(email)
        role = role_row.role if role_row else "employee"
        if _LEVELS.get(role, 1) >= user["level"]:
            continue
        # display_name is only ever populated for internal accounts (refreshed
        # by sync-m365); external/guest users never get one, so fall back to
        # their HR-record first/last name before deriving anything from the
        # email - matches external_users.py's _serialize so the same person
        # reads with the same name everywhere.
        fallback = f"{e.first_name} {e.last_name}".strip()
        out.append({"email": email, "name": _display_name(email, e.display_name or fallback),
                    # The People photo, so the picker shows faces (Neil, Oct 13 2026).
                    "photoUrl": e.photo_url or "",
                    # Searchable context for the Act As finder: what the
                    # Contact Directory already shows, nothing more.
                    "title": e.job_title or "", "department": e.department or "",
                    "company": companies.get(e.company or "", "") or e.external_company or "",
                    "site": e.location or "", "role": role,
                    # The tier mark after the name in the finder (Neil, 11/02/2026).
                    "tier": tier_of(_LEVELS.get(role, 1))})
    return out


@router.post("/start")
def start_session(body: StartIn, request: Request,
                   user: dict = Depends(_act_as_gate), db: Session = Depends(get_db)):
    if user.get("acting_as"):
        raise HTTPException(status_code=409, detail="Exit your current Act As session before starting another.")

    target_email = body.target_email.lower().strip()
    if not target_email:
        raise HTTPException(status_code=400, detail="target_email is required")
    if target_email == user["email"]:
        raise HTTPException(status_code=400, detail="You can't Act As yourself")

    # Outside the caller's companies or reporting line: 404, as if they were not there.
    auth.assert_person_in_scope(target_email, user, db)
    team = _reporting_line(user, db)
    if team is not None and target_email not in team:
        raise HTTPException(status_code=404, detail="Not found")
    target_row = db.query(NexusRole).filter(NexusRole.email == target_email).first()
    target_role = target_row.role if target_row else "employee"
    target_level = _LEVELS.get(target_role, 1)
    if target_level >= user["level"]:
        raise HTTPException(status_code=403, detail="You can only Act As someone with a role strictly below your own")

    ip, ua = _client_meta(request)
    now = _now()
    row = ActAsSession(
        id=str(uuid.uuid4()), real_email=user["email"], target_email=target_email,
        started_at=_iso(now), expires_at=_iso(now + timedelta(minutes=_sec.get("actAsMinutes", db))),
        ip=ip, user_agent=ua,
    )
    db.add(row)
    db.commit()

    # target_row (nexus_roles) only ever gets display_name from Microsoft
    # Graph, so it's empty for external/guest users - fall back to the HR
    # record's first/last name (same fallback as eligible_targets and
    # external_users.py's _serialize) instead of deriving from the email.
    target_emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == target_email).first()
    emp_fallback = f"{target_emp.first_name} {target_emp.last_name}".strip() if target_emp else ""
    target_display = (target_row.display_name if target_row else "") or emp_fallback

    return {
        "session_id": row.id,
        "target_email": target_email,
        "target_name": _display_name(target_email, target_display),
        "expires_at": row.expires_at,
    }


@router.post("/stop")
def stop_session(body: StopIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Ends a session. Callable while still 'in' it - the frontend keeps the
    X-Act-As-Session header attached until Exit is clicked, so `user` here is
    the TARGET's overlaid identity; real_email on the row (not user['email'])
    is who must match to end it."""
    row = db.query(ActAsSession).filter(ActAsSession.id == body.session_id).first()
    if not row:
        return {"ok": True}
    real_email = (user.get("real_email") or user["email"]).lower()
    if row.real_email != real_email:
        raise HTTPException(status_code=403, detail="Not your Act As session")
    if not row.ended_at:
        row.ended_at = _iso(_now())
        db.commit()
    invalidate_session_cache(row.id)
    return {"ok": True}
