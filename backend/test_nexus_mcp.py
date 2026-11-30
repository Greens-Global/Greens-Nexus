"""The Nexus MCP server: off until told, its own token or nothing, each call as
the token's owner, read only, and never what that person cannot open."""
import json
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
from routers import nexus_mcp as N  # noqa: E402

ANA, BO = "ana@greensglobal.com", "bo@greensglobal.com"
CURRENT = {}
GRANTS = {}
_app = FastAPI()
_app.include_router(N.router)
_app.dependency_overrides[auth.get_current_user] = lambda: dict(CURRENT["user"])
client = TestClient(_app)


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setenv("NEXUS_MCP", "true")
    monkeypatch.setenv("NEXUS_MCP_USERS", f"{ANA}, {BO}")
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    GRANTS.clear()
    GRANTS.update({ANA: {"tasks": 1}, BO: {"tasks": 1}})
    _add(m.NexusEmployee(id="a", first_name="Ana", last_name="A", work_email=ANA, status="active"),
         m.NexusEmployee(id="b", first_name="Bo", last_name="B", work_email=BO, status="active"))
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _token(email=ANA):
    CURRENT["user"] = {"email": email, "role": "employee", "level": 1}
    r = client.post("/nexus-mcp/tokens", json={"label": "Laptop"})
    assert r.status_code == 201, r.text
    return r.json()


def _hdr(email=ANA):
    return {"Authorization": "Bearer " + _token(email)["token"]}


def _rpc(hdr, method, params=None):
    return client.post("/nexus-mcp/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})


def _tool(hdr, name, **args):
    out = _rpc(hdr, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = out["content"][0]["text"]
    return out["isError"], (text if out["isError"] else json.loads(text))


def test_off_by_default_and_for_listed_people_only(monkeypatch):
    hdr = _hdr()
    assert _rpc(hdr, "ping").status_code == 200
    monkeypatch.setenv("NEXUS_MCP_USERS", "")
    assert _rpc(hdr, "ping").status_code == 403
    assert client.post("/nexus-mcp/tokens", json={}).status_code == 404
    assert client.get("/nexus-mcp/tokens").json()["enabled"] is False
    monkeypatch.setenv("NEXUS_MCP_USERS", "everyone")
    assert _rpc(hdr, "ping").status_code == 200
    monkeypatch.delenv("NEXUS_MCP")
    assert _rpc(hdr, "ping").status_code == 404


def test_only_a_live_token_opens_it():
    t = _token()
    hdr = {"Authorization": "Bearer " + t["token"]}
    for bad in ({}, {"Authorization": "Bearer nxbn_x"}, {"Authorization": "Bearer nxmcp_x"}):
        assert _rpc(bad, "ping").status_code == 401
    assert _rpc({**hdr, "Origin": "https://evil.test"}, "ping").status_code == 403
    with database.SessionLocal() as db:
        row = db.get(m.NexusMcpToken, t["id"])
        assert t["token"] not in json.dumps({c.name: getattr(row, c.name) for c in row.__table__.columns})
    CURRENT["user"] = {"email": BO, "role": "employee", "level": 1}
    assert client.delete(f"/nexus-mcp/tokens/{t['id']}").status_code == 404      # not theirs
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    assert client.delete(f"/nexus-mcp/tokens/{t['id']}").status_code == 204
    assert _rpc(hdr, "ping").status_code == 401


def test_an_expired_token_is_dead():
    t = _token()
    with database.SessionLocal() as db:
        db.get(m.NexusMcpToken, t["id"]).expires_at = "2020-01-01T00:00:00+00:00"
        db.commit()
    assert _rpc({"Authorization": "Bearer " + t["token"]}, "ping").status_code == 401


@pytest.mark.parametrize("field,value", [("status", "offboarded"), ("status", "inactive"), ("identity_type", "guest"), ("identity_type", "external")])
def test_leavers_and_outsiders_lose_it_at_once(field, value):
    hdr = _hdr()
    with database.SessionLocal() as db:
        setattr(db.get(m.NexusEmployee, "a"), field, value)
        db.commit()
    assert _rpc(hdr, "ping").status_code == 403


def test_no_token_under_act_as():
    assert client.post("/nexus-mcp/tokens", json={}, headers={"X-Act-As-Session": "s"}).status_code == 404


def test_protocol():
    hdr = _hdr()
    got = _rpc(hdr, "initialize", {"protocolVersion": "1999-01-01"}).json()["result"]
    assert got["protocolVersion"] == N.PROTOCOLS[0] and got["serverInfo"]["name"] == "greens-nexus"
    assert client.post("/nexus-mcp/mcp", headers=hdr, json={"jsonrpc": "2.0", "method": "notifications/initialized"}).status_code == 202
    assert client.get("/nexus-mcp/mcp", headers=hdr).status_code == 405
    assert _rpc(hdr, "nope").json()["error"]["code"] == -32601
    assert _rpc(hdr, "tools/call", {"name": ["x"]}).json()["error"]["code"] == -32602
    assert client.post("/nexus-mcp/mcp", headers=hdr, json=[]).json()["error"]["code"] == -32600
    for args in ({}, {"query": "x"}, {"query": 5}, {"query": "ab", "limit": True}, {"query": "ab", "limit": 99}, {"query": "ab", "z": 1}):
        assert _tool(hdr, "search_tasks", **args)[0] is True, args


def test_every_tool_is_read_only_and_the_list_is_the_list():
    assert {t["name"] for t in T.TOOLS} == set(T._RUN) == {
        "whoami", "my_work", "search_tasks", "get_task", "search_tickets", "get_ticket", "search_kb", "get_kb_page"}
    assert all(t["annotations"]["readOnlyHint"] for t in T.TOOLS)


def test_tasks_follow_the_persons_own_sight_and_grant():
    _add(m.Task(id="t1", title="Fix the gate", description="<p>One</p><p>Two &amp; three</p>", assignee_email=ANA, created_by=ANA, created_at="2026-01-01"),
         m.TaskProject(id="p1", name="Gate project", access_level="private", owner_email=ANA),
         m.Task(id="t2", title="Gate secret", project_id="p1", access_level="private", assignee_email=ANA, created_by=ANA, created_at="2026-01-01"),
         m.TaskComment(id="c1", task_id="t2", author_email=ANA, body="<p>hello</p>", created_at="2026-01-01"))
    ana, bo = _hdr(), _hdr(BO)
    assert "t2" in {t["id"] for t in _tool(ana, "search_tasks", query="gate")[1]["tasks"]}
    assert _tool(ana, "get_task", id="t2")[1]["comments"][0]["text"] == "hello"
    assert _tool(ana, "get_task", id="t1")[1]["description"] == "One\nTwo & three"
    assert "t2" not in {t["id"] for t in _tool(bo, "search_tasks", query="gate")[1]["tasks"]}
    assert _tool(bo, "get_task", id="t2") == (True, "Task not found")
    assert "t1" in json.dumps(_tool(ana, "my_work")[1])
    GRANTS[ANA] = {}
    assert _tool(ana, "get_task", id="t1")[0] is True
    assert _tool(ana, "my_work")[1]["counts"]["total"] == 0


def test_tickets_no_confidential_no_internal_no_strangers():
    _add(m.TaskTicket(id="k1", code="41", subject="Printer jam", requester_email=ANA, status="open", created_at="2026-01-01"),
         m.TaskTicket(id="k2", code="42", subject="Printer pay question", requester_email=ANA, status="open", confidential_desk="hr", created_at="2026-01-01"),
         m.TaskComment(id="c1", task_id="k1", author_email=ANA, body="public", created_at="1"),
         m.TaskComment(id="c2", task_id="k1", author_email=BO, body="desk only", internal=True, created_at="2"))
    GRANTS[BO] = {}                                  # off the desk (a Tasks grant works it in the default mode)
    ana, bo = _hdr(), _hdr(BO)
    assert [t["id"] for t in _tool(ana, "search_tickets", query="printer")[1]["tickets"]] == ["k1"]
    assert [c["text"] for c in _tool(ana, "get_ticket", id="k1")[1]["comments"]] == ["public"]
    assert _tool(ana, "get_ticket", id="k2") == (True, "Ticket not found")          # even its own requester
    work = json.dumps(_tool(ana, "my_work")[1])
    assert "Printer jam" in work and "pay question" not in work
    assert _tool(bo, "search_tickets", query="printer")[1]["tickets"] == []
    assert _tool(bo, "get_ticket", id="k1") == (True, "Ticket not found")
    GRANTS[BO] = {"tickets": 3}                                                      # the desk
    assert [c["text"] for c in _tool(bo, "get_ticket", id="k1")[1]["comments"]] == ["public"]
    assert _tool(bo, "get_ticket", id="k2") == (True, "Ticket not found")


def test_kb_published_only_paged_and_not_counted_as_read():
    _add(m.KbDocument(id="d1", title="Gate policy", status="approved", content_text="gate " * 5000, views=0),
         m.KbDocument(id="d2", title="Gate draft", status="draft", owner_email=ANA, content_text="gate"))
    hdr = _hdr()
    assert [r["id"] for r in _tool(hdr, "search_kb", query="gate")[1]["results"]] == ["d1"]
    one = _tool(hdr, "get_kb_page", id="d1")[1]
    assert len(one["text"]) == T.TEXT_MAX and one["next_offset"] == T.TEXT_MAX
    assert _tool(hdr, "get_kb_page", id="d1", offset=24000)[1]["next_offset"] is None
    assert _tool(hdr, "get_kb_page", id="d2") == (True, "Page not found")            # a draft, even its owner's
    with database.SessionLocal() as db:
        assert (db.get(m.KbDocument, "d1").views or 0) == 0


def test_each_call_is_on_record_without_its_words_and_a_crash_says_nothing(monkeypatch):
    hdr = _hdr()
    _tool(hdr, "search_kb", query="very private words")
    with database.SessionLocal() as db:
        row = db.query(m.AuditLog).filter(m.AuditLog.action == "nexus_mcp_search_kb").one()
        assert row.user_email == ANA and "private" not in (row.details or "") + (row.resource_id or "")

    def boom(*a):
        raise RuntimeError("secret internals")
    monkeypatch.setitem(T._RUN, "whoami", boom)
    assert _tool(hdr, "whoami") == (True, "Nexus could not answer that just now")
