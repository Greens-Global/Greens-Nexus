"""Sign in to the Nexus MCP server from Claude, ChatGPT or another assistant (12/07/2026,
docs/Nexus-MCP.md).

A person adds `<API>/nexus-mcp/mcp` in Claude > Settings > Connectors and
clicks Connect: no token to copy. This is the OAuth 2.1 side the MCP
authorization spec asks for, kept as small as it can be:

  * discovery - `/.well-known/oauth-protected-resource[/nexus-mcp/mcp]`
    names this API as the authorization server, and
    `/.well-known/oauth-authorization-server` lists the three endpoints. The
    MCP endpoint's 401 points at the first (`WWW-Authenticate`).
  * registration - `POST /nexus-mcp/oauth/register` (RFC 7591). Nothing is
    stored: the client id IS the client's name and return addresses, signed.
    Only Claude's and ChatGPT's own return addresses and the person's own computer
    (http://localhost / 127.0.0.1, for Claude Code) are accepted;
    `NEXUS_MCP_OAUTH_REDIRECTS` adds exact others. ChatGPT connects the same
    way with the same access (Neil, 12/24/2026: "we have to build for all ai
    not just Claude"): its fixed connector address and its per-connector
    `/connector/oauth/<id>` ones. `NEXUS_MCP_CHATGPT=false` is an emergency
    off for it alone.
  * every answer that sends the browser back carries `iss` (RFC 9207, and
    `authorization_response_iss_parameter_supported` in the metadata), so an
    app can tell the reply came from this server - ChatGPT uses its fixed
    return address only for a server that does.
  * authorize - `GET /nexus-mcp/oauth/authorize` checks the request (S256
    PKCE only) and sends the browser to the app's own page,
    `<app>/connect-ai?req=<signed request>`. That page signs the person in
    the usual way, says which app and which account start it, offers Make
    Changes only where writing is on for them (nexus_mcp_write), and posts
    Allow or Cancel to `POST /nexus-mcp/oauth/approve` (a signed-in call).
  * token - `POST /nexus-mcp/oauth/token`: a one-use, five-minute code (its
    claim is a row in `nexus_idempotency_keys`) and the PKCE verifier make a
    grant (`nexus_mcp_grants`); a refresh token is rotated on every use (the one
    before it answers again for two minutes) and lives 30 days from its last use. Access tokens (`nxmcpa_`) are signed and
    last an hour; each use re-reads the grant, so Revoke on My Profile ends it.
    Connecting Claude or ChatGPT again ends that person's older connection
    from the same assistant (Neil, 12/26/2026).

The same people rules as a typed token: the read list and switch
(`nexus_mcp.allowed`) at every step, never an external, never under Act As,
and writing only for a grant made with Make Changes while the person is
still on the write list. The person gets one bell when an app connects.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode, urlparse

from fastapi import APIRouter, Depends, Form, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import auth
import models
import nexus_mcp_marketing as M
import nexus_mcp_write as W
import secret_box
from database import get_db

router = APIRouter(tags=["Nexus MCP sign-in"])

ACCESS_PREFIX = "nxmcpa_"
REFRESH_PREFIX = "nxmcpr_"
ACCESS_SEC = 3600
CODE_SEC = 300
REQUEST_SEC = 900
GRANT_DAYS = 30
MAX_GRANTS = 10
SCOPES = ("nexus.read", "nexus.write")
# Nexus always gives a refresh token. ChatGPT keeps a connection past its first hour only for a server that
# says so with this scope (12/28/2026, developers.openai.com/apps-sdk/build/auth).
STAY = "offline_access"
REFRESH_AGAIN_SEC = 120        # a refresh whose answer was lost on the way may be asked again this long
CLAUDE_REDIRECTS = ("https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback")
CHATGPT_REDIRECTS = ("https://chatgpt.com/connector_platform_oauth_redirect",)
_CHATGPT_CALLBACK = re.compile(r"^https://chatgpt\.com/connector/oauth/[A-Za-z0-9_\-]{1,100}$")
_LOOPBACK = re.compile(r"^http://(localhost|127\.0\.0\.1)(:\d{1,5})?(/[^\s?#]*)?$")


# ── signing ──────────────────────────────────────────────────────────────────
def _key(purpose: str) -> bytes:
    return hmac.new(secret_box.signing_secret("nexus-mcp-local-only"), f"nexus-mcp-oauth:{purpose}".encode(),
                    hashlib.sha256).digest()


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign(purpose: str, claims: dict) -> str:
    body = _b64(json.dumps(claims, separators=(",", ":")).encode())
    return body + "." + _b64(hmac.new(_key(purpose), body.encode(), hashlib.sha256).digest())


def unsign(purpose: str, token: str, expiring: bool = True) -> dict | None:
    """The claims of a good, unexpired token of this purpose, else None."""
    try:
        body, sig = (token or "").split(".", 1)
        if not hmac.compare_digest(_unb64(sig), hmac.new(_key(purpose), body.encode(), hashlib.sha256).digest()):
            return None
        claims = json.loads(_unb64(body))
    except (ValueError, TypeError):
        return None
    if not isinstance(claims, dict) or (expiring and int(claims.get("x") or 0) < time.time()):
        return None
    return claims


def _sha(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def base(request: Request) -> str:
    from app_url import public_base
    return public_base() or str(request.base_url).rstrip("/")


def resource_metadata_url(request: Request) -> str:
    return base(request) + "/.well-known/oauth-protected-resource/nexus-mcp/mcp"


def _on() -> None:
    from routers import nexus_mcp
    if not nexus_mcp.enabled():
        raise HTTPException(404, "Not Found")


# ── discovery ────────────────────────────────────────────────────────────────
def _resource(request: Request) -> dict:
    _on()
    return {"resource": base(request) + "/nexus-mcp/mcp", "authorization_servers": [base(request)],
            "scopes_supported": [*SCOPES, STAY], "bearer_methods_supported": ["header"],
            "resource_name": "Greens Nexus"}


@router.get("/.well-known/oauth-protected-resource")
def protected_resource(request: Request):
    return _resource(request)


@router.get("/.well-known/oauth-protected-resource/nexus-mcp/mcp")
def protected_resource_mcp(request: Request):
    return _resource(request)


@router.get("/.well-known/oauth-authorization-server")
def authorization_server(request: Request):
    _on()
    b = base(request)
    return {"issuer": b, "authorization_endpoint": b + "/nexus-mcp/oauth/authorize",
            "token_endpoint": b + "/nexus-mcp/oauth/token", "registration_endpoint": b + "/nexus-mcp/oauth/register",
            "response_types_supported": ["code"], "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"], "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": [*SCOPES, STAY], "authorization_response_iss_parameter_supported": True}


# ── registration ─────────────────────────────────────────────────────────────
def chatgpt_on() -> bool:
    """ChatGPT connects as Claude does (Neil, 12/24/2026); only an explicit off stops it."""
    return (os.getenv("NEXUS_MCP_CHATGPT") or "").strip().lower() not in ("false", "0", "off", "no")


def redirect_ok(uri: str) -> bool:
    if not isinstance(uri, str) or len(uri) > 300:
        return False
    extra = {u.strip() for u in (os.getenv("NEXUS_MCP_OAUTH_REDIRECTS") or "").split(",") if u.strip()}
    if uri in CLAUDE_REDIRECTS or uri in extra or _LOOPBACK.match(uri):
        return True
    return chatgpt_on() and (uri in CHATGPT_REDIRECTS or bool(_CHATGPT_CALLBACK.match(uri)))


def app_of(redirect_uri: str) -> str:
    """Which assistant a connection belongs to, by where it returns - never by
    the name it gave itself. '' = another one (a tool on the person's computer)."""
    if redirect_uri in CLAUDE_REDIRECTS:
        return "Claude"
    return "ChatGPT" if (urlparse(redirect_uri).hostname or "") == "chatgpt.com" else ""


def _oauth_error(code: str, text: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": code, "error_description": text}, status_code=status)


@router.post("/nexus-mcp/oauth/register", status_code=201)
async def register(request: Request):
    _on()
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return _oauth_error("invalid_client_metadata", "Send the client's metadata as JSON")
    uris = body.get("redirect_uris")
    if not isinstance(uris, list) or not uris or len(uris) > 5 or not all(redirect_ok(u) for u in uris):
        return _oauth_error("invalid_redirect_uri", "Nexus accepts Claude's own return address"
                            + (", ChatGPT's" if chatgpt_on() else "") + " and this computer's (http://localhost) only")
    name = re.sub(r"[^\w .\-()]", "", str(body.get("client_name") or "An AI app"))[:60].strip() or "An AI app"
    client_id = sign("client", {"n": name, "r": uris})
    return JSONResponse({"client_id": client_id, "client_id_issued_at": int(time.time()), "client_name": name,
                         "redirect_uris": uris, "grant_types": ["authorization_code", "refresh_token"],
                         "response_types": ["code"], "token_endpoint_auth_method": "none"}, status_code=201)


def _client(client_id: str) -> dict | None:
    return unsign("client", client_id, expiring=False)


# ── authorize: the browser goes to the app's own page ───────────────────────
@router.get("/nexus-mcp/oauth/authorize")
def authorize(request: Request, response_type: str = "", client_id: str = "", redirect_uri: str = "",
              code_challenge: str = "", code_challenge_method: str = "", state: str = "", scope: str = ""):
    _on()
    client = _client(client_id)
    if client is None or redirect_uri not in client.get("r", []) or not redirect_ok(redirect_uri):
        # Never redirect to an address we have not checked.
        return Response("This sign-in link is not valid. Start again from your AI app.", status_code=400,
                        media_type="text/plain")

    def back(err: str) -> RedirectResponse:
        q = {"error": err, **({"state": state} if state else {}), "iss": base(request)}
        return RedirectResponse(redirect_uri + ("&" if "?" in redirect_uri else "?") + urlencode(q), status_code=302)
    if response_type != "code":
        return back("unsupported_response_type")
    if code_challenge_method != "S256" or not re.fullmatch(r"[A-Za-z0-9_\-]{43,128}", code_challenge or ""):
        return back("invalid_request")
    from app_url import app_url
    req = sign("request", {"n": client["n"], "r": redirect_uri, "c": code_challenge, "s": state[:500],
                           "x": int(time.time()) + REQUEST_SEC})
    return RedirectResponse(f"{app_url()}/connect-ai?{urlencode({'req': req})}", status_code=302)


# ── the Allow page (signed in) ───────────────────────────────────────────────
def _person(request: Request, user: dict, db: Session) -> None:
    from routers import nexus_mcp
    if user.get("external") or request.headers.get("X-Act-As-Session") or not nexus_mcp.allowed(user["email"], db):
        raise HTTPException(403, "Connecting an AI app to Nexus is not turned on for you")


def _request(req: str) -> dict:
    claims = unsign("request", req)
    if claims is None:
        raise HTTPException(410, "This sign-in has expired. Go back to your AI app and click Connect again.")
    return claims


@router.get("/nexus-mcp/oauth/request")
def read_request(req: str, request: Request, user: dict = Depends(auth.get_current_user),
                 db: Session = Depends(get_db)):
    """What the Allow page shows: which app, where it returns, and whether
    Make Changes may be offered to this person."""
    _on()
    _person(request, user, db)
    claims = _request(req)
    from routers import nexus_mcp
    # The page says what this person's own access adds (the schedule, approvals, Operations).
    return {"client": claims["n"], "returnsTo": urlparse(claims["r"]).netloc or claims["r"],
            "canWrite": W.enabled_for(user["email"]), "email": user["email"],
            "marketing": M.level(user, db), "areas": nexus_mcp.areas(user, db)}


class ApproveBody(BaseModel):
    req: str
    allow: bool = False
    can_write: bool = False


@router.post("/nexus-mcp/oauth/approve")
def approve(body: ApproveBody, request: Request, user: dict = Depends(auth.get_current_user),
            db: Session = Depends(get_db)):
    """Allow or Cancel: the address the page sends the browser to next."""
    _on()
    _person(request, user, db)
    claims = _request(body.req)
    sep = "&" if "?" in claims["r"] else "?"
    state = {"state": claims["s"]} if claims.get("s") else {}
    state["iss"] = base(request)
    if not body.allow:
        return {"redirect": claims["r"] + sep + urlencode({"error": "access_denied", **state})}
    code = sign("code", {"e": user["email"].lower(), "n": claims["n"], "r": claims["r"], "c": claims["c"],
                         "w": bool(body.can_write and W.enabled_for(user["email"])),
                         "x": int(time.time()) + CODE_SEC, "nn": uuid.uuid4().hex})
    return {"redirect": claims["r"] + sep + urlencode({"code": code, **state})}


# ── token ────────────────────────────────────────────────────────────────────
def _access(grant: models.NexusMcpGrant) -> str:
    return ACCESS_PREFIX + sign("access", {"g": grant.id, "x": int(time.time()) + ACCESS_SEC})


def _tokens(grant: models.NexusMcpGrant, refresh: str) -> JSONResponse:
    return JSONResponse({"access_token": _access(grant), "token_type": "Bearer", "expires_in": ACCESS_SEC,
                         "refresh_token": refresh, "scope": " ".join([*(SCOPES if grant.can_write else SCOPES[:1]), STAY])},
                        headers={"Cache-Control": "no-store", "Pragma": "no-cache"})


def _next_refresh(grant_id: str, token_now: str) -> str:
    """The refresh token after this one. Worked out from it with the server's key, not drawn at random, so the
    same question asked twice (the first answer lost, or two asked at once) gets the same answer."""
    return REFRESH_PREFIX + _b64(hmac.new(_key("refresh"), f"{grant_id}:{token_now}".encode(), hashlib.sha256).digest())


def _still_allowed(db: Session, email: str) -> bool:
    from routers import nexus_mcp
    return nexus_mcp.allowed(email, db)


def _bell(db: Session, email: str, name: str, writes: bool) -> None:
    try:
        from routers.items import _notify
        _notify(db, type="nexus_mcp_connected", recipient=email, title="AI App Connected to Nexus",
                body=f"{name} can now {'read and make changes in' if writes else 'read'} Nexus as you. "
                     "Not you? Revoke it under My Profile > Security.", ref_id="nexus-mcp")
        db.commit()
    except Exception:                         # noqa: BLE001 - the bell never undoes the connection
        db.rollback()


@router.post("/nexus-mcp/oauth/token")
def token(grant_type: str = Form(""), code: str = Form(""), redirect_uri: str = Form(""),
          code_verifier: str = Form(""), refresh_token: str = Form(""), client_id: str = Form(""),
          db: Session = Depends(get_db)):
    _on()
    now = _now()
    if grant_type == "authorization_code":
        claims = unsign("code", code)
        if claims is None or claims.get("r") != redirect_uri:
            return _oauth_error("invalid_grant", "The code is not valid or has expired")
        verifier_hash = _b64(hashlib.sha256(code_verifier.encode()).digest())
        if not code_verifier or not hmac.compare_digest(verifier_hash, claims["c"]):
            return _oauth_error("invalid_grant", "The code verifier does not match")
        email = claims["e"]
        if not _still_allowed(db, email):
            return _oauth_error("access_denied", "Not turned on for this person", 403)
        db.add(models.NexusIdempotencyKey(id=str(uuid.uuid4()), idem_key="mcp-code:" + claims["nn"],
                                          user_email=email, route="MCP oauth code", request_hash="",
                                          response_status=200, response_json="", created_at=now.isoformat()))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            return _oauth_error("invalid_grant", "The code was already used")
        live = (db.query(models.NexusMcpGrant).filter(models.NexusMcpGrant.email == email,
                                                      models.NexusMcpGrant.revoked_at == "",
                                                      models.NexusMcpGrant.expires_at > now.isoformat()).all())
        # Connecting the same assistant again ends the person's older connection from it (Neil,
        # 12/26/2026: "Ok"). Production held 20 live connections and 8 in use: every reconnect left
        # the one before it alive for 30 days, counting toward the limit. Only Claude and ChatGPT -
        # a tool on the person's own computer may be one of several computers.
        app = app_of(claims["r"])
        replaced = [o for o in live if app and app_of(o.redirect_uri or "") == app]
        if len(live) - len(replaced) >= MAX_GRANTS:
            return _oauth_error("access_denied", f"{MAX_GRANTS} apps are connected already - revoke one in Nexus first")
        for o in replaced:
            o.revoked_at = now.isoformat()
            db.add(models.AuditLog(timestamp=now.isoformat(), user_email=email, user_role="",
                                   action="nexus_mcp_app_replaced", resource_type="nexus-mcp", resource_id=o.id,
                                   details="{}", ip_address="", module="settings", kind="delete"))
        raw = REFRESH_PREFIX + secrets.token_urlsafe(32)
        g = models.NexusMcpGrant(id=str(uuid.uuid4()), email=email, client_name=claims["n"], redirect_uri=claims["r"],
                                 can_write=bool(claims.get("w")), refresh_hash=_sha(raw), created_at=now.isoformat(),
                                 expires_at=(now + timedelta(days=GRANT_DAYS)).isoformat(), last_used_at=now.isoformat(),
                                 revoked_at="")
        db.add(g)
        db.add(models.AuditLog(timestamp=now.isoformat(), user_email=email, user_role="", action="nexus_mcp_app_connect",
                               resource_type="nexus-mcp", resource_id=g.id, details="{}", ip_address="",
                               module="settings", kind="create"))
        db.commit()
        _bell(db, email, g.client_name, g.can_write)
        return _tokens(g, raw)
    if grant_type == "refresh_token":
        G, asked = models.NexusMcpGrant, _sha(refresh_token or "")
        g = (db.query(G).filter((G.refresh_hash == asked) | (G.prev_refresh_hash == asked)).first()
             if refresh_token.startswith(REFRESH_PREFIX) else None)
        if g is None or g.revoked_at or g.expires_at <= now.isoformat():
            return _oauth_error("invalid_grant", "Sign in again")
        if not _still_allowed(db, g.email):
            return _oauth_error("invalid_grant", "Not turned on for this person")
        raw = _next_refresh(g.id, refresh_token)
        if g.refresh_hash == asked:
            # The WHERE on the old hash: two refreshes racing, only one rotates.
            (db.query(G).filter(G.id == g.id, G.refresh_hash == asked, G.revoked_at == "")
             .update({"refresh_hash": _sha(raw), "prev_refresh_hash": asked, "last_used_at": now.isoformat(),
                      "expires_at": (now + timedelta(days=GRANT_DAYS)).isoformat()}, synchronize_session=False))
            db.commit()
            db.refresh(g)
        # The answer to the refresh just before is given again for two minutes (12/28/2026): until then an answer
        # lost on the way - a deploy restarting the API is enough - meant connecting all over again.
        since = (now - timedelta(seconds=REFRESH_AGAIN_SEC)).isoformat()
        if g.revoked_at or g.refresh_hash != _sha(raw) or (g.last_used_at or "") < since:
            return _oauth_error("invalid_grant", "Sign in again")
        return _tokens(g, raw)
    return _oauth_error("unsupported_grant_type", "authorization_code or refresh_token")


def user_for_access_token(raw: str, db: Session) -> tuple[str, bool, str, str] | None:
    """(email, may write, grant id, which assistant) for a live access token, else None."""
    claims = unsign("access", raw[len(ACCESS_PREFIX):]) if raw.startswith(ACCESS_PREFIX) else None
    if claims is None:
        return None
    g = db.get(models.NexusMcpGrant, claims.get("g") or "")
    if g is None or g.revoked_at or g.expires_at <= _now().isoformat():
        return None
    app = app_of(g.redirect_uri or "")
    if app == "ChatGPT" and not chatgpt_on():     # its switch turned off ends it at once
        return None
    return g.email, bool(g.can_write), g.id, app


# ── My Profile: the apps a person connected ─────────────────────────────────
def live_grants(db: Session, email: str) -> list:
    rows = (db.query(models.NexusMcpGrant)
            .filter(models.NexusMcpGrant.email == email.lower(), models.NexusMcpGrant.revoked_at == "",
                    models.NexusMcpGrant.expires_at > _now().isoformat())
            .order_by(models.NexusMcpGrant.created_at.desc()).all())
    return [{"id": g.id, "name": g.client_name or "An AI app", "canWrite": bool(g.can_write),
             "returnsTo": urlparse(g.redirect_uri).netloc or g.redirect_uri, "createdAt": g.created_at,
             "lastUsedAt": g.last_used_at or "", "expiresAt": g.expires_at} for g in rows]


@router.delete("/nexus-mcp/grants/{grant_id}", status_code=204)
def revoke_grant(grant_id: str, request: Request, user: dict = Depends(auth.get_current_user),
                 db: Session = Depends(get_db)):
    # Works with the switch off too: a person can always disconnect their own app.
    g = db.get(models.NexusMcpGrant, grant_id)
    if not g or g.email != user["email"].lower() or request.headers.get("X-Act-As-Session"):
        raise HTTPException(404, "App not found")
    if not g.revoked_at:
        g.revoked_at = _now().isoformat()
        db.add(models.AuditLog(timestamp=g.revoked_at, user_email=user["email"], user_role=user.get("role") or "",
                               action="nexus_mcp_app_revoke", resource_type="nexus-mcp", resource_id=g.id,
                               details="{}", ip_address="", module="settings", kind="delete"))
        db.commit()
    return Response(status_code=204)
