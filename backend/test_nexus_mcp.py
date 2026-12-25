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


def _whdr(monkeypatch, email=ANA):
    """A connection that may make changes: the server switch, the person on its list, the token ticked."""
    monkeypatch.setenv("NEXUS_MCP_WRITE", "true")
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", f"{ANA}, {BO}")
    CURRENT["user"] = {"email": email, "role": "employee", "level": 1}
    r = client.post("/nexus-mcp/tokens", json={"label": "Laptop", "can_write": True})
    assert r.status_code == 201, r.text
    return {"Authorization": "Bearer " + r.json()["token"]}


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


def test_one_tool_writes_and_the_list_is_the_list():
    assert {t["name"] for t in T.TOOLS} == set(T._RUN) == {
        "whoami", "my_work", "search_tasks", "get_task", "find_people", "search_tickets", "get_ticket", "search_kb", "get_kb_page",
        "underwriting_deals", "underwriting_deal", "underwriting_packages", "underwriting_package_file",
        "underwriting_reading_format", "underwriting_file_reading",
        "list_reviews", "get_review", "marketing_numbers",
        # The schedule, approvals and Operations (Neil, 12/24/2026), each inside nexus_mcp_areas' harness.
        "my_schedule", "schedule_live", "schedule_teams", "team_schedule", "schedule_unshared", "schedule_confirmations",
        "approvals_waiting", "facility_numbers"}
    # ONE write, Neil's decision of 12/09/2026: a draft package reading. Another needs his word first.
    assert [t["name"] for t in T.TOOLS if not t["annotations"]["readOnlyHint"]] == ["underwriting_file_reading"]
    assert not any(t["annotations"]["destructiveHint"] for t in T.TOOLS)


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


# -- Underwriting (Neil, 12/09/2026): the grant is the door, and the one write files a DRAFT --

UW_READING = {
    "summary": "A 61,000 square foot facility in Reno.", "files": ["Maple OM.pdf"],
    "facts": [{"key": "price", "value": 7_900_000, "source": "Maple OM.pdf p. 2"},
              {"key": "capRate", "value": 6.1, "source": "Maple OM.pdf p. 2"}],
    "units": [{"label": "10x10 Climate", "count": 120, "sf": 100, "occupied": 104, "rate": 165, "source": "Maple OM.pdf p. 6"}],
}


def _uw_deal(name="Maple Street Storage"):
    model = {"purchase": {"price": 8_000_000}, "inPlace": {"brokerNoi": 580_000},
             "components": [{"name": "Storage", "units": [{"label": "10x10", "count": 100, "sf": 100, "streetRate": 150},
                                                          {"label": "10x20", "count": 40, "sf": 200, "phaseId": "ph1"}]}]}
    _add(m.UwDeal(id="d1", name=name, kind="acquisition", status="screening", city="Reno", state="NV",
                  base_scenario_id="s1", deleted_at="", updated_at="2026-12-01T00:00:00",
                  dates=[{"id": "a", "kind": "dd_end", "on": "2027-01-04", "note": "", "done": False},
                         {"id": "b", "kind": "other", "label": "Lender Call", "on": "", "done": False}]),
         m.UwScenario(id="s1", deal_id="d1", name="Base Case", model=model, results={"verdict": "pursue", "price": 8_000_000}),
         m.UwDeal(id="d2", name="In the Trash", kind="acquisition", status="passed", deleted_at="2026-12-02T00:00:00"))


def test_underwriting_is_behind_its_own_grant(monkeypatch):
    _uw_deal()
    hdr = _whdr(monkeypatch)                       # Ana: a Tasks grant, no Underwriting
    for name, args in (("underwriting_deals", {}), ("underwriting_deal", {"id": "d1"}), ("underwriting_packages", {}),
                       ("underwriting_reading_format", {}), ("underwriting_file_reading", {"reading": UW_READING}),
                       ("underwriting_package_file", {"package_id": "x", "file_id": "y"})):
        failed, text = _tool(hdr, name, **args)
        assert failed and "does not include Underwriting" in text and "Maple" not in text, name
    with database.SessionLocal() as db:
        assert db.query(m.UwPackage).count() == 0 and db.query(m.UwReading).count() == 0


def test_underwriting_reads_what_the_deal_holds():
    _uw_deal()
    GRANTS[ANA] = {"underwriting": 1}
    hdr = _hdr()
    failed, got = _tool(hdr, "underwriting_deals", query="reno")
    assert not failed and [d["name"] for d in got["deals"]] == ["Maple Street Storage"]      # never one in the Trash
    assert got["deals"][0]["headline"] == {"verdict": "pursue", "price": 8_000_000}
    assert _tool(hdr, "underwriting_deals")[1]["deals"][0]["id"] == "d1"
    failed, deal = _tool(hdr, "underwriting_deal", id="d1")
    assert not failed and deal["purchasePrice"] == 8_000_000 and deal["asPresented"] == {"brokerNoi": 580_000}
    assert [u["label"] for u in deal["unitMix"]] == ["10x10"]                               # what exists, not what a phase builds
    assert deal["keyDates"] == [{"what": "Due Diligence Ends", "on": "2027-01-04", "done": False, "note": ""}]   # only a row with a day
    assert _tool(hdr, "underwriting_deal", id="d2") == (True, "Deal not found")
    fmt = _tool(hdr, "underwriting_reading_format")[1]
    assert "price" in fmt["facts"]["keys"] and "never a guess" in fmt["about"]


def test_filing_a_reading_is_a_change_and_needs_the_same_three_gates(monkeypatch):
    """Read only by default, for a token and for an app that signed in alike: the
    filing tool is not listed and does not run, whatever the Underwriting grant."""
    _uw_deal()
    GRANTS[BO] = {"underwriting": 3}
    reader = _hdr(BO)
    names = [t["name"] for t in _rpc(reader, "tools/list").json()["result"]["tools"]]
    assert "underwriting_file_reading" not in names and "underwriting_deals" in names
    failed, text = _tool(reader, "underwriting_file_reading", reading=UW_READING, deal_id="d1")
    assert failed and "read only" in text and "Can Make Changes" in text
    writer = _whdr(monkeypatch, BO)
    assert "underwriting_file_reading" in [t["name"] for t in _rpc(writer, "tools/list").json()["result"]["tools"]]
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", ANA)             # taken off the list: gone at the next call
    assert _tool(writer, "underwriting_file_reading", reading=UW_READING, deal_id="d1")[0]
    with database.SessionLocal() as db:
        assert db.query(m.UwPackage).count() == 0 and db.query(m.UwReading).count() == 0


def test_a_viewer_cannot_file_and_an_editor_files_only_a_draft(monkeypatch):
    _uw_deal()
    GRANTS[ANA], GRANTS[BO] = {"underwriting": 1}, {"underwriting": 2}
    failed, text = _tool(_whdr(monkeypatch, ANA), "underwriting_file_reading", reading=UW_READING, deal_id="d1")
    assert failed and "takes Editor" in text
    hdr = _whdr(monkeypatch, BO)
    failed, got = _tool(hdr, "underwriting_file_reading", reading=UW_READING, deal_id="d1", sender="Avery Brokerage")
    assert not failed and got["filed"] and got["state"] == "draft" and not got["already_filed"]
    assert got["where"] == "Finance > Underwriting > Maple Street Storage > Received"
    assert got["kept_counts"]["facts"] == 1 and any("capRate" in x for x in got["left_out"])
    # Sent again (a client that retried): the same reading, on the package it made.
    failed, again = _tool(hdr, "underwriting_file_reading", reading=UW_READING, package_id=got["package_id"])
    assert not failed and again["already_filed"] and again["reading_id"] == got["reading_id"]
    with database.SessionLocal() as db:
        pk, rd = db.query(m.UwPackage).one(), db.query(m.UwReading).one()
        assert (pk.deal_id, pk.name, pk.sender, pk.created_by) == ("d1", "Maple OM", "Avery Brokerage", BO)
        assert (rd.source, rd.reader, rd.status, rd.kept) == ("assistant", BO, "draft", {})
        # The deal is exactly as it was: a draft changes no model, no rev, no market study.
        deal, sc = db.get(m.UwDeal, "d1"), db.get(m.UwScenario, "s1")
        assert sc.model["purchase"]["price"] == 8_000_000 and (deal.market or {}) == {} and (deal.market_rev or 0) == 0
        audit = db.query(m.AuditLog).filter(m.AuditLog.action == "nexus_mcp_underwriting_file_reading").all()
        assert len(audit) == 3 and all("7900000" not in (a.details or "") for a in audit)
    # With no deal it waits; a reading with nothing usable, or one that is not an object, is refused in words.
    failed, waiting = _tool(hdr, "underwriting_file_reading", reading={**UW_READING, "summary": "Another one."})
    assert not failed and waiting["where"] == "Finance > Underwriting > Deals > Packages Received"
    assert [p["id"] for p in _tool(hdr, "underwriting_packages")[1]["packages"]] == [waiting["package_id"]]
    failed, text = _tool(hdr, "underwriting_file_reading", reading={"facts": [{"key": "nope", "value": 1}]})
    assert failed and "Nothing in that reading could be used" in text
    assert _tool(hdr, "underwriting_file_reading", reading="price is 7.9m")[0]
    assert _tool(hdr, "underwriting_file_reading", reading=UW_READING, deal_id="d2") == (True, "Deal not found")
    with database.SessionLocal() as db:
        assert db.query(m.UwPackage).count() == 2                                            # the refused ones left nothing


def test_a_package_file_is_read_in_parts_and_a_scan_as_a_picture(monkeypatch):
    from routers import underwriting_packages as P
    _uw_deal()
    GRANTS[ANA] = {"underwriting": 1}
    _add(m.UwPackage(id="p1", deal_id="d1", name="Maple", removed_at="", created_at="2026-12-03T00:00:00", files=[
        {"id": "f1", "name": "Rent Roll.csv", "url": "data:text/csv,x"}, {"id": "f2", "name": "site.png", "url": "data:x,y"}]))
    rows = "Unit,Size,Rent\n" + "".join(f"{n},10x10,95\n" for n in range(101, 1400))
    from PIL import Image
    import io
    png = io.BytesIO()
    Image.new("RGB", (400, 300), "white").save(png, format="PNG")
    monkeypatch.setattr(P, "_fetch", lambda url: rows.encode() if "csv" in url else png.getvalue())
    P._text_cache.clear()
    hdr = _hdr()
    deal = _tool(hdr, "underwriting_deal", id="d1")[1]
    assert [f["name"] for f in deal["packages"][0]["files"]] == ["Rent Roll.csv", "site.png"]
    assert "url" not in json.dumps(deal)                                                    # a link never leaves through here
    failed, part = _tool(hdr, "underwriting_package_file", package_id="p1", file_id="f1")
    assert not failed and part["kind"] == "sheet" and "row 2: 101 | 10x10 | 95" in part["text"] and part["next_offset"]
    more = _tool(hdr, "underwriting_package_file", package_id="p1", file_id="f1", offset=part["next_offset"])[1]
    assert more["text"] and more["text"] != part["text"]
    failed, scan = _tool(hdr, "underwriting_package_file", package_id="p1", file_id="f2")
    assert not failed and scan["text"] == "" and "page=1" in scan["note"]
    out = _rpc(hdr, "tools/call", {"name": "underwriting_package_file",
                                   "arguments": {"package_id": "p1", "file_id": "f2", "page": 1}}).json()["result"]
    assert not out["isError"] and [c["type"] for c in out["content"]] == ["text", "image"]
    assert out["content"][1]["mimeType"] == "image/jpeg" and out["content"][1]["data"]
    assert _tool(hdr, "underwriting_package_file", package_id="p1", file_id="nope") == (True, "File not found")
    assert _tool(hdr, "underwriting_package_file", package_id="gone", file_id="f1") == (True, "Package not found")
