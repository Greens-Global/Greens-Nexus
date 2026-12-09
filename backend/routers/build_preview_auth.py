"""Sign-in for hosted Build Mode previews (11/13/2026) - the two halves of the
handoff in `build_preview.py` (read its docstring first).

`GET /auth/preview-handoff` runs on the DEV site (its own session cookie) and
only ASKS: a page naming the preview, its pin / PR / branch and who will be
signed in (12/09/2026 - a link alone used to hand any branch's preview a
code). The page's Sign In to Preview button POSTs to the same address with the
session's CSRF value in a hidden field; only that POST keeps a code.
`POST /auth/preview-claim` runs on the preview (through the preview's /api
proxy) and sets that preview's session cookie. Both are under /auth/, the
prefix the CSRF guard in main.py leaves to the sign-in routes, so the handoff
POST checks its own CSRF field here; the claim is guarded by its single-use
code, the verifier and the Origin it was kept for instead.
"""
from html import escape
from urllib.parse import quote, urlencode

from fastapi import APIRouter, Form, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

import auth
import bff_session as bff
import build_preview
import client_ip
from database import SessionLocal
from models import AuditLog
from routers import auth_bff
from routers.dev_notes import _allowed, _name_of

router = APIRouter(prefix="/auth", tags=["Auth (BFF)"])

# Every page and redirect here: never cached, never framed, never a Referer.
_HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
}
_STYLE = ("font:14px Inter,system-ui,sans-serif;margin:40px;color:#111;max-width:560px;line-height:1.5")
_NOT_OURS = ("This preview is not one Nexus has on a pin. Open it from the pin's Open Preview, "
             "or ask the developer to record it.")


def _may_preview(email: str, db) -> bool:
    """Build Mode access (any level) - previews are how a pin's author checks
    a fix, and no one else is sent to one."""
    return bool(email) and _allowed({"email": email}, db)


def _audit(db, email: str, action: str, detail: str) -> None:
    try:
        db.add(AuditLog(timestamp=build_preview._iso(), user_email=email, action=action,
                        resource_type="build_preview", resource_id="", details=detail[:500]))
        db.commit()
    except Exception:
        db.rollback()


def _html(status: int, inner: str, csp: str = "") -> HTMLResponse:
    body = ("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
            f"<title>Preview</title><body style='{_STYLE}'>{inner}</body>")
    resp = HTMLResponse(body, status_code=status)
    for k, v in _HEADERS.items():
        resp.headers[k] = v
    resp.headers["Content-Security-Policy"] = (
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
        + (f"; {csp}" if csp else "; form-action 'none'"))
    return resp


def _page(status: int, text: str):
    # A plain sentence for a person who followed a link - never a JSON error.
    return _html(status, f"<p>{escape(text)}</p>")


def _session_row(request: Request, db, email: str):
    """The dev-site session row that names `email`, or None."""
    sid = request.cookies.get(bff.SESSION_COOKIE, "")
    if not sid or not email:
        return None
    try:
        row = bff.get_session(db, sid)
    except Exception:
        return None
    if not row or (row.user_email or "").lower() != email.lower():
        return None
    return row


def _session_csrf(request: Request, db, email: str) -> str:
    """The CSRF value of the dev-site session that names `email`, or ''. The
    server keeps only its hash (12/09/2026), so the value is the browser's own
    CSRF cookie, used only when it matches that session."""
    row = _session_row(request, db, email)
    presented = request.cookies.get(bff.CSRF_COOKIE, "")
    return presented if (row is not None and bff.csrf_matches(row, presented)) else ""


def _pins_line(pins: list) -> str:
    """'Pin #12 - PR #345 - branch claude/x: <what the pin says>', one line a pin."""
    lines = []
    for p in pins[:5]:
        bits = [f"Pin #{p['number']}"]
        if p["pr"]:
            bits.append(f"PR #{p['pr']}")
        if p["branch"]:
            bits.append(f"branch {p['branch']}")
        text = " - ".join(bits)
        if p["comment"]:
            c = p["comment"]
            text += ": " + (c if len(c) <= 120 else c[:117] + "...")
        lines.append(escape(text))
    if len(pins) > 5:
        lines.append(escape(f"and {len(pins) - 5} more pins"))
    return "<br>".join(lines)


def _confirm(origin: str, nxt: str, challenge: str, csrf: str, email: str, name: str, pins: list):
    who = escape(f"{name} ({email})" if name and name.lower() != email.lower() else email)
    btn = ("font:600 14px Inter,system-ui,sans-serif;padding:9px 16px;border-radius:8px;cursor:pointer;"
           "border:1px solid #15803d;background:#15803d;color:#fff")
    cancel = ("font:600 14px Inter,system-ui,sans-serif;padding:9px 16px;border-radius:8px;"
              "border:1px solid #d1d5db;background:#fff;color:#111;text-decoration:none;margin-left:8px")
    inner = (
        "<h1 style='font-size:18px;font-weight:600;margin:0 0 16px'>Sign In to This Preview?</h1>"
        f"<p style='margin:0 0 4px'>{escape(origin)}</p>"
        f"<p style='margin:0 0 16px;color:#4b5563'>{_pins_line(pins)}</p>"
        f"<p style='margin:0 0 16px'>You will be signed in to it as {who}. What you save there saves "
        "to the dev site. Only continue if you opened this preview yourself from a pin.</p>"
        "<form method='post' action='/api/auth/preview-handoff' style='margin:0'>"
        f"<input type='hidden' name='to' value='{escape(origin, quote=True)}'>"
        f"<input type='hidden' name='next' value='{escape(nxt, quote=True)}'>"
        f"<input type='hidden' name='challenge' value='{escape(challenge, quote=True)}'>"
        f"<input type='hidden' name='csrf' value='{escape(csrf, quote=True)}'>"
        f"<button type='submit' style='{btn}'>Sign In to Preview</button>"
        f"<a href='{escape(auth_bff.APP_URL or '/', quote=True)}' style='{cancel}'>Cancel</a>"
        "</form>")
    # The form posts to this site, which then sends the browser on to the
    # preview - browsers check form-action on that redirect too.
    return _html(200, inner, csp=f"form-action 'self' {origin}")


def _checked(to: str, challenge: str):
    """(origin, error page) for the parts every handoff request carries."""
    if not build_preview.host_suffix():
        return "", _page(404, "Previews open from the dev site only.")
    origin = build_preview.preview_origin(to)
    if not origin or not build_preview.challenge_ok(challenge):
        return "", _page(400, "This preview link is not one of ours.")
    return origin, None


@router.get("/preview-handoff")
def preview_handoff(request: Request, to: str = "", next: str = "/", challenge: str = ""):
    """Ask first - never hands out a code (12/09/2026)."""
    origin, err = _checked(to, challenge)
    if err:
        return err
    nxt = build_preview.safe_next(next)
    email = auth._email_from_session(request)
    if not email:
        # Sign in to the dev site first; the callback comes straight back here.
        if not bff.configured() or not auth_bff.APP_URL:
            return _page(503, "Sign-in is not set up on this server.")
        back = "/api/auth/preview-handoff?" + urlencode({"to": origin, "next": nxt, "challenge": challenge})
        resp = RedirectResponse(f"{auth_bff.APP_URL}/api/auth/login?next={quote(back, safe='')}", status_code=302)
        for k, v in _HEADERS.items():
            resp.headers[k] = v
        return resp
    db = SessionLocal()
    try:
        if not _may_preview(email, db):
            return _page(403, "Previews are for people with Build Mode. Ask IT if you need it.")
        pins = build_preview.recorded_pins(db, origin)
        if not pins:
            return _page(400, _NOT_OURS)
        csrf = _session_csrf(request, db, email)
        if not csrf:
            return _page(403, "Your dev site sign-in could not be checked - sign in to the dev site and open the preview again.")
        name = _name_of(db, email)
    finally:
        db.close()
    return _confirm(origin, nxt, challenge, csrf, email, name, pins)


@router.post("/preview-handoff")
def preview_handoff_confirm(request: Request, to: str = Form(""), next: str = Form("/"),
                            challenge: str = Form(""), csrf: str = Form("")):
    """The confirmation page's Sign In to Preview: keep the single-use code and
    send the browser to the preview with it in the fragment."""
    origin, err = _checked(to, challenge)
    if err:
        return err
    nxt = build_preview.safe_next(next)
    email = auth._email_from_session(request)
    if not email:
        return _page(403, "Your dev site sign-in has ended - open the preview again.")
    db = SessionLocal()
    try:
        row = _session_row(request, db, email)
        if row is None or not csrf or not bff.csrf_matches(row, csrf):
            return _page(403, "This sign-in was not started from the dev site's own page - open the preview again.")
        if not _may_preview(email, db):
            return _page(403, "Previews are for people with Build Mode. Ask IT if you need it.")
        if not build_preview.recorded_pins(db, origin):
            return _page(400, _NOT_OURS)
        code = build_preview.issue(db, email, origin, challenge, ip=client_ip.client_ip(request))
        _audit(db, email, "build_preview_handoff", origin)
    finally:
        db.close()
    # 303: the browser follows a form POST's redirect with a GET.
    resp = RedirectResponse(f"{origin}{nxt}#nx_preview={code}", status_code=303)
    for k, v in _HEADERS.items():
        resp.headers[k] = v
    return resp


@router.post("/preview-claim")
def preview_claim(request: Request, body: dict):
    if not isinstance(body, dict):
        return JSONResponse(status_code=400, content={"detail": "Bad request"})
    db = SessionLocal()
    try:
        email = build_preview.claim(db, body.get("code"), body.get("verifier"),
                                    origin=request.headers.get("origin", ""))
        # Access is checked again at the claim (a grant taken away in the
        # last minute still counts), and the preview must still be on a live
        # pin. claim() already required the Origin to be the code's preview.
        origin = build_preview.preview_origin(request.headers.get("origin", ""))
        if not email or not _may_preview(email, db) or not build_preview.recorded_pins(db, origin):
            return JSONResponse(status_code=401, content={"detail": "This preview sign-in has expired - open the preview again"})
        sid, csrf = bff.create_passwordless_session(db, email)
        _audit(db, email, "build_preview_sign_in", request.headers.get("origin", ""))
    finally:
        db.close()
    resp = JSONResponse(content={"ok": True})
    auth_bff._set_cookie(resp, bff.SESSION_COOKIE, sid, http_only=True, max_age=auth_bff._SESSION_MAX_AGE)
    auth_bff._set_cookie(resp, bff.CSRF_COOKIE, csrf, http_only=False, max_age=auth_bff._SESSION_MAX_AGE)
    resp.headers["Cache-Control"] = "no-store"
    return resp
