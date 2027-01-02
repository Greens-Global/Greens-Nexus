"""Credential Vault - company + personal password vault (ported from the
standalone credential-vault-dev app, Jul 2026).

Security model:
- Whole router sits behind the "credvault" module grant (admins bypass).
- Secrets are Fernet-encrypted at rest with NEXUS_VAULT_KEY (falls back to a
  clearly-marked dev-only derived key when unset - set the env var on Azure).
- List endpoints NEVER return secrets; only the explicit per-item reveal
  endpoints do, and every reveal/copy is written to vault_access_logs.
- Critical-tier credentials: non-admin reveal creates an approval request for
  Global Admins instead of returning the secret.
- Company credentials are edited/deleted only by their owner or backup owner.
- Personal credentials are strictly owner-scoped - no admin bypass.
- Secret values are never logged (only names/metadata reach logs/notifications).
"""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets as _secrets
import uuid
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace

from contextvars import ContextVar

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import graph_mail
import models
from database import get_db
from auth import (get_current_user, require_module_grant, _module_level, _MODULE_LEVEL_RANK,
                  company_scope, company_ok, company_of_email_map, company_of)
from notify_company import notification_company
import job_switch
import vault_access as VA
import vault_breach
import vault_totp
import vault_head as VH
import vault_alerts
import vault_external
import vault_review
import vault_monthly
from bell_checks import passwords as bell_passwords
import company_time

# Where a request came from (Oct 29 2026): set once per request by the router
# dependency below, read by _log so every reveal, share and change says which
# address and browser did it - no per-route plumbing.
_REQ: ContextVar = ContextVar("credvault_req", default=("", ""))


async def _remember_request(request: Request) -> None:
    # async: runs in the request's own context, so the sync endpoint's thread
    # (a copy of that context) sees what is set here; a sync dependency's
    # thread would keep it to itself.
    from middleware_hardening import _client_ip
    try:
        ip = _client_ip(request)
    except Exception:
        ip = ""
    if not ip:
        ip = request.client.host if request.client else ""
    _REQ.set((ip or "", (request.headers.get("user-agent") or "")[:200]))


def _not_acting(user: dict = Depends(get_current_user)) -> None:
    """Passwords is a person's own (12/01/2026): under Act As the identity is
    the target's, so their department, grants and live code or unlock window
    would open logins for the actor - and the log would name the target."""
    if user.get("acting_as"):
        raise HTTPException(403, "Passwords is not available while acting as someone - a person's logins are their own")


router = APIRouter(
    prefix="/credvault",
    tags=["Credential Vault"],
    dependencies=[Depends(_not_acting), Depends(require_module_grant("credvault")), Depends(_remember_request)],
)

TIERS = ("Standard", "High", "Critical")
TYPES = ("Password", "API key", "Access key", "Certificate")
PERSONAL_DEPT = "Personal"      # vault_access_logs.dept for Personal Vault rows - actor-only in list_logs

# ── Encryption at rest ────────────────────────────────────────────────────────
# Fail-closed on Azure (Aug 1, 2026): the derived dev fallback key is a known
# constant, so on a deployed API it provides zero protection - anyone with the
# repo can decrypt what it "encrypts". A deployed worker without NEXUS_VAULT_KEY
# now DISABLES the vault (503 on every operation) instead of silently running
# fake crypto. Same posture as NEXUS_SKIP_AUTH being refused on Azure. The
# whole app deliberately does NOT crash - only the vault locks.
_ON_AZURE = bool(os.getenv("WEBSITE_SITE_NAME"))
_VAULT_KEY = ""
_fernet = None
_HASH_KEY = b""
# How many keys _fernet holds. Kept here because MultiFernet has no public
# count, and cryptography 51 (Rust MultiFernet) dropped the private
# `_fernets` list the rotate pass used to read (12/02/2026).
_KEY_COUNT = 0


def load_keys() -> None:
    """Key rotation (Oct 29 2026): NEXUS_VAULT_KEYS is a comma-separated list,
    NEWEST FIRST; new secrets are written under the first key and every key in
    the list can still read. Rotating = put the new key in front, deploy, let
    rotate_vault_keys() rewrite the rows at startup, then drop the old key.
    NEXUS_VAULT_KEY alone still works (one key, as before). The reuse hash is
    keyed with the primary key; rehash_secret_hashes() notices a new primary
    through the fingerprint it stores."""
    global _VAULT_KEY, _fernet, _HASH_KEY, _KEY_COUNT
    keys = [k.strip() for k in os.getenv("NEXUS_VAULT_KEYS", "").split(",") if k.strip()] or \
        ([os.getenv("NEXUS_VAULT_KEY", "").strip()] if os.getenv("NEXUS_VAULT_KEY", "").strip() else [])
    _VAULT_KEY = keys[0] if keys else ""
    _KEY_COUNT = len(keys)
    if keys:
        _fernet = MultiFernet([Fernet(k.encode()) for k in keys])
    elif _ON_AZURE:
        _fernet = None
        print("[credvault] NEXUS_VAULT_KEY not set on a DEPLOYED API - vault DISABLED (fail-closed)")
    else:
        # DEV-ONLY fallback so local SQLite dev works out of the box.
        _fernet = MultiFernet([Fernet(base64.urlsafe_b64encode(
            hashlib.sha256(b"nexus-credvault-DEV-ONLY-key-set-NEXUS_VAULT_KEY").digest()
        ))])
        _KEY_COUNT = 1
        print("[credvault] WARNING: NEXUS_VAULT_KEY not set - using dev-only fallback key")
    _HASH_KEY = (_VAULT_KEY or "nexus-credvault-DEV-ONLY-hash-key").encode()


load_keys()


def _require_key():
    if _fernet is None:
        raise HTTPException(503, "Vault is locked: NEXUS_VAULT_KEY is not configured "
                                 "on this deployment. Set it in App Service configuration.")
    return _fernet


def _enc(secret: str) -> str:
    return _require_key().encrypt(secret.encode()).decode()


def _dec(ciphertext: str) -> str:
    try:
        return _require_key().decrypt(ciphertext.encode()).decode()
    except InvalidToken:
        raise HTTPException(500, "Credential cannot be decrypted (vault key mismatch)")


# Reuse detection compares hashes of the plaintext (Fernet output differs on
# every call, so the ciphertext cannot be compared). Oct 14 2026 review: an
# unsalted SHA-256 of the password let anyone holding a database dump
# brute-force the weaker entries WITHOUT the vault key. The hash is now an HMAC
# keyed with that same key - worthless without it. rehash_secret_hashes() moves
# the existing rows over once (main._startup_seeds).
REHASH_MARK = "vault_secret_hash_hmac"      # nexus_settings key: the rehash ran - value = the primary key's fingerprint


def _key_fingerprint() -> str:
    return hashlib.sha256(_HASH_KEY).hexdigest()[:16]


def _hash(secret: str) -> str:
    return hmac.new(_HASH_KEY, secret.encode(), hashlib.sha256).hexdigest()


def rehash_secret_hashes(db: Session) -> int:
    """One-time: recompute every company credential's reuse hash with the keyed
    scheme. Runs from main._startup_seeds (one process per deploy); the
    nexus_settings marker makes every later boot a no-op. Not run - and not
    marked - while the vault key is missing, so it happens on the first start
    that has it. Returns how many rows were rehashed."""
    mark = db.get(models.NexusSetting, REHASH_MARK)
    if _fernet is None or (mark and mark.value == _key_fingerprint()):
        return 0
    n = 0
    for c in db.query(models.VaultCredential).all():
        if not c.secret_enc:
            continue
        try:
            c.secret_hash = _hash(_fernet.decrypt(c.secret_enc.encode()).decode())
            n += 1
        except InvalidToken:
            continue            # written under another key - leave its hash alone
    if mark:
        mark.value, mark.updated_at = _key_fingerprint(), _now()
    else:
        db.add(models.NexusSetting(key=REHASH_MARK, value=_key_fingerprint(), updated_by="startup", updated_at=_now()))
    db.commit()
    return n


def rotate_vault_keys(db: Session) -> int:
    """Rewrite every secret that is not under the primary key (MultiFernet
    .rotate re-encrypts with the first key, reading with any). Startup, one
    process per deploy; a no-op with one key. Returns how many fields moved."""
    if _fernet is None or _KEY_COUNT < 2:
        return 0
    n = 0

    def move(value: str) -> str:
        nonlocal n
        if not value:
            return value
        try:
            out = _fernet.rotate(value.encode()).decode()
        except InvalidToken:
            return value                                 # not ours - leave it
        if out != value:
            n += 1
        return out

    for c in db.query(models.VaultCredential).all():
        c.secret_enc, c.prev_secret_enc, c.totp_enc = move(c.secret_enc), move(c.prev_secret_enc), move(c.totp_enc)
    for p in db.query(models.VaultPersonalCredential).all():
        p.secret_enc = move(p.secret_enc)
    if n:
        db.commit()
    return n


def _eval_strength(pwd: str) -> str:
    """Mirror of the frontend passwordStrength() (credvault/generator.js) - keep them identical."""
    if not pwd:
        return "weak"
    s = (1 if len(pwd) >= 12 else 0)
    s += 1 if re.search(r"[A-Z]", pwd) else 0
    s += 1 if re.search(r"[0-9]", pwd) else 0
    s += 1 if re.search(r"[^A-Za-z0-9]", pwd) else 0
    return "strong" if s >= 3 else "fair" if s >= 2 else "weak"


# ── Helpers ───────────────────────────────────────────────────────────────────
def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ms(iso: str) -> int:
    if not iso:
        return 0
    try:
        return int(datetime.fromisoformat(iso).timestamp() * 1000)
    except ValueError:
        return 0


def _aware(iso: str) -> datetime:
    """ISO text -> aware UTC datetime. A plain date (the hard expiry, "2027-03-01")
    and a naive timestamp are both read as UTC."""
    d = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def _days_since(iso: str) -> int:
    if not iso:
        return 0
    try:
        return max(0, (datetime.now(timezone.utc) - _aware(iso)).days)
    except ValueError:
        return 0


def _days_until(iso: str):
    """Calendar days until `iso` (negative once past); None when unset."""
    if not iso:
        return None
    try:
        return (_aware(iso).date() - datetime.now(timezone.utc).date()).days
    except ValueError:
        return None


def _seconds_since(iso: str) -> float:
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds()
    except (ValueError, TypeError):
        return 999999


# ── SMS / Email OTP (Aug 2026) ──────────────────────────────────────────────
# Replaces step-up MFA for company-vault reveal/share: instead of forcing a
# fresh Entra re-login, the user picks SMS or Email and types the 6-digit code
# they receive. A verified code opens a VaultOtpSession (short burst, mirrors
# StepUpSession) that require_vault_otp checks.
# The two unlock windows are Settings > Global > Security values (Sep 2026,
# security_config.py `vaultOtpUnlockSec` / `vaultPersonalUnlockSec`, 1-30 min):
# saved value > env (NEXUS_VAULT_OTP_TTL_SEC, default 300 - how long a verified
# code unlocks reveal/share; NEXUS_VAULT_PERSONAL_TTL_SEC, default 600 - the
# personal-vault server ceiling, the UI auto-locks sooner at 2 min idle).
# Read per request via _otp_ttl() / _personal_ttl().
OTP_CODE_TTL_SEC    = 600     # 10 minutes to type the code in
OTP_MAX_ATTEMPTS    = 5
OTP_RESEND_COOLDOWN_SEC = 30


def _otp_ttl(db) -> int:
    import security_config
    return int(security_config.get("vaultOtpUnlockSec", db))


def _personal_ttl(db) -> int:
    import security_config
    return int(security_config.get("vaultPersonalUnlockSec", db))

# sent.dm SMS goes through the ONE shared client (backend/sentdm.py) - same
# x-api-key auth and the same NEXUS_SENTDM_KEY as external login. This file
# used to carry its own copy with a different env var (SENTDM_API_KEY), so
# the two SMS surfaces could never both be configured at once. Until the key
# is set, SMS is STUBBED off Azure (code logged + returned as `devCode`) and
# fail-closed on a deployed API ("use Email").
import sentdm as _sentdm


def _gen_otp_code() -> str:
    return f"{_secrets.randbelow(1000000):06d}"


def _hash_otp_code(challenge_id: str, code: str) -> str:
    # Salted with the (unguessable) challenge id - a leaked hash alone isn't
    # brute-forceable offline without also knowing which challenge it pairs with.
    return hashlib.sha256(f"{challenge_id}:{code}".encode()).hexdigest()


def _mask_email(email: str) -> str:
    if "@" not in (email or ""):
        return "••••"
    user, dom = email.split("@", 1)
    return (user[:1] + "•" * max(2, len(user) - 1)) + "@" + dom


def _mask_phone(phone: str) -> str:
    digits = re.sub(r"\D", "", phone or "")
    return "•••• " + digits[-4:] if len(digits) >= 4 else "••••"


def _hash_password(password: str) -> str:
    salt = _secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 100_000)
    return f"{salt}${dk.hex()}"


def _verify_password(password: str, stored: str) -> bool:
    try:
        salt, hexhash = (stored or "").split("$", 1)
    except ValueError:
        return False
    dk = hashlib.pbkdf2_hmac("sha256", (password or "").encode(), bytes.fromhex(salt), 100_000)
    return _secrets.compare_digest(dk.hex(), hexhash)


def _send_sms_or_stub(phone: str, code: str, about: str = "") -> str:
    """Sends via sent.dm when configured. Returns the code when it instead ran
    the dev stub (so local testing works without a live SMS account) - the
    caller surfaces that as `devCode`; empty string means a real send happened."""
    if _sentdm.configured():
        ok, err = (_sentdm.send_screen_pin_code if about else _sentdm.send_vault_code)(phone, code)
        if not ok:
            print(f"[credvault] sent.dm SMS failed: {err}")
            raise HTTPException(502, "Could not send the SMS code - please try Email instead.")
        return ""
    if _ON_AZURE:
        print("[credvault] NEXUS_SENTDM_KEY not set on a DEPLOYED API - SMS code NOT sent (fail-closed)")
        raise HTTPException(503, "SMS verification isn't configured on this deployment yet - use Email instead.")
    print(f"[credvault] SMS STUB (NEXUS_SENTDM_KEY not set) - code for {phone}: {code}")
    return code


# Every Passwords email leaves from the shared Nexus mailbox, which puts a reply
# on a task or nowhere: in December people answered "Passwords - Expired" and
# nobody read it. The email says where to go instead.
NO_REPLIES = ("<p style='font-size:12px;color:#6b7280'>Replies to this email are not read. "
              "Use Passwords in Nexus instead.</p>")


def _send_email_otp(to_email: str, code: str, about: str = "") -> str:
    """Sends via Microsoft Graph when configured. Returns the code when it
    instead ran the dev stub (Graph app-only creds absent locally); empty
    string means a real send happened."""
    if graph_mail.graph_configured():
        try:
            graph_mail.send_mail(
                from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[to_email], cc=None,
                subject="Your Nexus Verification Code" if about else "Your Passwords Verification Code",
                html=(f"<p>{f'Your code to set your Nexus {about} is:' if about else 'Your Greens Nexus Passwords verification code is:'}</p>"
                      f"<p style='font-size:28px;font-weight:700;letter-spacing:6px'>{code}</p>"
                      f"<p>This code expires in 10 minutes. If you didn't request this, you can ignore this email.</p>{'' if about else NO_REPLIES}"),
            )
        except graph_mail.GraphMailError as e:
            print(f"[credvault] OTP email failed: {e}")
            raise HTTPException(502, "Could not send the email code - please try SMS instead.")
        return ""
    if _ON_AZURE:
        print("[credvault] Graph mail not configured on a DEPLOYED API - OTP email NOT sent (fail-closed)")
        raise HTTPException(503, "Email verification isn't configured on this deployment yet - use SMS instead.")
    print(f"[credvault] EMAIL STUB (Graph not configured) - code for {to_email}: {code}")
    return code


CODES_PER_HOUR = 10      # the outside-share link's cap (vault_share.py), for every code we send


def _hourly_cap(db: Session, email: str, purpose: str) -> None:
    """At most CODES_PER_HOUR codes a person and purpose (12/01/2026): the
    30-second cooldown alone let a script send ~120 texts an hour."""
    hour_ago = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    n = (db.query(func.count(models.VaultOtpChallenge.id))
         .filter(models.VaultOtpChallenge.email == email, models.VaultOtpChallenge.purpose == purpose,
                 models.VaultOtpChallenge.created_at >= hour_ago).scalar() or 0)
    if n >= CODES_PER_HOUR:
        raise HTTPException(429, "Too many codes in the last hour - try again later.")


def _create_otp_challenge(db: Session, email: str, purpose: str, channel: str, about: str = "") -> dict:
    """Shared by /otp/request, /personal/lock/forgot and the screen lock's PIN (`about`: what the email says it is for). Raises on send failure
    (nothing is persisted in that case) or if a resend is requested too soon."""
    _hourly_cap(db, email, purpose)
    recent = (db.query(models.VaultOtpChallenge)
              .filter(models.VaultOtpChallenge.email == email, models.VaultOtpChallenge.purpose == purpose,
                      models.VaultOtpChallenge.consumed_at == "")
              .order_by(models.VaultOtpChallenge.created_at.desc()).first())
    if recent and _seconds_since(recent.created_at) < OTP_RESEND_COOLDOWN_SEC:
        wait = int(OTP_RESEND_COOLDOWN_SEC - _seconds_since(recent.created_at))
        raise HTTPException(429, f"Please wait {max(1, wait)}s before requesting another code.")

    code = _gen_otp_code()
    cid = str(uuid.uuid4())
    phone = ""
    if channel == "sms":
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
        phone = ((emp.phone if emp else "") or "").strip()
        if not phone:
            raise HTTPException(400, "No phone number on file for SMS - use Email instead, or ask HR to add one.")
        dev_code = _send_sms_or_stub(phone, code, about) if about else _send_sms_or_stub(phone, code)
        target, masked = phone, _mask_phone(phone)
    else:
        channel = "email"
        dev_code = _send_email_otp(email, code, about) if about else _send_email_otp(email, code)
        target, masked = email, _mask_email(email)

    db.add(models.VaultOtpChallenge(
        id=cid, email=email, purpose=purpose, channel=channel, target=target,
        code_hash=_hash_otp_code(cid, code), attempts=0, consumed_at="",
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=OTP_CODE_TTL_SEC)).isoformat(),
        created_at=_now(),
    ))
    db.commit()
    resp = {"challengeId": cid, "channel": channel, "target": masked, "expiresInSec": OTP_CODE_TTL_SEC}
    if dev_code:
        resp["devCode"] = dev_code
    return resp


def _consume_otp_challenge(db: Session, challenge_id: str, email: str, purpose: str, code: str) -> models.VaultOtpChallenge:
    """Validates + marks a challenge consumed. Raises with a user-facing message
    on any failure; never returns a still-usable challenge."""
    ch = db.get(models.VaultOtpChallenge, challenge_id)
    if not ch or ch.email != email or ch.purpose != purpose:
        raise HTTPException(404, "Verification code not found - request a new one.")
    if ch.consumed_at:
        raise HTTPException(400, "This code was already used - request a new one.")
    if ch.expires_at <= _now():
        raise HTTPException(400, "This code has expired - request a new one.")
    # Every try is counted atomically BEFORE the compare: guesses sent at once
    # used to all read attempts < 5 and all get compared (12/01/2026).
    took = (db.query(models.VaultOtpChallenge)
            .filter(models.VaultOtpChallenge.id == ch.id, models.VaultOtpChallenge.attempts < OTP_MAX_ATTEMPTS,
                    models.VaultOtpChallenge.consumed_at == "")
            .update({models.VaultOtpChallenge.attempts: models.VaultOtpChallenge.attempts + 1}, synchronize_session=False))
    db.commit()
    if not took:
        raise HTTPException(429, "Too many incorrect attempts - request a new one.")
    if not hmac.compare_digest(_hash_otp_code(ch.id, (code or "").strip()), ch.code_hash or ""):
        db.refresh(ch)
        left = max(0, OTP_MAX_ATTEMPTS - ch.attempts)
        raise HTTPException(400, f"Incorrect code ({left} attempt{'s' if left != 1 else ''} left).")
    # Consumed with a conditional write too, so one right code opens one window.
    if not (db.query(models.VaultOtpChallenge)
            .filter(models.VaultOtpChallenge.id == ch.id, models.VaultOtpChallenge.consumed_at == "")
            .update({models.VaultOtpChallenge.consumed_at: _now()}, synchronize_session=False)):
        raise HTTPException(400, "This code was already used - request a new one.")
    db.refresh(ch)
    return ch


def require_vault_otp(user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """Dependency: admit the request only if the caller holds an unexpired,
    verified SMS/Email OTP session. Gates company credential reveal/share -
    the CredVault-native replacement for step-up MFA on those actions."""
    row = (db.query(models.VaultOtpSession)
           .filter(models.VaultOtpSession.email == user["email"], models.VaultOtpSession.purpose == "reveal_share",
                   models.VaultOtpSession.expires_at > _now())
           .order_by(models.VaultOtpSession.expires_at.desc()).first())
    if row:
        return user
    raise HTTPException(status_code=403, detail={
        "code": "vault_otp_required",
        "message": "Please verify via SMS or Email to continue.",
    })


def require_personal_unlock(user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """Dependency: admit the request only if the caller's Personal Vault is
    currently unlocked (correct password entered recently)."""
    row = (db.query(models.VaultPersonalUnlockSession)
           .filter(models.VaultPersonalUnlockSession.email == user["email"],
                   models.VaultPersonalUnlockSession.expires_at > _now())
           .order_by(models.VaultPersonalUnlockSession.expires_at.desc()).first())
    if row:
        return user
    raise HTTPException(status_code=403, detail={
        "code": "personal_vault_locked",
        "message": "Unlock your Personal Vault with your password to continue.",
    })


def _is_admin(user: dict) -> bool:
    return user["level"] >= 4


def _require_write(user: dict, db: Session) -> None:
    """Create/import need at least an editor-level module grant (admins bypass)."""
    if _is_admin(user):
        return
    if _module_level(user["email"], "credvault", db) >= _MODULE_LEVEL_RANK["editor"]:
        return
    raise HTTPException(403, "You need editor access to Passwords to do this")


def _display_name(email: str, db: Session) -> str:
    row = db.query(models.NexusRole).filter(models.NexusRole.email == (email or "").lower()).first()
    if row and (row.display_name or "").strip():
        return row.display_name.strip()
    local = (email or "").split("@")[0].replace("_", ".")
    return " ".join(p.capitalize() for p in local.split(".") if p) or email


PERSONAL_LOG_MARK = "personal"     # vault_access_logs.loc on a Personal Vault row


def _log(db: Session, user: dict, action: str, cred_name: str, dept: str = "",
         cred_id: str = "", detail=None, loc: str = "") -> None:
    db.add(models.VaultAccessLog(
        id=str(uuid.uuid4()),
        actor_email=user["email"],
        actor_name=_display_name(user["email"], db),
        action=action,
        cred_id=cred_id,
        cred_name=cred_name,
        dept=dept,
        detail=detail,
        loc=loc,
        ip=_REQ.get()[0],
        user_agent=_REQ.get()[1],
        created_at=_now(),
    ))


def _notify(db: Session, *, type: str, recipient: str, title: str, body: str,
            ref_id: str = "", actor: str = "", action: dict | None = None) -> None:
    """Server-side bell notification (mirrors items.py). Empty recipient
    broadcasts to all managers - used for credential-change announcements.
    `actor` = who did it: their company is stamped on the row, so a broadcast
    obeys the company wall (unstamped = Global Admins only once it is armed).
    `action` = where the bell card opens ({view, sub}); the vault's subs are
    "approvals", "personal", "activity" and "cred-<id>" (the drawer)."""
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()),
        type=type,
        recipient=recipient.lower() if recipient else "",
        title=title,
        body=body,
        ref_id=ref_id,
        item_name="",
        requested_by="",
        action=json.dumps(action) if action else "",
        actioned=False,
        read_by="",
        company=notification_company(db, actor, recipient),
        created_at=_now(),
    ))


def _get_cred(cred_id: str, db: Session, user: dict | None = None) -> models.VaultCredential:
    """With `user`, a credential on the other side of the company wall answers
    404 - existence must not leak across it (auth.assert_company)."""
    row = db.get(models.VaultCredential, cred_id)
    if not row:
        raise HTTPException(404, "Credential not found")
    if user is not None:
        scope, cmap = _owner_company_map(db, user)
        if not _in_company(row, scope, cmap):
            raise HTTPException(404, "Credential not found")
    return row


def _can_modify(cred: models.VaultCredential, user: dict, db: Session | None = None) -> bool:
    """The owner, the backup owner, the head or backup head of its department
    (Oct 29 2026, with `db`) - or an admin. Until Oct 14 2026 an admin could
    purge a credential from the trash but not edit, delete, recover or re-own
    it, so an entry whose owner had left could never be touched again."""
    email = user["email"]
    if (_is_admin(user)
            or email == (cred.owner_email or "").lower()
            or email == (cred.backup_owner_email or "").lower()):
        return True
    if db is None:
        return False
    # A Full grant (11/12/2026) manages every credential on its side of the
    # company wall like an administrator: edit, share, transfer, trash, delete.
    # Settings and the whole activity log stay _is_admin's.
    return (_module_level(email, "credvault", db) >= _MODULE_LEVEL_RANK["full"]
            or email in VA.heads_for(db, cred))


# Multi-company walls (auth.company_scope): a company credential belongs to its
# OWNER's company, derived from nexus_employees like Documents and the KB do
# rather than stamped - ownership can move (transfer, offboarding) and the
# credential must move with it. scope None = walls off or a Global Admin.
def _owner_company_map(db: Session, user: dict):
    scope = company_scope(user, db)
    return scope, (company_of_email_map(db) if scope is not None else {})


def _in_company(cred: models.VaultCredential, scope, cmap: dict) -> bool:
    return company_ok(cmap.get((cred.owner_email or "").lower(), ""), scope)


def _active_grant(cred_id: str, email: str, db: Session):
    now = _now()
    return (db.query(models.VaultAccessGrant)
            .filter(models.VaultAccessGrant.cred_id == cred_id,
                    models.VaultAccessGrant.granted_to == email,
                    models.VaultAccessGrant.expires_at > now)
            .first())


# ── Who may see a password (Neil, Oct 14 2026: department scope) ─────────────
# Everyone with the vault grant sees that a credential EXISTS (name, department,
# owner - enough to ask for it). The password itself is for: admins; the owner
# and backup owner; whoever holds a live grant; and, unless the tier is
# Critical, anyone in the credential's department. Everyone else sees
# "Request Access". Before this every grant holder could reveal everything that
# was not Critical, which made Request Access and Share mostly meaningless.
def _my_department(user: dict, db: Session) -> str:
    row = (db.query(models.NexusEmployee.department)
           .filter(func.lower(models.NexusEmployee.work_email) == user["email"]).first())
    return ((row.department if row else "") or "").strip().lower()


def _my_grants(user: dict, db: Session) -> dict:
    """{cred_id: expires_at} for the caller's live grants."""
    now = _now()
    rows = (db.query(models.VaultAccessGrant)
            .filter(models.VaultAccessGrant.granted_to == user["email"],
                    models.VaultAccessGrant.expires_at > now).all())
    return {g.cred_id: g.expires_at for g in rows}


MANAGE = ("admin", "owner", "backup", "head")
# What a row reports in `access`: the manage roles, then a live grant, then the
# audience that admits the person (vault_access.audience_access), else
# "view" (sees it, never the password) or "request".


def _access_for(c: models.VaultCredential, user: dict, ctx: dict, grants: dict,
                heads: set | None = None, rows: list | None = None) -> str:
    email = user["email"]
    if _is_admin(user):
        return "admin"
    if email == (c.owner_email or "").lower():
        return "owner"
    if email == (c.backup_owner_email or "").lower():
        return "backup"
    if heads and email in heads:
        return "head"
    if c.id in grants:
        return "shared"
    return VA.audience_access(c, rows or [], ctx) or "request"


def _access_ctx(user: dict, db: Session) -> tuple:
    return VA.person_ctx(db, user["email"]), _my_grants(user, db)


def _access_one(c: models.VaultCredential, user: dict, db: Session) -> str:
    ctx, grants = _access_ctx(user, db)
    return _access_for(c, user, ctx, grants, VA.heads_for(db, c), VA.rows_for(db, [c.id]).get(c.id, []))


def _can_reveal(c: models.VaultCredential, user: dict, db: Session) -> bool:
    return _access_one(c, user, db) not in ("request", "view")


def _cred_dict(c: models.VaultCredential, reused: bool, shared_with: int,
               access: str = "owner", grant_until: str = "", audiences: list | None = None, home: bool = False,
               shared_outside: bool = False) -> dict:
    can_reveal = access not in ("request", "view")
    # "view" (Oct 29 2026): the row, username, link and notes - never the password.
    can_see = access != "request"
    return {
        "id": c.id, "name": c.name, "dept": c.dept or "", "companyId": c.company_id or "", "siteId": c.site_id or "",
        "type": c.type or "Password",
        # The username is half of a login: only for people who can see the other half.
        "username": (c.username or "") if can_see else "",
        "url": c.url or "", "tier": c.tier or "Standard",
        "note": (c.note or "") if can_see else "",
        "owner": c.owner_email or "", "backupOwner": c.backup_owner_email or "",
        # Health and rotation facts say which passwords are weak, reused or
        # stale - exactly the list an attacker wants - so they stay with the
        # people who can open the credential.
        "strength": (c.strength or "strong") if can_reveal else "",
        "reused": reused if can_reveal else False,
        "rotatedAt": (c.rotated_at or "") if can_reveal else "",
        "rotatedDays": _days_since(c.rotated_at) if can_reveal else 0,
        "rotationMax": c.rotation_max or 90, "customExpiry": bool(c.custom_expiry),
        "expiresAt": (c.expires_at or "") if can_reveal else "",
        "expiresInDays": _days_until(c.expires_at) if can_reveal else None,
        "hasPrevious": bool(c.prev_secret_enc) if can_reveal else False,
        "hasTotp": bool(c.totp_enc), "breached": bool(c.breached) if can_reveal else False,
        "prevRotatedAt": (c.prev_rotated_at or "") if can_reveal else "",
        "sharedWith": shared_with, "deletedAt": _ms(c.deleted_at) or None, "deletedBy": c.deleted_by or "",
        "createdAt": _ms(c.created_at),
        "access": access, "canReveal": can_reveal, "canEdit": access in MANAGE,
        "grantUntil": _ms(grant_until) if grant_until else None,
        "audiences": audiences or [],
        # Opens without the text / email code (own department, not Critical) - _home_dept.
        "homeDept": bool(home and can_reveal),
        # Its current password was shown to someone outside Nexus (vault_external).
        "sharedOutside": bool(shared_outside and can_reveal),
        # The yearly "who can open it - still right?" check (vault_review, 12/01/2026).
        "accessReviewedAt": _ms(c.access_reviewed_at) or None, "accessReviewDue": vault_review.is_due(c),
    }


# ── Company credentials ───────────────────────────────────────────────────────
class CredentialIn(BaseModel):
    name: str = ""
    dept: str = ""
    type: str = "Password"
    username: str = ""
    secret: str = ""
    tier: str = "Standard"
    url: str = ""
    backupOwner: str = ""
    rotationMax: int = 90
    customExpiry: bool = False
    note: str = ""
    expiresAt: str = ""          # YYYY-MM-DD hard expiry (API keys, certificates), "" = none
    # Who may open it (vault_access): [{kind, value, level}]. Omitted on an
    # edit = unchanged; omitted on a create = the credential's own department.
    audiences: list[dict] | None = None
    # Authenticator key (vault_totp): the text under the site's QR code or the
    # otpauth:// link; "" = unchanged on an edit; clearTotp removes it.
    totpSecret: str = ""
    clearTotp: bool = False
    companyId: str = ""          # home company (HrEntity id); "" on a create = the owner's company
    siteId: str | None = None    # work site (HrWorkSite id) for a site-specific login; None on an edit = unchanged


def _clean_backup(db: Session, v: str, owner: str) -> str:
    """A backup owner is someone in Nexus People, never the owner (12/01/2026:
    import and transfer checked this, create and edit did not)."""
    v = (v or "").lower().strip()
    if not v:
        return ""
    if v == (owner or "").lower():
        raise HTTPException(400, "The backup owner must be someone other than the owner")
    if not db.query(models.NexusEmployee.id).filter(func.lower(models.NexusEmployee.work_email) == v).first():
        raise HTTPException(400, "The backup owner must be someone in Nexus People")
    return v


def _clean_company(db: Session, user: dict, v: str) -> str:
    """A home company the caller may use; "" stays "" (12/01/2026: import checked this)."""
    v = (v or "").strip()
    if v and not company_ok(v, company_scope(user, db)):
        raise HTTPException(403, "That company is not one you can add logins to")
    return v


def _clean_site(db: Session, v: str | None) -> str:
    """A work site id from Settings > Locations, or "" for none."""
    v = (v or "").strip()
    if v and not db.query(models.HrWorkSite.id).filter(models.HrWorkSite.id == v).first():
        raise HTTPException(400, "That location is not in Settings > Locations")
    return v


def _site_name(db: Session, site_id: str) -> str:
    if not site_id:
        return "-"
    s = db.query(models.HrWorkSite.name).filter(models.HrWorkSite.id == site_id).first()
    return s[0] if s else "-"


def _clean_url(v: str) -> str:
    """A link is http(s) or nothing - a javascript: URL saved here would run in
    every colleague's browser from the drawer (review, Oct 14 2026)."""
    v = (v or "").strip()
    if not v:
        return ""
    if not re.match(r"^https?://", v, re.I):
        raise HTTPException(400, "The link must start with http:// or https://")
    return v


def _clean_totp(v: str) -> str:
    v = (v or "").strip()
    if not v:
        return ""
    key = vault_totp.normalize(v)
    if not key:
        raise HTTPException(400, "That is not an authenticator key - paste the text under the QR code, or the otpauth:// link")
    return key


def _breached(secret: str, current: bool = False) -> bool:
    """Have I Been Pwned on save; unreachable = keep what we had (fail open)."""
    hit = vault_breach.is_breached(secret)
    return current if hit is None else hit


WEAK_MSG = "This password is weak - use 12 or more characters mixing letters, numbers and symbols, or Generate one."
BREACHED_MSG = "This exact password is on public lists of leaked passwords, so attackers try it first - pick another one or Generate one."


def _password_problem(secret: str) -> tuple:
    """(strength, breached, problem) - a new password that is weak or found in
    a breach is refused (Pranshu, 11/13/2026: it should not let the person make
    it in the first place). Breach check unreachable = allowed (fail open)."""
    strength = _eval_strength(secret)
    if strength == "weak":
        return strength, False, ("weak_password", WEAK_MSG)
    if _breached(secret):
        return strength, True, ("breached_password", BREACHED_MSG)
    return strength, False, None


def _check_password(secret: str) -> tuple:
    strength, breached, problem = _password_problem(secret)
    if problem:
        raise HTTPException(400, {"code": problem[0], "field": "secret", "message": problem[1]})
    return strength, breached


def _company_name(db: Session, cid: str) -> str:
    e = db.get(models.HrEntity, cid) if cid else None
    return e.name if e else ""


def _scope_of(db: Session, c: models.VaultCredential) -> tuple:
    return VH.scope(c.company_id or company_of(c.owner_email or "", db), c.dept or "")


def _head(db: Session, user: dict, scopes) -> None:
    """The department head's OK (vault_head) for a change to logins in `scopes`."""
    VH.require(db, user, scopes, lambda e: _display_name(e, db), lambda co: _company_name(db, co))


# ── Whose department a login is filed under (Ankush, 12/08/2026) ─────────────
# An Administrator, a Super Administrator and a Full grant file a login under
# any department on their side of the wall. Everyone else files it under their
# own department or one they head - never someone else's, so a login cannot
# land in the wrong place. An edit keeps whatever the login already has; only
# what it ADDS is checked.
# A department is the WORK, not the company that employs the person (Neil,
# 12/18/2026: Priyanka, GGCon > Accounting, could only file a Greens Global
# login under GGCon): the same department at any company that has one, inside
# the caller's company scope, is theirs to file under too.
NOT_YOUR_DEPT = "You can file a login under your own department only. An administrator can file it under another one."
NO_DEPT_YET = "Your profile has no department yet - ask an administrator to set it in People, then add the login."


def _dept_reach(db: Session, user: dict):
    """None = any department; else {(company id, department name lowercased)}."""
    if _is_admin(user) or _module_level(user["email"], "credvault", db) >= _MODULE_LEVEL_RANK["full"]:
        return None
    me = VA.person_ctx(db, user["email"])
    reach = {(me["company"], me["dept"])} if me["dept"] else set()
    email = user["email"].lower()
    rows = db.query(models.HrDepartment).all()
    names = {me["dept"]} - {""}
    names |= {(d.name or "").strip().lower() for d in rows
              if email in ((d.lead_email or "").strip().lower(), (d.backup_email or "").strip().lower())}
    scope = company_scope(user, db)
    for d in rows:
        name = (d.name or "").strip().lower()
        if name in names and company_ok(d.company_id or "", scope):
            reach.add((d.company_id or "", name))
    return reach


def _in_reach(reach, company: str, dept: str) -> bool:
    """A company left blank on either side matches (one-company installs store none)."""
    name = (dept or "").strip().lower()
    return reach is None or any(n == name and (not co or not company or co == company) for co, n in reach)


def _reach_ok(reach, company: str, dept: str, rows=(), need_dept: bool = False) -> bool:
    """`dept` (the login's home) and every company / department row in `rows`
    are the caller's to file under. A company row is everyone at a company,
    so it is never a restricted person's to add. `need_dept` (a NEW login):
    a restricted person files it under a department - a blank one would be a
    login outside every department, which is not theirs to make (12/09/2026)."""
    if reach is None:
        return True
    if need_dept and not (dept or "").strip():
        return False
    if (dept or "").strip() and not _in_reach(reach, company, dept):
        return False
    for r in rows:
        if r["kind"] == "company":
            return False
        if r["kind"] == "department":
            co, name = VA.split_dept(r["value"])
            if not _in_reach(reach, co or company, name):
                return False
    return True


def _require_reach(db: Session, user: dict, company: str, dept: str, rows=(), need_dept: bool = False) -> None:
    reach = _dept_reach(db, user)
    if not _reach_ok(reach, company, dept, rows, need_dept):
        raise HTTPException(403, {"code": "dept_not_yours", "field": "depts", "message": NOT_YOUR_DEPT if reach else NO_DEPT_YET})


def _require_reach_change(db: Session, user: dict, c: models.VaultCredential, body) -> None:
    """An edit: only a home department or a company / department row the login
    did not already have is checked."""
    home = c.company_id or ""
    had = {(home, (c.dept or "").strip().lower())}
    had_company = set()
    for r in VA.rows_for(db, [c.id]).get(c.id, []):
        if r.kind == "department":
            co, name = VA.split_dept(r.value)
            had.add((co or home, name.lower()))
        elif r.kind == "company":
            had_company.add((r.value or "").strip())

    def kept(co: str, name: str) -> bool:
        # A company left blank on either side matches, as in _in_reach: an older
        # login with no home company must not lock its own owner out of an edit
        # because the form now sends one.
        return any(n == name and (not h or not co or h == co) for h, n in had)

    company = body.companyId or home
    dept = "" if kept(company, (body.dept or "").strip().lower()) else body.dept
    new_rows = []
    for r in VA.clean(body.audiences):
        if r["kind"] == "company" and r["value"] not in had_company:
            new_rows.append(r)
        elif r["kind"] == "department":
            co, name = VA.split_dept(r["value"])
            if not kept(co or company, name.lower()):
                new_rows.append(r)
    if dept or new_rows:
        _require_reach(db, user, company, dept, new_rows)
    # Nor may an edit take a login OUT of its department: blank is outside everyone's reach but an administrator's.
    if (c.dept or "").strip() and not (body.dept or "").strip() and _dept_reach(db, user) is not None:
        raise HTTPException(403, {"code": "dept_not_yours", "field": "depts", "message": NOT_YOUR_DEPT})


def _alert_now(db: Session, c: models.VaultCredential) -> None:
    """Right after a save: an expired or flagged login tells its people today."""
    _run_alerts(db, [c], only=c.id)


def _us_day(iso: str) -> str:
    """YYYY-MM-DD... -> MM/DD/YYYY for words a person reads; "" stays ""."""
    try:
        return datetime.strptime((iso or "")[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def _clean_date(v: str) -> str:
    v = (v or "").strip()[:10]
    if not v:
        return ""
    try:
        datetime.strptime(v, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Expiry date must be a calendar date")
    return v


@router.get("/credentials")
def list_credentials(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Every credential on my side of the company wall, metadata only - secrets
    never leave the reveal endpoints. Each row says what access I have
    (_access_for); a row I can only ask for carries no username or notes.
    Trashed rows come only to the people who may recover them."""
    rows = db.query(models.VaultCredential).all()
    hash_counts: dict = {}
    for c in rows:
        if not c.deleted_at and c.secret_hash:
            hash_counts[c.secret_hash] = hash_counts.get(c.secret_hash, 0) + 1
    scope, cmap = _owner_company_map(db, user)
    if scope is not None:
        rows = [c for c in rows if _in_company(c, scope, cmap)]
    now = _now()
    grants = db.query(models.VaultAccessGrant).filter(models.VaultAccessGrant.expires_at > now).all()
    grant_counts: dict = {}
    for g in grants:
        grant_counts[g.cred_id] = grant_counts.get(g.cred_id, 0) + 1
    ctx, mine = _access_ctx(user, db)
    heads = VA.heads_map(db, rows)
    auds = VA.rows_for(db, [c.id for c in rows])
    exposed = vault_external.exposed_ids(db)
    names = VA.label_names(db)              # once, not two queries a row (12/01/2026)
    guest = bool(user.get("external"))
    out = []
    for c in rows:
        access = _access_for(c, user, ctx, mine, heads.get(c.id), auds.get(c.id))
        if c.deleted_at and access not in MANAGE:
            continue
        # A guest from outside the company sees only what is open to them
        # (Neil, 12/01/2026) - not every login's name, link and owner.
        if guest and access == "request":
            continue
        out.append(_cred_dict(
            c,
            reused=bool(not c.deleted_at and c.secret_hash and hash_counts.get(c.secret_hash, 0) > 1),
            shared_with=1 + grant_counts.get(c.id, 0),
            access=access, grant_until=mine.get(c.id, ""),
            audiences=VA.labels(db, auds.get(c.id, []), names),
            home=_home_dept(c, ctx, auds.get(c.id)),
            shared_outside=c.id in exposed,
        ))
    return out


@router.get("/audience-options")
def audience_options(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Companies, departments and Access Groups the form can give a credential to."""
    out = VA.options(db, company_scope(user, db))
    # The person's own company and department: where a new login starts (11/13/2026).
    me = VA.person_ctx(db, user["email"])
    dept = next((d["name"] for d in out["departments"] if d["companyId"] == me["company"] and d["name"].lower() == me["dept"]), "")
    out["me"] = {"companyId": me["company"] if any(c["id"] == me["company"] for c in out["companies"]) else "", "dept": dept}
    # The departments this person may file a login under (_dept_reach): the
    # form offers only these; `anyDept` = every department listed above.
    reach = _dept_reach(db, user)
    out["me"]["anyDept"] = reach is None
    out["me"]["depts"] = [{"companyId": d["companyId"], "name": d["name"]} for d in out["departments"]
                          if reach is not None and _in_reach(reach, d["companyId"], d["name"])]
    return out


@router.post("/credentials")
def create_credential(body: CredentialIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _require_write(user, db)
    if not body.name.strip():
        raise HTTPException(400, "Name is required")
    if not body.secret:
        raise HTTPException(400, "Password/secret is required")
    strength, breached = _check_password(body.secret)
    company = _clean_company(db, user, body.companyId) or company_of(user["email"], db)
    backup = _clean_backup(db, body.backupOwner, user["email"])
    _require_reach(db, user, company, body.dept, VA.clean(body.audiences), need_dept=True)
    # No head's code to ADD a login (Neil, 12/18/2026: "that should only be to
    # access or change"): a new login exposes nothing. Changing, sharing,
    # handing over and removing one still ask (vault_head).
    row = models.VaultCredential(
        id=str(uuid.uuid4()),
        name=body.name.strip(),
        dept=body.dept.strip(),
        type=body.type if body.type in TYPES else "Password",
        username=body.username.strip() or "-",
        url=_clean_url(body.url),
        note=(body.note or "").strip(),
        expires_at=_clean_date(body.expiresAt),
        secret_enc=_enc(body.secret),
        secret_hash=_hash(body.secret),
        totp_enc=_enc(_clean_totp(body.totpSecret)) if _clean_totp(body.totpSecret) else "",
        tier=body.tier if body.tier in TIERS else "Standard",
        company_id=company,
        site_id=_clean_site(db, body.siteId),
        owner_email=user["email"],
        backup_owner_email=backup,
        strength=strength,
        breached=breached,
        rotation_max=body.rotationMax if (body.rotationMax or 0) > 0 else 90,
        custom_expiry=bool(body.customExpiry),
        rotated_at=_now(),
        created_at=_now(),
        created_by=user["email"],
    )
    db.add(row)
    auds = VA.clean(body.audiences) if body.audiences is not None else ([{"kind": "department", "value": row.dept, "level": "open"}] if row.dept else [])
    VA.replace(db, row.id, auds, user["email"])
    _log(db, user, "Created", row.name, row.dept, row.id)
    # Only the backup owner is told (Oct 14 2026). Every add used to broadcast
    # to every manager's bell - noise nobody acted on; the activity log has it.
    if row.backup_owner_email and row.backup_owner_email != user["email"]:
        _notify(db, type="vault_change", recipient=row.backup_owner_email,
                title="Passwords - You Are a Backup Owner",
                body=f"{_display_name(user['email'], db)} added {row.name} ({row.dept}) and named you its backup owner.",
                ref_id=row.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{row.id}"})
    _alert_now(db, row)
    db.commit()
    return {"id": row.id, "ok": True}


@router.patch("/credentials/{cred_id}")
def update_credential(cred_id: str, body: CredentialIn,
                      user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _get_cred(cred_id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can edit this credential")
    new_pw = None
    if body.secret and _hash(body.secret) != c.secret_hash:
        new_pw = _check_password(body.secret)
    _require_reach_change(db, user, c, body)
    _head(db, user, _edit_scopes(db, c, body))
    _apply_update(db, user, c, body, new_pw)
    _alert_now(db, c)
    db.commit()
    return {"ok": True}


class NewPasswordIn(BaseModel):
    secret: str = ""


@router.post("/credentials/{cred_id}/password")
def change_password(cred_id: str, body: NewPasswordIn,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Change Password (Neil, 12/11/2026, change 4 of
    https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s): the new password ONLY -
    every other field stays exactly as it is (the edit route reads a missing
    field as "clear it"). The same rights, strength and breach check, head's
    code, log row, bells and Previous password as an edit."""
    c = _get_cred(cred_id, db, user)
    if c.deleted_at:
        raise HTTPException(400, "Recover this login before changing its password.")
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can change this password")
    secret = body.secret or ""
    if not secret.strip():
        raise HTTPException(400, {"code": "empty", "field": "secret", "message": "Enter the new password."})
    if _hash(secret) == c.secret_hash:
        raise HTTPException(400, {"code": "same", "field": "secret", "message": "That is the password it has now."})
    new_pw = _check_password(secret)
    _head(db, user, [_scope_of(db, c)])
    changed: list = []
    _rotate_secret(c, secret, new_pw, changed)
    _after_edit(db, user, c, changed)
    _alert_now(db, c)
    db.commit()
    return {"ok": True}


def _edit_scopes(db: Session, c: models.VaultCredential, body: CredentialIn) -> list:
    """The departments whose head must agree to an edit: the login's own, and the one it moves to."""
    scopes = [_scope_of(db, c)]
    if (body.dept and body.dept != c.dept) or (body.companyId and body.companyId != (c.company_id or "")):
        scopes.append(VH.scope(body.companyId or c.company_id or "", body.dept or c.dept or ""))
    return scopes


def _apply_update(db: Session, user: dict, c: models.VaultCredential, body: CredentialIn, new_pw=None, quiet: bool = False) -> list:
    """The edit itself, logged field by field. No permission, reach or head
    check and no commit - the edit route and bulk-update do theirs first.
    `quiet`: a login nothing changed on leaves no log row (bulk-update)."""
    changed = []
    if body.tier in TIERS and body.tier != (c.tier or "Standard"):
        changed.append({"field": "Tier", "from": c.tier or "Standard", "to": body.tier})
        c.tier = body.tier
    if body.name and body.name != c.name:
        changed.append({"field": "Name", "from": c.name, "to": body.name})
        c.name = body.name
    if body.dept and body.dept != c.dept:
        changed.append({"field": "Department", "from": c.dept or "-", "to": body.dept})
        c.dept = body.dept
    if body.companyId and body.companyId != (c.company_id or ""):
        _clean_company(db, user, body.companyId)
        # By name (12/08/2026): the log read "Company: <id> -> <id>".
        changed.append({"field": "Company", "from": _company_name(db, c.company_id or "") or c.company_id or "-",
                        "to": _company_name(db, body.companyId) or body.companyId})
        c.company_id = body.companyId
    if body.siteId is not None and _clean_site(db, body.siteId) != (c.site_id or ""):
        new_site = _clean_site(db, body.siteId)
        changed.append({"field": "Location", "from": _site_name(db, c.site_id or ""), "to": _site_name(db, new_site)})
        c.site_id = new_site
    if body.type != c.type and body.type in TYPES:
        changed.append({"field": "Type", "from": c.type, "to": body.type})
        c.type = body.type
    if body.username and body.username != c.username:
        changed.append({"field": "Username", "from": c.username, "to": body.username})
        c.username = body.username
    new_backup = (body.backupOwner or "").lower().strip()
    if new_backup != (c.backup_owner_email or ""):
        new_backup = _clean_backup(db, new_backup, c.owner_email)
        changed.append({"field": "Backup Owner", "from": c.backup_owner_email or "-", "to": new_backup or "-"})
        c.backup_owner_email = new_backup
    # Every edited field goes in the log (12/01/2026: link, notes and rotation
    # changed silently). Notes can hold recovery hints, so only "changed".
    new_url = _clean_url(body.url)
    if new_url != (c.url or ""):
        changed.append({"field": "Link", "from": c.url or "-", "to": new_url or "-"})
        c.url = new_url
    new_note = (body.note or "").strip()
    if new_note != (c.note or ""):
        changed.append({"field": "Notes", "from": "", "to": "Changed"})
        c.note = new_note
    new_exp = _clean_date(body.expiresAt)
    if new_exp != (c.expires_at or ""):
        changed.append({"field": "Expires", "from": _us_day(c.expires_at) or "-", "to": _us_day(new_exp) or "-"})
        c.expires_at = new_exp
    new_rot = body.rotationMax if (body.rotationMax or 0) > 0 else c.rotation_max or 90   # never zero or negative days
    if new_rot != (c.rotation_max or 90):
        changed.append({"field": "Rotate Every", "from": f"{c.rotation_max or 90} Days", "to": f"{new_rot} Days"})
        c.rotation_max = new_rot
    if bool(body.customExpiry) != bool(c.custom_expiry):
        changed.append({"field": "Custom Rotation", "from": "On" if c.custom_expiry else "Off", "to": "On" if body.customExpiry else "Off"})
        c.custom_expiry = bool(body.customExpiry)
    # Empty secret = keep current password (never echoed back to the client).
    if body.secret and _hash(body.secret) != c.secret_hash:
        _rotate_secret(c, body.secret, new_pw, changed)
    if body.clearTotp and c.totp_enc:
        changed.append({"field": "Authenticator", "from": "set", "to": "-"})
        c.totp_enc = ""
    elif body.totpSecret:
        key = _clean_totp(body.totpSecret)
        changed.append({"field": "Authenticator", "from": "set" if c.totp_enc else "-", "to": "set"})
        c.totp_enc = _enc(key)
    if body.audiences is not None:
        before = VA.labels(db, VA.rows_for(db, [c.id]).get(c.id, []))
        new = VA.clean(body.audiences)
        if [(a["kind"], a["value"], a["level"]) for a in before] != [(a["kind"], a["value"], a["level"]) for a in new]:
            VA.replace(db, c.id, new, user["email"])
            # autoflush is off: label the cleaned rows, not a re-query that cannot see them yet.
            after = VA.labels(db, [SimpleNamespace(**r) for r in new])
            changed.append({"field": "Who Can Open", "from": ", ".join(a["label"] for a in before) or "-",
                            "to": ", ".join(a["label"] for a in after) or "-"})
    _after_edit(db, user, c, changed, quiet)
    return changed


def _rotate_secret(c: models.VaultCredential, secret: str, new_pw, changed: list) -> None:
    """A new password is a rotation: the old one is kept for one rotation so a
    change that did not take on the other system can still be read back. The
    ONE place a login's password changes - the edit and Change Password."""
    changed.append({"field": "Password", "from": "••••••", "to": "••••••"})
    c.prev_secret_enc = c.secret_enc
    c.prev_rotated_at = _now()
    c.secret_enc = _enc(secret)
    c.secret_hash = _hash(secret)
    c.strength, c.breached = new_pw
    c.rotated_at = _now()
    # A new password resets the clock: an Expires On that has passed (or
    # falls before the next rotation) goes, so the expiry alerts stop.
    due = _days_until(c.expires_at)
    if due is not None and due < (c.rotation_max or 90):
        changed.append({"field": "Expires", "from": _us_day(c.expires_at), "to": "-"})
        c.expires_at = ""


def _after_edit(db: Session, user: dict, c: models.VaultCredential, changed: list, quiet: bool = False) -> None:
    """What every edit leaves behind: the log row, the bells and the settled asks."""
    if changed or not quiet:
        _log(db, user, "Edited", c.name, c.dept, c.id, detail=changed or None)
    if any(d["field"] == "Password" for d in changed):
        # Everyone who can open it hears the password changed (Oct 29 2026) -
        # the bell says so and opens the credential; the password itself never
        # travels in a notification.
        rows = VA.rows_for(db, [c.id]).get(c.id, [])
        for who in VA.openers(db, c, rows) - {user["email"]}:
            _notify(db, type="vault_change", recipient=who,
                    title="Passwords - Password Changed",
                    body=f"{_display_name(user['email'], db)} changed the password for {c.name} ({c.dept}). Open it to copy the new one.",
                    ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{c.id}"})
    if changed:
        # A new password, a later expiry: the asks its record no longer backs.
        bell_passwords.settle_login(db, c)


@router.delete("/credentials/{cred_id}")
def delete_credential(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Soft delete → Trash."""
    c = _get_cred(cred_id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can remove this credential")
    _head(db, user, [_scope_of(db, c)])
    c.deleted_at = _now()
    c.deleted_by = user["email"]
    _log(db, user, "Removed", c.name, c.dept, c.id)
    bell_passwords.settle_login(db, c)          # a login in the trash owes no alert
    _tell_trashed(db, user, c)
    db.commit()
    return {"ok": True}


def _second_owners(c: models.VaultCredential) -> set:
    """The owners who did NOT move it to the trash - the second person a
    permanent delete waits for (11/13/2026: deleting a login is serious, so
    whoever trashed it cannot also erase it when another owner can check)."""
    return {(c.owner_email or "").lower(), (c.backup_owner_email or "").lower()} - {"", (c.deleted_by or "").lower()}


def _tell_trashed(db: Session, user: dict, c: models.VaultCredential) -> None:
    for who in _second_owners(c) - {user["email"]}:
        _notify(db, type="vault_change", recipient=who,
                title="Passwords - Moved to the Trash",
                body=f"{_display_name(user['email'], db)} moved {c.name} ({c.dept}) to the trash. Check it: Restore it, "
                     f"or Delete Permanently to confirm - only you or an admin can erase it now.",
                ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": "trash"})


class BulkIds(BaseModel):
    ids: list[str] = []


@router.post("/credentials/bulk-delete")
def bulk_delete(body: BulkIds, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(models.VaultCredential).filter(models.VaultCredential.id.in_(body.ids or [])).all()
    scope, cmap = _owner_company_map(db, user)
    rows = [c for c in rows if _can_modify(c, user, db) and not c.deleted_at and _in_company(c, scope, cmap)]
    _head(db, user, [_scope_of(db, c) for c in rows])
    count = 0
    for c in rows:
        c.deleted_at = _now()
        c.deleted_by = user["email"]
        bell_passwords.settle_login(db, c)
        _tell_trashed(db, user, c)
        # One row per login (12/01/2026), so each login's history shows it went.
        _log(db, user, "Removed", c.name, c.dept, c.id)
        count += 1
    db.commit()
    return {"deleted": count}


# ── Edit several at once (Ankush, 12/08/2026) ────────────────────────────────
# Select Several > Edit: an import files every login under one company, and
# putting forty of them under three companies was forty forms. Each field is
# "leave as it is" until set. Every login goes through the single edit's own
# code (_apply_update), so the log, the reach rule and the department head's
# code are the same - one transaction: a login that cannot take the change
# stops all of them, named.
class BulkUpdateIn(BaseModel):
    ids: list[str] = []
    tier: str | None = None
    type: str | None = None
    siteId: str | None = None
    backupOwner: str | None = None          # "" = nobody
    rotationMax: int | None = None
    owner: str | None = None
    # Companies and departments (its people and Access Groups always stay).
    # scopeMode "replace" (the default): these rows take the place of each
    # login's company / department rows, and `companyId` / `dept` - the home
    # the form works out from the first row picked - move the login there.
    # "add" (12/09/2026): these rows are ADDED to what each login has, nobody
    # loses it, and its home company and department stay where they are.
    scope: list[dict] | None = None
    scopeMode: str | None = None
    companyId: str | None = None
    dept: str | None = None


def _scope_key(row: dict, home: str) -> tuple:
    """One company / department row, so "IT" and "<home company>:IT" are the same row."""
    if row["kind"] == "department":
        co, name = VA.split_dept(row["value"])
        return ("department", co or home, name.strip().lower())
    return (row["kind"], (row["value"] or "").strip().lower(), "")


@router.post("/credentials/bulk-update")
def bulk_update(body: BulkUpdateIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(models.VaultCredential).filter(models.VaultCredential.id.in_(body.ids or [])).all()
    wall, cmap = _owner_company_map(db, user)
    rows = sorted((c for c in rows if _can_modify(c, user, db) and not c.deleted_at and _in_company(c, wall, cmap)),
                  key=lambda c: (c.name or "").lower())
    owner = (body.owner or "").lower().strip()
    if owner:
        if owner == (body.backupOwner or "").lower().strip():
            raise HTTPException(400, "The backup owner must be someone other than the owner")
        if not db.query(models.NexusEmployee.id).filter(func.lower(models.NexusEmployee.work_email) == owner).first():
            raise HTTPException(400, "The new owner must be someone in Nexus People")
    if body.rotationMax is not None and body.rotationMax <= 0:
        raise HTTPException(400, "Rotate Every must be a number of days")
    scope = [r for r in VA.clean(body.scope) if r["kind"] in VA.SCOPE_KINDS] if body.scope is not None else None
    # The home company and department move only together with the rows that say
    # who opens it - never by themselves, which would leave the old department's row behind.
    adding = scope is not None and body.scopeMode == "add"
    home_co, home_dept = (body.companyId or "", body.dept or "") if scope is not None and not adding else ("", "")
    if home_co:
        _clean_company(db, user, home_co)
    kept = VA.rows_for(db, [c.id for c in rows])
    edits = []
    for c in rows:
        auds = None
        if scope is not None:
            had = [{"kind": r.kind, "value": r.value, "level": r.level or "open"} for r in kept.get(c.id, [])]
            if adding:
                # A login from before the rows is opened by its own department: say so as a row first, or adding
                # a company would quietly take it away from the people who open it today.
                if not had and (c.dept or "").strip() and c.tier != "Critical":
                    had = [{"kind": "department", "value": c.dept.strip(), "level": "open"}]
                seen = {_scope_key(r, c.company_id or "") for r in had}
                auds = had + [r for r in scope if _scope_key(r, c.company_id or "") not in seen]
            else:
                auds = [r for r in had if r["kind"] not in VA.SCOPE_KINDS] + scope
        edits.append((c, CredentialIn(
            name=c.name, dept=home_dept or c.dept or "", type=body.type or c.type or "Password",
            username=c.username or "", tier=body.tier or c.tier or "Standard", url=c.url or "",
            backupOwner=(c.backup_owner_email or "") if body.backupOwner is None else body.backupOwner,
            rotationMax=body.rotationMax or c.rotation_max or 90,
            customExpiry=bool(c.custom_expiry) if body.rotationMax is None else body.rotationMax != 90,
            note=c.note or "", expiresAt=c.expires_at or "", audiences=auds,
            companyId=home_co, siteId=body.siteId)))
    # Every check before any change: the reach rule, then one head's code for all the departments touched.
    for c, edit in edits:
        _require_reach_change(db, user, c, edit)
    _head(db, user, [s for c, edit in edits for s in _edit_scopes(db, c, edit)])
    count = 0
    for c, edit in edits:
        try:
            changed = _apply_update(db, user, c, edit, quiet=True)
            if owner and owner != (c.owner_email or "").lower():
                _transfer(db, user, c, owner)
                changed = True
        except HTTPException as e:
            db.rollback()
            raise HTTPException(e.status_code, f"{c.name}: {e.detail}" if isinstance(e.detail, str) else e.detail)
        count += bool(changed)
    db.commit()
    return {"updated": count, "selected": len(rows)}


@router.post("/credentials/{cred_id}/restore")
def restore_credential(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _get_cred(cred_id, db, user)
    if not _can_modify(c, user, db):      # Oct 14 2026: anyone with the grant could recover anything
        raise HTTPException(403, "Only the owner, backup owner or an admin can recover this credential")
    if not c.deleted_at:
        raise HTTPException(400, "Credential is not in the trash")
    _head(db, user, [_scope_of(db, c)])
    c.deleted_at = ""
    c.deleted_by = ""
    bell_passwords.settle_login(db, c)          # the other owner's "Moved to the Trash"
    _log(db, user, "Recovered", c.name, c.dept, c.id)
    db.commit()
    return {"ok": True}


@router.delete("/credentials/{cred_id}/permanent")
def purge_credential(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _get_cred(cred_id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can permanently delete this")
    if not c.deleted_at:
        raise HTTPException(400, "Move the credential to the trash first")
    if user["email"] == (c.deleted_by or "").lower() and _second_owners(c):
        names = " or ".join(_display_name(e, db) for e in sorted(_second_owners(c)))
        raise HTTPException(403, f"You moved this to the trash, so a second person confirms the delete: {names}, or an admin.")
    _head(db, user, [_scope_of(db, c)])
    _log(db, user, "Deleted Permanently", c.name, c.dept, c.id,
         detail=[{"field": "Moved to the Trash By", "from": "", "to": c.deleted_by or "-"}])
    # What hung off it goes too (12/01/2026): a pending request on an erased
    # login used to sit in Approvals for good, answering 404.
    now = _now()
    bell_passwords.settle_erased(db, c)         # its requests, alerts, the trash ask, a leaver's list
    db.query(models.VaultAccessGrant).filter(models.VaultAccessGrant.cred_id == c.id).delete(synchronize_session=False)
    db.query(models.VaultCredentialAudience).filter(models.VaultCredentialAudience.cred_id == c.id).delete(synchronize_session=False)
    db.query(models.VaultShareRequest).filter(models.VaultShareRequest.cred_id == c.id, models.VaultShareRequest.status == "pending") \
        .update({"status": "denied", "decided_at": now, "decided_by": user["email"]}, synchronize_session=False)
    # No change-the-password alert either: there is no login left to change.
    db.query(models.VaultExternalShare).filter(models.VaultExternalShare.cred_id == c.id, models.VaultExternalShare.ended_at == "") \
        .update({"ended_at": now, "ended_by": user["email"], "change_alerted_at": now}, synchronize_session=False)
    db.delete(c)
    db.commit()
    return {"ok": True}


def _home_dept(c: models.VaultCredential, ctx: dict, rows: list | None = None) -> bool:
    """A login of the person's own department, in their own company, and not
    Critical: it opens without the text / email code (Pranshu, 11/13/2026 -
    the code is for someone reaching into another department's logins). The
    login's departments are its department rows (a company row = all of that
    company's departments); a login with no such rows has its one department.
    The person still needs access to open it; sharing still asks for the code."""
    if (c.tier or "Standard") == "Critical":
        return False
    scope = [r for r in rows or [] if r.kind in ("department", "company") and (r.level or "open") != "view"]
    if scope:
        return VA.scope_admits(rows, ctx)
    dept = (c.dept or "").strip().lower()
    if not dept or dept != ctx.get("dept"):
        return False
    return not c.company_id or not ctx.get("company") or c.company_id == ctx["company"]


def _code_unless_home(c: models.VaultCredential, user: dict, db: Session) -> bool:
    """The code gate for one credential: True when skipped (own department),
    else require_vault_otp raises unless the caller verified recently."""
    if _home_dept(c, VA.person_ctx(db, user["email"]), VA.rows_for(db, [c.id]).get(c.id, [])):
        return True
    require_vault_otp(user, db)
    return False


@router.post("/credentials/{cred_id}/reveal")
def reveal_credential(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The ONLY way a company secret leaves the server (besides grant reveal).
    Requires a fresh SMS/Email OTP verification (require_vault_otp). Critical
    tier: the owner, backup owner and admins read it; anyone else (without a
    live grant) gets an approval request instead, routed to the OWNER - who
    decides it, or an admin does (Neil, Oct 14 2026: "either"). Before this
    the request went to a Global Admin queue and the owner of a Critical entry
    could not read their own credential."""
    c = _get_cred(cred_id, db, user)
    if c.deleted_at:
        raise HTTPException(400, "Credential is in the trash")
    access = _access_one(c, user, db)
    if access in ("request", "view"):
        # The screen never calls reveal for a row it cannot read - it offers
        # Request Access (POST .../request) instead. Keep the gate anyway.
        raise HTTPException(403, {"code": "vault_access_required",
                                  "message": "Ask the owner for access to this credential."})
    home = _code_unless_home(c, user, db)
    _require_critical_stepup(c, user, db)
    out = {"secret": _dec(c.secret_enc)}
    if c.totp_enc:
        out["totp"] = vault_totp.payload(_dec(c.totp_enc))
    if c.prev_secret_enc and access in MANAGE:
        try:
            out["previousSecret"] = _dec(c.prev_secret_enc)
            out["prevRotatedAt"] = c.prev_rotated_at or ""
        except HTTPException:
            pass            # an old row from another key: the current one still shows
    _log(db, user, "Revealed", c.name, c.dept, c.id,
         detail=[{"field": "Code", "from": "", "to": "Not asked - own department"}] if home else None)
    db.commit()
    return out


def _require_critical_stepup(c: models.VaultCredential, user: dict, db: Session) -> None:
    """Settings > Security "Critical credentials need a fresh Microsoft sign-in"
    (Oct 29 2026): on top of the text/email code, a Critical reveal or share
    needs a live step-up session (routers/stepup.py) - the frontend catches the
    code and runs the Entra challenge."""
    if (c.tier or "Standard") != "Critical":
        return
    import security_config
    if not security_config.get("vaultCriticalStepUp", db):
        return
    from routers.stepup import has_active_stepup
    if has_active_stepup(db, user["email"]):
        return
    raise HTTPException(status_code=403, detail={
        "code": "stepup_required",
        "message": "This is a Critical credential - re-confirm your Microsoft sign-in to continue.",
    })


@router.get("/credentials/{cred_id}/totp")
def current_totp(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The authenticator code right now, for whoever may open the credential -
    the drawer refreshes it every 30 seconds while it is open; the reveal that
    opened it is what the log records."""
    c = _get_cred(cred_id, db, user)
    if not c.totp_enc:
        raise HTTPException(404, "This credential has no authenticator key")
    if _access_one(c, user, db) in ("request", "view"):
        raise HTTPException(403, {"code": "vault_access_required", "message": "Ask the owner for access to this credential."})
    _code_unless_home(c, user, db)
    _require_critical_stepup(c, user, db)
    return vault_totp.payload(_dec(c.totp_enc))


class RequestIn(BaseModel):
    durationMs: int = 14400000
    durationLabel: str = ""          # ignored - duration_label() words it from durationMs


def duration_label(ms: int) -> str:
    """'4 Hours', '7 Days', '1 Day 6 Hours' - the length a grant runs once approved."""
    hours = max(1, round((ms or 0) / 3600000))
    days, hours = divmod(hours, 24)
    parts = [f"{n} {unit}{'' if n == 1 else 's'}" for n, unit in ((days, "Day"), (hours, "Hour")) if n]
    return " ".join(parts)


@router.post("/credentials/{cred_id}/request")
def request_access(cred_id: str, body: RequestIn,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Ask for a credential I cannot read. The owner (or an admin) decides on
    the Approvals tab; approval becomes a timed grant. One open request per
    person per credential - asking again just says it is still waiting."""
    c = _get_cred(cred_id, db, user)
    if c.deleted_at:
        raise HTTPException(400, "Credential is in the trash")
    if _can_reveal(c, user, db):
        raise HTTPException(400, "You can already open this credential")
    open_req = (db.query(models.VaultShareRequest)
                .filter(models.VaultShareRequest.cred_id == c.id,
                        models.VaultShareRequest.requested_by_email == user["email"],
                        models.VaultShareRequest.shared_to_email == user["email"],
                        models.VaultShareRequest.status == "pending").first())
    if open_req:
        return {"requested": True, "pending": True}
    owner = (c.owner_email or "").lower()
    duration_ms = max(60000, min(body.durationMs or 14400000, MAX_SHARE_MS))
    # The words the approver reads come from the length the grant will run,
    # never from the requester (12/01/2026: "1 Hour" over 180 days).
    label = duration_label(duration_ms)
    req_id = str(uuid.uuid4())
    db.add(models.VaultShareRequest(
        id=req_id, cred_id=c.id,
        requested_by_email=user["email"], shared_to_email=user["email"],
        owner_email=owner, duration_ms=duration_ms, duration_label=label,
        status="pending", created_at=_now(),
    ))
    _log(db, user, "Requested", c.name, c.dept, c.id, detail=[{"field": "For", "from": "", "to": label}])
    for who in {owner, (c.backup_owner_email or "").lower()} - {""}:
        _notify(db, type="vault_access", recipient=who,
                title="Passwords - Access Request",
                body=f"{_display_name(user['email'], db)} asked for {label} of access to "
                     f"{c.name} ({c.dept}). Approve or deny it on the Approvals tab.",
                ref_id=bell_passwords.REQUEST + req_id, actor=user["email"], action={"view": "credvault", "sub": "approvals"})
    db.commit()
    return {"requested": True}


@router.post("/credentials/{cred_id}/copied")
def log_copied(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _get_cred(cred_id, db, user)
    if not _can_reveal(c, user, db):      # 12/01/2026: anyone could write "Copied" on any login
        raise HTTPException(403, {"code": "vault_access_required", "message": "Ask the owner for access to this credential."})
    _log(db, user, "Copied", c.name, c.dept, c.id)
    db.commit()
    return {"ok": True}


class ImportIn(BaseModel):
    rows: list[dict] = []


@router.post("/import")
def import_credentials(body: ImportIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Rows from the import wizard (Oct 29 2026: an Excel sheet, mapped on
    screen). Each row may carry `backupOwner` and `audiences`; a row the vault
    already holds (same name and username, live) is skipped, not doubled. The
    importer owns every row. Returns what was imported and what was skipped."""
    _require_write(user, db)
    scope = company_scope(user, db)
    my_co = company_of(user["email"], db)
    depts_of: dict = {}
    for d in db.query(models.HrDepartment).all():
        depts_of.setdefault(d.company_id or "", set()).add((d.name or "").strip().lower())
    # The template's rows name a company and one of its departments; a row
    # outside the caller's companies, or naming a department that company does
    # not have, is left out with the reason (11/13/2026).
    refused, rows_in = [], []
    reach = _dept_reach(db, user)
    for r in body.rows or []:
        name = (r.get("name") or "").strip()
        co = (r.get("companyId") or "").strip() or my_co
        dept = (r.get("department") or "").strip()
        if not name or not r.get("secret"):
            continue
        if co and not company_ok(co, scope):
            refused.append({"name": name, "reason": "not a company you can add logins to"})
            continue
        if dept and depts_of.get(co) and dept.lower() not in depts_of[co]:
            refused.append({"name": name, "reason": f"{_company_name(db, co) or 'that company'} has no {dept} department"})
            continue
        if not _reach_ok(reach, co, dept, VA.clean(r.get("audiences")), need_dept=True):
            refused.append({"name": name, "reason": "not your department" if dept else "no department - file it under yours"})
            continue
        rows_in.append(r)
    # Importing is adding: no head's code (Neil, 12/18/2026), as on the form.
    live = {(c.name.strip().lower(), (c.username or "").strip().lower()) for c in db.query(models.VaultCredential)
            .filter(models.VaultCredential.deleted_at == "").all()}
    known = {e for (e,) in db.query(models.NexusEmployee.work_email).all() if e}
    known = {e.lower() for e in known}
    site_ids = {i for (i,) in db.query(models.HrWorkSite.id).all()}
    created, skipped = [], []
    for r in rows_in:
        name = (r.get("name") or "").strip()
        secret = r.get("secret") or ""
        username = (r.get("username") or "").strip()
        if (name.lower(), username.lower() if username else "") in live:
            skipped.append(name)
            continue
        strength, breached, problem = _password_problem(secret)
        if problem:
            refused.append({"name": name, "reason": "weak password" if problem[0] == "weak_password" else "password found in a breach"})
            continue
        backup = (r.get("backupOwner") or "").lower().strip()
        row = models.VaultCredential(
            id=str(uuid.uuid4()),
            name=name,
            dept=(r.get("department") or "").strip(),
            type=r.get("type") if r.get("type") in TYPES else "Password",
            username=username or "-",
            url=(r.get("url") or "").strip() if re.match(r"^https?://", (r.get("url") or "").strip(), re.I) else "",
            note=(r.get("note") or r.get("notes") or "").strip(),
            secret_enc=_enc(secret),
            secret_hash=_hash(secret),
            tier=r.get("tier") if r.get("tier") in TIERS else "Standard",
            company_id=(r.get("companyId") or "").strip() or company_of(user["email"], db),
            site_id=(r.get("siteId") or "").strip() if (r.get("siteId") or "").strip() in site_ids else "",
            owner_email=user["email"],
            backup_owner_email=backup if backup in known and backup != user["email"] else "",
            strength=strength,
            breached=breached,
            rotated_at=_now(),
            created_at=_now(),
            created_by=user["email"],
        )
        db.add(row)
        auds = VA.clean(r.get("audiences")) if r.get("audiences") is not None else ([{"kind": "department", "value": row.dept, "level": "open"}] if row.dept else [])
        VA.replace(db, row.id, auds, user["email"])
        live.add((name.lower(), username.lower() if username else ""))
        created.append(name)
    if created:
        _log(db, user, "Imported", f"{len(created)} credentials", "-", detail=[{"field": "Names", "from": "", "to": ", ".join(created[:20]) + (" …" if len(created) > 20 else "")}])
    db.commit()
    return {"imported": len(created), "skipped": len(skipped), "skippedNames": skipped, "refused": refused}


# ── Ownership ────────────────────────────────────────────────────────────────
def _transfer(db: Session, user: dict, c: models.VaultCredential, new_owner: str, note: str = "") -> None:
    """Move a credential to `new_owner`: logged with the from/to, the new owner
    is told, and they stop being the backup owner if they were."""
    old = (c.owner_email or "").lower()
    detail = [{"field": "Owner", "from": old or "-", "to": new_owner}]
    if (c.backup_owner_email or "").lower() == new_owner:
        detail.append({"field": "Backup Owner", "from": new_owner, "to": "-"})
        c.backup_owner_email = ""
    c.owner_email = new_owner
    _log(db, user, "Transferred", c.name, c.dept, c.id, detail=detail)
    _notify(db, type="vault_change", recipient=new_owner,
            title="Passwords - You Are Now the Owner",
            body=f"{c.name} ({c.dept}) is now yours{note}. You approve its access requests and keep it rotated.",
            ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{c.id}"})


class TransferIn(BaseModel):
    ownerEmail: str = ""


@router.post("/credentials/{cred_id}/transfer")
def transfer_credential(cred_id: str, body: TransferIn,
                        user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Hand a credential to a new owner - by the owner, backup owner or an admin.
    The new owner must be someone in Nexus People (the curated list every
    people picker uses)."""
    c = _get_cred(cred_id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can transfer this credential")
    _head(db, user, [_scope_of(db, c)])
    new_owner = (body.ownerEmail or "").lower().strip()
    if "@" not in new_owner or "." not in new_owner:
        raise HTTPException(400, "Pick who the new owner is")
    if new_owner == (c.owner_email or "").lower():
        raise HTTPException(400, "That person already owns this credential")
    known = (db.query(models.NexusEmployee.id)
             .filter(func.lower(models.NexusEmployee.work_email) == new_owner).first())
    if not known:
        raise HTTPException(400, "The new owner must be someone in Nexus People")
    _transfer(db, user, c, new_owner)
    db.commit()
    return {"ok": True, "owner": new_owner}


OFFBOARD_KEYS = ("credentials", "backups", "grants", "requests", "toChange", "outside")


def handover_person(db: Session, email: str, to_email: str, actor: str = "") -> dict:
    """HR offboarding (hr.apply_status_change, Oct 14 2026; 12/01/2026):
    - every live company login the leaver could OPEN (owner, backup owner,
      department head, a live grant, an audience that admits them) is due for
      a new password today: its Expires On becomes today, so the daily alerts
      (vault_alerts) chase it until the password changes, and its owner,
      backup owner and department head get ONE bell each with the count;
    - what they owned goes to `to_email` - the same person their tasks went
      to - else to the login's department head, else a Super Administrator
      (vault_head.dept_heads / super_admins, skipping the leaver): never left
      ownerless;
    - they stop being anyone's backup owner, the shared access they held and
      the outside shares they made end now (vault_external then asks for the
      password change), and their pending requests are closed.
    Runs inside the status change's session and does not commit."""
    # Their Personal Vault is deliberately NOT read or moved: it is private to
    # them, nobody else may read it (admins included), so there is nothing to
    # hand over and no password in it that a colleague knows.
    leaver = (email or "").strip().lower()
    heir = (to_email or "").strip().lower()
    user = {"email": (actor or "system").lower(), "level": 4}
    out = {**{k: 0 for k in OFFBOARD_KEYS}, "to": heir}
    if not leaver:
        return out
    now = _now()
    # What they could open - read before their grants and person rows go.
    live = db.query(models.VaultCredential).filter(models.VaultCredential.deleted_at == "").all()
    ctx = VA.person_ctx(db, leaver)
    granted = {g for (g,) in db.query(models.VaultAccessGrant.cred_id)
               .filter(models.VaultAccessGrant.granted_to == leaver, models.VaultAccessGrant.expires_at > now).all()}
    heads = VA.heads_map(db, live)
    auds = VA.rows_for(db, [c.id for c in live])
    could_open = [c for c in live
                  if leaver in ((c.owner_email or "").lower(), (c.backup_owner_email or "").lower())
                  or leaver in heads.get(c.id, set()) or c.id in granted
                  or VA.audience_access(c, auds.get(c.id, []), ctx) not in ("", "view")]
    def heir_for(c) -> str:
        if heir and heir != leaver:
            return heir
        for who in (VH.dept_heads(db, _scope_of(db, c)), VH.super_admins(db)):
            who = [e for e in who if e != leaver]
            if who:
                return who[0]
        return ""
    for c in (db.query(models.VaultCredential)
              .filter(func.lower(models.VaultCredential.owner_email) == leaver).all()):
        to = heir_for(c)
        if to:
            _transfer(db, user, c, to, note=" - its previous owner has left")
            out["credentials"] += 1
    for c in (db.query(models.VaultCredential)
              .filter(func.lower(models.VaultCredential.backup_owner_email) == leaver).all()):
        c.backup_owner_email = ""
        out["backups"] += 1
    for x in (db.query(models.VaultExternalShare)
              .filter(func.lower(models.VaultExternalShare.shared_by) == leaver, models.VaultExternalShare.ended_at == "",
                      models.VaultExternalShare.expires_at > now).all()):
        x.ended_at, x.ended_by = now, user["email"]
        out["outside"] += 1
    for g in (db.query(models.VaultAccessGrant)
              .filter(models.VaultAccessGrant.granted_to == leaver,
                      models.VaultAccessGrant.expires_at > now).all()):
        g.expires_at = now
        out["grants"] += 1
    db.query(models.VaultCredentialAudience).filter(models.VaultCredentialAudience.kind == "person",
                                                     func.lower(models.VaultCredentialAudience.value) == leaver).delete(synchronize_session=False)
    for r in (db.query(models.VaultShareRequest)
              .filter(models.VaultShareRequest.status == "pending",
                      (models.VaultShareRequest.requested_by_email == leaver)
                      | (models.VaultShareRequest.shared_to_email == leaver)).all()):
        r.status, r.decided_at, r.decided_by = "denied", now, user["email"]
        bell_passwords.settle_request(db, r)
        out["requests"] += 1
    today, gone = now[:10], _display_name(leaver, db)
    tell: dict = {}
    for c in could_open:
        if not c.expires_at or c.expires_at > today:
            _log(db, user, "Due for Change", c.name, c.dept, c.id, detail=[
                {"field": "Expires", "from": c.expires_at or "-", "to": today},
                {"field": "Why", "from": "", "to": f"{gone} left and could open it"}])
            c.expires_at = today
        out["toChange"] += 1
        for who in {(c.owner_email or "").lower(), (c.backup_owner_email or "").lower(), *heads.get(c.id, set())} - {leaver, ""}:
            tell.setdefault(who, []).append(c.id)
    for who, ids in sorted(tell.items()):
        n = len(ids)
        # The logins ride in the action so the ask settles once each has a
        # new password (bell_checks/passwords.offboard_owed).
        _notify(db, type="vault_offboard", recipient=who, title="Passwords - Change the Logins a Leaver Could Open",
                body=(f"{gone} has left. They could open {n} login{'s' if n != 1 else ''} you look after, so "
                      f"{'it is' if n == 1 else 'they are'} due for a new password today. Change {'it' if n == 1 else 'them'} "
                      f"on the site and save the new password in Passwords."),
                ref_id=leaver, actor=user["email"], action={"view": "credvault", "sub": "attention", "creds": ids})
    if any(out[k] for k in OFFBOARD_KEYS):
        _log(db, user, "Offboarded", leaver, "-", detail=[
            {"field": k, "from": "", "to": str(out[k])} for k in OFFBOARD_KEYS if out[k]])
    return out


# ── Sharing / approvals / grants ─────────────────────────────────────────────
MAX_SHARE_MS = 180 * 86400000       # a custom range may run months (Oct 29 2026); presets stay 1h-7d


class ShareIn(BaseModel):
    recipientEmail: str = ""                 # one person (the old shape)
    recipients: list[str] = []               # several people (Oct 29 2026)
    departments: list[str] = []              # whole departments: "Name" or "companyId:Name"
    companies: list[str] = []                # everyone at these companies (11/13/2026)
    externals: list[dict] = []               # people outside Nexus: [{email, phone}] (vault_external.py)
    durationMs: int = 14400000
    durationLabel: str = "4 Hours"


@router.post("/credentials/{cred_id}/share")
def share_credential(cred_id: str, body: ShareIn, user: dict = Depends(get_current_user),
                     _otp: dict = Depends(require_vault_otp), db: Session = Depends(get_db)):
    """Owner, backup owner, department head or admin gives timed access (Neil,
    Oct 14 2026: Share is for owners; anyone else asks with .../request) - to
    one person, several people, or every active person in whole departments
    (Oct 29 2026), each for the same time. Requires a fresh SMS/Email code
    (require_vault_otp), same as reveal - sharing a secret is as sensitive as
    viewing it. Recipients still need the vault grant to open the screen."""
    c = _get_cred(cred_id, db, user)
    if c.deleted_at:
        raise HTTPException(400, "Credential is in the trash")
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can share this credential")
    _require_critical_stepup(c, user, db)
    everyone = [e for e in db.query(models.NexusEmployee).all() if e.work_email]
    # People outside Nexus (11/13/2026): any address; never someone in Nexus
    # People (they get a normal share); 7 days at most.
    nexus_emails = {(e.work_email or "").lower() for e in everyone}
    outside, seen_out = [], set()
    for x in body.externals or []:
        em = str((x or {}).get("email") or "").strip().lower()
        phone = re.sub(r"[^0-9+]", "", str((x or {}).get("phone") or ""))[:20]
        if not em:
            continue
        if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", em):
            raise HTTPException(400, f"{em} is not an email address")
        if em in nexus_emails:
            raise HTTPException(400, f"{em} is in Nexus People - add them under People instead")
        if em not in seen_out:
            seen_out.add(em)
            outside.append((em, phone))
    if len(outside) > 20:
        raise HTTPException(400, "Share with 20 people outside Nexus at most at a time")
    if outside and (body.durationMs or 0) > vault_external.MAX_MS:
        raise HTTPException(400, "A share with someone outside Nexus lasts 7 days at most")
    # The department head's OK for any share (11/13/2026, vault_head); a
    # Critical login goes outside only with a Super Administrator's.
    scopes = [_scope_of(db, c)]
    if outside and (c.tier or "Standard") == "Critical":
        scopes.append(VH.scope(c.company_id or company_of(c.owner_email or "", db), "Critical Logins"))
    _head(db, user, scopes)
    people = {(e.work_email or "").lower(): e for e in everyone}
    wanted = {(body.recipientEmail or "").lower().strip()} | {(r or "").lower().strip() for r in body.recipients}
    wanted.discard("")
    for w in wanted:
        if "@" not in w or "." not in w:
            raise HTTPException(400, "A valid recipient email address is required")
        if w not in people:
            raise HTTPException(400, "Share with someone in Nexus People")
    owner_co = company_of(c.owner_email or "", db)
    for d in body.departments:
        co, name = VA.split_dept(d)
        want = co or owner_co
        # Every row, not the dict: a person with two People records (one per
        # company) is in a department through either of them.
        members = [(e.work_email or "").lower() for e in everyone
                   if (e.department or "").strip().lower() == name.lower() and (e.status or "active").lower() == "active"
                   and not (e.deleted_at or "") and (not want or (e.company or "") == want)]
        if not members:
            raise HTTPException(400, f"Nobody active in {name} to share with")
        wanted |= set(members)
    for co in body.companies or []:
        co = (co or "").strip()
        if co and company_ok(co, company_scope(user, db)):
            wanted |= {(e.work_email or "").lower() for e in everyone if (e.company or "") == co
                       and (e.status or "active").lower() == "active" and not (e.deleted_at or "")}
    wanted -= {user["email"], (c.owner_email or "").lower()}
    if not wanted and not outside:
        raise HTTPException(400, "Pick who to share it with")
    duration_ms = max(60000, min(body.durationMs or 3600000, MAX_SHARE_MS))
    expires = (datetime.now(timezone.utc) + timedelta(milliseconds=duration_ms)).isoformat()
    now = _now()
    names = []
    for who in sorted(wanted):
        live = _active_grant(c.id, who, db)
        if live:
            live.expires_at = max(live.expires_at, expires)      # a longer share extends, never shortens
        else:
            db.add(models.VaultAccessGrant(id=str(uuid.uuid4()), cred_id=c.id, granted_to=who,
                                           granted_by=user["email"], granted_at=now, expires_at=expires))
        names.append(_display_name(who, db))
        _notify(db, type="vault_access", recipient=who,
                title="Passwords - Access Granted",
                body=f"{_display_name(user['email'], db)} shared {c.name} with you for {body.durationLabel}. Open Passwords to view it.",
                ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{c.id}"})
    if names:
        _log(db, user, "Shared", c.name, c.dept, c.id, detail=[{"field": "With", "from": "", "to": ", ".join(names[:12]) + (f" +{len(names) - 12}" if len(names) > 12 else "")},
                                                                {"field": "For", "from": "", "to": body.durationLabel or ""}])
    dev_links = _share_outside(db, user, c, outside, expires, body.durationLabel or "")
    db.commit()
    out = {"granted": len(wanted), "external": len(outside)}
    if dev_links:
        out["devLinks"] = dev_links
    return out


def _share_outside(db: Session, user: dict, c: models.VaultCredential, outside: list, expires: str, label: str) -> list:
    """One VaultExternalShare and one email per outside person. The email
    carries only the link (never the password). Returns the links themselves
    only where no email can be sent (a laptop with no Graph), for testing."""
    import html as _html
    import app_url
    dev = []
    sharer = _display_name(user["email"], db)
    for em, phone in outside:
        token, token_hash = vault_external.new_token()
        db.add(models.VaultExternalShare(id=str(uuid.uuid4()), cred_id=c.id, email=em, phone=phone, token_hash=token_hash,
                                         shared_by=user["email"], created_at=_now(), expires_at=expires))
        link = f"{app_url.app_url()}/vault-share/{token}"
        if graph_mail.graph_configured():
            try:
                graph_mail.send_mail(
                    from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[em], cc=None,
                    subject=f"{sharer} shared a login with you",
                    html=(f"<p>{_html.escape(sharer)} shared the login <b>{_html.escape(c.name)}</b> with you for {_html.escape(label or 'a limited time')}.</p>"
                          f"<p><a href=\"{link}\" style=\"display:inline-block;padding:10px 18px;background:#1f7a3a;color:#fff;border-radius:8px;text-decoration:none\">Get Password Details</a></p>"
                          f"<p>You will be asked for a one-time code we send you. The link stops working when the share ends. "
                          f"If you were not expecting this, ignore this email.</p>"
                          f"<p style='font-size:12px;color:#6b7280'>Replies to this email are not read. "
                          f"Ask {_html.escape(sharer)} directly.</p>"))
            except graph_mail.GraphMailError as e:
                print(f"[credvault] outside share email to {em} failed: {e}")
        elif not _ON_AZURE:
            print(f"[credvault] OUTSIDE SHARE STUB (Graph not configured) - link for {em}: {link}")
            dev.append({"email": em, "link": link})
    if outside:
        _log(db, user, "Shared Outside", c.name, c.dept, c.id,
             detail=[{"field": "With", "from": "", "to": ", ".join(em for em, _ in outside)}, {"field": "For", "from": "", "to": label}])
    return dev


def external_ended_alert(db: Session, share: models.VaultExternalShare, c: models.VaultCredential) -> None:
    """An outside share ended and the password it showed is still current:
    the owner, backup owner and department head change it (11/13/2026)."""
    import html as _html
    people = []
    for e in [c.owner_email, c.backup_owner_email, *sorted(VA.heads_for(db, c))]:
        e = (e or "").strip().lower()
        if e and e not in people:
            people.append(e)
    how = "was ended" if share.ended_at else "expired"
    body = (f"{c.name} ({c.dept or 'every department'}) was shared outside Nexus with {share.email}, and that share {how}. "
            f"Change the password on the site and save the new one in Passwords.")
    for who in people:
        _notify(db, type="vault_attention", recipient=who, title="Passwords - Change the Password", body=body,
                ref_id=c.id, actor=share.shared_by or c.owner_email or who, action={"view": "credvault", "sub": f"cred-{c.id}"})
    if people and graph_mail.graph_configured():
        try:
            graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=people, cc=None,
                                 subject=f"Change the Password for {c.name}", html=f"<p>{_html.escape(body)}</p>{NO_REPLIES}")
        except graph_mail.GraphMailError as e:
            print(f"[credvault] outside share ended email failed: {e}")


@router.post("/external-shares/{share_id}/end")
def end_external_share(share_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """End an outside share now (owner, backup owner, head or admin): the link
    stops working at once and the change-the-password alert follows."""
    share = db.get(models.VaultExternalShare, share_id)
    c = db.get(models.VaultCredential, share.cred_id) if share else None
    if not share or not c:
        raise HTTPException(404, "Share not found")
    _get_cred(c.id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner, department head or an admin can end this share")
    if vault_external.state(share) == "active":
        share.ended_at, share.ended_by = _now(), user["email"]
        _log(db, user, "Ended Outside Share", c.name, c.dept, c.id, detail=[{"field": "With", "from": share.email, "to": "-"}])
        db.commit()
    return {"ok": True}


@router.get("/requests")
def list_requests(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Pending requests I may decide: those addressed to me as the owner, and
    every one of them when I'm an admin (owner or admin - either - decides;
    the legacy admin-only queue has owner_email empty)."""
    q = db.query(models.VaultShareRequest).filter(models.VaultShareRequest.status == "pending")
    rows = q.all()
    out = []
    ids = {r.cred_id for r in rows}
    creds = {c.id: c for c in db.query(models.VaultCredential).filter(models.VaultCredential.id.in_(ids or {""})).all()}
    scope, cmap = _owner_company_map(db, user)
    # _may_decide's rule with the grant and the heads read once, not per row (12/01/2026).
    me = user["email"]
    full = _module_level(me, "credvault", db) >= _MODULE_LEVEL_RANK["full"]
    heads = VA.heads_map(db, list(creds.values()))

    def may(r, c) -> bool:
        if _is_admin(user) or r.owner_email == me:
            return True
        return bool(c) and (full or me in {(c.owner_email or "").lower(), (c.backup_owner_email or "").lower()}
                            or me in heads.get(c.id, set()))
    for r in rows:
        c = creds.get(r.cred_id)
        if not may(r, c):
            continue
        if c and not _in_company(c, scope, cmap):
            continue
        out.append({
            "id": r.id, "credId": r.cred_id, "cred": c.name if c else "(deleted)",
            "dept": c.dept if c else "-",
            "requestedBy": _display_name(r.requested_by_email, db),
            "requestedByEmail": r.requested_by_email,
            "sharedToEmail": r.shared_to_email,
            "ownerEmail": r.owner_email,
            "duration": duration_label(r.duration_ms or 3600000),
            "durationMs": r.duration_ms or 3600000,
            "ts": _ms(r.created_at),
        })
    out.sort(key=lambda x: -x["ts"])
    return out


def _may_decide(r: models.VaultShareRequest, c, user: dict, db: Session) -> bool:
    """Owner or admin (Neil: "either") - and the backup owner, who stands in for
    the owner everywhere else in this file. Legacy admin-queue rows (no owner)
    and rows whose credential is gone: owner_email match or admin."""
    if _is_admin(user) or r.owner_email == user["email"]:
        return True
    return bool(c) and _can_modify(c, user, db)


def _decide_request(req_id: str, user: dict, db: Session) -> models.VaultShareRequest:
    r = db.get(models.VaultShareRequest, req_id)
    if not r or r.status != "pending":
        raise HTTPException(404, "Request not found or already decided")
    c = db.get(models.VaultCredential, r.cred_id)
    if c is not None:
        _get_cred(c.id, db, user)       # 404 across the company wall
    if not _may_decide(r, c, user, db):
        raise HTTPException(403, "Only the credential's owner, backup owner or an admin can decide this")
    return r


@router.post("/requests/{req_id}/approve")
def approve_request(req_id: str, user: dict = Depends(get_current_user),
                    _otp: dict = Depends(require_vault_otp), db: Session = Depends(get_db)):
    """Approving gives a password away like Share does, so it asks for the same
    code and step-up (12/01/2026: only the screen asked before)."""
    r = _decide_request(req_id, user, db)
    c = _get_cred(r.cred_id, db)
    if c.deleted_at:
        raise HTTPException(400, "This login is in the trash - restore it before giving access")
    _require_critical_stepup(c, user, db)
    recipient = (r.shared_to_email or r.requested_by_email or "").lower()
    duration_ms = r.duration_ms or 3600000
    expires = (datetime.now(timezone.utc) + timedelta(milliseconds=duration_ms)).isoformat()
    db.add(models.VaultAccessGrant(
        id=str(uuid.uuid4()), cred_id=c.id, granted_to=recipient,
        granted_by=user["email"], granted_at=_now(), expires_at=expires,
    ))
    r.status = "approved"
    r.decided_at = _now()
    r.decided_by = user["email"]
    bell_passwords.settle_request(db, r)        # every approver's ask; the requester's news below stays
    _log(db, user, "Shared", c.name, c.dept, c.id, detail=[{"field": "With", "from": "", "to": recipient},
                                                            {"field": "For", "from": "", "to": duration_label(duration_ms)}])
    _notify(db, type="vault_access", recipient=recipient,
            title="Passwords - Access Approved",
            body=f"{_display_name(user['email'], db)} approved {duration_label(duration_ms)} of access to {c.name}. Open Passwords to view it.",
            ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{c.id}"})
    db.commit()
    return {"ok": True}


@router.post("/requests/{req_id}/deny")
def deny_request(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _decide_request(req_id, user, db)
    c = db.get(models.VaultCredential, r.cred_id)
    r.status = "denied"
    r.decided_at = _now()
    r.decided_by = user["email"]
    bell_passwords.settle_request(db, r)
    _log(db, user, "Denied", c.name if c else "(deleted)", c.dept if c else "-", r.cred_id)
    if c and r.requested_by_email:
        _notify(db, type="vault_access", recipient=r.requested_by_email,
                title="Passwords - Access Declined",
                body=f"{_display_name(user['email'], db)} declined your request for {c.name} ({c.dept}).",
                ref_id=c.id, actor=user["email"], action={"view": "credvault", "sub": f"cred-{c.id}"})
    db.commit()
    return {"ok": True}


@router.get("/credentials/{cred_id}/access")
def credential_access(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Who can open this credential right now - for the drawer's Access
    section. Owners, backup owners and admins see the live grants with their
    expiry; everyone else just gets the owners."""
    c = _get_cred(cred_id, db, user)
    out = {"owner": c.owner_email or "", "backupOwner": c.backup_owner_email or "",
           "dept": c.dept or "", "tier": c.tier or "Standard", "grants": [], "pending": [],
           "heads": sorted(VA.heads_for(db, c)), "headRoles": VA.heads_map(db, [c], roles=True).get(c.id, {}),
           "audiences": VA.labels(db, VA.rows_for(db, [c.id]).get(c.id, []))}
    if not _can_modify(c, user, db):
        return out
    now = _now()
    out["externals"] = [{"id": x.id, "email": x.email, "until": _ms(x.expires_at), "views": x.views or 0,
                         "opened": bool(x.first_opened_at), "state": vault_external.state(x, now)}
                        for x in db.query(models.VaultExternalShare).filter(models.VaultExternalShare.cred_id == c.id)
                        .order_by(models.VaultExternalShare.created_at.desc()).all()]
    for g in (db.query(models.VaultAccessGrant)
              .filter(models.VaultAccessGrant.cred_id == c.id, models.VaultAccessGrant.expires_at > now)
              .order_by(models.VaultAccessGrant.expires_at).all()):
        out["grants"].append({"id": g.id, "email": g.granted_to, "name": _display_name(g.granted_to, db),
                              "grantedBy": _display_name(g.granted_by, db),
                              "grantedAt": _ms(g.granted_at), "expiresAt": _ms(g.expires_at)})
    for r in (db.query(models.VaultShareRequest)
              .filter(models.VaultShareRequest.cred_id == c.id, models.VaultShareRequest.status == "pending").all()):
        out["pending"].append({"id": r.id, "email": r.shared_to_email or r.requested_by_email,
                               "name": _display_name(r.shared_to_email or r.requested_by_email, db),
                               "duration": duration_label(r.duration_ms or 3600000), "ts": _ms(r.created_at)})
    return out


@router.post("/credentials/{cred_id}/access-reviewed")
def access_reviewed(cred_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Still Right (vault_review, Neil 12/01/2026): whoever manages the login
    says who can open it is still right, for another year. A change instead
    is the login's own Edit and Share."""
    c = _get_cred(cred_id, db, user)
    if c.deleted_at:
        raise HTTPException(400, "Credential is in the trash")
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can check who can open this login")
    c.access_reviewed_at = _now()
    _log(db, user, "Reviewed Access", c.name, c.dept, c.id)
    db.commit()
    # The reviewer's rolled-up bell says one fewer now, not tomorrow.
    who = vault_review.reviewer(c)
    if who and vault_review.upsert_bell(db, who, vault_review.due_for(db, who), create=False):
        db.commit()
    return {"ok": True, "reviewedAt": _ms(c.access_reviewed_at)}


@router.delete("/grants/{grant_id}")
def revoke_grant(grant_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """End someone's shared access early - owner, backup owner or admin."""
    g = db.get(models.VaultAccessGrant, grant_id)
    if not g:
        raise HTTPException(404, "Grant not found")
    c = _get_cred(g.cred_id, db, user)
    if not _can_modify(c, user, db):
        raise HTTPException(403, "Only the owner, backup owner or an admin can end this access")
    g.expires_at = _now()
    _log(db, user, "Revoked", c.name, c.dept, c.id, detail=[{"field": "Person", "from": "", "to": g.granted_to}])
    db.commit()
    return {"ok": True}


# ── Activity log ──────────────────────────────────────────────────────────────
@router.get("/logs")
def list_logs(credId: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The activity log, newest first (`credId` = one login's history, for its
    sheet). A Personal Vault row (loc PERSONAL_LOG_MARK)
    is shown to its actor only - the names of someone's private credentials
    are nobody else's business, admins included (Oct 14 2026: they used to be
    listed for every grant holder). Company walls: a row follows its
    credential's owner, or the actor when it has no credential."""
    return [{
        "id": r.id, "actor": r.actor_name or r.actor_email, "actorEmail": r.actor_email,
        "action": r.action, "cred": r.cred_name, "credId": r.cred_id,
        "dept": r.dept or "-", "loc": r.loc or "", "detail": r.detail,
        "ip": r.ip or "", "userAgent": r.user_agent or "",
        "ts": _ms(r.created_at),
    } for r in _visible_logs(db, user, credId)]


def _month_window(start: str, end: str) -> tuple:
    """A month of ISO days as (since, until) UTC instants of the company's own
    midnights (Pacific): the log is stored in UTC, and the audit file prints
    Pacific times, so a month is the month the company lived."""
    def at(day: str) -> str:
        return datetime.fromisoformat(day).replace(tzinfo=company_time.PACIFIC).astimezone(timezone.utc).isoformat()
    return at(start), at(end)


def _visible_logs(db: Session, user: dict, cred_id: str = "", since: str = "", until: str = "", limit: int | None = 500) -> list:
    """The log rows the caller may read, newest first (list_logs' rule).
    `since` / `until` bound created_at (ISO, until exclusive)."""
    scope, cmap = _owner_company_map(db, user)
    creds = db.query(models.VaultCredential).all()
    owners = {c.id: (c.owner_email or "").lower() for c in creds} if scope is not None else {}
    # Oct 29 2026: an employee used to see every reveal in the company - who
    # opened the bank portal, and when. Now: admins and Full grants see
    # everything on their side of the wall; everyone else sees their own
    # actions and every action on a credential they manage (owner, backup
    # owner, department head).
    me = user["email"]
    if _is_admin(user) or _module_level(me, "credvault", db) >= _MODULE_LEVEL_RANK["full"]:
        managed = None
    else:
        heads = VA.heads_map(db, creds)
        managed = {c.id for c in creds if _can_modify(c, user) or me in heads.get(c.id, set())}
    # Filtered in the query, then capped (12/01/2026): the cap used to come
    # first, across everyone, so a login's own history was cut short.
    L = models.VaultAccessLog
    q = db.query(L).filter((func.coalesce(L.loc, "") != PERSONAL_LOG_MARK) | (L.actor_email == me))
    if managed is not None:
        q = q.filter((L.actor_email == me) | L.cred_id.in_(managed or {""}))
    if cred_id:
        q = q.filter(L.cred_id == cred_id)
    if since:
        q = q.filter(L.created_at >= since)
    if until:
        q = q.filter(L.created_at < until)
    q = q.order_by(L.created_at.desc())
    out = []
    for r in (q.limit(limit) if limit else q).all():
        if r.loc == PERSONAL_LOG_MARK and r.actor_email != user["email"]:
            continue
        if managed is not None and r.actor_email != user["email"] and r.cred_id not in managed:
            continue
        if scope is not None:
            who = owners.get(r.cred_id) if r.cred_id and r.cred_id in owners else (r.actor_email or "").lower()
            if not company_ok(cmap.get(who, ""), scope):
                continue
        out.append(r)
    return out


@router.get("/summary")
def activity_summary(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What happened this month and last, as counts (vault_monthly.summary) over
    the log rows the caller may read - the sentence on Activity and the
    Summary sheet of Export for an Audit."""
    today = datetime.now(company_time.PACIFIC).date()
    out = []
    for start, end, label in (vault_monthly.month_of(today), vault_monthly.month_before(today)):
        since, until = _month_window(start, end)
        rows = _visible_logs(db, user, since=since, until=until, limit=None)
        s = vault_monthly.summary(rows)
        out.append({"month": start[:7], "label": label, "words": vault_monthly.words(s), **s})
    return {"months": out}


# ── SMS / Email OTP - gates company reveal/share (see require_vault_otp) ─────
class OtpRequestIn(BaseModel):
    channel: str = "email"   # sms | email


class OtpVerifyIn(BaseModel):
    challengeId: str = ""
    code: str = ""


@router.get("/otp/targets")
def otp_targets(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Which channels are available for THIS user, with masked destinations,
    so the frontend can show "Text •••• 4821" instead of asking blind."""
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == user["email"]).first()
    phone = ((emp.phone if emp else "") or "").strip()
    return {
        "email": {"available": True, "masked": _mask_email(user["email"])},
        "sms": {"available": bool(phone), "masked": _mask_phone(phone) if phone else ""},
    }


@router.get("/otp/status")
def otp_status(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Is my identity check still good, and until when - the header's
    "Verified until 2:45 PM" chip, so nobody wonders whether the next reveal
    will ask for a code."""
    row = (db.query(models.VaultOtpSession)
           .filter(models.VaultOtpSession.email == user["email"], models.VaultOtpSession.purpose == "reveal_share",
                   models.VaultOtpSession.expires_at > _now())
           .order_by(models.VaultOtpSession.expires_at.desc()).first())
    return {"verified": bool(row), "until": _ms(row.expires_at) if row else None,
            "windowSec": _otp_ttl(db)}


@router.post("/otp/request")
def otp_request(body: OtpRequestIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    channel = body.channel if body.channel in ("sms", "email") else "email"
    return _create_otp_challenge(db, user["email"], "reveal_share", channel)


@router.post("/otp/verify")
def otp_verify(body: OtpVerifyIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    ch = _consume_otp_challenge(db, body.challengeId, user["email"], "reveal_share", body.code)
    ttl = _otp_ttl(db)
    sess = models.VaultOtpSession(
        id=str(uuid.uuid4()), email=user["email"], purpose=ch.purpose, channel=ch.channel,
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=ttl)).isoformat(),
        created_at=_now(),
    )
    db.add(sess)
    db.commit()
    return {"ok": True, "expiresInSec": ttl}


# ── A passkey in place of the code (Neil, 12/11/2026, vault_passkey.py) ─────
# The fingerprint / face / device PIN check answers "is it you?" in a second;
# the server checks its signature and opens the same window a code does.
# Adding one needs a verified code first; the code stays as the other way in.
import vault_passkey as VP


class PasskeySiteIn(BaseModel):
    origin: str = ""          # the page's own address (window.location.origin)


class PasskeyAddIn(BaseModel):
    challengeId: str = ""
    credential: dict = {}
    label: str = ""


class PasskeyCheckIn(BaseModel):
    challengeId: str = ""
    credential: dict = {}


@router.get("/passkey/list")
def passkey_list(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return {"passkeys": [VP.to_dict(p) for p in VP.mine(db, user["email"])]}


@router.post("/passkey/add/options")
def passkey_add_options(body: PasskeySiteIn, user: dict = Depends(require_vault_otp), db: Session = Depends(get_db)):
    return VP.add_options(db, user["email"], _display_name(user["email"], db), body.origin)


@router.post("/passkey/add/verify")
def passkey_add_verify(body: PasskeyAddIn, user: dict = Depends(require_vault_otp), db: Session = Depends(get_db)):
    p = VP.add_verify(db, user["email"], body.challengeId, body.credential or {}, body.label)
    _log(db, user, "passkey_added", p.label, detail={"site": p.rp_id})
    db.commit()
    return {"ok": True, "passkey": VP.to_dict(p)}


@router.delete("/passkey/{passkey_id}")
def passkey_remove(passkey_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    p = db.get(models.VaultGatePasskey, passkey_id)
    if not p or p.email != user["email"]:
        raise HTTPException(404, "Not found")
    _log(db, user, "passkey_removed", p.label, detail={"site": p.rp_id})
    db.delete(p)
    db.commit()
    return {"ok": True}


@router.post("/passkey/check/options")
def passkey_check_options(body: PasskeySiteIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return VP.check_options(db, user["email"], body.origin)


@router.post("/passkey/check/verify")
def passkey_check_verify(body: PasskeyCheckIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    VP.check_verify(db, user["email"], body.challengeId, body.credential or {})
    ttl = _otp_ttl(db)
    db.add(models.VaultOtpSession(
        id=str(uuid.uuid4()), email=user["email"], purpose="reveal_share", channel="passkey",
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=ttl)).isoformat(),
        created_at=_now()))
    db.commit()
    return {"ok": True, "expiresInSec": ttl}


# ── The department head's code (vault_head, 11/13/2026) ──────────────────────
class HeadCodeIn(BaseModel):
    companyId: str = ""
    dept: str = ""
    action: str = ""          # what the person is doing, for the head's message ("add Stripe")


@router.post("/head-code/request")
def head_code_request(body: HeadCodeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Send a code to the head (and backup head) of a department - never to the
    person asking. They pass it on if they agree; /head-code/verify opens the
    window. Same cooldown and lifetime as the vault's own codes."""
    sc = VH.scope(body.companyId, body.dept)
    if VH.exempt(db, user, sc):
        return {"exempt": True}
    who, fallback = VH.approvers(db, sc)
    if not who:
        raise HTTPException(400, "Nobody can approve this yet - ask HR to set the department's head under Settings > Companies.")
    purpose = VH.purpose(sc)
    _hourly_cap(db, user["email"], purpose)
    recent = (db.query(models.VaultOtpChallenge)
              .filter(models.VaultOtpChallenge.email == user["email"], models.VaultOtpChallenge.purpose == purpose,
                      models.VaultOtpChallenge.consumed_at == "")
              .order_by(models.VaultOtpChallenge.created_at.desc()).first())
    if recent and _seconds_since(recent.created_at) < OTP_RESEND_COOLDOWN_SEC:
        raise HTTPException(429, f"Please wait {max(1, int(OTP_RESEND_COOLDOWN_SEC - _seconds_since(recent.created_at)))}s before asking again.")
    code, cid = _gen_otp_code(), str(uuid.uuid4())
    import html as _html
    asker = _display_name(user["email"], db)
    what = (body.action or "change a login").strip()[:120]
    where = f"{sc[1] or 'every department'}{' at ' + _company_name(db, sc[0]) if sc[0] else ''}"
    # The code goes by email only (12/01/2026): every named bell is also a
    # phone push, and a code does not belong on a lock screen.
    text = (f"{asker} wants to {what} in {where}. If you agree, pass on the code we emailed you. "
            f"It works for {OTP_CODE_TTL_SEC // 60} minutes. Ignore this if you do not.")
    for head in who:
        _notify(db, type="vault_head_code", recipient=head, title="Passwords - Code Requested", body=text,
                ref_id=bell_passwords.HEAD_CODE + cid, actor=user["email"], action={"view": "credvault", "sub": "activity"})
    dev_code = ""
    if graph_mail.graph_configured():
        e_asker, e_what, e_where = _html.escape(asker), _html.escape(what), _html.escape(where)
        try:
            graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=who, cc=None,
                                 subject=f"Passwords - {asker} Asks for Your Code",
                                 html=(f"<p>{e_asker} wants to {e_what} in {e_where}.</p>"
                                       f"<p>If you agree, give them this code:</p>"
                                       f"<p style='font-size:28px;font-weight:700;letter-spacing:6px'>{code}</p>"
                                       f"<p>It works for {OTP_CODE_TTL_SEC // 60} minutes. If you do not agree, ignore this email.</p>{NO_REPLIES}"))
        except graph_mail.GraphMailError as e:
            print(f"[credvault] head code email failed: {e}")
            raise HTTPException(502, "Could not email the code to the department head - try again in a minute.")
    elif _ON_AZURE:
        raise HTTPException(503, "Email isn't configured on this deployment yet, so the head's code cannot be sent.")
    else:
        print(f"[credvault] HEAD CODE STUB (Graph not configured) - code for {user['email']} in {where}: {code}")
        dev_code = code
    db.add(models.VaultOtpChallenge(
        id=cid, email=user["email"], purpose=purpose, channel="head", target=",".join(who),
        code_hash=_hash_otp_code(cid, code), attempts=0, consumed_at="",
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=OTP_CODE_TTL_SEC)).isoformat(), created_at=_now()))
    db.commit()
    out = {"challengeId": cid, "sentTo": [_display_name(e, db) for e in who], "fallback": fallback, "expiresInSec": OTP_CODE_TTL_SEC}
    if dev_code:
        out["devCode"] = dev_code
    return out


class HeadVerifyIn(BaseModel):
    challengeId: str = ""
    code: str = ""
    companyId: str = ""
    dept: str = ""


@router.post("/head-code/verify")
def head_code_verify(body: HeadVerifyIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    sc = VH.scope(body.companyId, body.dept)
    ch = _consume_otp_challenge(db, body.challengeId, user["email"], VH.purpose(sc), body.code)
    bell_passwords.settle_head_code(db, ch.id)      # the code is used: every head's ask
    ttl = VH.open_window(db, user["email"], sc, str(uuid.uuid4()))
    _log(db, user, "Head Approved", f"Changes in {sc[1] or 'every department'}", sc[1], "",
         detail=[{"field": "Code From", "from": "", "to": ", ".join(_display_name(e, db) for e in (ch.target or "").split(",") if e)}])
    db.commit()
    return {"ok": True, "expiresInSec": ttl}


# ── Import template (11/13/2026): Company and Department are dropdowns ────────
@router.get("/import-template")
def import_template(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """An .xlsx with the import columns, where Company lists only the caller's
    companies and Department only the departments of the company picked on
    that row (a dependent dropdown), plus Type and Tier lists - so a sheet
    cannot name a company or department that does not exist."""
    from fastapi.responses import Response
    import vault_template
    opts = VA.options(db, company_scope(user, db))
    # Only the departments the person may file under (_dept_reach), and their companies.
    reach = _dept_reach(db, user)
    if reach is not None:
        opts["departments"] = [d for d in opts["departments"] if _in_reach(reach, d["companyId"], d["name"])]
        opts["companies"] = [c for c in opts["companies"] if any(d["companyId"] == c["id"] for d in opts["departments"])]
    data = vault_template.build(opts["companies"], opts["departments"], TYPES, TIERS)
    return Response(content=data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": 'attachment; filename="credentials-import-template.xlsx"'})


# ── Personal vault (strictly owner-scoped - no admin bypass) ─────────────────
# 12 characters (12/01/2026; 10 since Oct 29 2026, 6 before): the password is
# tried online, and the lock routes sit on the tight per-IP limit
# (middleware_hardening SENSITIVE_PREFIXES) - an existing shorter one keeps working.
PERSONAL_MIN_LEN = 12

# Encrypted in the browser (Neil, 12/01/2026: "Yes, with a recovery key").
# The browser makes a random AES-GCM vault key and wraps it twice - by a key
# derived from the Personal Vault password and by one derived from a one-time
# recovery key (credvault/personalCrypto.js). The server keeps only salts, the
# iteration count, the wrapped keys and HASHES of two verifiers (a separate
# derivation of the password / recovery key, never the bits that unwrap), and
# each entry as one AES-GCM blob. Nobody here can read a converted entry, and
# there is no server-side decrypt path for one - never add one. An entry still
# under the old server key (no blob) is "legacy": the first unlock after the
# release hands it to the browser once (GET /personal/convert) and the browser
# sends back every one of them sealed (POST /personal/convert, all or nothing).
PERSONAL_MIN_ITER = 600_000
_B64 = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
KEYS_GARBLED = "Your Personal Vault keys did not arrive whole - try again."


class PersonalAuthIn(BaseModel):
    password: str = ""      # a vault not yet encrypted in the browser: the old check, once, then it converts
    verifier: str = ""      # an encrypted vault: the password's verifier - never the password


class VaultKeysIn(BaseModel):
    v: int = 1
    iter: int = 0
    pwSalt: str = ""
    pwWrapped: str = ""
    rkSalt: str = ""
    rkWrapped: str = ""


class PersonalVaultIn(BaseModel):
    """A new vault made in the browser - setup, conversion, start over."""
    verifier: str = ""
    recoveryVerifier: str = ""
    keys: VaultKeysIn | None = None


class PersonalResetIn(PersonalVaultIn):
    challengeId: str = ""
    code: str = ""
    newPassword: str = ""   # a vault not yet encrypted: the old reset; an encrypted one starts over (the fields above)


class PersonalRecoverIn(BaseModel):
    recoveryVerifier: str = ""
    verifier: str = ""      # with pwSalt / pwWrapped: the new password's wrap of the same vault key
    pwSalt: str = ""
    pwWrapped: str = ""


class SealedEntry(BaseModel):
    id: str = ""
    blob: str = ""


class PersonalConvertIn(PersonalVaultIn):
    entries: list[SealedEntry] = []


def _b64(v: str, lo: int = 16, hi: int = 512) -> str:
    v = (v or "").strip()
    if not (lo <= len(v) <= hi) or not _B64.match(v):
        raise HTTPException(400, KEYS_GARBLED)
    return v


def _blob(v: str) -> str:
    return _b64(v, 24, 64_000)


def _encrypted(auth) -> bool:
    return bool(auth and auth.vault_keys)


def _new_vault(body: PersonalVaultIn) -> dict:
    """Checks a new vault's material and returns the columns it sets. Raises
    before anything is written."""
    k = body.keys
    if not k or k.v != 1 or k.iter < PERSONAL_MIN_ITER:
        raise HTTPException(400, KEYS_GARBLED)
    return {
        "vault_keys": {"v": 1, "iter": k.iter, "pwSalt": _b64(k.pwSalt), "pwWrapped": _b64(k.pwWrapped),
                       "rkSalt": _b64(k.rkSalt), "rkWrapped": _b64(k.rkWrapped)},
        "password_hash": _hash_password(_b64(body.verifier, 40, 64)),
        "recovery_hash": _hash_password(_b64(body.recoveryVerifier, 40, 64)),
        "passkeys": [],     # a passkey wraps the OLD vault key - a new vault starts with none
    }


def _set(row, cols: dict) -> None:
    for k, v in cols.items():
        setattr(row, k, v)
    row.updated_at = _now()


def _legacy(db: Session, email: str) -> list:
    """The person's entries still under the server key, waiting to convert."""
    return (db.query(models.VaultPersonalCredential)
            .filter(models.VaultPersonalCredential.owner_email == email,
                    func.coalesce(models.VaultPersonalCredential.blob, "") == "").all())


def _seal_row(row, blob: str) -> None:
    """A row becomes one blob; every readable column is cleared."""
    row.blob = blob
    row.name = row.username = row.type = row.note = row.url = row.secret_enc = row.strength = ""


def _sealed_body(body) -> str:
    """An encrypted vault takes a blob and nothing readable beside it."""
    if body.name or body.username or body.secret or body.note or body.url:
        raise HTTPException(400, "Your Personal Vault is encrypted in this browser - reload the page and try again.")
    return _blob(body.blob)


def _unlocked(db: Session, email: str, auth) -> dict:
    """The answer every unlock gives: the window, whether the vault is
    encrypted, and how many entries still wait to convert."""
    ttl = _open_personal_unlock(db, email)
    return {"ok": True, "expiresInSec": ttl, "encrypted": _encrypted(auth), "convert": len(_legacy(db, email))}


def _open_personal_unlock(db: Session, email: str) -> int:
    """Opens the unlock window and returns its length in seconds."""
    ttl = _personal_ttl(db)
    db.add(models.VaultPersonalUnlockSession(
        id=str(uuid.uuid4()), email=email,
        expires_at=(datetime.now(timezone.utc) + timedelta(seconds=ttl)).isoformat(),
        created_at=_now(),
    ))
    return ttl


@router.get("/personal/lock/status")
def personal_lock_status(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Salts and the iteration count are not secret; the wrapped key is handed
    out only after the verifier matches (verify), so a stolen Nexus session
    cannot take it away to guess the password offline."""
    row = db.get(models.VaultPersonalAuth, user["email"])
    out = {"hasPassword": bool(row and row.password_hash), "encrypted": _encrypted(row)}
    if out["encrypted"]:
        k = row.vault_keys
        out.update(iter=k["iter"], pwSalt=k["pwSalt"], rkSalt=k["rkSalt"])
        # Ids and salts only - a passkey's wrapped key also waits for its verifier.
        out["passkeys"] = [{"id": p["id"], "salt": p["salt"], "label": p.get("label", ""),
                            "createdAt": p.get("createdAt", ""), "lastUsed": p.get("lastUsed", "")} for p in _passkeys(row)]
    return out


@router.post("/personal/lock/setup")
def personal_lock_setup(body: PersonalVaultIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """First-time setup only, made in the browser - no OTP needed, the user is
    already signed into Nexus. A forgotten password goes through the recovery
    key or /personal/lock/reset."""
    row = db.get(models.VaultPersonalAuth, user["email"])
    if row and row.password_hash:
        raise HTTPException(400, "A Personal Vault password is already set - use Forgot Password to reset it.")
    cols = _new_vault(body)
    if not row:
        row = models.VaultPersonalAuth(email=user["email"])
        db.add(row)
    _set(row, cols)
    out = _unlocked(db, user["email"], row)
    db.commit()
    return out


@router.post("/personal/lock/verify")
def personal_lock_verify(body: PersonalAuthIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.get(models.VaultPersonalAuth, user["email"])
    if not row or not row.password_hash:
        raise HTTPException(400, "No Personal Vault password set yet")
    enc = _encrypted(row)
    if not _verify_password((body.verifier if enc else body.password) or "", row.password_hash):
        # 400, never 401: the app reads a 401 as a dead sign-in (11/26/2026).
        raise HTTPException(400, "Incorrect password")
    out = _unlocked(db, user["email"], row)
    if enc:
        out["pwWrapped"] = row.vault_keys["pwWrapped"]
    db.commit()
    return out


@router.post("/personal/lock/recover")
def personal_lock_recover(body: PersonalRecoverIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Forgot the password, has the recovery key: the recovery verifier gets
    the vault key wrapped by the recovery key; the browser unwraps it and
    sends it back wrapped under a new password (verifier + pwSalt + pwWrapped,
    the recovery verifier again). The entries are untouched."""
    row = db.get(models.VaultPersonalAuth, user["email"])
    if not _encrypted(row) or not row.recovery_hash:
        raise HTTPException(400, "Your Personal Vault has no recovery key yet.")
    if not _verify_password(body.recoveryVerifier or "", row.recovery_hash):
        raise HTTPException(400, "That recovery key does not match.")
    if not body.verifier:
        return {"rkWrapped": row.vault_keys["rkWrapped"]}
    keys = {**row.vault_keys, "pwSalt": _b64(body.pwSalt), "pwWrapped": _b64(body.pwWrapped)}
    # A new password drops every passkey: one planted by whoever knew the old
    # password would otherwise outlive the reset (same vault key). The owner
    # adds theirs again after one password unlock.
    _set(row, {"vault_keys": keys, "password_hash": _hash_password(_b64(body.verifier, 40, 64)), "passkeys": []})
    out = _unlocked(db, user["email"], row)
    db.commit()
    return out


# ── Passkey unlock (Pranshu, 12/03/2026) ─────────────────────────────────────
# The same scheme as the password, with a passkey's PRF output (WebAuthn's
# "prf" extension, personalCrypto.js) in place of PBKDF2: HKDF splits it into
# a wrapping key that never leaves the browser and a VERIFIER. Per passkey the
# server keeps its credential id, PRF salt, the vault key wrapped under it and
# a HASH of the verifier, and hands the wrapped key out only after the verifier
# matches. Adding one takes the PASSWORD's verifier as well, so a stolen
# Nexus session cannot plant a passkey of its own. The password and recovery
# key are unchanged; a new vault (start over) drops every passkey.
PASSKEY_MAX = 10
_B64URL = re.compile(r"^[A-Za-z0-9_-]+$")


class PasskeyUnlockIn(BaseModel):
    id: str = ""
    verifier: str = ""


class PasskeyAddIn(PasskeyUnlockIn):
    salt: str = ""
    wrapped: str = ""
    label: str = ""
    pwVerifier: str = ""


def _passkeys(auth) -> list:
    return list((auth.passkeys if auth else None) or [])


def _auth_for_update(db: Session, email: str):
    """The row locked: unlock, add and remove each rewrite the whole passkeys
    list, and two at once would otherwise drop or bring back an entry."""
    return db.query(models.VaultPersonalAuth).filter(models.VaultPersonalAuth.email == email).with_for_update().first()


def _cred_id(v: str) -> str:
    v = (v or "").strip()
    if not (16 <= len(v) <= 1400) or not _B64URL.match(v):
        raise HTTPException(400, KEYS_GARBLED)
    return v


@router.post("/personal/lock/passkey")
def personal_lock_passkey(body: PasskeyUnlockIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _auth_for_update(db, user["email"])
    pk = next((p for p in _passkeys(row) if p["id"] == body.id), None) if _encrypted(row) else None
    if not pk or not _verify_password(body.verifier or "", pk["hash"]):
        raise HTTPException(400, "That passkey did not open your Personal Vault - use your password.")
    row.passkeys = [{**p, "lastUsed": _now()} if p["id"] == pk["id"] else p for p in _passkeys(row)]
    out = _unlocked(db, user["email"], row)
    out["pkWrapped"] = pk["wrapped"]
    db.commit()
    return out


@router.post("/personal/lock/passkeys")
def personal_passkey_add(body: PasskeyAddIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _auth_for_update(db, user["email"])
    if not _encrypted(row):
        raise HTTPException(400, "Unlock your Personal Vault once with its password first.")
    if not _verify_password(body.pwVerifier or "", row.password_hash):
        raise HTTPException(400, "Incorrect password")
    cid = _cred_id(body.id)
    keep = [p for p in _passkeys(row) if p["id"] != cid]
    if len(keep) >= PASSKEY_MAX:
        raise HTTPException(400, f"A Personal Vault takes {PASSKEY_MAX} passkeys at most - remove one first.")
    label = (body.label or "").strip()[:60] or "Passkey"
    row.passkeys = keep + [{"id": cid, "salt": _b64(body.salt), "wrapped": _b64(body.wrapped),
                            "hash": _hash_password(_b64(body.verifier, 40, 64)), "label": label,
                            "createdAt": _now(), "lastUsed": ""}]
    row.updated_at = _now()
    _log(db, user, "Added", f"Personal Vault passkey - {label}", PERSONAL_DEPT, loc=PERSONAL_LOG_MARK)
    db.commit()
    return {"ok": True}


@router.delete("/personal/lock/passkeys/{pk_id}")
def personal_passkey_remove(pk_id: str, user: dict = Depends(get_current_user),
                            _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    row = _auth_for_update(db, user["email"])
    gone = next((p for p in _passkeys(row) if p["id"] == pk_id), None)
    if not gone:
        raise HTTPException(404, "Not found")
    row.passkeys = [p for p in _passkeys(row) if p["id"] != pk_id]
    row.updated_at = _now()
    _log(db, user, "Removed", f"Personal Vault passkey - {gone.get('label') or 'Passkey'}", PERSONAL_DEPT, loc=PERSONAL_LOG_MARK)
    db.commit()
    return {"ok": True}


@router.post("/personal/lock/forgot")
def personal_lock_forgot(body: OtpRequestIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.get(models.VaultPersonalAuth, user["email"])
    if not row or not row.password_hash:
        raise HTTPException(400, "No Personal Vault password set yet - nothing to reset")
    channel = body.channel if body.channel in ("sms", "email") else "email"
    return _create_otp_challenge(db, user["email"], "personal_reset", channel)


@router.post("/personal/lock/reset")
def personal_lock_reset(body: PersonalResetIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """After the SMS / email code. A vault not yet encrypted in the browser
    gets a new password as before (the server can still read it). An
    encrypted one can only START OVER: nobody can open its entries without
    the password or the recovery key, so every one of them is deleted and the
    new vault the browser made takes its place."""
    row = db.get(models.VaultPersonalAuth, user["email"])
    if _encrypted(row):
        cols = _new_vault(body)
    elif len((body.newPassword or "").strip()) < PERSONAL_MIN_LEN:
        raise HTTPException(400, f"Password must be at least {PERSONAL_MIN_LEN} characters")
    else:
        cols = {"password_hash": _hash_password(body.newPassword.strip())}
    _consume_otp_challenge(db, body.challengeId, user["email"], "personal_reset", body.code)
    if not row:
        row = models.VaultPersonalAuth(email=user["email"])
        db.add(row)
    if _encrypted(row):
        gone = (db.query(models.VaultPersonalCredential)
                .filter(models.VaultPersonalCredential.owner_email == user["email"])
                .delete(synchronize_session=False))
        _log(db, user, "Removed", f"Personal Vault started over - {gone} login{'' if gone == 1 else 's'} deleted",
             PERSONAL_DEPT, loc=PERSONAL_LOG_MARK)
    _set(row, cols)
    out = _unlocked(db, user["email"], row)
    db.commit()
    return out


class PersonalIn(BaseModel):
    name: str = ""
    username: str = ""
    secret: str = ""
    type: str = "Password"
    note: str = ""
    url: str = ""
    blob: str = ""          # an encrypted vault: the whole entry, sealed in the browser - and nothing else


# Every personal route is behind the unlock (12/01/2026): the list carried
# names, usernames, links and notes - recovery codes live there - to anyone
# holding the session.
@router.get("/personal")
def list_personal(user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    rows = (db.query(models.VaultPersonalCredential)
            .filter(models.VaultPersonalCredential.owner_email == user["email"])
            .order_by(models.VaultPersonalCredential.created_at.desc())
            .all())
    return [{"id": r.id, "blob": r.blob, "createdAt": _ms(r.created_at)} if r.blob else {
        "id": r.id, "name": r.name, "username": r.username or "-",
        "type": r.type or "Password", "note": r.note or "", "url": r.url or "",
        "strength": r.strength or "strong", "createdAt": _ms(r.created_at),
    } for r in rows]


@router.get("/personal/convert")
def personal_convert_source(user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    """The entries still under the server key, read ONE last time so the
    browser can seal them. Empty once they are converted."""
    return [{"id": r.id, "name": r.name, "username": "" if r.username == "-" else r.username or "",
             "type": r.type or "Password", "note": r.note or "", "url": r.url or "",
             "secret": _dec(r.secret_enc) if r.secret_enc else ""} for r in _legacy(db, user["email"])]


@router.post("/personal/convert")
def personal_convert(body: PersonalConvertIn, user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    """Every waiting entry, sealed, in ONE request - all or nothing. A vault
    not yet encrypted also brings its new keys. The old rows are rewritten
    in place (ids kept, so a Personal Link still points at its login) only
    once every blob has been checked."""
    auth = db.get(models.VaultPersonalAuth, user["email"])
    if not auth:
        raise HTTPException(400, "No Personal Vault password set yet")
    cols = None if _encrypted(auth) else _new_vault(body)
    legacy = {r.id: r for r in _legacy(db, user["email"])}
    sealed = {e.id: _blob(e.blob) for e in body.entries}
    if len(sealed) != len(body.entries) or set(sealed) != set(legacy):
        raise HTTPException(409, "Your Personal Vault changed while it was being moved - lock it and unlock again.")
    for pid, r in legacy.items():
        _seal_row(r, sealed[pid])
    if cols:
        _set(auth, cols)
    db.commit()
    return {"ok": True, "converted": len(sealed)}


@router.post("/personal")
def create_personal(body: PersonalIn, user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    if _encrypted(db.get(models.VaultPersonalAuth, user["email"])):
        row = models.VaultPersonalCredential(id=str(uuid.uuid4()), owner_email=user["email"], created_at=_now())
        _seal_row(row, _sealed_body(body))
        db.add(row)
        db.commit()
        return {"id": row.id, "ok": True}
    if body.blob:
        raise HTTPException(400, "Unlock your Personal Vault again to finish encrypting it, then save.")
    if not body.name.strip() or not body.secret:
        raise HTTPException(400, "Name and password are required")
    row = models.VaultPersonalCredential(
        id=str(uuid.uuid4()),
        owner_email=user["email"],
        name=body.name.strip(),
        username=body.username.strip() or "-",
        type=body.type if body.type in TYPES else "Password",
        note=body.note.strip(),
        url=_clean_url(body.url),
        secret_enc=_enc(body.secret),
        strength=_eval_strength(body.secret),
        created_at=_now(),
    )
    db.add(row)
    db.commit()
    return {"id": row.id, "ok": True}


@router.patch("/personal/{pid}")
def update_personal(pid: str, body: PersonalIn, user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    """Owner-only edit; an empty secret keeps the current one (an encrypted
    vault sends the whole entry again, sealed)."""
    row = db.get(models.VaultPersonalCredential, pid)
    if not row or row.owner_email != user["email"]:
        raise HTTPException(404, "Not found")
    if _encrypted(db.get(models.VaultPersonalAuth, user["email"])):
        _seal_row(row, _sealed_body(body))
        db.commit()
        return {"ok": True}
    if body.blob or row.blob:
        raise HTTPException(400, "Unlock your Personal Vault again to finish encrypting it, then save.")
    if not body.name.strip():
        raise HTTPException(400, "Name is required")
    row.name = body.name.strip()
    row.username = body.username.strip() or "-"
    row.type = body.type if body.type in TYPES else row.type
    row.note = body.note.strip()
    row.url = _clean_url(body.url)
    if body.secret:
        row.secret_enc = _enc(body.secret)
        row.strength = _eval_strength(body.secret)
    db.commit()
    return {"ok": True}


@router.delete("/personal/{pid}")
def delete_personal(pid: str, user: dict = Depends(get_current_user), _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    row = db.get(models.VaultPersonalCredential, pid)
    if not row or row.owner_email != user["email"]:
        raise HTTPException(404, "Not found")
    db.delete(row)
    db.commit()
    return {"ok": True}


@router.post("/personal/{pid}/reveal")
def reveal_personal(pid: str, user: dict = Depends(get_current_user),
                    _pu: dict = Depends(require_personal_unlock), db: Session = Depends(get_db)):
    """A legacy entry answers its secret; an encrypted one answers its blob,
    which only the browser holding the vault key can open. Logged either way,
    shown to its actor only - an encrypted entry's name is not known here."""
    row = db.get(models.VaultPersonalCredential, pid)
    if not row or row.owner_email != user["email"]:
        raise HTTPException(404, "Not found")
    _log(db, user, "Revealed", row.name or "Personal login", PERSONAL_DEPT, pid, loc=PERSONAL_LOG_MARK)
    db.commit()
    return {"blob": row.blob} if row.blob else {"secret": _dec(row.secret_enc)}


# ── Daily rotation / expiry reminders (reminders.reminders_loop) ──────────────
ROTATION_WARN_DAYS = 10
EXPIRY_WARN_DAYS = 30


def _reminded_today(db: Session, ntype: str, ref_id: str, recipient: str) -> bool:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return (db.query(models.NexusNotification.id)
            .filter(models.NexusNotification.type == ntype, models.NexusNotification.ref_id == ref_id,
                    models.NexusNotification.recipient == recipient,
                    models.NexusNotification.created_at.like(f"{today}%")).first()) is not None


def _run_alerts(db: Session, creds, only: str | None = None) -> int:
    """vault_alerts over `creds`: bells, and the same words by email (Graph,
    never a blocker - a mail that fails is logged and the bell still stands)."""
    hashes: dict = {}
    for (h,) in db.query(models.VaultCredential.secret_hash).filter(models.VaultCredential.deleted_at == "").all():
        if h:
            hashes[h] = hashes.get(h, 0) + 1
    heads = VA.heads_map(db, creds)

    def notify(ntype, who, title, body, c):
        _notify(db, type=ntype, recipient=who, title=title, body=body, ref_id=c.id,
                actor=c.owner_email or who, action={"view": "credvault", "sub": f"cred-{c.id}"})

    def mail(people, title, body, c):
        if not people or not graph_mail.graph_configured():
            return
        import html as _html
        import app_url
        link = f"{app_url.app_url()}/credentials/cred-{c.id}"
        try:
            graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=people, cc=None, subject=title,
                                 html=f"<p>{_html.escape(body)}</p><p><a href=\"{link}\">Open it in Passwords</a></p>{NO_REPLIES}")
        except graph_mail.GraphMailError as e:
            print(f"[credvault] alert email failed for {c.id}: {e}")

    exposed = vault_external.exposed_ids(db)
    return vault_alerts.run(db, creds, reused_of=lambda c: hashes.get(c.secret_hash or "", 0) > 1,
                            exposed_of=lambda c: c.id in exposed,
                            heads_of=lambda c: heads.get(c.id, set()), days_since=_days_since,
                            days_until=_days_until, notify=notify, mail=mail, only=only)


def rotation_reminders(db: Session) -> int:
    """The daily alerts (vault_alerts, 11/13/2026): expiry 3 / 1 / 0 days before
    then weekly while expired, and weekly while weak, leaked or reused - by
    email and bell to the owner, backup owner and department head. Commits."""
    creds = db.query(models.VaultCredential).filter(models.VaultCredential.deleted_at == "").all()
    sent = _run_alerts(db, creds)
    if sent:
        db.commit()
    return sent


def breach_scan(db: Session) -> dict:
    """The daily Have I Been Pwned pass (vault_breach.scan): one bell to the
    owner and backup owner of a credential that just turned breached."""
    def tell(who, c):
        _notify(db, type="vault_breach", recipient=who,
                title="Passwords - Password Found in a Breach",
                body=f"The password for {c.name} ({c.dept}) appears in a known data breach. Change it on the site and rotate it here.",
                ref_id=c.id, actor=c.owner_email or who, action={"view": "credvault", "sub": f"cred-{c.id}"})
    return vault_breach.scan(db, _dec, tell)


def run_daily_breach_scan() -> dict:
    if job_switch.off("credvault_breach") or _fernet is None:   # Workflows > Automations switch
        return {}
    from database import SessionLocal
    db = SessionLocal()
    try:
        out = breach_scan(db)
        if out.get("newly"):
            print(f"[reminders] credential vault: {out['newly']} password(s) newly found in a breach")
        return out
    finally:
        db.close()


def run_daily_rotation_reminders() -> int:
    """Own session + commit, called from reminders_loop in a thread."""
    if job_switch.off("credvault_rotation"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    db = SessionLocal()
    try:
        n = rotation_reminders(db)
        if n:
            print(f"[reminders] credential vault: {n} rotation/expiry reminder(s)")
        # The yearly owner access review: one rolled-up bell per owner (vault_review).
        if vault_review.bell_pass(db):
            db.commit()
        return n
    finally:
        db.close()


# ── The monthly audit export, sent by itself (vault_monthly, 12/08/2026) ─────
MONTHLY_MARK = "vault_monthly_audit"     # nexus_settings: the last month sent, "YYYY-MM"


def _claim_month(db: Session, month: str) -> bool:
    """True once per month, whichever worker asks first. The mark moves BEFORE
    anything is sent: a crash mid-send loses that month's mail rather than
    sending it twice (Export for an Audit still has the file)."""
    from sqlalchemy.exc import IntegrityError
    S = models.NexusSetting
    moved = db.query(S).filter(S.key == MONTHLY_MARK, S.value < month).update(
        {S.value: month, S.updated_by: "system", S.updated_at: _now()}, synchronize_session=False)
    if not moved and db.query(S.key).filter(S.key == MONTHLY_MARK).first():
        return False
    try:
        if not moved:
            db.add(S(key=MONTHLY_MARK, value=month, updated_by="system", updated_at=_now()))
        db.commit()
        return True
    except IntegrityError:
        db.rollback()
        return False


def _audit_people(db: Session) -> list:
    """[(email, level)] - everyone who manages Passwords and still works here:
    Administrators, Super Administrators and Full grants, the people list_logs
    shows the whole log to."""
    from auth import _LEVELS
    levels = {(r.email or "").lower(): _LEVELS.get(r.role, 1) for r in db.query(models.NexusRole).all()}
    out = set()
    for e in db.query(models.NexusEmployee).all():
        email = (e.work_email or "").lower()
        if VA._active(e) and (levels.get(email, 1) >= 4 or _module_level(email, "credvault", db) >= _MODULE_LEVEL_RANK["full"]):
            out.add((email, levels.get(email, 1)))
    return sorted(out)


def _audit_rows(db: Session, creds: list, logs: list) -> tuple:
    """(logins, activity) as vault_monthly.workbook's rows - never a password."""
    # Reuse is counted inside `creds` only: a walled Administrator's file must
    # not say a password is also used at a company they cannot see.
    hashes: dict = {}
    for c in creds:
        if c.secret_hash:
            hashes[c.secret_hash] = hashes.get(c.secret_hash, 0) + 1
    exposed = vault_external.exposed_ids(db)
    auds = VA.rows_for(db, [c.id for c in creds])
    names = VA.label_names(db)
    known: dict = {}

    def name_of(email: str) -> str:
        if email and email not in known:
            known[email] = _display_name(email, db)
        return known.get(email, "")

    def health(c) -> str:
        flags = [w for w, on in (("Found in a Breach", c.breached), ("Weak Password", (c.strength or "") == "weak"),
                                 ("Reused Password", hashes.get(c.secret_hash or "", 0) > 1),
                                 ("Shared Outside", c.id in exposed)) if on]
        left = vault_alerts.days_left(c, _days_since, _days_until)
        if left is not None and left < 0:
            flags.append("Expired or Rotation Overdue")
        return ", ".join(flags) or "Healthy"

    logins = [{
        "Name": c.name, "Company": names[0].get(c.company_id or "", ""), "Department": c.dept or "",
        "Type": c.type or "Password", "Tier": c.tier or "Standard",
        "Owner": name_of((c.owner_email or "").lower()), "Backup Owner": name_of((c.backup_owner_email or "").lower()),
        "Who Can Open": "; ".join((name_of(a["value"]) if a["kind"] == "person" else a["label"]) + (" (view only)" if a["level"] == "view" else "")
                                  for a in VA.labels(db, auds.get(c.id, []), names))
                        or ("Owners and admins" if (c.tier or "") == "Critical" else f"Everyone in {c.dept or 'its department'}"),
        "Last Rotated": _us_day(c.rotated_at), "Rotate Every (Days)": c.rotation_max or 90,
        "Expires": _us_day(c.expires_at), "Health": health(c),
    } for c in sorted(creds, key=lambda c: (c.name or "").lower())]
    activity = [{
        "When (Pacific)": _aware(r.created_at).astimezone(company_time.PACIFIC).strftime("%m/%d/%Y %I:%M %p"),
        "Who": r.actor_name or r.actor_email, "Action": r.action, "Login": r.cred_name, "Department": r.dept or "",
        "Details": "; ".join(f"{d.get('field')}: {d.get('from') or '-'} -> {d.get('to') or '-'}" for d in (r.detail or []) if isinstance(d, dict)),
    } for r in logs]
    return logins, activity


def monthly_audit(db: Session, today=None) -> int:
    """Last month's audit file and summary to everyone who manages Passwords,
    once a month (the first daily run of the month). One file per company
    wall - a walled Administrator's holds their own companies only. Returns
    how many people were told. Commits."""
    today = today or datetime.now(company_time.PACIFIC).date()
    start, end, label = vault_monthly.month_before(today)
    since, until = _month_window(start, end)
    if not _claim_month(db, start[:7]):
        return 0
    import html as _html
    import app_url
    live = db.query(models.VaultCredential).filter(models.VaultCredential.deleted_at == "").all()
    files: dict = {}
    told = 0
    for email, level in _audit_people(db):
        user = {"email": email, "level": level}
        wall, cmap = _owner_company_map(db, user)
        key = None if wall is None else tuple(sorted(wall))
        if key not in files:
            # Personal Vault rows are their actor's alone - never in a file others get.
            logs = [r for r in _visible_logs(db, user, since=since, until=until, limit=None) if (r.loc or "") != PERSONAL_LOG_MARK]
            mine = [c for c in live if _in_company(c, wall, cmap)]
            s = vault_monthly.summary(logs)
            data = None
            if mine or logs:
                try:
                    data = vault_monthly.workbook(label, s, *_audit_rows(db, mine, logs))
                except Exception as e:  # noqa: BLE001 - one wall's file failing must not cost the other walls theirs
                    print(f"[credvault] monthly audit file failed for one company wall: {type(e).__name__}: {e}")
            files[key] = (s, len(mine), data)
        s, total, data = files[key]
        if data is None:
            continue
        said = f"In {label}: {vault_monthly.words(s)}. {total} {'login' if total == 1 else 'logins'} in all."
        mailed = False
        if graph_mail.graph_configured():
            try:
                graph_mail.send_mail(
                    from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[email], cc=None, subject=f"Passwords - {label} Audit",
                    html=(f"<p>{_html.escape(said)}</p>"
                          "<p>The file attached lists who can open each login, its health and everything that was done "
                          "in the month. It holds no passwords.</p>"
                          f"<p><a href=\"{app_url.app_url()}/credentials/activity\">Open Activity in Passwords</a></p>{NO_REPLIES}"),
                    attachments=[(f"Passwords Audit {start[5:7]}-{start[:4]}.xlsx", vault_monthly.XLSX, data)])
                mailed = True
            except graph_mail.GraphMailError as e:
                print(f"[credvault] monthly audit email failed for one person: {e}")
        _notify(db, type="vault_monthly", recipient=email, title=f"Passwords - {label} Summary",
                body=said + (" The audit file is in your email." if mailed else " The file is under Export for an Audit in Passwords."),
                ref_id=start[:7], actor=email, action={"view": "credvault", "sub": "activity"})
        told += 1
    db.commit()
    return told


def run_monthly_audit() -> int:
    """Own session + commit, called from reminders_loop in a thread."""
    if job_switch.off("credvault_monthly"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    db = SessionLocal()
    try:
        n = monthly_audit(db)
        if n:
            print(f"[reminders] credential vault: the monthly audit went to {n} people")
        return n
    finally:
        db.close()
