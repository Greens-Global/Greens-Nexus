"""Connecting Claude to Nexus by signing in (routers/nexus_mcp_oauth.py): the
whole OAuth dance, and every way it must refuse."""
import base64
import hashlib
import os
import tempfile
from urllib.parse import parse_qs, urlparse

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
from routers import nexus_mcp as N  # noqa: E402
from routers import nexus_mcp_oauth as O  # noqa: E402

ANA, BO = "ana@greensglobal.com", "bo@greensglobal.com"
CLAUDE = "https://claude.ai/api/mcp/auth_callback"
CURRENT = {}
_app = FastAPI()
_app.include_router(N.router)
_app.include_router(O.router)
_app.dependency_overrides[auth.get_current_user] = lambda: dict(CURRENT["user"])
client = TestClient(_app, follow_redirects=False)


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setenv("NEXUS_MCP", "true")
    monkeypatch.setenv("NEXUS_MCP_USERS", "everyone")
    monkeypatch.setenv("NEXUS_MCP_WRITE", "true")
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", ANA)
    monkeypatch.setenv("NEXUS_API_BASE", "https://api.test")
    monkeypatch.setenv("NEXUS_APP_URL", "https://app.test")
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: {"tasks": 2})
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    with database.SessionLocal() as db:
        db.add_all([m.NexusEmployee(id=e[:2], first_name=e[:2], last_name="X", work_email=e, status="active")
                    for e in (ANA, BO)])
        db.commit()
    yield


VERIFIER = "v" * 50
CHALLENGE = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).decode().rstrip("=")


def _register(uris=(CLAUDE,)):
    return client.post("/nexus-mcp/oauth/register", json={"client_name": "Claude", "redirect_uris": list(uris)})


def _req(client_id, redirect=CLAUDE, **kw):
    q = {"response_type": "code", "client_id": client_id, "redirect_uri": redirect, "code_challenge": CHALLENGE,
         "code_challenge_method": "S256", "state": "st8", **kw}
    r = client.get("/nexus-mcp/oauth/authorize", params=q)
    return r


def _code(email=ANA, can_write=True):
    cid = _register().json()["client_id"]
    loc = _req(cid).headers["location"]
    assert loc.startswith("https://app.test/connect-ai?req=")
    req = parse_qs(urlparse(loc).query)["req"][0]
    CURRENT["user"] = {"email": email, "role": "employee", "level": 1}
    shown = client.get("/nexus-mcp/oauth/request", params={"req": req}).json()
    assert shown["client"] == "Claude" and shown["returnsTo"] == "claude.ai"
    back = client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": True, "can_write": can_write}).json()["redirect"]
    q = parse_qs(urlparse(back).query)
    assert back.startswith(CLAUDE) and q["state"] == ["st8"]
    return q["code"][0]


def _trade(code, verifier=VERIFIER):
    return client.post("/nexus-mcp/oauth/token", data={"grant_type": "authorization_code", "code": code,
                                                       "redirect_uri": CLAUDE, "code_verifier": verifier})


def _tools(access):
    r = client.post("/nexus-mcp/mcp", headers={"Authorization": "Bearer " + access},
                    json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    return r.status_code, ({t["name"] for t in r.json()["result"]["tools"]} if r.status_code == 200 else set())


def test_discovery_points_claude_at_the_sign_in():
    r = client.post("/nexus-mcp/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
    assert r.status_code == 401
    assert 'resource_metadata="https://api.test/.well-known/oauth-protected-resource/nexus-mcp/mcp"' in r.headers["www-authenticate"]
    pr = client.get("/.well-known/oauth-protected-resource/nexus-mcp/mcp").json()
    assert pr["resource"] == "https://api.test/nexus-mcp/mcp" and pr["authorization_servers"] == ["https://api.test"]
    md = client.get("/.well-known/oauth-authorization-server").json()
    assert md["code_challenge_methods_supported"] == ["S256"] and md["registration_endpoint"].endswith("/register")


def test_off_means_404(monkeypatch):
    monkeypatch.delenv("NEXUS_MCP")
    assert client.get("/.well-known/oauth-authorization-server").status_code == 404
    assert _register().status_code == 404


def test_only_claude_or_this_computer_may_register():
    assert _register().status_code == 201
    assert _register(("http://localhost:33418/callback",)).status_code == 201
    assert _register(("http://127.0.0.1:5000",)).status_code == 201
    for bad in ("https://evil.test/cb", "http://claude.ai/api/mcp/auth_callback", "http://localhost.evil.test/cb"):
        assert _register((bad,)).json()["error"] == "invalid_redirect_uri", bad


def test_authorize_never_sends_the_browser_somewhere_unchecked():
    cid = _register().json()["client_id"]
    assert _req(cid, redirect="https://evil.test/cb").status_code == 400            # not this client's address
    assert _req(cid[:-3] + "AAA").status_code == 400                                 # forged client id
    plain = _req(cid, code_challenge_method="plain")
    assert plain.status_code == 302 and "error=invalid_request" in plain.headers["location"]


def test_the_whole_dance_with_make_changes():
    tok = _trade(_code()).json()
    assert tok["token_type"] == "Bearer" and tok["access_token"].startswith("nxmcpa_") and "nexus.write" in tok["scope"]
    status, names = _tools(tok["access_token"])
    assert status == 200 and {"whoami", "create_task"} <= names
    with database.SessionLocal() as db:
        g = db.query(m.NexusMcpGrant).one()
        assert g.refresh_hash != tok["refresh_token"] and tok["refresh_token"] not in str(g.__dict__)
        bell = db.query(m.NexusNotification).filter_by(recipient=ANA).one()
        assert "Revoke" in bell.body


def test_read_only_unless_chosen_and_allowed():
    tok = _trade(_code(can_write=False)).json()
    assert "create_task" not in _tools(tok["access_token"])[1]
    tok = _trade(_code(BO, can_write=True)).json()                                  # Bo is not on the write list
    assert "create_task" not in _tools(tok["access_token"])[1] and tok["scope"] == "nexus.read offline_access"


def test_a_code_works_once_and_needs_its_verifier():
    code = _code()
    assert _trade(code, verifier="w" * 50).json()["error"] == "invalid_grant"
    assert _trade(code).status_code == 200
    assert _trade(code).json()["error"] == "invalid_grant"


def _refresh(token):
    return client.post("/nexus-mcp/oauth/token", data={"grant_type": "refresh_token", "refresh_token": token}).json()


def test_a_connection_is_said_to_outlast_its_first_hour():
    """ChatGPT keeps one past the hour only where the server offers this scope."""
    for path in ("/.well-known/oauth-protected-resource/nexus-mcp/mcp", "/.well-known/oauth-authorization-server"):
        assert "offline_access" in client.get(path).json()["scopes_supported"]


def test_refresh_rotates_and_revoke_ends_everything():
    tok = _trade(_code()).json()
    r = client.post("/nexus-mcp/oauth/token", data={"grant_type": "refresh_token", "refresh_token": tok["refresh_token"]})
    new = r.json()
    assert r.status_code == 200 and new["refresh_token"] != tok["refresh_token"]
    # The answer was lost on the way: asked again within two minutes, the same one comes back (12/28/2026).
    again = _refresh(tok["refresh_token"])
    assert again["refresh_token"] == new["refresh_token"] and _tools(again["access_token"])[0] == 200
    with database.SessionLocal() as db:
        db.query(m.NexusMcpGrant).update({"last_used_at": "2026-01-01T00:00:00+00:00"})
        db.commit()
    assert _refresh(tok["refresh_token"])["error"] == "invalid_grant"                # ... and not after that
    newer = _refresh(new["refresh_token"])
    assert _refresh(tok["refresh_token"])["error"] == "invalid_grant"                # nor two refreshes back
    new = newer
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    apps = client.get("/nexus-mcp/tokens").json()["apps"]
    assert [a["name"] for a in apps] == ["Claude"]
    CURRENT["user"] = {"email": BO, "role": "employee", "level": 1}
    assert client.delete(f"/nexus-mcp/grants/{apps[0]['id']}").status_code == 404   # not theirs
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    assert client.delete(f"/nexus-mcp/grants/{apps[0]['id']}").status_code == 204
    assert _tools(new["access_token"])[0] == 401
    assert client.post("/nexus-mcp/oauth/token", data={"grant_type": "refresh_token",
                                                       "refresh_token": new["refresh_token"]}).json()["error"] == "invalid_grant"


def test_cancel_sends_access_denied():
    cid = _register().json()["client_id"]
    req = parse_qs(urlparse(_req(cid).headers["location"]).query)["req"][0]
    back = client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": False}).json()["redirect"]
    assert "error=access_denied" in back and "code=" not in back


def test_people_rules_hold_at_every_step(monkeypatch):
    cid = _register().json()["client_id"]
    req = parse_qs(urlparse(_req(cid).headers["location"]).query)["req"][0]
    assert client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": True},
                       headers={"X-Act-As-Session": "s"}).status_code == 403
    tok = _trade(_code()).json()
    monkeypatch.setenv("NEXUS_MCP_USERS", BO)                                        # taken off the list
    assert _tools(tok["access_token"])[0] == 403
    assert client.post("/nexus-mcp/oauth/token", data={"grant_type": "refresh_token",
                                                       "refresh_token": tok["refresh_token"]}).json()["error"] == "invalid_grant"
    monkeypatch.setenv("NEXUS_MCP_USERS", "everyone")
    with database.SessionLocal() as db:
        db.get(m.NexusEmployee, "bo").status = "offboarded"
        db.commit()
    assert client.get("/nexus-mcp/oauth/request", params={"req": req}).status_code == 200      # Ana still fine
    CURRENT["user"] = {"email": BO, "role": "employee", "level": 1}
    assert client.get("/nexus-mcp/oauth/request", params={"req": req}).status_code == 403


def test_an_old_request_expires(monkeypatch):
    cid = _register().json()["client_id"]
    req = parse_qs(urlparse(_req(cid).headers["location"]).query)["req"][0]
    real = O.time.time
    monkeypatch.setattr(O.time, "time", lambda: real() + O.REQUEST_SEC + 5)
    assert client.get("/nexus-mcp/oauth/request", params={"req": req}).status_code == 410


CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect"


def test_chatgpt_connects_unless_it_is_turned_off(monkeypatch):
    """Neil, 12/24/2026: "we have to build for all ai not just Claude" - no switch to find first."""
    per_connector = "https://chatgpt.com/connector/oauth/abc_123-XY"
    monkeypatch.setenv("NEXUS_MCP_CHATGPT", "false")
    for uri in (CHATGPT, per_connector):
        assert _register((uri,)).json()["error"] == "invalid_redirect_uri", uri
    monkeypatch.delenv("NEXUS_MCP_CHATGPT")
    for uri in (CHATGPT, per_connector):
        assert _register((uri,)).status_code == 201, uri
    for bad in ("https://chatgpt.com.evil.test/connector_platform_oauth_redirect",
                "http://chatgpt.com/connector_platform_oauth_redirect",
                "https://chatgpt.com/connector/oauth/../../steal", "https://evil.test/connector/oauth/x"):
        assert _register((bad,)).json()["error"] == "invalid_redirect_uri", bad
    # A client registered while it was on stops working the moment it is off.
    cid = _register((CHATGPT,)).json()["client_id"]
    assert _req(cid, redirect=CHATGPT).status_code == 302
    monkeypatch.setenv("NEXUS_MCP_CHATGPT", "false")
    assert _req(cid, redirect=CHATGPT).status_code == 400


def test_chatgpt_whole_dance(monkeypatch):
    monkeypatch.delenv("NEXUS_MCP_CHATGPT", raising=False)
    cid = client.post("/nexus-mcp/oauth/register",
                      json={"client_name": "ChatGPT", "redirect_uris": [CHATGPT]}).json()["client_id"]
    req = parse_qs(urlparse(_req(cid, redirect=CHATGPT).headers["location"]).query)["req"][0]
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    # The same access as Claude (Visesh, 12/23/2026): Marketing is not needed to connect.
    shown = client.get("/nexus-mcp/oauth/request", params={"req": req}).json()
    assert shown["client"] == "ChatGPT" and shown["returnsTo"] == "chatgpt.com"
    assert "marketingOnly" not in shown and shown["marketing"] == 0 and shown["canWrite"] is True
    back = client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": True}).json()["redirect"]
    q = parse_qs(urlparse(back).query)
    assert back.startswith(CHATGPT) and q["state"] == ["st8"]
    token = client.post("/nexus-mcp/oauth/token", data={"grant_type": "authorization_code", "code": q["code"][0],
                                                         "redirect_uri": CHATGPT, "code_verifier": VERIFIER})
    assert token.status_code == 200 and token.json()["access_token"]


def test_every_reply_names_this_server():
    """RFC 9207: the issuer rides every redirect back, and the metadata says so (ChatGPT checks it)."""
    meta = client.get("/.well-known/oauth-authorization-server").json()
    assert meta["authorization_response_iss_parameter_supported"] is True
    cid = _register().json()["client_id"]
    req = parse_qs(urlparse(_req(cid).headers["location"]).query)["req"][0]
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    for allow in (True, False):
        back = client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": allow}).json()["redirect"]
        assert parse_qs(urlparse(back).query)["iss"] == [meta["issuer"]]
    err = _req(cid, code_challenge_method="plain").headers["location"]
    assert parse_qs(urlparse(err).query)["iss"] == [meta["issuer"]]


def test_connecting_the_same_assistant_again_ends_the_older_connection(monkeypatch):
    """Neil, 12/26/2026: production held 20 live connections and 8 in use."""
    monkeypatch.delenv("NEXUS_MCP_CHATGPT", raising=False)
    first = _trade(_code()).json()
    theirs = _trade(_code(BO)).json()                                               # another person's is never touched
    # ChatGPT is another assistant: connecting it leaves Claude connected.
    cid = client.post("/nexus-mcp/oauth/register", json={"client_name": "ChatGPT", "redirect_uris": [CHATGPT]}).json()["client_id"]
    req = parse_qs(urlparse(_req(cid, redirect=CHATGPT).headers["location"]).query)["req"][0]
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    back = client.post("/nexus-mcp/oauth/approve", json={"req": req, "allow": True}).json()["redirect"]
    gpt = client.post("/nexus-mcp/oauth/token", data={"grant_type": "authorization_code", "code": parse_qs(urlparse(back).query)["code"][0],
                                                       "redirect_uri": CHATGPT, "code_verifier": VERIFIER}).json()
    assert _tools(first["access_token"])[0] == 200 and _tools(gpt["access_token"])[0] == 200
    # Claude again: the older Claude connection ends at once, access token and refresh token alike.
    second = _trade(_code()).json()
    assert _tools(second["access_token"])[0] == 200 and _tools(first["access_token"])[0] == 401
    assert client.post("/nexus-mcp/oauth/token", data={"grant_type": "refresh_token",
                                                       "refresh_token": first["refresh_token"]}).json()["error"] == "invalid_grant"
    assert _tools(gpt["access_token"])[0] == 200 and _tools(theirs["access_token"])[0] == 200
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    assert sorted(a["name"] for a in client.get("/nexus-mcp/tokens").json()["apps"]) == ["ChatGPT", "Claude"]
    with database.SessionLocal() as db:
        assert db.query(m.AuditLog).filter_by(action="nexus_mcp_app_replaced", user_email=ANA).count() == 1
