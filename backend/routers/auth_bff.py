"""BFF auth endpoints: server-side Entra login, session cookie, logout.

Public (no bearer) except /me. The browser never sees a token - /login redirects
to Entra, /callback exchanges the code and sets an HttpOnly session cookie, and
get_current_user (auth.py) resolves identity from that cookie. Runs ALONGSIDE the
Bearer flow (dual-mode) - inert until NEXUS_BFF_CLIENT_SECRET is set. See
docs/BFF-Migration-Plan.md.
"""
import os
import json
import secrets
from urllib.parse import urlencode

from fastapi import APIRouter, Request, Depends
from fastapi.responses import RedirectResponse, JSONResponse

import secret_box
import bff_session as bff
import client_ip
import screen_lock
import sign_in_watch
from database import SessionLocal
from auth import get_current_user

router = APIRouter(prefix="/auth", tags=["Auth (BFF)"])

# Public origin of the app (e.g. https://nexus.greensglobal.com). The Cloudflare
# route proxies {APP_URL}/api/* -> this backend, so the registered redirect URI is
# {APP_URL}/api/auth/callback and post-login redirects go back to {APP_URL}.
APP_URL = os.getenv("NEXUS_APP_URL", "").rstrip("/")
_LOGIN_MAX_AGE = 600
# Cookie lifetime stays at the 30-day default on purpose, even when Settings >
# Security lowers the idle limit: max-age is ABSOLUTE from sign-in (the cookie
# is not re-set on activity), so tying it to the idle setting would turn "idle
# 7 days" into "signed out every 7 days however active". The server-side idle
# check (bff_session._idle_expired) enforces the setting; 30 is also its max.
_SESSION_MAX_AGE = bff.SESSION_IDLE_DAYS * 86400


def _redirect_uri() -> str:
    return f"{APP_URL}/api/auth/callback" if APP_URL else ""


def _set_cookie(resp, name, value, *, http_only=True, max_age=None):
    # Secure + SameSite=Lax: Lax already blocks cross-site POST/subresource (strong
    # CSRF defense); the CSRF token is defense-in-depth. First-party thanks to the
    # same-site /api proxy - that's the whole prerequisite for BFF.
    resp.set_cookie(name, value, max_age=max_age, path="/",
                    httponly=http_only, secure=True, samesite="lax")


def _from_locked(request: Request) -> bool:
    """Ask for the password from the start when this browser is locked. (When
    its cookies are gone the callback finds out, and comes back here.)"""
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    if not sid:
        return False
    db = SessionLocal()
    try:
        return screen_lock.locked_session(db, sid) is not None
    except Exception as e:   # noqa: BLE001 - a database blip never stands between a person and Microsoft
        print(f"[screen-lock] login could not look: {type(e).__name__}: {e}")
        return True
    finally:
        db.close()


def _end_locked(db, request: Request, sid: str) -> None:
    """The sign-in is done; the locked session it replaces ends with it."""
    try:
        screen_lock.signed_in(db, request.cookies.get(bff.SESSION_COOKIE, ""), sid)
    except Exception as e:   # noqa: BLE001 - never in the way of a sign-in
        db.rollback()
        print(f"[screen-lock] old session not ended: {type(e).__name__}: {e}")


def _walks_past(db, request: Request, token_resp: dict) -> tuple[bool, float]:
    """(True, when) if this sign-in is only Microsoft remembering someone whose
    computer is locked. `when` is the token's `auth_time`, their last real
    sign-in there; 0 = the token does not say."""
    claims = bff._decode_id_claims(token_resp.get("id_token", ""))
    try:
        when = float(claims.get("auth_time") or 0)
    except (TypeError, ValueError):
        when = 0.0
    who = bff.normalize_email(claims)
    return bool(who) and screen_lock.must_type(db, who, when, request.headers.get("user-agent", "")), when


@router.get("/login")
def login(request: Request, next: str = "/", hint: str = "", again: int = 0):
    if not bff.configured() or not _redirect_uri():
        return JSONResponse(status_code=503, content={"error": "BFF login not configured on the server"})
    verifier, challenge = bff.new_pkce()
    state = secrets.token_urlsafe(24)
    nxt = next if isinstance(next, str) and next.startswith("/") else "/"
    # login_hint: the email that last signed in on this browser (client-remembered)
    # so Entra preselects the account instead of asking. Sanity-gated; never trusted
    # for identity - the id token from the code exchange decides who the user is.
    hint = hint.strip().lower() if isinstance(hint, str) and "@" in hint and len(hint) < 200 else ""
    # Carry state + PKCE verifier + return path across the redirect in a short-lived,
    # encrypted, HttpOnly cookie (no server-side state table needed).
    # A locked computer (screen_lock.py): the password is asked for again, and
    # the callback checks that it was ("l").
    retype = bool(again) or _from_locked(request)
    payload = secret_box.encrypt(json.dumps({"s": state, "v": verifier, "n": nxt, **({"l": 1} if retype else {})}))
    resp = RedirectResponse(bff.authorize_url(_redirect_uri(), state, challenge, login_hint=hint, **({"again": True} if retype else {})), status_code=302)
    _set_cookie(resp, bff.LOGIN_COOKIE, payload, http_only=True, max_age=_LOGIN_MAX_AGE)
    return resp


@router.get("/callback")
def callback(request: Request, code: str = "", state: str = "", error: str = ""):
    fail = RedirectResponse(f"{APP_URL}/?auth_error=1", status_code=302)
    if error or not code:
        return fail
    raw = request.cookies.get(bff.LOGIN_COOKIE, "")
    try:
        saved = json.loads(secret_box.decrypt(raw)) if raw else {}
    except Exception:
        saved = {}
    if not saved or saved.get("s") != state:      # state mismatch -> CSRF on the login flow
        return fail
    try:
        token_resp = bff.exchange_code(code, _redirect_uri(), saved.get("v", ""))
    except Exception:
        return fail
    nxt = saved.get("n") or "/"
    nxt = nxt if isinstance(nxt, str) and nxt.startswith("/") else "/"
    db = SessionLocal()
    try:
        past, when = _walks_past(db, request, token_resp)
        if past and not saved.get("l"):
            return RedirectResponse(f"{APP_URL}/api/auth/login?" + urlencode({"again": 1, "next": nxt}), status_code=302)
        if past and when:
            return fail                    # the password was asked for, and not typed
        if past:
            print("[screen-lock] WARNING: no auth_time in the Microsoft token - add it under Token configuration")
        sid, csrf, email = bff.create_session(db, token_resp)
    except Exception:
        # e.g. the DB pool isn't ready yet during a restart. Never surface a raw
        # 500 to a user mid-login - send them back to a clean login to retry.
        return fail
    else:
        if sid:
            # New sign-in notice (Neil, 11/02/2026): record the device and place,
            # tell the person when it is one they have not used. Never in the
            # way of the sign-in - sign_in_watch.watch cannot raise.
            sign_in_watch.watch(db, email=email, session_id=sid, ip=client_ip.client_ip(request),
                                user_agent=request.headers.get("user-agent", ""))
            _end_locked(db, request, sid)
    finally:
        db.close()
    if not sid:
        return fail
    resp = RedirectResponse(f"{APP_URL}{nxt}", status_code=302)
    _set_cookie(resp, bff.SESSION_COOKIE, sid, http_only=True, max_age=_SESSION_MAX_AGE)
    _set_cookie(resp, bff.CSRF_COOKIE, csrf, http_only=False, max_age=_SESSION_MAX_AGE)
    resp.delete_cookie(bff.LOGIN_COOKIE, path="/")
    return resp


@router.get("/logout")
def logout(request: Request):
    """Full sign-out: drop the server session AND end the Entra SSO session, then
    land back on the app (which re-gates to a fresh login prompt). A GET so the
    browser can navigate to it and follow the redirect to Microsoft - clearing the
    app cookie alone was NOT enough, /auth/login just silently re-authed the still
    active Microsoft session and bounced the user right back in."""
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    id_token = ""
    db = SessionLocal()
    try:
        # Read the id_token BEFORE dropping the row - Entra needs it as id_token_hint
        # to sign out the exact account (no picker) and redirect cleanly back.
        if sid:
            from models import ServerSession
            row = db.query(ServerSession).filter(ServerSession.id == sid).first()
            if row and row.id_token_enc:
                try:
                    id_token = secret_box.decrypt(row.id_token_enc)
                except Exception:
                    id_token = ""
                # id tokens expire in ~1h and Entra IGNORES an expired
                # id_token_hint - the user gets the "pick an account" screen on
                # sign-out and the redirect back may never happen. Anyone idle
                # longer than an hour hit this (another "works for some"
                # inconsistency). Mint a fresh one first; best-effort - a stale
                # hint is still better than none.
                if row.access_expires_at and bff._now() > (row.access_expires_at - 120):
                    try:
                        rt = secret_box.decrypt(row.refresh_token_enc or "")
                        resp = bff.refresh_tokens(rt) if rt else {}
                        if resp.get("id_token"):
                            id_token = resp["id_token"]
                    except Exception:
                        pass
        bff.delete_session(db, sid)
    finally:
        db.close()
    dest = bff.logout_url(APP_URL, id_token) if (bff.configured() and APP_URL) else (APP_URL or "/")
    resp = RedirectResponse(dest, status_code=302)
    resp.delete_cookie(bff.SESSION_COOKIE, path="/")
    resp.delete_cookie(bff.CSRF_COOKIE, path="/")
    return resp


@router.get("/me")
def me(request: Request, user: dict = Depends(get_current_user)):
    """Bootstrap endpoint: who am I + display name + the CSRF token to echo on
    mutations. The name comes from the session's id-token so the app shows the
    real name (not the raw email) under cookie auth."""
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    name = ""
    lock = None
    if sid:
        db = SessionLocal()
        try:
            from models import ServerSession
            row = db.query(ServerSession).filter(ServerSession.id == sid).first()
            lock = _screen_lock(request, db, row)
            if row and row.id_token_enc:
                claims = bff._decode_id_claims(secret_box.decrypt(row.id_token_enc))
                name = (claims.get("name") or "").strip()
            if not name:
                # Passwordless EXTERNAL sessions carry no id token (Aug 18) -
                # fall back to the person row so the header shows their real
                # name, never the raw email (house rule).
                from sqlalchemy import func as _f
                from models import NexusEmployee
                emp = (db.query(NexusEmployee)
                       .filter(_f.lower(NexusEmployee.work_email) == user["email"]).first())
                if emp:
                    name = ((emp.display_name or "").strip()
                            or f"{emp.first_name} {emp.last_name}".strip())
        except Exception:
            name = ""
        finally:
            db.close()
    return {
        "email": user["email"], "role": user["role"], "level": user["level"],
        "name": name or user["email"],
        "csrf": request.cookies.get(bff.CSRF_COOKIE, ""),
        "mode": "session" if sid else "bearer",
        # Field offline (11/03/2026): how many idle days a session lives, so a
        # phone opening with no signal stops trusting its remembered sign-in
        # once the session must have expired (bffAuth.js offline boot).
        "sessionIdleDays": _idle_days(),
        # The screen lock (screen_lock.py): a locked browser opens on the lock,
        # not on the app. None = this sign-in has none.
        "screenLock": lock,
    }


def _screen_lock(request: Request, db, row):
    try:
        return screen_lock.state(db, row, request.headers.get("user-agent", "")) if row else None
    except Exception as e:   # noqa: BLE001 - the app opens without it; the 423 still holds
        db.rollback()
        print(f"[screen-lock] state not read at sign-in check: {type(e).__name__}: {e}")
        return None


def _idle_days() -> int:
    try:
        return int(bff.session_idle_days())
    except Exception:
        return bff.SESSION_IDLE_DAYS
