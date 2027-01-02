import os
import time
import json
import httpx
import jwt as pyjwt
from jwt.algorithms import RSAAlgorithm
from fastapi import Header, HTTPException, Depends, Request
from sqlalchemy.exc import OperationalError, TimeoutError as SATimeoutError
from sqlalchemy.orm import Session
from database import SessionLocal, get_db

TENANT_ID = os.getenv("AZURE_TENANT_ID", "40966012-b88e-45c8-941a-341f87b9dc60")
CLIENT_ID = os.getenv("AZURE_CLIENT_ID",  "be6f1e37-83a8-4a29-8b46-96d20beb32f9")
JWKS_URI  = f"https://login.microsoftonline.com/{TENANT_ID}/discovery/v2.0/keys"
ISSUER    = f"https://login.microsoftonline.com/{TENANT_ID}/v2.0"

# Set NEXUS_SKIP_AUTH=true in local .env to bypass token checks during development
SKIP_AUTH = os.getenv("NEXUS_SKIP_AUTH", "").lower() in ("1", "true", "yes")

# ── External users (Entra B2B guests, Aug 17) ────────────────────────────────
# Company domains. A signed-in identity on one of these domains is an employee
# and keeps today's behavior exactly. Any OTHER domain is an external candidate
# and must exist as an ACTIVE guest/external row in nexus_employees (allowlist,
# default-deny) - being invited as an Entra tenant guest alone never grants
# Nexus access. Comma-separated env override for future company domains.
INTERNAL_DOMAINS = tuple(
    d.strip().lower()
    for d in os.getenv("NEXUS_INTERNAL_DOMAINS",
                       "greensglobal.com,greensg.onmicrosoft.com").split(",")
    if d.strip()
)

_jwks_cache: dict = {"keys": None, "at": 0.0}


def _fetch_jwks() -> dict:
    """Fetch Azure AD public keys, cached for 1 hour."""
    now = time.time()
    if _jwks_cache["keys"] and now - _jwks_cache["at"] < 3600:
        return _jwks_cache["keys"]
    r = httpx.get(JWKS_URI, timeout=10, verify=True)
    r.raise_for_status()
    _jwks_cache.update({"keys": r.json(), "at": now})
    return _jwks_cache["keys"]


def _get_public_key(token: str):
    """Find the RSA public key matching the token's kid."""
    header = pyjwt.get_unverified_header(token)
    kid = header.get("kid")
    jwks = _fetch_jwks()
    key_data = next((k for k in jwks["keys"] if k.get("kid") == kid), None)
    if not key_data:
        # Bust cache and retry once (handles key rotation)
        _jwks_cache["keys"] = None
        jwks = _fetch_jwks()
        key_data = next((k for k in jwks["keys"] if k.get("kid") == kid), None)
    if not key_data:
        raise HTTPException(status_code=401, detail="Token signing key not found")
    return RSAAlgorithm.from_jwk(json.dumps(key_data))


_LEVELS = {"employee": 1, "supervisor": 2, "manager": 3, "administrator": 4, "owner": 5}

# get_current_user runs on every single API request (it's a dependency of every
# router), so an uncached _role_for meant every request - regardless of which
# endpoint it hit - did a DB round trip just to resolve the caller's role.
# Under load that was a huge multiplier on connection-pool pressure for data
# that changes only via rare admin actions. Cache it for a short, safe TTL.
_ROLE_CACHE_TTL = 120.0
_role_cache: dict[str, tuple[str, int, float]] = {}


def _role_for(email: str, db: Session) -> tuple[str, int]:
    from models import NexusRole

    cached = _role_cache.get(email)
    if cached and time.time() - cached[2] < _ROLE_CACHE_TTL:
        return cached[0], cached[1]

    row = db.query(NexusRole).filter(NexusRole.email == email.lower()).first()
    role = row.role if row else "employee"
    level = _LEVELS.get(role, 1)
    _role_cache[email] = (role, level, time.time())
    return role, level


def level_for(email: str, db: Session) -> int:
    """This email's role level, for code acting on someone's behalf outside a
    request - the inbound-email ingester has an address, not a signed-in user,
    and still has to apply the same manager bypass every endpoint does. Reads
    through the same cache as get_current_user."""
    return _role_for((email or "").lower(), db)[1]


def tier_of(level) -> str:
    """The MARK a person carries beside their name (Neil, 11/02/2026):
    'super' for a Super Administrator (level 5), 'admin' for an Administrator
    (level 4), 'manager' for a Manager (level 3), '' for everyone else. One
    rule for every people payload (/myhr/directory, /myhr/person, the Contact
    Directory roster, hr._serialize, the Act As targets); the frontend draws
    it with components/TierMark.jsx and never as text."""
    try:
        level = int(level or 0)
    except (TypeError, ValueError):
        return ""
    if level >= 5:
        return "super"
    if level == 4:
        return "admin"
    if level == 3:
        return "manager"
    return ""


def _outside_emails(db: Session) -> set:
    """Guests and externals: never a tier mark, whatever a nexus_roles row
    says (they are hard-capped at employee level by apply_external_policy)."""
    from models import NexusEmployee
    return {(e.work_email or "").lower() for e in db.query(NexusEmployee.work_email)
            .filter(NexusEmployee.identity_type.in_(("guest", "external"))).all() if e.work_email}


def tier_for(email: str, db: Session) -> str:
    """One person's tier, through the role cache. '' for a guest / external."""
    email = (email or "").lower()
    tier = tier_of(_role_for(email, db)[1])
    if tier:
        from sqlalchemy import func
        from models import NexusEmployee
        row = (db.query(NexusEmployee.identity_type)
               .filter(func.lower(NexusEmployee.work_email) == email).first())
        if row is not None and (row.identity_type or "") in ("guest", "external"):
            return ""
    return tier


def tiers_by_email(db: Session) -> dict[str, str]:
    """Every role row's tier at once - for a list payload (one query, not one
    per row). Only people with a mark are in the map; `.get(email, "")`.
    Guests and externals never carry one."""
    from models import NexusRole
    out = {}
    outside = None
    for row in db.query(NexusRole.email, NexusRole.role).all():
        tier = tier_of(_LEVELS.get(row.role, 1))
        if tier:
            if outside is None:
                outside = _outside_emails(db)
            em = (row.email or "").lower()
            if em not in outside:
                out[em] = tier
    return out


def invalidate_role_cache(email: str | None = None) -> None:
    """Call after assigning/changing a role so the new value takes effect immediately."""
    if email:
        _role_cache.pop(email.lower(), None)
    else:
        _role_cache.clear()


def email_from_claims(claims: dict) -> str:
    """Resolve the canonical Nexus identity email from Entra ID token claims.
    Shared by the Bearer path here and the BFF cookie path
    (bff_session.normalize_email) so both resolve identically.

    Employees: Azure AD puts the UPN in several possible claims - same priority
    order as always, so existing identities never shift.

    Entra B2B guests: their UPN in OUR tenant is a mangled form like
    "jane_gmail.com#EXT#@greensg.onmicrosoft.com", and which claim carries the
    real invited address varies by account type. Resolve deterministically to
    the INVITED email (the address the admin allowlisted): prefer a plain
    email/unique_name claim, else un-mangle the #EXT# UPN (the last "_" in the
    local part was the "@" of the original address)."""
    email = (
        claims.get("preferred_username")
        or claims.get("upn")
        or claims.get("unique_name")
        or claims.get("email")
        or ""
    ).lower().strip()

    if "#ext#" in email:
        for key in ("email", "unique_name", "preferred_username"):
            v = (claims.get(key) or "").lower().strip()
            if v and "@" in v and "#ext#" not in v:
                email = v
                break
        else:
            local = email.split("#ext#", 1)[0]
            if "_" in local:
                user, _, domain = local.rpartition("_")
                email = f"{user}@{domain}"

    # Canonical identity: some accounts sign in with the tenant-default
    # @greensg.onmicrosoft.com UPN, but Nexus People (and every module's
    # actor/notification records) key on the primary @greensglobal.com address of
    # the SAME account. Without this rewrite those users split into two identities
    # (Jul 24).
    if email.endswith("@greensg.onmicrosoft.com"):
        email = email.split("@")[0] + "@greensglobal.com"
    return email


def _email_from_bearer(authorization: str) -> str:
    """Existing SPA/Bearer path: validate a client-supplied Entra ID token and
    return the caller's canonical email. Raises 401 if missing/invalid."""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")

    token = authorization.removeprefix("Bearer ").strip()
    try:
        public_key = _get_public_key(token)
        claims = pyjwt.decode(
            token, public_key, algorithms=["RS256"], audience=CLIENT_ID, issuer=ISSUER,
        )
    except pyjwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail=f"Invalid token: {exc}")

    email = email_from_claims(claims)
    if not email:
        raise HTTPException(status_code=401, detail="Token contains no identifiable email claim")
    return email


# ── Outlook Add-in (Sep 16, Pranshu) - the compose-time signature auto-insert
# companion to the in-app builder. Office.auth.getAccessToken() issues an
# ACCESS token for the resource declared in the add-in manifest's
# WebApplicationInfo (the Nexus app's own "Expose an API" Application ID
# URI), not an ID token like the SPA's Bearer path above - the audience is
# the URI form, not the bare client id, and Entra may omit name/UPN claims on
# access tokens unless optional claims are configured for them. Deliberately
# NOT folded into _email_from_bearer/get_current_user: a misconfiguration on
# the Entra "Expose an API" side (wrong scope, missing optional claims) must
# only ever break this one add-in route, never the SPA's own sign-in.
def get_addin_user(authorization: str = Header(None)) -> dict:
    if SKIP_AUTH:
        return {"email": os.getenv("NEXUS_DEV_EMAIL", "dev@greensglobal.com")}
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    token = authorization.removeprefix("Bearer ").strip()
    try:
        public_key = _get_public_key(token)
        claims = pyjwt.decode(
            token, public_key, algorithms=["RS256"],
            audience=[CLIENT_ID, f"api://{CLIENT_ID}"], issuer=ISSUER,
        )
    except pyjwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail=f"Invalid token: {exc}")
    email = email_from_claims(claims)
    if not email:
        raise HTTPException(
            status_code=401,
            detail="Token has no identifiable email claim - add 'email' and 'upn' as optional "
                   "claims on the access token in the Nexus app registration's Token configuration",
        )
    return {"email": email}


def _email_from_session(request: Request) -> str:
    """BFF path: resolve identity from the HttpOnly session cookie (server-side
    session, server-refreshed tokens). Returns '' when there's no usable session so
    the caller falls through to Bearer. Never raises for a COOKIE problem - that
    must not break auth for Bearer clients during the dual-mode migration. A DB
    problem is different: the caller presented a valid-looking cookie we simply
    could not check, and falling through turns into a 401, which the frontend
    treats as a real logout (Aug 5: pooler connection exhaustion mass-logged-out
    everyone into a login loop). Those raise 503 so api.js retries instead."""
    try:
        import bff_session
        if not bff_session.configured():
            return ""
        sid = request.cookies.get(bff_session.SESSION_COOKIE, "")
        if not sid:
            return ""
        db = SessionLocal()
        try:
            row = bff_session.get_session(db, sid)
            if row is not None:
                import screen_lock
                screen_lock.refuse_if_locked(row, request.scope.get("path", ""))   # a 423 (below), never "signed out"
            return row.user_email if row else ""
        finally:
            db.close()
    except (OperationalError, SATimeoutError):
        # Connection refused/exhausted or pool_timeout exceeded - only reachable
        # with a session cookie present, so Bearer clients are unaffected.
        raise HTTPException(status_code=503, detail="Session store unavailable, retry shortly")
    except HTTPException:
        raise             # the screen lock's own answer: a locked browser never falls through to Bearer
    except Exception:
        return ""


# ── External-user policy (Entra B2B guest allowlist) ─────────────────────────
# get_current_user runs on every request, so the external lookup is cached the
# same way the role is. The cache stores one of:
#   None              → no nexus_employees row for this email at all
#   {"external": False}   → an internal employee row (normal user); "left" when
#                           every row says Left, or the only row was removed
#   {"external": True, ...} → a guest/external allowlist row + its status/expiry
_EXT_CACHE_TTL = 60.0
_ext_cache: dict[str, tuple] = {}


def _external_record(email: str):
    key = email.lower()
    cached = _ext_cache.get(key)
    if cached and time.time() - cached[1] < _EXT_CACHE_TTL:
        return cached[0]
    from sqlalchemy import func
    from models import NexusEmployee
    db = SessionLocal()
    try:
        rows = (db.query(NexusEmployee)
                .filter(func.lower(NexusEmployee.work_email) == key).all())
        emp = rows[0] if rows else None
        # Someone who LEFT (12/05/2026): Offboard is the only thing that sets
        # "offboarded", on the last day, and it ends their Nexus sessions - but
        # nothing stopped the next Microsoft sign-in, which came back with the
        # role and Access Groups they had. Only when EVERY People row for the
        # address says so: a rehire's new row lets them in.
        left = bool(rows) and all((r.status or "") == "offboarded" for r in rows)
        # Removed From Nexus ends access the way Offboard does (Neil,
        # 12/29/2026). A removed row is hidden from every read, so the address
        # looked like one People had never heard of and was let in as an
        # employee. Only when no live row is left: adding the person again,
        # or Restore, makes one and lets them back in.
        removed = [] if rows else [r[0] for r in (
            db.query(NexusEmployee.identity_type).execution_options(include_deleted=True)
            .filter(func.lower(NexusEmployee.work_email) == key,
                    NexusEmployee.deleted_at != "", NexusEmployee.deleted_at.isnot(None)).all())]
    finally:
        db.close()
    if removed and all((k or "internal") in ("guest", "external") for k in removed):
        # A removed guest stays a guest: refused by the guest's own rule, Act As included.
        rec = {"external": True, "status": "removed", "expires_at": ""}
    elif removed:
        rec = {"external": False, "left": True, "removed": True}
    elif not emp:
        rec = None
    elif (emp.identity_type or "internal") in ("guest", "external"):
        rec = {"external": True, "status": emp.status or "active",
               "expires_at": (getattr(emp, "expires_at", "") or "").strip()}
    else:
        rec = {"external": False, "left": left}
    _ext_cache[key] = (rec, time.time())
    return rec


def has_left(email: str) -> bool:
    """Every People row for this address says Left, or its only row was
    removed - the person apply_external_policy refuses. Cached with it."""
    rec = _external_record(email)
    return bool(rec and rec.get("left"))


def invalidate_external_cache(email: str | None = None) -> None:
    """Call after enrolling/deactivating an external user so it takes effect
    immediately instead of after the cache TTL."""
    if email:
        _ext_cache.pop(email.lower(), None)
    else:
        _ext_cache.clear()


# API surface every signed-in external user needs just for the app shell to
# function (identity, bell, own group memberships for sidebar gating, the
# people directory for name resolution - externals are EXCLUDED from its rows).
_EXTERNAL_BASE_PREFIXES = (
    "/roles/me", "/notifications", "/groups", "/myhr/directory",
    "/branding", "/client-errors", "/policy", "/stepup", "/auth/",
    "/version", "/health",
    # Reading What's New is every Nexus user's default, externals included
    # (Neil, Oct 12 2026). The prefix only opens task_config.view_router's
    # read routes: every write under it still needs the task family's grant.
    "/task-changelog",
    # Signing what was sent to ME (11/06/2026: Nimi Patel and Sophia could
    # not sign their Time Sheets - "it's saying she's an external user"). An
    # external employee signs their own Time Sheet, offer or HR letter in
    # Nexus, and every /esign/mine route answers only the signed-in person's
    # own party (party.email == caller, else 404 - esign._my_party). The rest
    # of /esign (sending, templates, every envelope) still needs Documents.
    "/esign/mine",
    # A guest on payroll reads their OWN paid time off and weather calls
    # (Charmi, 12/02/2026: employees who sign in as guests saw no sick or
    # vacation hours on Workday; the balance call was refused here and the
    # card read it as "not set up"). Each route
    # answers only the signed-in person: /leave-balances/me reads the caller's
    # own email, /weather-call/mine and /my-prefs the caller's own rows. The
    # rest of /leave-balances (HR's tables, corrections) stays closed.
    "/leave-balances/me",
    "/weather-call/mine", "/weather-call/my-prefs",
)

# Module id -> the API prefixes that module's grant opens for an EXTERNAL
# user. Covers the FULL module catalog (RoleContext.jsx MODULES): externals are
# granted access through the normal Roles & Access machinery - job roles and
# groups, same as any employee (Visesh, Aug 18) - and whatever their grants
# resolve to is what opens here. Every endpoint's own grant/level gate still
# applies on top, exactly as it does for employees; this path gate only keeps
# an external OUT of API surface none of their grants cover (fail-closed: no
# grants = app shell only). A module with no API surface maps to ().
MODULE_API_PREFIXES = {
    "dashboard":          ("/dashboards", "/dashboard"),
    # The Time Sheet's review and signing (/timesheet-review) rides Time Clock:
    # a guest employee's Sign was refused (Sophia Martinez, 11/06/2026). Every
    # route there checks the caller itself (the employee signs only their own).
    "timeclock":          ("/timeclock", "/timesheet-review"),
    "employee-tracking":  ("/timeclock",),   # its endpoints self-gate on the tracking grant
    "myhr":               ("/myhr",),
    "manager-dashboard":  ("/dashboard",),
    # /tasks, /task-tickets, /task-projects, /task-* family. /mail-actions/ is the
    # buttons in a task email (routers/mail_actions.py): they act through the
    # same task code, sight and role checks as the app.
    "tasks":              ("/task", "/mail-actions/"),
    "tickets":            ("/task",),
    "support":            ("/task", "/help-center"),   # Support raises/reads the caller's own tickets; Ask Nexus, Known Issues, feedback
    "sop":                ("/kb", "/knowledge-base", "/sop-updates", "/lms-"),
    "it":                 ("/unifi",),
    "ops":                ("/construction",),
    "operations":         ("/ops-projects", "/dev-projects", "/facility-ops"),
    "property-asset":     ("/property-assets",),
    "accounting":         ("/accounting",),
    "investor-relations": ("/investor-relations",),
    "hr":                 ("/hr",),
    "hr_comp":            ("/hr",),          # compensation reveal self-gates on the hr_comp grant
    "documents":          ("/documents", "/esign", "/pdf-tools"),
    "marketing":          ("/marketing/",),
    "external-links":     ("/external-links", "/link-layout"),
    "inventory":          ("/items",),
    "admin":              (),                # administrator-only; externals are capped at employee
    "testing":            ("/qa",),
    "credvault":          ("/credvault",),
    "egnyte":             ("/egnyte",),
    "workforce-scorecard": ("/workforce-scorecard",),   # endpoints self-gate on the grant + scope
    "workflows":          ("/workflows",),              # Workflows (Oct 28 2026); /workflows/approvals/* self-gates per approver
}


def apply_external_policy(request: Request, user: dict) -> dict:
    """Default-deny gate for non-employee identities, applied to EVERY resolved
    request identity (Bearer, BFF cookie, and Act As targets):

    - Internal-domain emails and enrolled employee rows pass through unchanged -
      employees keep working exactly as today.
    - An email on a non-company domain with NO allowlist row is rejected: being
      an Entra tenant guest alone must never grant Nexus access.
    - An allowlisted guest/external must be active and unexpired, is hard-capped
      at employee level (so manager-only broadcasts and bypasses can never reach
      them, even if a nexus_roles row slips in), and may only touch the API
      surface their module grants map to (fail-closed path allowlist)."""
    email = user["email"]
    rec = _external_record(email)

    if rec is None:
        domain = email.rpartition("@")[2]
        if domain in INTERNAL_DOMAINS or SKIP_AUTH:
            return user
        raise HTTPException(
            status_code=403,
            detail="This account is not set up for Nexus. Ask your Greens Global contact to add you as an external user.")

    if not rec["external"]:
        # A 403, never a 401: the app reads a 401 as a dead sign-in and would
        # send them round Microsoft again (lib/session401.js).
        # An Act As session already running on them is the actor's to end
        # (act_as lists nobody who left), so only the person themselves.
        if rec.get("left") and not user.get("real_email"):
            raise HTTPException(
                status_code=403,
                detail=("This account was removed from Nexus. Contact HR if this is a mistake."
                        if rec.get("removed") else
                        "Your Nexus access ended when you left. Contact HR if this is a mistake."))
        return user

    # 'staged' (Neil, Aug 25: test accounts fully before releasing) is treated
    # like active for AUTHORIZATION - so Act As overlays and admin test-code
    # sessions resolve grants exactly as the released user will - while every
    # AUTHENTICATION entry point (invite send, activation, request-code)
    # refuses staged rows in external_auth/external_users.
    if (rec["status"] or "active") not in ("active", "staged"):
        raise HTTPException(
            status_code=403,
            detail="Your external access has been deactivated. Contact your Greens Global contact.")
    exp = rec["expires_at"]
    if exp:
        from datetime import datetime, timezone as _tz
        if exp[:10] < datetime.now(_tz.utc).date().isoformat():
            raise HTTPException(
                status_code=403,
                detail="Your external access has expired. Contact your Greens Global contact.")

    # Never elevated, regardless of any nexus_roles row.
    user = {**user, "role": "employee", "level": 1, "external": True}

    path = request.url.path if request is not None else ""
    if path.startswith(_EXTERNAL_BASE_PREFIXES):
        return user
    db = SessionLocal()
    try:
        grants = _grants_for(email, db)
    finally:
        db.close()
    allowed = any(
        path.startswith(prefix)
        for module_id in grants
        for prefix in MODULE_API_PREFIXES.get(module_id, ())
    )
    if not allowed:
        raise HTTPException(status_code=403, detail="External accounts don't have access to this area.")
    return user


def _note_audit_identity(real_email: str, acting_as: str = "") -> None:
    """Tell the change capture (audit_capture.py) who is really calling and,
    during Act As, who they act as - the overlay below hides the real person
    from every router, but never from the audit trail."""
    try:
        import audit_capture
        audit_capture.note_identity(real_email, acting_as)
    except Exception:   # noqa: BLE001 - auditing never fails a request
        pass


def get_current_user(
    request: Request,
    authorization: str = Header(default=None),
    x_act_as_session: str = Header(default=None, alias="X-Act-As-Session"),
) -> dict:
    """
    FastAPI dependency. Resolves the caller to {email, role, level}. Identity comes
    from, in order: the BFF session cookie, then the Bearer ID token - dual-mode,
    so the app works on either during the migration. Set NEXUS_SKIP_AUTH=true to
    bypass in local development (never set in production).

    Deliberately does NOT take `db: Session = Depends(get_db)` - that would check
    out a pooled connection for every request, including ones rejected before any
    DB access is needed. A session is opened directly, only once identity resolves.
    """
    if SKIP_AUTH:
        email = os.getenv("NEXUS_DEV_EMAIL", "dev@localhost").lower()
    else:
        email = _email_from_session(request)          # BFF cookie path ('' if none)
        if not email:
            email = _email_from_bearer(authorization)  # existing Bearer path (raises 401 if none)

    # Dev is open only to the Dev Access grant (Neil, 12/18/2026, dev_access.py):
    # the REAL person, before Act As; a 403, never a 401. Production and a
    # laptop are never gated.
    import dev_access
    dev_access.check(email)

    # Cache hit → skip the DB connection checkout entirely (the common case:
    # the same ~180 employees re-authenticate on every request they make).
    cached = _role_cache.get(email)
    if cached and time.time() - cached[2] < _ROLE_CACHE_TTL:
        role, level = cached[0], cached[1]
    else:
        db = SessionLocal()
        try:
            role, level = _role_for(email, db)
        finally:
            db.close()

    # Act As overlay (Jul 2026): a Manager/IT Admin/Global Admin running an
    # active impersonation session sees business logic run as the TARGET -
    # same permission checks, notifications, and ownership fields, scoped to
    # whatever the target could do (act_as.start_session only ever allows
    # acting as someone strictly below the real actor's role, so this can
    # narrow access here, never grant anything extra). Only opens a second DB
    # connection when the header is actually present - i.e. only while someone
    # is actively acting as someone else, not on every request.
    if x_act_as_session:
        from act_as import ENDED, STOP_PATH, resolve_target
        db2 = SessionLocal()
        try:
            target = resolve_target(x_act_as_session, email, db2)
        finally:
            db2.close()
        if target:
            _note_audit_identity(email, target.get("email", ""))
            return team_people_gate(request, apply_external_policy(request, target))
        # Over, or never theirs: refused, never answered as the real person
        # behind a screen that still names somebody else (Neil, 12/30/2026).
        # A 403, as a 401 would send them to Microsoft sign-in.
        if request.url.path.rstrip("/") != STOP_PATH:
            raise HTTPException(status_code=403, detail=ENDED)

    _note_audit_identity(email)
    # External-user gate (Aug 17): default-deny for non-employee identities.
    # Employees resolve to a pass-through here (cached), so this adds no DB
    # round trip to the hot path within the cache TTL.
    # People limited to the caller's own team (Oct 6): an allowlist of /hr routes.
    return team_people_gate(request, apply_external_policy(request, {"email": email, "role": role, "level": level}))


def require_level(min_level: int):
    """Returns a dependency that enforces a minimum role level."""
    def _check(user: dict = Depends(get_current_user)):
        if user["level"] < min_level:
            raise HTTPException(status_code=401, detail="Insufficient permissions")
        return user
    return _check


# Convenience shortcuts
require_manager       = require_level(3)
require_administrator = require_level(4)
require_owner         = require_level(5)


# Per-module permission levels an Access Group can grant (mirrors the
# folder-permission pattern: each grant carries both visibility AND a level of
# capability, decided together in one place - Viewer/Editor/Full). Three
# levels only (Pranshu, 11/12/2026): the Owner grant level is retired and a
# stored `owner` (old rows, old job roles, caches, a client still sending it)
# reads as Full everywhere - the alias below ranks it with "full" so every
# reader of _MODULE_LEVEL_RANK gets that for free; grant_level() spells it.
# Seniority tiers (_LEVELS; `owner` there is Super Administrator) are a
# different axis and unchanged - a Full grant never passes a tier check.
# Rank order matters: a higher level always implies everything lower grants.
MODULE_LEVELS = ("viewer", "editor", "full")
_MODULE_LEVEL_RANK = {lvl: i + 1 for i, lvl in enumerate(MODULE_LEVELS)}
_MODULE_LEVEL_RANK["owner"] = _MODULE_LEVEL_RANK["full"]   # legacy alias, never stored again


def grant_level(level: str) -> str:
    """The stored spelling of a grant level: one of MODULE_LEVELS, with the
    retired `owner` read as `full` and anything unknown (a bare module id,
    a typo) as `viewer` - the original visibility-only behavior."""
    level = (level or "").strip().lower()
    if level == "owner":
        return "full"
    return level if level in MODULE_LEVELS else "viewer"


def _grants_for(email: str, db: Session) -> dict:
    """All module grants for `email` as {module_id: best rank}, cached (see
    cache.py). One request usually checks one module, but the query cost is the
    same either way, and caching the whole map means every grant-gated
    dependency in the same TTL window is a dict lookup instead of a JOIN."""
    from models import NexusGroup, NexusGroupMember
    import cache

    key = email.lower()
    grants = cache.module_grants.get(key)
    if grants is not None:
        return grants

    rows = (
        db.query(NexusGroup.allowed_modules)
        .join(NexusGroupMember, NexusGroupMember.group_id == NexusGroup.id)
        .filter(NexusGroupMember.email == key)
        .all()
    )
    grants = {}
    for (modules,) in rows:
        for part in (modules or "").split(","):
            mid, _, level = part.strip().partition(":")
            if mid:
                rank = _MODULE_LEVEL_RANK.get(level, _MODULE_LEVEL_RANK["viewer"])
                grants[mid] = max(grants.get(mid, 0), rank)
    cache.module_grants.set(key, grants)
    return grants


def _module_level(email: str, module_id: str, db: Session) -> int:
    """Highest permission-level rank any Access Group grants this user for
    `module_id` (0 if none) - mirrors the frontend's myGrantedModules
    (RoleContext.jsx), which stores the same per-module level per group.
    Always the person's OWN grant: a backup manager's borrowed People level
    (stand_in) is never read here - confidential HR tickets, Time Sheets,
    leave and the rest ask this and must not see it."""
    return _grants_for(email, db).get(module_id, 0)


# ── A backup manager stands in for the manager (Pranshu, 12/09/2026) ─────────
# "The backup manager should have the same People module access as the
# managers have ... and can see only the people whom they are backup manager
# of." (Neil the same day: "backup manager is the same as manager, right? ...
# otherwise it all falls back on the HR.") Until now a backup needed the
# Manager tier AND the People grant themselves; Amy, an Area Manager who backs
# up Valinda's team, had neither and saw no People at all.
#
# So: a person below Administrator with NO People grant of their own, who is
# the backup manager of people whose manager has People access, holds that
# manager's People level over exactly those people - the manager's team view
# (team_people_gate's allowlist) and Hiring inside those people's companies.
# It is the manager's access, borrowed: nothing opens for a backup whose
# manager has no People access, and someone who already holds the People grant
# is not touched.
#
# It counts in ONE place: people_level(), for a caller team_people_gate marked
# `hr_stand_in` - which it does only on People and Hiring paths. Everything
# else that asks for the People grant (_module_level: confidential HR tickets,
# Time Sheet edits, leave, letters...) sees the person's own grant, i.e. none.
# Incidents and Exits already admit a backup by their own rules; Time for a
# backup below the Manager tier is NOT opened here (require_team_read guards
# ~50 routes that each scope people their own way).
_NO_STAND_IN = {"rank": 0, "emails": frozenset(), "companies": frozenset()}
_STAND_IN_TTL = 60           # seconds - team_people_gate asks on every People request
_stand_in_cache: dict = {}


def stand_in(email: str, db: Session) -> dict:
    """{rank, emails, companies}: the People level `email` holds by standing
    in as a backup manager, the people it covers and their companies.
    rank 0 = none."""
    me = (email or "").strip().lower()
    hit = _stand_in_cache.get(me)
    if hit and time.time() - hit[1] < _STAND_IN_TTL:
        return hit[0]
    out = _stand_in(me, db)
    _stand_in_cache[me] = (out, time.time())
    return out


def people_level(user: dict, db: Session) -> int:
    """The People level of a request: the caller's own grant, else - only for
    a caller team_people_gate marked as standing in - the borrowed one."""
    own = _module_level(user["email"], "hr", db)
    if own or not user.get("hr_stand_in"):
        return own
    return stand_in(user["email"], db)["rank"]


def _stand_in(me: str, db: Session) -> dict:
    out = _NO_STAND_IN
    if me and level_for(me, db) < _LEVELS["administrator"] and not _grants_for(me, db).get("hr", 0):
        import backup_manager
        people, _hr = backup_manager.roster(db)
        rank, emails, companies = 0, set(), set()
        for em in backup_manager.backed_up_by(db, me):
            mgr, _bk, company = people.get(em, ("", "", ""))
            if not mgr:
                continue
            r = _grants_for(mgr, db).get("hr", 0)
            if not r and level_for(mgr, db) >= _LEVELS["administrator"]:
                r = _MODULE_LEVEL_RANK["viewer"]       # an Administrator needs no grant; the stand-in reads
            if r:
                rank = max(rank, r)
                emails.add(em)
                companies.add(company)
        if rank:
            out = {"rank": rank, "emails": frozenset(emails), "companies": frozenset(c for c in companies if c)}
    return out


def require_level_or_module(min_level: int, module_id: str, min_module_level: str):
    """Returns a dependency admitting users at/above `min_level` globally, OR
    anyone whose Access Group grants at least `min_module_level` for
    `module_id` - lets a group's scoped grant raise someone's capability for
    that module specifically, without elevating their role anywhere else.
    Purely additive: never narrows what `min_level` alone would already allow."""
    threshold = _MODULE_LEVEL_RANK[min_module_level]

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        if user["level"] >= min_level or _module_level(user["email"], module_id, db) >= threshold:
            return user
        raise HTTPException(status_code=401, detail="Insufficient permissions")
    return _check


def module_owner_acts_as(module_id: str, as_level: int):
    """Router dependency: inside `module_id`'s routers, an Access Group grant
    of FULL for that module counts as role level `as_level` (Tasks, Oct 15
    2026: a Tasks Full grant counts as Manager inside Tasks - Manage, every
    task - without a Manager role anywhere else; was Owner until the Owner
    level was retired - Pranshu, 11/12/2026).

    Raises the request's own `user` dict, which FastAPI shares with every
    other get_current_user in the request, so require_manager and the
    module's level checks all see it. List it AFTER get_current_user in the
    router's `dependencies` so it runs before any endpoint check. Externals
    stay hard-capped at employee level."""
    def _lift(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        if (user["level"] < as_level and not user.get("external")
                and _module_level(user["email"], module_id, db) >= _MODULE_LEVEL_RANK["full"]):
            user["level"] = as_level
        return user
    return _lift


def level_in_module(email: str, module_id: str, as_level: int, db: Session) -> int:
    """level_for(email) with module_owner_acts_as applied - for code that asks
    about someone other than the caller (no request `user` to read)."""
    level = level_for(email, db)
    if level < as_level and _module_level(email, module_id, db) >= _MODULE_LEVEL_RANK["full"]:
        rec = _external_record(email)
        if not (rec and rec["external"]):
            return as_level
    return level


def require_level_or_modules(min_level: int, module_grants):
    """Admit users at/above `min_level` globally, OR anyone whose Access Group
    grants at least the given level for ANY entry in `module_grants` (a list of
    (module_id, min_module_level) tuples). Purely additive - a superset of what
    `min_level` alone allows. Use when a read surface is shared between audiences,
    e.g. the manager team-read audience PLUS an Employee-Tracking grant holder."""
    checks = [(mid, _MODULE_LEVEL_RANK[lvl]) for mid, lvl in module_grants]

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        if user["level"] >= min_level:
            return user
        g = _grants_for(user["email"], db)
        if any(g.get(mid, 0) >= th for mid, th in checks):
            return user
        raise HTTPException(status_code=401, detail="Insufficient permissions")
    return _check


# Grants an Administrator may never hand out (Neil, 11/02/2026): a module
# whose gate admits only a Super Administrator without a grant
# (bypass_level="owner" - Personal Financial Statements, compensation)
# would otherwise open to an Administrator through a group they put themself
# or anyone else in. {module_id: the lowest grant level that is Super-only},
# ranks over the three levels (viewer 1 / editor 2 / full 3). Filled by
# require_module_grant / require_any_module_grant as the routers import,
# so a new owner-bypass gate joins the list by itself; PFS is listed from
# the start (it never opens for an Administrator's role, whatever imported).
# Deleting a person and Workflows' organization face are Super Administrator
# BY TIER with no grant at all since the Owner grant level was retired
# (require_owner; Pranshu, 11/12/2026), so `hr` / `workflows` no longer
# register here - an Administrator may give hr:full / workflows:full.
# Posting to Intacct (Neil, 12/30/2026) is listed too: no tier opens it, so an
# Administrator could otherwise give it to themself. Its Viewer opens nothing.
OWNER_ONLY_GRANTS: dict[str, int] = {"pfs": 1, "intacct-post": 2}


def _note_owner_only(module_ids, min_module_level: str, bypass_level: str) -> None:
    if bypass_level != "owner":
        return
    rank = _MODULE_LEVEL_RANK[min_module_level]
    for mid in module_ids:
        cur = OWNER_ONLY_GRANTS.get(mid)
        OWNER_ONLY_GRANTS[mid] = rank if cur is None else min(cur, rank)


def owner_only_grants_in(modules) -> list:
    """The module ids in `modules` ([{"id", "level"}] or ModuleGrant-like
    objects) granted at a level only a Super Administrator may hand out."""
    out = []
    for m in modules or []:
        mid = ((m.get("id") if isinstance(m, dict) else getattr(m, "id", "")) or "").strip().lower()
        lvl = ((m.get("level") if isinstance(m, dict) else getattr(m, "level", "")) or "viewer").strip().lower()
        floor = OWNER_ONLY_GRANTS.get(mid)
        if floor is not None and _MODULE_LEVEL_RANK.get(lvl, 1) >= floor:
            out.append(mid)
    return out


def require_module_grant(module_id: str, min_module_level: str = "viewer", bypass_level: str = "administrator"):
    """Grant-driven access (Jun 17): admits admins at/above `bypass_level`
    (administrator by default - they manage every screen), OR anyone whose Access
    Group grants at least `min_module_level` for `module_id`.

    Unlike require_level_or_module, a supervisor/manager role does NOT by itself
    open the module - only an explicit Access Group grant does. This mirrors the
    frontend's grant-driven sidebar/route visibility so a screen hidden in the UI
    is also blocked at the API (UI hiding alone is not a security boundary)."""
    threshold = _MODULE_LEVEL_RANK[min_module_level]
    blevel = _LEVELS[bypass_level]
    _note_owner_only((module_id,), min_module_level, bypass_level)

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        held = people_level(user, db) if module_id == "hr" else _module_level(user["email"], module_id, db)
        if user["level"] >= blevel or held >= threshold:
            return user
        raise HTTPException(status_code=403, detail="You don't have access to this screen")
    return _check


def require_any_module_grant(*module_ids: str, min_module_level: str = "viewer", bypass_level: str = "administrator"):
    """Like require_module_grant, but admits a grant on ANY of `module_ids`.

    Exists for the Tasks/Tickets family: both screens share one data provider
    (TasksContext loads tasks, tickets, teams, views, components together), so
    the API boundary is drawn at the family - either grant opens the shared
    endpoints, and which SCREEN the user can open stays per-module in the UI
    (Sidebar NAV + App's VIEW_MIN_ROLES). A user with neither grant is blocked
    here too, so UI hiding is still not the only boundary."""
    threshold = _MODULE_LEVEL_RANK[min_module_level]
    blevel = _LEVELS[bypass_level]
    _note_owner_only(module_ids, min_module_level, bypass_level)

    def _check(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
        if user["level"] >= blevel:
            return user
        grants = _grants_for(user["email"], db)
        if any(grants.get(mid, 0) >= threshold for mid in module_ids):
            return user
        raise HTTPException(status_code=403, detail="You don't have access to this screen")
    return _check


def scoped_ids(email: str, module_id: str, db: Session):
    """Row-level scope for `email` within `module_id`. Returns one of:
      - None   → unrestricted (see everything the module grant allows)
      - set()  → see NOTHING (fail-closed): an external user with no scope rows
      - {ids}  → restricted to exactly these scope_ids

    Any user WITH scope rows for the module is restricted to them. A user with
    none is unrestricted UNLESS they are identity_type='external', who then see
    nothing - least-privilege by default so a misconfigured external can never
    see every row. Callers apply the returned set as a WHERE scope_id IN (...)
    filter; a None result means apply no filter. Example:

        allowed = scoped_ids(user["email"], "property-asset", db)
        if allowed is not None:
            q = q.filter(Property.id.in_(allowed))   # empty set → no rows
    """
    from sqlalchemy import func
    from models import NexusAccessScope, NexusEmployee
    rows = (db.query(NexusAccessScope)
            .filter(NexusAccessScope.email == email.lower(),
                    NexusAccessScope.module_id == module_id).all())
    if rows:
        return {r.scope_id for r in rows}
    emp = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    if emp and (emp.identity_type or "internal") == "external":
        return set()   # fail-closed: external with no explicit scope sees nothing
    return None


def hr_scope(user: dict, db: Session):
    """Company scope for People-ADMIN surfaces (Neil, Aug 25: a Sacred Natural
    admin must not see or touch SC Medi Center people). Returns:
      - None   → unrestricted (no 'hr' scope rows, or a Super Administrator)
      - {ids}  → the HrEntity ids this admin's HR grant is limited to

    This NARROWS an existing hr/hr_comp grant; it never grants anything. Rows
    live in nexus_access_scopes with module_id='hr' (assigned per person on
    their Access tab).
    Deliberately NOT applied to the general directory / people pickers / task
    assignment - the family office collaborates across companies daily; scope
    covers the HR-admin surfaces (People, Time, Leave, payroll, monitoring).
    Callers hide company=='' (untagged) people from scoped admins and answer
    404 (not 403) for out-of-scope ids so existence doesn't leak.

    Tiers (Neil, 11/02/2026): level 4 (Administrator) and level 5 (Super
    Administrator) ALWAYS defer to company_scope() - an Administrator's
    People reach is their own company whether or not the walls are armed,
    and only a Super Administrator is unrestricted (the old level>=4 bypass
    held only for the single-org world). When the walls are ARMED the lower
    tiers defer to company_scope() too, so People obeys the same tenant
    boundary as every other module."""
    # A backup manager standing in (stand_in): the people they back up - and,
    # on a Hiring request, those people's companies.
    covers = stand_in(user["email"], db) if user.get("hr_stand_in") else _NO_STAND_IN
    if covers["rank"]:
        return set(covers["companies"]) if user.get("hiring_reach") else TeamScope(covers["emails"])
    if hr_team_limited(user):
        return TeamScope(team_emails(db, user["email"]))
    if user.get("level", 0) >= _LEVELS["administrator"] or _company_walls_on(db) or acting_capped(user, db):
        return company_scope(user, db)
    from models import NexusAccessScope
    rows = (db.query(NexusAccessScope.scope_id)
            .filter(NexusAccessScope.email == user["email"].lower(),
                    NexusAccessScope.module_id == "hr").all())
    return {r.scope_id for r in rows} or None


# ── Managers see their own team in People (Pranshu, 10/06) ───────────────────
# The MANAGER tier holding the People grant sees only the people below them in
# the reporting line (Reports To, followed all the way down) - no setting to
# switch on, the tier is the rule. An Administrator (level 4) works their
# own company (company_scope, 11/02/2026); only a Super Administrator (level
# 5) is never limited.
#
# hr_scope() then returns a TeamScope: a company set that is always EMPTY, so
# every company-shaped check in the People code ("company in scope",
# .in_(scope)) matches nothing and fails closed, plus the team's emails, which
# only the employee-level helpers (hr._in_scope / _scoped / _assert_scope,
# timeclock._visible_emails) read. On top of that, team_people_gate() lets a
# manager reach only an allowlist of /hr routes (the People list and profile
# tabs Overview / Assets / Work Mode / Access / Work Logs, read only). Pay: the
# manager tier sees none in Time; Pay & Benefits opens read only for DIRECT
# reports only, without bank accounts (Oct 7, hr.require_comp_read_or_manager).


class TeamScope(frozenset):
    """hr_scope() for a team-limited caller: no companies, `emails` = the team
    (the caller excluded)."""
    emails: frozenset

    def __new__(cls, emails):
        obj = super().__new__(cls)
        obj.emails = frozenset(e.lower() for e in emails if e)
        return obj


def hr_team_limited(user: dict) -> bool:
    """Manager tier: People covers their own team, and pay is never shown -
    except on a Hiring request (`hiring_reach`, set by team_people_gate),
    where they work like anyone holding the People grant."""
    return ((user.get("level", 0) == _LEVELS["manager"] or bool(user.get("hr_stand_in")))
            and not user.get("hiring_reach"))


def team_emails(db: Session, manager_email: str) -> set:
    """Everyone below `manager_email` in the reporting line, all the way down
    (direct reports, their reports, ...). Safe against loops in the data; the
    manager themself is never included."""
    from models import NexusEmployee
    me = (manager_email or "").lower()
    rows = db.query(NexusEmployee.work_email, NexusEmployee.manager_email).all()
    under: dict = {}
    for em, mgr in rows:
        if em and mgr:
            under.setdefault(mgr.strip().lower(), []).append(em.strip().lower())
    seen, todo = set(), [me]
    while todo:
        for em in under.get(todo.pop(), []):
            if em not in seen and em != me:
                seen.add(em)
                todo.append(em)
    # Plus the people `me` is Backup Manager for - THEM only, never the people
    # who report to them: each of those has a backup of their own (by default
    # their manager's manager), so covering Aarav must not open Aarav's team
    # (Pranshu, Oct 13).
    import backup_manager
    seen |= backup_manager.backed_up_by(db, me) - {me}
    return seen


def is_team_scope(scope) -> bool:
    return isinstance(scope, TeamScope)


# The /hr routes a team-limited caller may reach (method, route template).
# Everything else under /hr answers 403 - recruiting, adding people, company
# setup, leave, checklists, documents, compensation, provisioning... - so a
# People route added later is closed to them until it is listed here.
TEAM_ALLOWED_HR_ROUTES = frozenset({
    ("GET", "/hr/employees"),                       # the People list (their team only)
    ("GET", "/hr/employees/{eid}/assets"),          # Assets tab
    ("GET", "/hr/employees/{eid}/geofence"),        # Work Mode tab
    ("GET", "/hr/employees/{eid}/bod"),             # Work Logs tab
    ("GET", "/hr/employees/{eid}/access"),          # Access tab, read only
    ("GET", "/hr/employees/{eid}/custom-fields"),   # More Details tab, read only - never an HR Only field (Oct 27 2026)
    ("GET", "/hr/custom-fields"),                   # the field names for the list filter - HR Only ones left out
    ("GET", "/hr/employees/{eid}/compensation"),    # Pay & Benefits, read only - DIRECT reports only,
    ("GET", "/hr/employees/{eid}/paystubs"),        # no bank accounts (hr.py checks each record; Oct 7)
    ("GET", "/hr/documents/{did}/url"),             # opening one of those paystubs - nothing else
    ("GET", "/hr/entities"),                        # company names on the cards
    ("GET", "/hr/work-sites"),                      # site names on Work Mode
    ("GET", "/hr/public-holidays"),
    ("GET", "/hr/checklists/mine"),                 # My Checklist Steps (My HR) - their OWN steps,
    ("GET", "/hr/checklists/meta"),                 # open to everyone signed in, People or not
    ("PATCH", "/hr/checklists/items/{iid}"),        # ticking one of their own steps (owner-checked)
    ("GET", "/hr-reminder-settings"),               # reminder SETTINGS, no one's records - opened by
    ("PUT", "/hr-reminder-settings"),               # tier long before this; its own gates still apply
    # Role changes are HR's, IT's and Global Admins' only (Neil, Oct 22 -
    # "Manager calls HR"): this tier may READ a pending request it was named
    # on and its team's role history, but never change, approve, decline or
    # cancel one. Each handler still decides who may see what
    # (role_change.can_see; role_history checks the manager).
    ("GET", "/hr/role-change-requests"),
    ("GET", "/hr/role-change-requests/{rid}"),
    ("GET", "/hr/role-history"),
    # Probation (Oct 27 2026): a manager reads their team's and recommends
    # Confirm / Extend / End for their own reports - HR finalizes
    # (hr_probation.actor_role checks each record).
    ("GET", "/hr/employees/{eid}/probation"),
    ("POST", "/hr/employees/{eid}/probation/decision"),
    # Corrective Action (Neil, 12/07/2026): managers write up and issue notices
    # for their own reporting line; HR gets a copy. Every route checks its own
    # reach (hr_incidents.Reach) - the manager line, HR for the company, or a
    # Super Administrator - and HR-only steps refuse everyone else.
    ("GET", "/hr-incidents"), ("POST", "/hr-incidents"),
    ("GET", "/hr-incidents/catalog"), ("GET", "/hr-incidents/people"), ("GET", "/hr-incidents/suggest"),
    ("GET", "/hr-incidents/person/{eid}/summary"),
    ("GET", "/hr-incidents/{iid}"), ("PUT", "/hr-incidents/{iid}"), ("GET", "/hr-incidents/{iid}/notice.pdf"),
    ("POST", "/hr-incidents/{iid}/submit"), ("POST", "/hr-incidents/{iid}/reopen"),
    ("POST", "/hr-incidents/{iid}/evidence"), ("PUT", "/hr-incidents/{iid}/notice"),
    ("POST", "/hr-incidents/{iid}/issue"), ("POST", "/hr-incidents/{iid}/result"), ("POST", "/hr-incidents/{iid}/copy"),
    ("POST", "/hr-incidents/{iid}/follow-up"), ("POST", "/hr-incidents/{iid}/void"),
    # HR's own steps stay listed for a company HR contact who is also on the
    # manager tier; hr_incidents refuses anyone who is not HR for the company.
    ("PUT", "/hr-incidents/{iid}/review"), ("POST", "/hr-incidents/{iid}/decide"),
    ("POST", "/hr-incidents/{iid}/hold"), ("POST", "/hr-incidents/{iid}/release"),
    ("POST", "/hr-incidents/{iid}/send-back"), ("POST", "/hr-incidents/{iid}/approve"),
    ("POST", "/hr-incidents/{iid}/close"),
})


# Hiring is open to the manager tier in full (Pranshu, 12/08/2026: "if the
# person is having manager tier they should also have the hiring section"):
# candidates, interviews, offers and hiring packets, openings and headcount
# (/hiring/...). On these a manager works like anyone with the People grant -
# the People grant's own level, company reach and Pay & Benefits rule - and
# the life-event routes admit only offer and hiring packet events
# (hr_life_events._event_in_scope), never a promotion or a separation.
HIRING_HR_PREFIXES = ("/hr/candidates", "/hr/interviews", "/hr/interview-templates", "/hr/hiring/",
                      "/hr/life-events")
NOT_HIRING_HR_ROUTES = frozenset({"/hr/life-events/{eid}/cancel-offboarding"})


def is_hiring_route(path: str, template: str) -> bool:
    if path.startswith("/hiring/"):
        return True
    return template.startswith(HIRING_HR_PREFIXES) and template not in NOT_HIRING_HR_ROUTES


def team_people_gate(request: Request, user: dict) -> dict:
    """Keep a team-limited People caller inside the allowlist above - Hiring
    aside, where they get the People grant's full reach (`hiring_reach`).
    Runs for every signed-in request (get_current_user), costs nothing off
    /hr and /hiring paths."""
    if request is None:
        return user
    path = request.url.path or ""
    # A backup manager standing in is kept to the same routes as a manager
    # (stand_in). Asked only on People and Hiring paths, never for an
    # Administrator, and the mark is what people_level() and hr_scope() read.
    if (user.get("level", 0) < _LEVELS["administrator"] and not user.get("hr_stand_in")
            and (path == "/hr" or path.startswith(("/hr/", "/hr-", "/hiring/")))):
        db = SessionLocal()
        try:
            if stand_in(user.get("email", ""), db)["rank"]:
                user = {**user, "hr_stand_in": True}
        finally:
            db.close()
    if not hr_team_limited(user):
        return user
    route = request.scope.get("route")
    template = getattr(route, "path", path)
    if is_hiring_route(path, template):
        return {**user, "hiring_reach": True}
    if not (path == "/hr" or path.startswith("/hr/") or path.startswith("/hr-")):
        return user
    if (request.method.upper(), template) in TEAM_ALLOWED_HR_ROUTES:
        return user
    raise HTTPException(status_code=403, detail="As a manager, People shows your own team - this part of People isn't included")


# ── Multi-company walls (Aug 2026) ───────────────────────────────────────────
# A parent company (Greens Global) sits over several sub-companies that must be
# sealed from one another: a person in one company cannot see or interact with
# people, tasks, or activity in another. `company_scope()` is the single tenant
# primitive every module intersects; `is_global_admin()` is the ONLY thing that
# sees past the walls. The whole system is OFF until an admin arms it, so nothing
# changes for the existing single-org setup until companies + Global Admins exist.

def _company_walls_on(db: Session) -> bool:
    """Master switch for the confidentiality wall. OFF until an admin sets the
    NexusSetting key 'company_walls' to 'on' - so every module behaves exactly
    as before until you deliberately turn tenancy on. Cached (settings TTL)."""
    import cache
    from models import NexusSetting
    hit = cache.settings_config.get("company_walls")
    if hit is None:
        row = db.query(NexusSetting).filter(NexusSetting.key == "company_walls").first()
        hit = (row.value or "").strip().lower() if row else ""
        cache.settings_config.set("company_walls", hit)
    return hit in ("on", "1", "true", "yes")


class AdminScope(set):
    """company_scope() for an Administrator: their companies, marked so the
    PEOPLE reads (People, the directories, the org chart, the assignee
    pickers) also admit the people with no company - the guests / externals
    they manage and untagged People rows are shared (Neil, 11/02/2026).
    Everything else reads it as the plain company set it is."""


def admits_blank(scope) -> bool:
    """Does this company scope admit people whose record has no company?"""
    return isinstance(scope, AdminScope)


def scope_key(scope) -> str:
    """A cache key for a company scope (per-wall people caches)."""
    if scope is None:
        return "all"
    key = "co:" + ",".join(sorted(scope)) if scope else "co:none"
    return key + ("+blank" if admits_blank(scope) else "")


def is_global_admin(user: dict, db: Session) -> bool:
    """True for the small set of people who see across every company: a Super
    Administrator (the `owner` tier, level 5), or a member of any Access Group
    flagged is_global_admin=1.

    Tiers (Neil, 11/02/2026): an Administrator (level 4) is company-walled,
    so the old bootstrap fallback (level >= 4 stands in as global until a
    flagged group has members) is GONE - seniority below level 5 never grants
    cross-company reach. The five Super Administrators are set once at
    startup (super_admins_seed), so the walls can never lock everyone out."""
    if int(user.get("level", 0) or 0) >= _LEVELS["owner"]:
        return True
    from models import NexusGroup, NexusGroupMember
    ga_ids = [g.id for g in db.query(NexusGroup.id).filter(NexusGroup.is_global_admin == 1).all()]
    if not ga_ids:
        return False
    mine = (db.query(NexusGroupMember.group_id)
            .filter(NexusGroupMember.email == user["email"].lower(),
                    NexusGroupMember.group_id.in_(ga_ids)).first())
    return mine is not None


def company_scope(user: dict, db: Session):
    """THE tenant boundary - see _own_company_scope for the rule by tier.

    Act As (Neil, 11/02/2026): while someone acts as another person the
    acting identity is the target's, but its reach is CAPPED at the real
    actor's - an Administrator of company A acting as a level 1-3 person
    with the walls off would otherwise become unrestricted. The cap is the
    real actor's own scope (resolve_target carries `real_email` and
    `real_level`); None (a Super Administrator acting) caps nothing."""
    own = _own_company_scope(user, db)
    if user.get("acting_as") and user.get("real_email"):
        cap = _own_company_scope({"email": user["real_email"], "level": int(user.get("real_level", 0) or 0)}, db)
        if cap is not None:
            own = set(cap) if own is None else (set(own) & set(cap))
    return own


def bound_by_super_rules(user: dict, db: Session) -> bool:
    """An Administrator below Super Administrator. company_scope() says only
    what they SEE (everything while the walls are off); the Super-only rules
    on the walls themselves - entity scope rows, their own or another
    Administrator's limits, shared groups and job roles - bind them whatever
    the switch says, so nothing set up with the walls off widens their reach
    once the walls are armed (11/11/2026)."""
    return int(user.get("level", 0) or 0) >= _LEVELS["administrator"] and not is_global_admin(user, db)


def acting_capped(user: dict, db: Session) -> bool:
    """True while `user` is an Act As identity whose real actor is walled."""
    if not (user.get("acting_as") and user.get("real_email")):
        return False
    return _own_company_scope({"email": user["real_email"], "level": int(user.get("real_level", 0) or 0)}, db) is not None


def _own_company_scope(user: dict, db: Session):
    """THE tenant boundary. Which HrEntity companies may this caller see and act
    within? Returns:
      - None   → unrestricted (the caller is a Super Administrator / Global
                 Admin, or the walls are off and the caller is level 1-3)
      - set()  → nothing (walled, no company anywhere) - fail closed
      - {ids}  → confined to exactly these companies

    The rule by tier (Neil, 11/02/2026):
      - Level 5 (Super Administrator) and a member of a group flagged
        is_global_admin are NEVER walled - `is_global_admin`.
      - Levels 1-4 follow the `company_walls` switch: unrestricted while
        the walls are off, confined to their companies once armed (Pranshu,
        11/11/2026 - an Administrator was walled with the switch off too,
        which hid every untagged record, e.g. most of the Items catalog).

    An Administrator whose own People record has no company (and who holds
    no entity scope or company group) gets an EMPTY AdminScope: they see no
    company's records - only the shared rows (people with no company, shared
    groups and roles they may hand out) - until they are placed in one.

    A person's companies = their home company (nexus_employees.company) ∪ any
    entity access-scopes they hold ∪ the companies of the company-scoped role
    groups they belong to. Every module intersects this set; a set() result means
    the caller is walled off from everything (the compliance-correct default for a
    walled person who has not been placed in a company)."""
    level = int(user.get("level", 0) or 0)
    if level >= _LEVELS["owner"]:
        return None
    # Walls off: unrestricted before any query (the settings flag is cached).
    if not _company_walls_on(db):
        return None
    if is_global_admin(user, db):
        return None
    companies = own_companies(user["email"], db)
    if level >= _LEVELS["administrator"]:
        return AdminScope(companies)
    return companies


def own_companies(email: str, db: Session) -> set:
    """The companies a person is placed in, whatever the walls switch says:
    what _own_company_scope confines them to once it is armed."""
    from sqlalchemy import func
    from models import NexusAccessScope, NexusGroup, NexusGroupMember, NexusEmployee
    email = (email or "").lower()
    companies: set[str] = set()
    emp = (db.query(NexusEmployee)
           .filter(func.lower(NexusEmployee.work_email) == email).first())
    if emp and (emp.company or "").strip():
        companies.add(emp.company.strip())
    for r in (db.query(NexusAccessScope.scope_id)
              .filter(NexusAccessScope.email == email,
                      NexusAccessScope.scope_type == "entity").all()):
        if (r.scope_id or "").strip():
            companies.add(r.scope_id.strip())
    grp_ids = [m.group_id for m in (db.query(NexusGroupMember.group_id)
               .filter(NexusGroupMember.email == email).all())]
    if grp_ids:
        for g in (db.query(NexusGroup.company_id)
                  .filter(NexusGroup.id.in_(grp_ids),
                          NexusGroup.company_id != "").all()):
            if (g.company_id or "").strip():
                companies.add(g.company_id.strip())
    return companies


def company_of(email_or_user, db: Session) -> str:
    """The HrEntity company an actor belongs to (their nexus_employees.company) -
    used to STAMP the company onto records they create, so those records land on
    the actor's side of the wall. '' when unknown/untagged."""
    from sqlalchemy import func
    from models import NexusEmployee
    email = ((email_or_user.get("email") if isinstance(email_or_user, dict) else email_or_user) or "").lower()
    if not email:
        return ""
    row = (db.query(NexusEmployee.company)
           .filter(func.lower(NexusEmployee.work_email) == email).first())
    return (row.company if row else "") or ""


def company_ok(record_company: str, scope, shared_when_blank: bool = False) -> bool:
    """Does the caller's company scope admit a record whose company is
    `record_company`? scope None (walls off / Global Admin) always admits;
    otherwise the record's company must be in the scope set. Untagged ('')
    records are Global-Admin-only by default (the compliance-safe choice for
    per-company data) - pass shared_when_blank=True for modules that are
    legitimately shared org-wide (e.g. the knowledge base), where an untagged
    record is visible to everyone. The one-liner every module's list filter uses:
    `[r for r in rows if company_ok(r.company_id, scope)]`."""
    if scope is None:
        return True
    rc = record_company or ""
    if not rc:
        return shared_when_blank
    return rc in scope


def assert_company(record_company: str, user: dict, db: Session, shared_when_blank: bool = False) -> None:
    """Per-record company gate for fetch-by-id and mutation endpoints. Raises 404
    (NOT 403 - existence must not leak across the wall) if the caller's company
    scope does not admit this record. The pattern every {id} handler uses:

        row = db.query(Model).filter(Model.id == rid).first()
        if not row: raise HTTPException(404, ...)
        assert_company(row.company_id, user, db)   # 404 if out of company

    No-op when company_scope() is unrestricted (a Super Administrator, or
    the walls off for a level 1-3 caller)."""
    from fastapi import HTTPException
    if not company_ok(record_company, company_scope(user, db), shared_when_blank):
        raise HTTPException(status_code=404, detail="Not found")


def company_of_email_map(db: Session) -> dict:
    """{work_email(lower) -> HrEntity company} for every employee, built once so a
    module list can derive each row's company from an owner/creator email without
    a per-row query. Used by modules that gate on an owner email instead of a
    stamped company_id (property, documents, KB, ...)."""
    from models import NexusEmployee
    return {(e.work_email or "").lower(): (e.company or "")
            for e in db.query(NexusEmployee.work_email, NexusEmployee.company).all()
            if e.work_email}


def person_in_scope(email: str, scope, db: Session) -> bool:
    """Does `scope` (a company_scope() result) admit the PERSON behind
    `email`? None admits everyone. Otherwise their People record's company
    must be in the set - except, for an Administrator (AdminScope), a person
    whose record carries no company (a guest / external, or an untagged
    People row) or who has no record at all: they are SHARED people (Neil,
    11/02/2026 - an Administrator manages the externals of their company,
    and those rows carry no company). The person-shaped twin of company_ok
    for the Roles & Access writes (scopes, group members, Act As, tiers)."""
    if scope is None:
        return True
    return company_ok(company_of(email, db), scope, shared_when_blank=admits_blank(scope))


def assert_person_in_scope(email: str, user: dict, db: Session) -> None:
    """404 (never 403 - existence must not leak across the wall) when the
    caller's company scope does not admit the person behind `email`."""
    if not person_in_scope(email, company_scope(user, db), db):
        raise HTTPException(status_code=404, detail="Not found")
