"""Backend-For-Frontend (BFF) login sessions for Nexus.

The browser holds ONLY an opaque, HttpOnly session cookie. The Entra tokens live
server-side in `server_sessions`, Fernet-encrypted at rest (secret_box /
NEXUS_VAULT_KEY). This module owns:
  - the confidential-client Entra OAuth (authorize URL + PKCE, code exchange,
    refresh) - the backend is a confidential client here, unlike the SPA/Bearer
    flow it runs alongside during the dual-mode migration,
  - the session store CRUD, including transparent server-side access-token refresh.

Identity resolution and the Bearer fallback stay in auth.get_current_user; this
module is only reached when a session cookie is present. See
docs/BFF-Migration-Plan.md.
"""
import os
import time
import json
import base64
import hashlib
import hmac
import re
import secrets
import urllib.parse
from datetime import datetime, timezone

import httpx

import secret_box
from auth import TENANT_ID, CLIENT_ID   # SAME app registration as the SPA/Bearer flow

# The confidential-client secret (Entra > app reg > Certificates & secrets). BFF
# is inert until this is set, so a deploy without it never breaks the Bearer path.
CLIENT_SECRET = os.getenv("NEXUS_BFF_CLIENT_SECRET", "").strip()

_AUTHORITY    = f"https://login.microsoftonline.com/{TENANT_ID}"
AUTHORIZE_URL = f"{_AUTHORITY}/oauth2/v2.0/authorize"
TOKEN_URL     = f"{_AUTHORITY}/oauth2/v2.0/token"
LOGOUT_URL    = f"{_AUTHORITY}/oauth2/v2.0/logout"
# offline_access -> a refresh token (the whole point: renew server-side, no
# browser iframe). openid/profile/email -> id token + identity claims.
SCOPES = "openid profile email offline_access"

SESSION_COOKIE = "nx_session"     # opaque session id (HttpOnly)
CSRF_COOKIE    = "nx_csrf"        # readable by JS, echoed back in X-CSRF-Token (double-submit)
LOGIN_COOKIE   = "nx_login"       # short-lived: carries {state, verifier, next} across the redirect

SESSION_IDLE_DAYS = 30            # no activity for this long -> session dead (default;
                                  # the live value is session_idle_days(), Sep 2026)
_REFRESH_SKEW = 120              # refresh the access token this many seconds before it expires


def configured() -> bool:
    """BFF is usable only with a client secret. Gates the /auth routes and the
    cookie path in get_current_user, so an un-provisioned env is a clean no-op."""
    return bool(CLIENT_SECRET)


def _now() -> float:
    return time.time()


def _iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── PKCE ──────────────────────────────────────────────────────────────────────
def new_pkce() -> tuple[str, str]:
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def authorize_url(redirect_uri: str, state: str, challenge: str, login_hint: str = "") -> str:
    params = {
        "client_id": CLIENT_ID,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "response_mode": "query",
        "scope": SCOPES,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        # Always show the Microsoft account picker on this INTERACTIVE login
        # (Aug 18): without it, a live Entra session completed silently as
        # whichever account the browser held - Pranshu's guest test got SSO'd
        # into his work account and never got to pick the invited Gmail. This
        # is the sign-in redirect only; server-side session refresh uses the
        # refresh-token grant and is unaffected.
        "prompt": "select_account",
    }
    # Preselect the account tile inside the picker when the client remembers
    # who last signed in on this browser. Entra still authenticates fully - the
    # hint only highlights the tile, it never bypasses credentials.
    if login_hint:
        params["login_hint"] = login_hint
    return f"{AUTHORIZE_URL}?{urllib.parse.urlencode(params)}"


def logout_url(post_logout_redirect_uri: str, id_token_hint: str = "") -> str:
    """Entra sign-out URL. Ending the IdP session (not just the app session) is
    what makes logout stick - otherwise /auth/login silently re-auths the still
    active Microsoft session and bounces the user straight back in.

    Pass id_token_hint (the account's id token) + client_id so Entra signs out the
    EXACT account and redirects straight back. Without them Entra can't tell which
    session to end, so it stalls on a blank "which account?" page, never ends the
    session, and never returns to post_logout_redirect_uri - which is exactly the
    'logged out of Nexus but Microsoft stays signed in' gap this closes."""
    params = {
        "post_logout_redirect_uri": post_logout_redirect_uri,
        "client_id": CLIENT_ID,
    }
    if id_token_hint:
        params["id_token_hint"] = id_token_hint
    return f"{LOGOUT_URL}?{urllib.parse.urlencode(params)}"


def _token_request(data: dict) -> dict:
    r = httpx.post(TOKEN_URL, data=data,
                   headers={"Accept": "application/json",
                            "Content-Type": "application/x-www-form-urlencoded"},
                   timeout=20)
    r.raise_for_status()
    return r.json()


def exchange_code(code: str, redirect_uri: str, verifier: str) -> dict:
    return _token_request({
        "client_id": CLIENT_ID,
        "client_secret": CLIENT_SECRET,
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": verifier,
        "scope": SCOPES,
    })


def refresh_tokens(refresh_token: str) -> dict:
    return _token_request({
        "client_id": CLIENT_ID,
        "client_secret": CLIENT_SECRET,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "scope": SCOPES,
    })


# ── identity ──────────────────────────────────────────────────────────────────
def normalize_email(claims: dict) -> str:
    """Same canonical-identity rules as the Bearer path - ONE shared resolver
    (auth.email_from_claims) so the onmicrosoft rewrite AND the B2B-guest
    #EXT# un-mangling behave identically on both auth paths."""
    from auth import email_from_claims
    return email_from_claims(claims)


def _decode_id_claims(id_token: str) -> dict:
    """Read claims from an id_token WITHOUT signature verification. Safe here (and
    only here): this token came straight from Entra's token endpoint over TLS in
    THIS request - it was never handled by a client. The inbound Bearer path in
    auth.py, which receives a client-supplied token, still verifies fully."""
    try:
        payload = id_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(payload))
    except Exception:
        return {}


# ── session ids at rest (12/09/2026) ──────────────────────────────────────────
# The cookie carries the random session id; the database keeps only its
# sha256 ("s256:<hex>") as the row's id, and the CSRF secret the same way, so
# a copy of server_sessions signs nobody in. A row from before this (its id
# the raw cookie value) is found once by the raw id and moved to the hashed
# one (`find_session`; main.py also moves them all at startup).
_KEY_PREFIX = "s256:"
_RAW_SID = re.compile(r"^[A-Za-z0-9_-]{20,128}$")   # token_urlsafe - never a ':'


def sid_key(sid: str) -> str:
    """The stored id of a session cookie value ('' for none)."""
    return _KEY_PREFIX + hashlib.sha256(sid.encode()).hexdigest() if sid else ""


def _stored_csrf(csrf: str) -> str:
    return csrf if (not csrf or csrf.startswith(_KEY_PREFIX)) else sid_key(csrf)


def csrf_matches(row, presented: str) -> bool:
    """The X-CSRF-Token header against the session's stored CSRF secret (a
    hash; a legacy plain one still compares)."""
    stored = (getattr(row, "csrf_token", "") or "") if row is not None else ""
    if not (presented and stored):
        return False
    if stored.startswith(_KEY_PREFIX):
        return hmac.compare_digest(sid_key(presented).encode(), stored.encode())
    return hmac.compare_digest(presented.encode(), stored.encode())


def _move_legacy(db, raw_sid: str) -> bool:
    """Re-key one session stored under its raw id (and its sign-in rows)."""
    from models import NexusSignIn, ServerSession
    legacy = db.query(ServerSession).filter(ServerSession.id == raw_sid).first()
    if legacy is None:
        return False
    csrf = _stored_csrf(legacy.csrf_token or "")
    db.expunge(legacy)
    key = sid_key(raw_sid)
    n = (db.query(ServerSession).filter(ServerSession.id == raw_sid)
         .update({ServerSession.id: key, ServerSession.csrf_token: csrf}, synchronize_session=False))
    (db.query(NexusSignIn).filter(NexusSignIn.session_id == raw_sid)
     .update({NexusSignIn.session_id: key}, synchronize_session=False))
    db.commit()
    return bool(n)


def find_session(db, sid: str):
    """The server_sessions row of a cookie value, or None. No refresh, no
    last_seen write - get_session does those."""
    from models import ServerSession
    if not sid or not _RAW_SID.match(sid):
        return None          # never a stored "s256:" id presented as a cookie
    row = db.query(ServerSession).filter(ServerSession.id == sid_key(sid)).first()
    if row is None and _move_legacy(db, sid):
        row = db.query(ServerSession).filter(ServerSession.id == sid_key(sid)).first()
    return row


def migrate_legacy_sessions(db) -> int:
    """Startup: re-key every session still stored under its raw id. Returns
    how many moved. Idempotent (a hashed id is never touched)."""
    from models import ServerSession
    raw = [r[0] for r in db.query(ServerSession.id).filter(~ServerSession.id.startswith(_KEY_PREFIX)).all()]
    moved = 0
    for sid in raw:
        try:
            moved += 1 if _move_legacy(db, sid) else 0
        except Exception:   # noqa: BLE001 - one row never stops the rest; it moves on its next use
            db.rollback()
    return moved


# ── session store ─────────────────────────────────────────────────────────────
def create_session(db, token_resp: dict) -> tuple[str, str, str]:
    """Persist a new session from an Entra token response. Returns
    (session_id, csrf_token, email); empty strings if identity can't be resolved."""
    from models import ServerSession
    claims = _decode_id_claims(token_resp.get("id_token", ""))
    email = normalize_email(claims)
    if not email:
        return "", "", ""
    sid = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(24)
    row = ServerSession(
        id=sid_key(sid),
        user_email=email,
        csrf_token=_stored_csrf(csrf),
        access_token_enc=secret_box.encrypt(token_resp.get("access_token", "")),
        refresh_token_enc=secret_box.encrypt(token_resp.get("refresh_token", "")),
        id_token_enc=secret_box.encrypt(token_resp.get("id_token", "")),
        access_expires_at=_now() + int(token_resp.get("expires_in", 3600)),
        auth_time=float(claims.get("auth_time") or _now()),
        created_at=_iso(),
        last_seen=_iso(),
    )
    db.add(row)
    db.commit()
    return sid, csrf, email


def create_passwordless_session(db, email: str) -> tuple[str, str]:
    """Session for an EXTERNAL passwordless login (Aug 18) - same cookie, same
    store, same idle expiry as an employee's Entra session, just with NO Entra
    tokens behind it (the emailed/texted code was the credential). Notes:
    - access_expires_at is set far in the future so get_session never attempts
      a refresh-token grant (there is no refresh token; the empty-token path
      would delete the session as 'revoked').
    - authORIZATION is entirely unchanged: auth.apply_external_policy re-checks
      the allowlist row (active/unexpired) plus grants on every request, so a
      deactivated guest is out within the cache TTL even with a live cookie.
    - unlike create_session, this does NOT need bff.configured() - no Entra
      round trip is involved."""
    from models import ServerSession
    sid = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(24)
    row = ServerSession(
        id=sid_key(sid),
        user_email=(email or "").lower(),
        csrf_token=_stored_csrf(csrf),
        access_token_enc=secret_box.encrypt(""),
        refresh_token_enc=secret_box.encrypt(""),
        id_token_enc=secret_box.encrypt(""),
        access_expires_at=_now() + 3650 * 86400,   # never "expiring" - idle expiry governs
        auth_time=_now(),
        created_at=_iso(),
        last_seen=_iso(),
    )
    db.add(row)
    db.commit()
    return sid, csrf


def revoke_sessions(db, email: str) -> int:
    """Kill EVERY server session this email holds - deactivating/removing an
    external must log them out everywhere, not just wait for the policy cache.
    Returns how many sessions were dropped."""
    from models import ServerSession
    n = (db.query(ServerSession)
         .filter(ServerSession.user_email == (email or "").lower())
         .delete(synchronize_session=False))
    db.commit()
    return n


def session_idle_days(db=None) -> int:
    """Settings > Global > Security `webSessionIdleDays` (1-30), else
    SESSION_IDLE_DAYS. Cached, so the per-request check adds no DB trip."""
    import security_config
    return int(security_config.get("webSessionIdleDays", db))


def _idle_expired(row, db=None) -> bool:
    idle_days = session_idle_days(db)     # outside the try: a DB error must not read as "fresh"
    try:
        seen = datetime.fromisoformat(row.last_seen)
        return (datetime.now(timezone.utc) - seen).total_seconds() > idle_days * 86400
    except Exception:
        return False


def get_session(db, sid: str):
    """Load a session by cookie id, refreshing the access token server-side if it
    is near expiry. Returns the row (identity is `row.user_email`) or None if the
    session is unknown, idle-expired, or its refresh token was revoked."""
    row = find_session(db, sid)
    if not row:
        return None
    if _idle_expired(row, db):
        db.delete(row)
        db.commit()
        return None
    # Transparent refresh: the browser never renews anything - we do it here with
    # the confidential-client refresh token (no iframe, no third-party cookies).
    if row.access_expires_at and _now() > (row.access_expires_at - _REFRESH_SKEW):
        try:
            rt = secret_box.decrypt(row.refresh_token_enc or "")
            resp = refresh_tokens(rt) if rt else {}
            if resp.get("access_token"):
                row.access_token_enc = secret_box.encrypt(resp["access_token"])
                if resp.get("refresh_token"):        # Entra rotates refresh tokens
                    row.refresh_token_enc = secret_box.encrypt(resp["refresh_token"])
                if resp.get("id_token"):
                    row.id_token_enc = secret_box.encrypt(resp["id_token"])
                row.access_expires_at = _now() + int(resp.get("expires_in", 3600))
            else:
                raise ValueError("refresh returned no access_token")
        except httpx.HTTPStatusError as e:
            # A 4xx from Entra means the refresh token is GENUINELY dead (revoked,
            # password change, past the 90-day window) -> drop the session; the
            # client gets a clean 401 and does a real interactive sign-in.
            if 400 <= e.response.status_code < 500:
                db.delete(row)
                db.commit()
                return None
            # A 5xx is a TRANSIENT Microsoft outage - do NOT sign the user out over
            # it. Keep the session (identity is still valid) and retry the refresh on
            # the next request. This is what stops a momentary blip from bouncing a
            # working user through a jarring full-page re-login (the "random reload").
        except ValueError:
            db.delete(row)
            db.commit()
            return None
        except Exception:
            # Network error / timeout reaching Microsoft - also transient. Keep the
            # session and retry later; never sign someone out for a network blip.
            pass
    # Throttle last_seen writes: this runs on EVERY authenticated request, so
    # persisting it every time would be a DB write per call. Only update when it's
    # meaningfully stale (idle-expiry has day granularity, so minutes is plenty).
    try:
        stale = (datetime.now(timezone.utc)
                 - datetime.fromisoformat(row.last_seen)).total_seconds() > 300
    except Exception:
        stale = True
    if stale:
        row.last_seen = _iso()
        db.commit()
    return row


# ── delegated Graph tokens (server-side Teams posting) ────────────────────────
# Entra v2 refresh tokens are not resource-bound: the SAME refresh token the
# session already holds can be redeemed for a Microsoft Graph access token, as
# long as the user (or an admin, org-wide) has consented to the scopes. This is
# what lets the BACKEND post the BOD/EOD Teams message as the user - the
# confidential-client refresh chain lives for ~90 days rolling, vs the ~24h cap
# on browser-side SPA tokens that made client-side posting unreliable.
# Chat.Create is what lets the ticket-update DM (teams_post.get_or_create_one_on_one_chat)
# open a 1:1 chat the agent has never had with the requester; without it in the
# scope string the minted token never carries it even once the tenant admin has
# consented, and every queued DM records "Graph 403: Missing scope permissions".
GRAPH_CHAT_SCOPES = ("https://graph.microsoft.com/Chat.ReadBasic "
                     "https://graph.microsoft.com/Chat.Create "
                     "https://graph.microsoft.com/ChatMessage.Send offline_access")
# Posting BOD/EOD into a Teams CHANNEL (Oct 6) needs channel scopes the chat
# token never carried. Kept as its OWN scope set, minted separately: a refresh
# asking for a scope the tenant has not consented to fails outright, so mixing
# these into GRAPH_CHAT_SCOPES would take every group-chat post down with it
# until an admin consents. Requires admin consent for ChannelMessage.Send,
# Team.ReadBasic.All and Channel.ReadBasic.All on the Entra app.
GRAPH_CHANNEL_SCOPES = ("https://graph.microsoft.com/Team.ReadBasic.All "
                        "https://graph.microsoft.com/Channel.ReadBasic.All "
                        "https://graph.microsoft.com/ChannelMessage.Send offline_access")
# Kudos on Teams (Neil, 11/12/2026, perf_kudos_teams.py): READING a kudos
# post back (its reactions and thread replies), the change-notification
# subscription on its channel or chat, and the Entra id <-> email lookups a
# reaction and a mention need. Their OWN sets, minted separately, for the same
# reason as the channel set above: ChannelMessage.Read.All needs admin consent,
# and until it is granted only the kudos read-back waits - never a post.
GRAPH_KUDOS_CHAT_READ_SCOPES = ("https://graph.microsoft.com/Chat.Read "
                                "https://graph.microsoft.com/User.ReadBasic.All offline_access")
GRAPH_KUDOS_CHANNEL_READ_SCOPES = ("https://graph.microsoft.com/ChannelMessage.Read.All "
                                   "https://graph.microsoft.com/User.ReadBasic.All offline_access")


def graph_token_for_email(db, email: str, scopes: str = GRAPH_CHAT_SCOPES) -> str:
    """Mint a delegated Graph chat token for this user from their most recent
    live session. Persists the rotated refresh token back onto the session so
    the chain keeps extending. Returns '' when no session can produce one (user
    fully logged out everywhere, consent missing, or refresh revoked)."""
    from models import ServerSession
    if not configured() or not email:
        return ""
    rows = (db.query(ServerSession)
            .filter(ServerSession.user_email == email.lower())
            .order_by(ServerSession.last_seen.desc()).limit(3).all())
    for row in rows:
        try:
            rt = secret_box.decrypt(row.refresh_token_enc or "")
            if not rt:
                continue
            resp = _token_request({
                "client_id": CLIENT_ID,
                "client_secret": CLIENT_SECRET,
                "grant_type": "refresh_token",
                "refresh_token": rt,
                "scope": scopes,
            })
            if resp.get("refresh_token"):            # Entra rotates refresh tokens
                row.refresh_token_enc = secret_box.encrypt(resp["refresh_token"])
                db.commit()
            tok = resp.get("access_token", "")
            if tok:
                return tok
        except Exception:
            continue   # try an older session; '' if none works
    return ""


def delete_session(db, sid: str) -> None:
    """End the session of a COOKIE value (never a stored id)."""
    row = find_session(db, sid)
    if row:
        db.delete(row)
        db.commit()
