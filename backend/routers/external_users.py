"""External users (Entra B2B guests) - admin CRUD behind the Roles & Access
People tab (Aug 18 rework, Visesh: "external users should be in the people tab
... and they can have access to anything so this has to go through roles and
access just like any normal employee").

The allowlist model: a guest invited into the Entra tenant can sign in to
Microsoft, but Nexus only accepts them if an ACTIVE identity_type='guest' row
exists in nexus_employees for their invited email (enforced centrally in
auth.apply_external_policy - default-deny). This router manages those rows and
the Microsoft invitation email; it does NOT manage their access. Access is
assigned through the normal Roles & Access machinery (job roles / groups),
exactly like an employee - any module is grantable, and the API surface each
grant opens for an external is auth.MODULE_API_PREFIXES. With no grants they
are fail-closed to the app shell only.

Rails that stay regardless of grants: excluded from /myhr/directory (people
pickers), hard-capped at employee level (never manager broadcasts), and
tasks/tickets stay participation-scoped at item level.

Inviting: enrolling a person ALSO sends the Entra B2B invitation via Microsoft
Graph, through the SAME app-only credentials the rest of the backend uses
(graph_mail.py - one token fetch, never a second Graph client). Needs the
User.Invite.All APPLICATION permission with admin consent; without it Graph
returns 403 and we degrade gracefully (row still created, status 'failed',
panel says exactly what to fix). These endpoints are sync `def`s, so FastAPI
runs them on a threadpool worker - the outbound Graph call never sits on the
async event loop.

Deactivate (status='inactive') is reversible and keeps the record. Remove is
permanent: it hard-deletes the person row plus their memberships/scopes, and
they would have to be re-invited from scratch. Neither touches the Entra guest
account - deleting that is optional manual cleanup.
"""
import os
import re
import uuid
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from typing import Optional
from sqlalchemy import func
from sqlalchemy.orm import Session

from database import get_db
import auth
from auth import (require_administrator, invalidate_external_cache,
                  invalidate_role_cache, INTERNAL_DOMAINS)
from models import NexusEmployee, NexusGroupMember, NexusRole, NexusAccessScope
import cache
import sentdm
from phone_format import same_number, standard

router = APIRouter(prefix="/external-users", tags=["External Users"])

_EXTERNAL_TYPES = ("guest", "external")


def _find_external(db, key: str, user: Optional[dict] = None):
    """The external row behind a URL key - their email, or their row id.

    Every action here used to be email-keyed only, and an external row with
    an EMPTY email (older "external contact" rows created before the invite
    flow, e.g. a duplicate of a real guest) could then be neither edited nor
    removed: the URL had nothing to put in it. Accepting the id closes that;
    email stays the normal key so nothing else changes."""
    key = (key or "").strip()
    q = db.query(NexusEmployee).filter(NexusEmployee.identity_type.in_(_EXTERNAL_TYPES))
    row = None
    if key:
        if "@" in key:
            row = q.filter(func.lower(NexusEmployee.work_email) == key.lower()).first()
        if row is None:
            row = q.filter(NexusEmployee.id == key).first()
    if not row:
        raise HTTPException(404, "External user not found")
    # The company wall (Neil, 11/02/2026): an external with no company is
    # shared - every Administrator manages them - but one placed in a
    # company is that company's, out of reach (404) for another's.
    if user is not None and not auth.company_ok(row.company or "", auth.company_scope(user, db), shared_when_blank=True):
        raise HTTPException(404, "External user not found")
    return row


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _serialize(e: NexusEmployee) -> dict:
    email = (e.work_email or "").lower()
    return {
        "id": e.id,
        "email": email,
        "firstName": e.first_name or "",
        "lastName": e.last_name or "",
        "name": (e.display_name or "").strip() or f"{e.first_name} {e.last_name}".strip() or email,
        "company": getattr(e, "external_company", "") or "",
        "status": e.status or "active",
        "identityType": e.identity_type or "guest",
        "invitedBy": getattr(e, "invited_by", "") or "",
        "inviteStatus": getattr(e, "invite_status", "") or "",
        "expiresAt": getattr(e, "expires_at", "") or "",
        "createdAt": e.created_at or "",
        "phone": e.phone or "",
        "phoneVerifiedAt": getattr(e, "phone_verified_at", "") or "",
    }


def _invalidate(email: str) -> None:
    invalidate_external_cache(email)
    invalidate_role_cache(email)
    cache.module_grants.invalidate(email)
    cache.people_directory.invalidate()


# ── Invitations ──────────────────────────────────────────────────────────────
# PRIMARY (Aug 18, Visesh-approved): our own branded Nexus email with a
# single-use activation link - the passwordless flow in
# routers/external_auth.py (issue_invite). The Microsoft Graph B2B invitation
# below is kept ONLY as a transition fallback behind
# NEXUS_EXTERNAL_GRAPH_INVITE=true (default off for new invites).

def _use_graph_invite() -> bool:
    return os.getenv("NEXUS_EXTERNAL_GRAPH_INVITE", "").lower() in ("1", "true", "yes")


def _send_invite(db: Session, row: NexusEmployee, inviter: dict) -> tuple[str, str]:
    """One entry point for both invite paths; returns (invite_status, message)
    with the same semantics either way: 'sent' = our email went out."""
    if _use_graph_invite():
        return _send_entra_invite((row.work_email or "").lower(),
                                  f"{row.first_name} {row.last_name}".strip())
    from routers.external_auth import issue_invite, _inviter_name
    return issue_invite(db, row, _inviter_name(db, inviter["email"]))


# ── Entra B2B invitation via Microsoft Graph (legacy fallback) ───────────────

_GRAPH_INVITES_URL = "https://graph.microsoft.com/v1.0/invitations"

_CONSENT_HINT = ("The app registration is missing the 'User.Invite.All' application "
                 "permission (Entra > App registrations > API permissions > Add a "
                 "permission > Microsoft Graph > Application permissions > "
                 "User.Invite.All > Grant admin consent), or invite them manually in "
                 "Entra > Users > Invite external user.")


def _invite_message(display_name: str) -> str:
    first = (display_name or "").split(" ")[0] or "there"
    return (f"Hi {first}, Greens Global is giving you access to Greens Global Nexus, "
            "our company portal. Accept this invitation with this email address, then "
            "sign in at the link to collaborate on the tasks and tickets shared with you.")


def _send_entra_invite(email: str, display_name: str) -> tuple[str, str]:
    """POST /v1.0/invitations for one guest. Returns (status, message) where
    status is 'sent' | 'failed' | 'manual' - never raises, the caller stores
    the outcome on the row either way. Re-inviting an existing guest is fine:
    Graph accepts it and simply re-sends the redemption email (idempotent);
    a genuine conflict (the address already exists as a MEMBER user, or the
    tenant refuses the redemption) comes back as 'manual' with the reason."""
    import graph_mail
    from app_url import app_url

    if not graph_mail.graph_configured():
        return "failed", ("Microsoft Graph is not configured on this server "
                          "(AZURE_CLIENT_SECRET missing) - invite them manually in Entra.")
    try:
        token = graph_mail.access_token()
    except Exception as exc:
        return "failed", f"Could not get a Microsoft Graph token: {exc}"

    try:
        resp = httpx.post(
            _GRAPH_INVITES_URL,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json={
                "invitedUserEmailAddress": email,
                "invitedUserDisplayName": display_name or email,
                "inviteRedirectUrl": app_url(),
                "sendInvitationMessage": True,
                "invitedUserMessageInfo": {
                    "customizedMessageBody": _invite_message(display_name),
                },
            },
            timeout=20,
        )
    except Exception as exc:
        return "failed", f"Could not reach Microsoft Graph: {exc}"

    if resp.status_code in (200, 201):
        return "sent", "Invitation email sent by Microsoft."
    if resp.status_code in (401, 403):
        return "failed", "Microsoft refused the invitation. " + _CONSENT_HINT
    body = ""
    try:
        body = (resp.json().get("error") or {}).get("message") or ""
    except Exception:
        body = (resp.text or "")[:200]
    if resp.status_code == 409 or "conflict" in body.lower() or "already exists" in body.lower():
        return "manual", ("This address already exists in the Microsoft tenant - no "
                          "invitation is needed. " + body).strip()
    return "failed", (f"Microsoft Graph returned {resp.status_code}: {body} - " + _CONSENT_HINT)


# ── Schemas ──────────────────────────────────────────────────────────────────

class ExternalUserCreate(BaseModel):
    email:      str
    first_name: str
    last_name:  Optional[str] = ""
    company:    Optional[str] = ""
    expires_at: Optional[str] = ""      # ISO date; empty = no expiry
    phone:      Optional[str] = ""      # optional; enables SMS codes once verified
    # Staged-by-default (Neil, Aug 25): test the account fully - grants, Act
    # As, a real login with an admin test code - and only THEN release, which
    # is what sends the invitation. True = old behavior (invite immediately).
    send_invite: Optional[bool] = False

class ExternalUserUpdate(BaseModel):
    first_name: Optional[str] = None
    last_name:  Optional[str] = None
    email:      Optional[str] = None    # typo correction - see rename cascade below
    company:    Optional[str] = None
    status:     Optional[str] = None    # active | inactive
    expires_at: Optional[str] = None
    phone:      Optional[str] = None


def _clean_phone(raw: str) -> str:
    """The number in the one standard form (Neil, 12/29/2026, phone_format.py).
    One typed with no country code takes the code its texts are sent to, so
    saving it never moves where the sign-in codes go."""
    typed = re.sub(r"[^\d+]", "", raw or "")
    return standard(sentdm.normalize_phone(typed) or typed)


# ── Routes (admin-gated - this is access management) ─────────────────────────

@router.get("")
def list_external_users(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    rows = (db.query(NexusEmployee)
            .filter(NexusEmployee.identity_type.in_(_EXTERNAL_TYPES))
            .order_by(NexusEmployee.created_at.desc()).all())
    scope = auth.company_scope(user, db)
    return [_serialize(e) for e in rows if auth.company_ok(e.company or "", scope, shared_when_blank=True)]


@router.post("", status_code=201)
def enroll_external_user(body: ExternalUserCreate,
                         user: dict = Depends(require_administrator),
                         db: Session = Depends(get_db)):
    email = (body.email or "").lower().strip()
    if "@" not in email or " " in email:
        raise HTTPException(400, "A valid email address is required")
    domain = email.rpartition("@")[2]
    if domain in INTERNAL_DOMAINS:
        raise HTTPException(400, "That is a company email - employees sign in with their Microsoft account and are managed in People, not here")
    if not (body.first_name or "").strip():
        raise HTTPException(400, "first_name is required")

    existing = (db.query(NexusEmployee)
                .filter(func.lower(NexusEmployee.work_email) == email).first())
    if existing:
        if (existing.identity_type or "internal") in _EXTERNAL_TYPES:
            raise HTTPException(409, "This email is already enrolled as an external user - edit or reactivate it instead")
        raise HTTPException(400, "This email already belongs to a person in People")

    now = _now()
    phone = _clean_phone(body.phone or "")
    row = NexusEmployee(
        id=str(uuid.uuid4()),
        employee_code="",            # externals never get a GG-xxx code
        first_name=body.first_name.strip(),
        last_name=(body.last_name or "").strip(),
        work_email=email,
        identity_type="guest",       # external partner login (Tier B in the July plan)
        status="active" if body.send_invite else "staged",
        external_company=(body.company or "").strip(),
        invited_by=user["email"],
        expires_at=(body.expires_at or "").strip(),
        phone=phone,
        # Admin-entered at invite time = attested; SMS codes work from day one
        # (see the matching update-path note). Empty phone = no stamp.
        phone_verified_at=now if phone else "",
        created_by=user["email"],
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.commit()   # the allowlist row exists no matter what the invite does next
    _invalidate(email)

    # No access is granted here: assign a job role / groups in Roles & Access
    # like any employee. Until then the guest is fail-closed to the app shell.

    if not body.send_invite:
        # Staged: nothing user-facing happens. Test with Act As / a test
        # sign-in code, then Release & Send Invite from their profile.
        out = _serialize(row)
        out["inviteMessage"] = ("Created for testing - no invitation sent. "
                                "Release the account when it's verified.")
        return out

    status, message = _send_invite(db, row, user)
    row.invite_status = status
    db.commit()

    out = _serialize(row)
    out["inviteMessage"] = message
    return out


@router.patch("/{email}")
def update_external_user(email: str, body: ExternalUserUpdate,
                         user: dict = Depends(require_administrator),
                         db: Session = Depends(get_db)):
    row = _find_external(db, email, user)
    email = (row.work_email or "").lower().strip()

    if body.email is not None:
        new_email = body.email.lower().strip()
        if new_email != email:
            if "@" not in new_email or " " in new_email:
                raise HTTPException(400, "A valid email address is required")
            new_domain = new_email.rpartition("@")[2]
            if new_domain in INTERNAL_DOMAINS:
                raise HTTPException(400, "That is a company email - employees sign in with their Microsoft account and are managed in People, not here")
            clash = (db.query(NexusEmployee)
                     .filter(func.lower(NexusEmployee.work_email) == new_email).first())
            if clash:
                raise HTTPException(409, "This email is already enrolled")
            # Typo correction: carry their job role / groups / access scopes
            # over to the corrected address (these tables key on email, not
            # the row's id).
            db.query(NexusRole).filter(NexusRole.email == email).update(
                {"email": new_email}, synchronize_session=False)
            db.query(NexusGroupMember).filter(NexusGroupMember.email == email).update(
                {"email": new_email}, synchronize_session=False)
            db.query(NexusAccessScope).filter(NexusAccessScope.email == email).update(
                {"email": new_email}, synchronize_session=False)
            # The old address's outstanding invite link / login codes / sessions
            # were sent to the wrong inbox - kill them rather than carry them
            # over. The admin resends the invite once the address is fixed.
            from routers.external_auth import revoke_credentials
            revoke_credentials(db, email)
            row.work_email = new_email
            row.invite_status = ""
            _invalidate(email)
            email = new_email

    if body.status is not None:
        if body.status not in ("active", "inactive"):
            raise HTTPException(400, "status must be 'active' or 'inactive'")
        if (row.status or "active") == "staged":
            # A staged account leaves staging through exactly one door -
            # Release (which sends the invite) - or Remove. A PATCH to
            # 'active' would silently release without ever inviting.
            raise HTTPException(409, "This account is staged for testing - use Release & Send Invite (or Remove it).")
        row.status = body.status
    if body.first_name is not None:
        if not body.first_name.strip():
            raise HTTPException(400, "first_name cannot be empty")
        row.first_name = body.first_name.strip()
    if body.last_name is not None:
        row.last_name = body.last_name.strip()
    if body.company is not None:
        row.external_company = body.company.strip()
    if body.expires_at is not None:
        row.expires_at = body.expires_at.strip()
    if body.phone is not None:
        new_phone = _clean_phone(body.phone)
        # The form sends the number with every save. The same number in
        # another dress is not a new number (Neil, 12/29/2026): it is kept in
        # the standard form and nobody is stamped verified for it.
        if same_number(new_phone, _clean_phone(row.phone or "")):
            if new_phone != (row.phone or ""):
                row.phone = new_phone
        else:
            row.phone = new_phone
            # An ADMIN typing the number here IS the attestation - stamp it
            # verified so login codes go by SMS immediately. The old reset left
            # every admin-entered number unverified forever, silently routing
            # codes to email - which stranded people who have no real inbox
            # (Neil's housekeeper, Aug 25: "sent dm not working at all" was
            # really "SMS never attempted"). Self-entered numbers during
            # activation still verify by code (external_auth resets the stamp
            # there); clearing the number clears the stamp too.
            row.phone_verified_at = _now() if new_phone else ""

    row.updated_at = _now()
    db.commit()
    _invalidate(email)
    if body.status == "inactive":
        # Log them out everywhere and void outstanding codes, immediately -
        # don't wait for the policy cache TTL.
        from routers.external_auth import revoke_credentials
        revoke_credentials(db, email)
    return _serialize(row)


@router.post("/{email}/invite")
def resend_invite(email: str, user: dict = Depends(require_administrator),
                  db: Session = Depends(get_db)):
    """Re-send the invitation for an enrolled external user. Idempotent: the
    primary path mints a FRESH single-use activation link (killing prior ones)
    and emails it; the legacy Graph path just re-sends the B2B redemption.
    Updates the stored invite status either way."""
    row = _find_external(db, email, user)
    email = (row.work_email or "").lower().strip()
    if (row.status or "active") == "staged":
        raise HTTPException(409, "This account is staged for testing - Release & Send Invite is what sends the invitation.")

    status, message = _send_invite(db, row, user)
    row.invite_status = status
    row.updated_at = _now()
    db.commit()

    out = _serialize(row)
    out["inviteMessage"] = message
    return out


@router.post("/{email}/test-code")
def mint_test_code(email: str, user: dict = Depends(require_administrator),
                   db: Session = Depends(get_db)):
    """Neil's "temporary password" (Aug 25): an 8-character sign-in code for a
    STAGED account, shown to the admin exactly once. It works at the normal
    Partner Sign-In in place of the emailed/SMS code, so the admin can walk
    the genuine end-to-end login as this user before releasing them. Hashed
    at rest, 24h expiry, and every outstanding code dies at release."""
    row = _find_external(db, email, user)
    if (row.status or "active") != "staged":
        raise HTTPException(409, "Test sign-in codes are only for staged accounts - this one is already released.")
    if not (row.work_email or "").strip():
        raise HTTPException(400, "This row has no email to sign in with.")
    from routers.external_auth import issue_staged_test_code
    code, expires_at = issue_staged_test_code(db, row, user["email"])
    return {"code": code, "expiresAt": expires_at, "email": (row.work_email or "").lower()}


@router.post("/{email}/release")
def release_external_user(email: str, user: dict = Depends(require_administrator),
                          db: Session = Depends(get_db)):
    """Release a STAGED account (Neil, Aug 25: act as, verify access, confirm
    all is on, and release): flips it active, kills every test code and any
    session an admin walk-through left behind, and sends the invitation email.
    The user then activates on their own - email proof via the invite link's
    code, plus their phone verified by SMS."""
    row = _find_external(db, email, user)
    email = (row.work_email or "").lower().strip()
    if (row.status or "active") != "staged":
        raise HTTPException(409, "This account is already released.")

    from routers.external_auth import revoke_credentials
    revoke_credentials(db, email)          # test codes + any walk-through session die here
    row.status = "active"
    row.updated_at = _now()
    db.commit()
    _invalidate(email)

    status, message = _send_invite(db, row, user)
    row.invite_status = status
    db.commit()

    from routers.external_auth import _audit
    _audit(db, email, "external_released", f"released by {user['email']} - invitation {status}", "")

    out = _serialize(row)
    out["inviteMessage"] = message
    return out


@router.delete("/{email}")
def remove_external_user(email: str, user: dict = Depends(require_administrator),
                         db: Session = Depends(get_db)):
    """Permanent Remove (Visesh, Aug 18): hard-delete the guest's person row
    plus their group memberships, role row, and access scopes. Unlike
    Deactivate (reversible, keeps the record) this erases them from Nexus -
    they would have to be re-invited from scratch. ONLY guest/external rows:
    employees are never deletable here. Their historical footprint (tasks they
    were assigned, comments, audit entries) stays untouched - the email simply
    no longer resolves to a person, and name resolution falls back to the
    email-derived form the same way it already does for any unknown address.
    The Entra guest account is NOT touched - deleting it is optional cleanup."""
    row = _find_external(db, email, user)
    email = (row.work_email or "").lower().strip()

    if email:   # a blank-email row has nothing keyed to it elsewhere - and '' must never match
        db.query(NexusGroupMember).filter(NexusGroupMember.email == email).delete(synchronize_session=False)
        db.query(NexusRole).filter(NexusRole.email == email).delete(synchronize_session=False)
        db.query(NexusAccessScope).filter(NexusAccessScope.email == email).delete(synchronize_session=False)
    db.delete(row)
    db.commit()
    if email:
        _invalidate(email)
        # Void outstanding codes/invite links and kill live sessions immediately.
        from routers.external_auth import revoke_credentials
        revoke_credentials(db, email)
    return {"removed": email or row.id}
