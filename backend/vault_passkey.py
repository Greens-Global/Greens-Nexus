"""Passwords: a passkey in place of the texted or emailed code (Neil,
12/11/2026, change 3 of https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s).

Before a company login is revealed, copied or shared, Passwords asks "is it
you?" (require_vault_otp). Until now the only answer was a 6-digit code by
text or email - a minute of waiting, every 5 minutes. A passkey (the
computer's or phone's fingerprint, face or PIN) answers it in a second.

The rules, kept here so the routes stay thin:
- The SERVER checks the proof. The browser returns a WebAuthn signature over
  a one-time challenge this server issued; `webauthn` (Duo's library) checks
  it against the public key stored when the passkey was added, with the
  person present AND verified (fingerprint / face / PIN - a bare tap is not
  enough). Only then does the same VaultOtpSession a code opens get made,
  channel 'passkey', for the same window (vaultOtpUnlockSec).
- ADDING one needs a verified code first (the existing window), so a stolen
  sign-in alone cannot plant its own passkey. Removing one is the person's.
- A challenge is single use and short (5 minutes), kept in
  vault_otp_challenges (purpose passkey_add / passkey_check, channel
  passkey, `target` = the page's origin), consumed atomically.
- The site a passkey belongs to is the page's own address, and only Nexus's
  addresses count (NEXUS_PASSKEY_ORIGINS, else the two Nexus sites; a
  laptop's localhost only off Azure). A passkey made on dev does not work on
  production and the other way round - that is WebAuthn, not a bug.
- A signature count that goes backwards (a copied authenticator) is refused.
- Nothing secret is stored: a public key, its id, a count and a label.
- The code stays: "Send a code instead" is always offered.
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models

CHALLENGE_TTL_SEC = 300
MAX_PASSKEYS = 10
_DEFAULT_ORIGINS = ("https://nexus.greensglobal.com", "https://dev.nexus.greensglobal.com")
_LOCAL_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174", "http://127.0.0.1:5174")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def allowed_origins() -> tuple[str, ...]:
    raw = os.getenv("NEXUS_PASSKEY_ORIGINS", "").strip()
    out = tuple(o.strip().rstrip("/") for o in raw.split(",") if o.strip()) if raw else _DEFAULT_ORIGINS
    if not os.getenv("WEBSITE_SITE_NAME"):          # a laptop, never a deployed API
        out = out + _LOCAL_ORIGINS
    return out


def site_of(origin: str) -> tuple[str, str]:
    """(origin, rp_id) for a Nexus page address, else a 400."""
    o = (origin or "").strip().rstrip("/")
    if o not in allowed_origins():
        raise HTTPException(400, "Passkeys work only on the Nexus site itself")
    host = urlparse(o).hostname or ""
    return o, host


def _b64u(b: bytes) -> str:
    from webauthn.helpers import bytes_to_base64url
    return bytes_to_base64url(b)


def _unb64u(s: str) -> bytes:
    from webauthn.helpers import base64url_to_bytes
    return base64url_to_bytes(s)


def _new_challenge(db: Session, email: str, purpose: str, origin: str, challenge: bytes) -> str:
    cid = str(uuid.uuid4())
    db.add(models.VaultOtpChallenge(
        id=cid, email=email, purpose=purpose, channel="passkey", target=origin,
        code_hash=_b64u(challenge), attempts=0, consumed_at="",
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=CHALLENGE_TTL_SEC)).isoformat(),
        created_at=_now()))
    return cid


def _take_challenge(db: Session, cid: str, email: str, purpose: str) -> models.VaultOtpChallenge:
    """The challenge, consumed - once, by its own person, before it expires."""
    ch = db.get(models.VaultOtpChallenge, cid or "")
    if not ch or ch.email != email or ch.purpose != purpose or ch.channel != "passkey":
        raise HTTPException(400, "That check has expired - try again")
    if ch.consumed_at or (ch.expires_at or "") < _now():
        raise HTTPException(400, "That check has expired - try again")
    took = (db.query(models.VaultOtpChallenge)
            .filter(models.VaultOtpChallenge.id == ch.id, models.VaultOtpChallenge.consumed_at == "")
            .update({models.VaultOtpChallenge.consumed_at: _now()}, synchronize_session=False))
    if not took:
        raise HTTPException(400, "That check has expired - try again")
    return ch


def mine(db: Session, email: str, rp_id: str | None = None) -> list[models.VaultGatePasskey]:
    q = db.query(models.VaultGatePasskey).filter(models.VaultGatePasskey.email == email)
    if rp_id is not None:
        q = q.filter(models.VaultGatePasskey.rp_id == rp_id)
    return q.order_by(models.VaultGatePasskey.created_at.asc()).all()


def to_dict(p: models.VaultGatePasskey) -> dict:
    return {"id": p.id, "label": p.label or "Passkey", "site": p.rp_id,
            "createdAt": p.created_at, "lastUsedAt": p.last_used_at or None}


# ── Adding one (after a verified code) ──────────────────────────────────────
def add_options(db: Session, email: str, name: str, origin: str) -> dict:
    from webauthn import generate_registration_options, options_to_json
    from webauthn.helpers.structs import (AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor,
                                          ResidentKeyRequirement, UserVerificationRequirement)
    origin, rp_id = site_of(origin)
    have = mine(db, email)
    if len(have) >= MAX_PASSKEYS:
        raise HTTPException(400, f"You have {MAX_PASSKEYS} passkeys already - remove one first")
    opts = generate_registration_options(
        rp_id=rp_id, rp_name="Nexus Passwords",
        user_id=email.lower().encode(), user_name=email, user_display_name=name or email,
        exclude_credentials=[PublicKeyCredentialDescriptor(id=_unb64u(p.credential_id))
                             for p in have if p.rp_id == rp_id],
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED,
            user_verification=UserVerificationRequirement.REQUIRED),
        timeout=CHALLENGE_TTL_SEC * 1000)
    cid = _new_challenge(db, email, "passkey_add", origin, opts.challenge)
    db.commit()
    return {"challengeId": cid, "options": json.loads(options_to_json(opts))}


def add_verify(db: Session, email: str, cid: str, credential: dict, label: str) -> models.VaultGatePasskey:
    from webauthn import verify_registration_response
    ch = _take_challenge(db, cid, email, "passkey_add")
    origin, rp_id = site_of(ch.target)
    try:
        v = verify_registration_response(
            credential=credential, expected_challenge=_unb64u(ch.code_hash),
            expected_origin=origin, expected_rp_id=rp_id, require_user_verification=True)
    except Exception:
        db.commit()                                   # the challenge stays used
        raise HTTPException(400, "That passkey could not be checked - try again")
    cred_id = _b64u(v.credential_id)
    if db.query(models.VaultGatePasskey).filter(models.VaultGatePasskey.credential_id == cred_id).first():
        db.commit()
        raise HTTPException(400, "That passkey is already added")
    transports = (credential.get("response") or {}).get("transports") or []
    p = models.VaultGatePasskey(
        id=str(uuid.uuid4()), email=email, credential_id=cred_id,
        public_key=_b64u(v.credential_public_key), sign_count=int(v.sign_count or 0),
        transports=",".join(str(t) for t in transports if isinstance(t, str))[:200],
        label=(label or "").strip()[:60] or "Passkey", rp_id=rp_id, created_at=_now(), last_used_at="")
    db.add(p)
    return p


# ── Using one (in place of the code) ────────────────────────────────────────
def check_options(db: Session, email: str, origin: str) -> dict:
    from webauthn import generate_authentication_options, options_to_json
    from webauthn.helpers.structs import PublicKeyCredentialDescriptor, UserVerificationRequirement
    origin, rp_id = site_of(origin)
    have = mine(db, email, rp_id)
    if not have:
        raise HTTPException(400, "No passkey on this site yet - use a code")
    opts = generate_authentication_options(
        rp_id=rp_id,
        allow_credentials=[PublicKeyCredentialDescriptor(id=_unb64u(p.credential_id)) for p in have],
        user_verification=UserVerificationRequirement.REQUIRED,
        timeout=CHALLENGE_TTL_SEC * 1000)
    cid = _new_challenge(db, email, "passkey_check", origin, opts.challenge)
    db.commit()
    return {"challengeId": cid, "options": json.loads(options_to_json(opts))}


def check_verify(db: Session, email: str, cid: str, credential: dict) -> models.VaultGatePasskey:
    from webauthn import verify_authentication_response
    ch = _take_challenge(db, cid, email, "passkey_check")
    origin, rp_id = site_of(ch.target)
    raw_id = str((credential or {}).get("id") or (credential or {}).get("rawId") or "")
    p = (db.query(models.VaultGatePasskey)
         .filter(models.VaultGatePasskey.credential_id == raw_id, models.VaultGatePasskey.email == email,
                 models.VaultGatePasskey.rp_id == rp_id)
         .with_for_update().first())
    if not p:
        db.commit()
        raise HTTPException(400, "That passkey is not one of yours here - use a code")
    try:
        v = verify_authentication_response(
            credential=credential, expected_challenge=_unb64u(ch.code_hash),
            expected_rp_id=rp_id, expected_origin=origin,
            credential_public_key=_unb64u(p.public_key), credential_current_sign_count=int(p.sign_count or 0),
            require_user_verification=True)
    except Exception:
        db.commit()
        raise HTTPException(400, "That passkey could not be checked - try again or use a code")
    p.sign_count = int(v.new_sign_count or 0)
    p.last_used_at = _now()
    return p
