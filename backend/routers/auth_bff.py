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

from fastapi import APIRouter, Request, Depends
from fastapi.responses import RedirectResponse, JSONResponse

import secret_box
import bff_session as bff
import client_ip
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


@router.get("/login")
def login(request: Request, next: str = "/", hint: str = ""):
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
    payload = secret_box.encrypt(json.dumps({"s": state, "v": verifier, "n": nxt}))
    resp = RedirectResponse(bff.authorize_url(_redirect_uri(), state, challenge, login_hint=hint), status_code=302)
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
    db = SessionLocal()
    try:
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
    finally:
        db.close()
    if not sid:
        return fail
    nxt = saved.get("n") or "/"
    nxt = nxt if isinstance(nxt, str) and nxt.startswith("/") else "/"
    resp = RedirectResponse(f"{APP_URL}{nxt}", status_code=302)
    _set_cookie(resp, bff.SESSION_COOKIE, sid, http_only=True, max_age=_SESSION_MAX_AGE)
    _set_cookie(resp, bff.CSRF_COOKIE, csrf, http_only=False, max_age=_SESSION_MAX_AGE)
    resp.delete_cookie(bff.LOGIN_COOKIE, path="/")
    return resp


def _same_origin_referer(request: Request) -> bool:
    """The navigation came from the app itself (an app tab still running the
    code from before the POST, 12/09/2026). A cross-site page sends its own
    origin, or nothing."""
    ref = request.headers.get("referer", "")
    if not (APP_URL and ref):
        return False
    from urllib.parse import urlsplit
    a, b = urlsplit(APP_URL), urlsplit(ref)
    return (a.scheme, a.netloc) == (b.scheme, b.netloc)


@router.get("/logout")
def logout_page(request: Request):
    """Sign-out is a POST with the CSRF secret (12/09/2026): a GET that any
    site could point a browser at must not sign anyone out. A GET from the
    app's own pages (a tab still on the old code) still signs out; any other
    GET gets a page with one Sign Out button that POSTs - nothing happens
    until the person presses it."""
    if _same_origin_referer(request):
        return _do_logout(request)
    from html import escape
    from fastapi.responses import HTMLResponse
    csrf = escape(request.cookies.get(bff.CSRF_COOKIE, ""), quote=True)
    html = ("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Sign Out - Nexus</title>"
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"></head>"
            "<body style=\"font-family: Inter, system-ui, sans-serif; padding: 48px; font-size: 14px\">"
            "<p>Sign out of Nexus?</p>"
            "<form method=\"post\" action=\"\">"
            f"<input type=\"hidden\" name=\"csrf\" value=\"{csrf}\">"
            "<button type=\"submit\">Sign Out</button></form></body></html>")
    return HTMLResponse(html, headers={"X-Frame-Options": "DENY", "Cache-Control": "no-store",
                                       "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; "
                                                                  "form-action 'self'; frame-ancestors 'none'"})


@router.post("/logout")
async def logout(request: Request):
    """Full sign-out: drop the server session AND end the Entra SSO session, then
    land back on the app (which re-gates to a fresh login prompt). The app
    submits a FORM (not fetch) so the browser follows the redirect to Microsoft -
    clearing the app cookie alone was NOT enough, /auth/login just silently
    re-authed the still active Microsoft session and bounced the user right back
    in. The CSRF secret rides in the form (`csrf`) or the X-CSRF-Token header; a
    live session without it is left alone (back to the app, still signed in)."""
    import asyncio
    sent = request.headers.get("X-CSRF-Token", "")
    if not sent:
        try:
            sent = str((await request.form()).get("csrf") or "")
        except Exception:   # noqa: BLE001 - no form body: no token
            sent = ""
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    if sid:
        def _ok() -> bool:
            db = SessionLocal()
            try:
                row = bff.find_session(db, sid)
                return row is None or bff.csrf_matches(row, sent)
            finally:
                db.close()
        if not await asyncio.to_thread(_ok):
            return RedirectResponse(APP_URL or "/", status_code=303)
    return await asyncio.to_thread(_do_logout, request, 303)


def _do_logout(request: Request, status: int = 302):
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    id_token = ""
    db = SessionLocal()
    try:
        # Read the id_token BEFORE dropping the row - Entra needs it as id_token_hint
        # to sign out the exact account (no picker) and redirect cleanly back.
        if sid:
            row = bff.find_session(db, sid)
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
    resp = RedirectResponse(dest, status_code=status)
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
    if sid:
        db = SessionLocal()
        try:
            row = bff.find_session(db, sid)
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
    }


def _idle_days() -> int:
    try:
        return int(bff.session_idle_days())
    except Exception:
        return bff.SESSION_IDLE_DAYS
