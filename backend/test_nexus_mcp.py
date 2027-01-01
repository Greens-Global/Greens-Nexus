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
    for args in ({}, {"query": "x"}, {"query": 5}, {"query": "ab", "limit": True}, {"query": "ab", "limit": 0}, {"query": "ab", "z": 1}):
        assert _tool(hdr, "search_tasks", **args)[0] is True, args


def test_one_tool_writes_and_the_list_is_the_list():
    assert {t["name"] for t in T.TOOLS} == set(T._RUN) == {
        "whoami", "my_work", "my_updates", "search_tasks", "get_task", "find_people", "search_tickets", "get_ticket",
        "search_kb", "get_kb_page",
        "underwriting_deals", "underwriting_deal", "underwriting_packages", "underwriting_package_file",
        "underwriting_reading_format", "underwriting_file_reading",
        "list_reviews", "get_review", "marketing_numbers",
        # The schedule, approvals and Operations (Neil, 12/24/2026), each inside nexus_mcp_areas' harness.
        "my_schedule", "schedule_live", "schedule_teams", "team_schedule", "schedule_unshared", "schedule_confirmations",
        "schedule_who_can_cover",                         # Neil, 12/29/2026 ("Ok"): who can cover a day - a read
        "approvals_waiting", "facility_numbers",
        # Round three (Neil, 12/26/2026): where a ticket goes, the usage report, files, everyday reads, the
        # caller's own time off, Construction jobs and Properties - each by its module's own rule.
        "ticket_options", "assistant_usage", "task_files", "read_task_file", "ticket_files", "read_ticket_file",
        "my_day", "who_is_in", "nexus_status", "find_notes", "get_note", "my_time_off",
        "construction_jobs", "construction_job", "construction_punch", "construction_inspections", "construction_daily_logs",
        "find_properties", "get_property", "property_records", "property_dates",
        # Round four (Neil, 12/26/2026: "start asking the data"): Accounting reports, Operations reports, one
        # search and vendors, Nexus Sign status, What's New, announcements, items and the caller's own requests.
        "accounting_entities", "accounting_income_statement", "accounting_balance_sheet", "accounting_trial_balance",
        "accounting_cash_position", "accounting_account_lines", "accounting_spend_by_vendor", "accounting_entry",
        "ops_rent_roll", "ops_revenue", "ops_delinquency", "ops_rates", "ops_rent_increases", "ops_activity",
        "search_nexus", "resolve_refs", "find_vendors", "get_vendor",
        "sign_requests", "sign_request", "whats_new", "announcements",
        "my_items", "find_items", "my_purchase_requests", "my_reimbursements",
        "intacct_records",          # vendor, customer, item, class and department records (Neil, 12/29/2026)
        # The two ChatGPT's deep research and company knowledge look for by name (Neil, 12/28/2026).
        "search", "fetch",
        "time_sheet"}               # one's own Time Sheet, or one of one's people's (Neil, 12/31/2026)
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


# -- 12/25/2026: what two weeks of real use showed assistants getting stuck on --

def _proj_world():
    """Ana's private project with three tasks in it, one of them done, and a task of Bo's outside it."""
    _add(m.TaskProject(id="p1", name="GS Fairfield", access_level="private", owner_email=ANA),
         m.Task(id="t1", code="TASK-12", title="GSF Fairfield - Banner", project_id="p1", access_level="private",
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-01", due_on="2026-12-20"),
         m.Task(id="t2", code="TASK-13", title="Fairfield fence repairs", project_id="p1", access_level="private",
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-02", due_on="2026-12-28"),
         m.Task(id="t3", code="TASK-14", title="Fairfield gate keypad", project_id="p1", access_level="private",
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-03", completed=True,
                completed_at="2026-12-01T10:00:00"),
         m.Task(id="t4", code="TASK-15", title="Order a banner", assignee_email=BO, assignee_emails=[BO],
                created_by=BO, created_at="2026-01-04"))


def test_a_task_is_found_by_the_code_people_say():
    _proj_world()
    ana, bo = _hdr(), _hdr(BO)
    for said in ("TASK-12", "task-12", "task 12", "#12", "12"):
        assert _tool(ana, "get_task", id=said)[1]["id"] == "t1", said
    assert _tool(bo, "get_task", id="TASK-12") == (True, "Task not found")        # a code opens nothing an id would not
    assert _tool(ana, "get_task", id="TASK-999") == (True, "Task not found")
    # Codes repeat (760 of them in production): one of theirs is theirs; two of theirs are never guessed between.
    _add(m.Task(id="t5", code="TASK-12", title="Bo's twelve", access_level="private", assignee_email=BO,
                assignee_emails=[BO], created_by=BO, created_at="2026-01-05"))
    assert _tool(ana, "get_task", id="TASK-12")[1]["id"] == "t1" and _tool(bo, "get_task", id="TASK-12")[1]["id"] == "t5"
    _add(m.Task(id="t6", code="TASK-12", title="Ana's other twelve", assignee_email=ANA, assignee_emails=[ANA],
                created_by=ANA, created_at="2026-01-06"))
    err, why = _tool(ana, "get_task", id="TASK-12")
    assert err and "2 tasks" in why and "t1" in why and "t6" in why and "t5" not in why


def test_a_ticket_is_found_by_its_number_and_an_ask_hr_one_never():
    _add(m.TaskTicket(id="k1", code="000041", subject="Printer jam", requester_email=ANA, status="open", created_at="2026-01-01"),
         m.TaskTicket(id="k2", code="000042", subject="Pay question", requester_email=ANA, status="open",
                      confidential_desk="hr", created_at="2026-01-01"))
    GRANTS[BO] = {}
    ana, bo = _hdr(), _hdr(BO)
    for said in ("000041", "41", "#41", "ticket 41"):
        assert _tool(ana, "get_ticket", id=said)[1]["id"] == "k1", said
    assert _tool(bo, "get_ticket", id="41") == (True, "Ticket not found")
    assert _tool(ana, "get_ticket", id="42") == (True, "Ticket not found")


def test_search_takes_words_in_any_order_and_lists_a_project_or_a_person():
    _proj_world()
    ana, bo = _hdr(), _hdr(BO)
    got = _tool(ana, "search_tasks", query="banner fairfield")[1]                  # was: nothing, the words are not one phrase
    assert [t["id"] for t in got["tasks"]] == ["t1"] and got["tasks"][0]["projectName"] == "GS Fairfield"
    assert got["tasks"][0]["dueOn"] == "2026-12-20" and got["tasks"][0]["assignees"] == [ANA]
    assert [p["id"] for p in _tool(ana, "search_tasks", query="fairfield gs")[1]["projects"]] == ["p1"]
    assert _tool(ana, "search_tasks", query="TASK-13")[1]["tasks"][0]["id"] == "t2"
    # A project's tasks, by its name or its id: open ones unless asked.
    assert [t["id"] for t in _tool(ana, "search_tasks", project="gs fairfield")[1]["tasks"]] == ["t1", "t2"]
    assert [t["id"] for t in _tool(ana, "search_tasks", project="p1", state="completed")[1]["tasks"]] == ["t3"]
    # A repeat nobody did is closed, not completed.
    _add(m.Task(id="t9", code="TASK-99", title="Nobody did this", project_id="p1", status="missed", completed=True,
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-07"))
    assert [t["id"] for t in _tool(ana, "search_tasks", project="p1", state="completed")[1]["tasks"]] == ["t3"]
    with database.SessionLocal() as db:
        db.query(m.Task).filter(m.Task.id == "t9").delete()
        db.commit()
    everything = _tool(ana, "search_tasks", project="p1", state="all", limit=2)[1]
    assert everything["total"] == 3 and everything["next_offset"] == 2
    assert len(_tool(ana, "search_tasks", project="p1", state="all", limit=2, offset=2)[1]["tasks"]) == 1
    # One person's, and by when it is due.
    assert {t["id"] for t in _tool(ana, "search_tasks", assignee="me")[1]["tasks"]} == {"t1", "t2"}
    assert [t["id"] for t in _tool(ana, "search_tasks", assignee="me", due_from="2026-12-21", due_to="2026-12-31")[1]["tasks"]] == ["t2"]
    assert [t["id"] for t in _tool(ana, "search_tasks", assignee="Bo B")[1]["tasks"]] == ["t4"]
    # Never more than the person's own sight: Bo finds neither the private tasks nor their project.
    assert [t["id"] for t in _tool(bo, "search_tasks", query="banner")[1]["tasks"]] == ["t4"]
    assert _tool(bo, "search_tasks", query="fairfield")[1]["projects"] == []
    err, why = _tool(bo, "search_tasks", project="GS Fairfield")
    assert err and "No project of yours" in why
    assert _tool(bo, "search_tasks", assignee=ANA)[1]["tasks"] == []
    # Something to look for is still asked for, and a date is a date.
    assert _tool(ana, "search_tasks")[0] and _tool(ana, "search_tasks", state="open")[0]
    assert _tool(ana, "search_tasks", assignee="me", due_to="the 31st")[0]
    assert "Nobody on the Nexus People list" in _tool(ana, "search_tasks", assignee="Zed Nobody")[1]


def test_several_tasks_are_read_in_one_call_with_their_subtasks():
    _proj_world()
    _add(m.Task(id="s1", code="TASK-20", title="Measure the banner", parent_task_id="t1", access_level="private",
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-07", position=1),
         m.Task(id="s2", code="TASK-21", title="Hang the banner", parent_task_id="t1", access_level="private",
                assignee_email=ANA, assignee_emails=[ANA], created_by=ANA, created_at="2026-01-08", position=2, completed=True),
         *[m.TaskComment(id=f"c{i}", task_id="t1", author_email=ANA, body=f"note {i}", created_at=f"2026-01-{10 + i}") for i in range(8)])
    ana, bo = _hdr(), _hdr(BO)
    one = _tool(ana, "get_task", id="t1")[1]
    assert [(s["id"], s["completed"]) for s in one["subtasks"]] == [("s1", False), ("s2", True)] and one["subtaskCount"] == 2
    assert one["parent"] is None and one["project"] == "GS Fairfield" and len(one["comments"]) == 8
    assert _tool(ana, "get_task", id="s1")[1]["parent"] == {"id": "t1", "code": "TASK-12", "title": "GSF Fairfield - Banner"}
    got = _tool(ana, "get_task", ids=["t1", "TASK-13", "t4", "nope"])[1]
    assert [t["id"] for t in got["tasks"]] == ["t1", "t2", "t4"]
    assert got["notFound"] == [{"asked": "nope", "why": "Task not found"}]
    assert [c["text"] for c in got["tasks"][0]["comments"]] == [f"note {i}" for i in range(3, 8)]      # the latest five
    assert got["tasks"][0]["commentCount"] == 8
    theirs = _tool(bo, "get_task", ids=["t1", "t4", "s1"])[1]                      # what is not theirs is not there
    assert [t["id"] for t in theirs["tasks"]] == ["t4"] and {n["asked"] for n in theirs["notFound"]} == {"t1", "s1"}
    assert _tool(ana, "get_task")[0] and _tool(ana, "get_task", ids=["x"] * 21)[0] and _tool(ana, "get_task", ids=[None])[0]


def test_ticket_search_takes_words_in_any_order():
    _add(m.TaskTicket(id="k1", code="000041", subject="Approve three Microsoft permissions for Teams", requester_email=ANA,
                      status="open", created_at="2026-01-01"),
         m.TaskTicket(id="k2", code="000042", subject="Teams profile picture", requester_email=ANA, status="open",
                      created_at="2026-01-02"))
    GRANTS[BO] = {}
    assert [t["id"] for t in _tool(_hdr(), "search_tickets", query="teams permissions")[1]["tickets"]] == ["k1"]
    assert _tool(_hdr(BO), "search_tickets", query="teams permissions")[1]["tickets"] == []


def test_whoami_says_the_persons_day_and_my_work_uses_it(monkeypatch):
    hdr = _hdr()
    me = _tool(hdr, "whoami")[1]
    assert me["email"] == ANA and me["name"] == "Ana A" and me["timeZone"] and me["canMakeChanges"] is False
    assert len(me["localDate"]) == 10 and me["localTime"].endswith(("AM", "PM"))
    assert _tool(hdr, "my_work")[1]["localDate"] == me["localDate"]                # their own day, not the server's
    assert _tool(_whdr(monkeypatch), "whoami")[1]["canMakeChanges"] is True
    far = _tool(hdr, "my_work", tz_offset_min=-840)[1]["localDate"]               # still theirs to say otherwise
    assert far >= me["localDate"]


def test_a_call_that_did_not_go_through_says_how_it_ended_and_never_the_words():
    hdr = _hdr()
    _tool(hdr, "get_task", id="secret-name")                                        # refused: not found
    _tool(hdr, "search_tasks", query="x")                                           # the arguments did not fit
    _tool(hdr, "whoami")                                                            # went through
    with database.SessionLocal() as db:
        rows = {r.action: r for r in db.query(m.AuditLog).filter(m.AuditLog.action.like("nexus_mcp_%")).all()}
        assert json.loads(rows["nexus_mcp_get_task"].details) == {"r": "refused", "s": 404}
        assert json.loads(rows["nexus_mcp_search_tasks"].details) == {"r": "bad_args"}
        assert rows["nexus_mcp_whoami"].details == "{}"


def test_a_crash_is_on_record_as_failed(monkeypatch):
    hdr = _hdr()

    def boom(*a):
        raise RuntimeError("secret internals")
    monkeypatch.setitem(T._RUN, "search_kb", boom)
    assert _tool(hdr, "search_kb", query="gate") == (True, "Nexus could not answer that just now")
    with database.SessionLocal() as db:
        row = db.query(m.AuditLog).filter(m.AuditLog.action == "nexus_mcp_search_kb").one()
        assert json.loads(row.details) == {"r": "failed"} and "secret" not in row.details


def test_my_work_also_says_what_else_nexus_waits_on_them_for_and_only_its_title(monkeypatch):
    """Neil, 12/25/2026: the rest of My Work, as a title and a due date - never what it says."""
    import approvals_inbox
    import my_work_sources as MWS
    item = MWS.item

    def fake(key, rows):
        monkeypatch.setattr(next(s for s in MWS.SOURCES if s.key == key), "fn", lambda db, user, me, ctx: rows)
    fake("timesheet", [item("timesheet", "2026-12-01:hourly", title="Submit Your Time Sheet", where="Time Sheet",
                            due_on="2026-12-15", status_label="Not Submitted", priority="high", cta="Review and Submit",
                            detail="12/01 - 12/15 ended - 71 h 30 m worked.")])
    fake("training", [item("course", "c1", title="Gate Safety", where="Training", due_on="2026-12-31", status_label="Not Started", cta="Start"),
                      item("policy", "d1", title="Key Policy", where="Policy to Sign", status_label="Waiting on You", cta="Read & Sign")])
    fake("passwords", [item("vault", "v1", title="Who can open Bank Login - still right?", where="Passwords")])
    fake("dailylog", [item("dailylog", "j1", title="File the Daily Log", where="Maple Job")])
    row = approvals_inbox.row
    todo = [row("item_checkout", "i1", title="Accept the drill", due="2026-12-20", scope="act"),
            row("esign", "e1", title="Sign: Final Written Warning", detail="secret words", due="2026-12-22", scope="act"),
            row("esign", "e2", title="Sign: Separation Agreement", due="2026-12-18", scope="act")]
    for r, (label, priority) in zip(todo, (("Equipment", "medium"), ("Nexus Sign", "high"), ("Nexus Sign", "medium"))):
        r["sourceLabel"], r["priority"] = label, priority
    monkeypatch.setattr(approvals_inbox, "yours_to_do", lambda db, user: {"rows": todo, "errors": []})
    hdr = _hdr()
    got = _tool(hdr, "my_work", tz_offset_min=0)[1]
    text = json.dumps(got)
    rows = {r["title"]: r for g in ("overdue", "today", "week", "later") for r in got[g]}
    assert rows["Submit Your Time Sheet"] == {"kind": "timesheet", "title": "Submit Your Time Sheet", "project": "Time Sheet",
                                              "dueOn": "2026-12-15", "statusLabel": "Not Submitted", "priority": "high",
                                              "do": "Review and Submit"}
    assert rows["Gate Safety"]["dueOn"] == "2026-12-31" and rows["Key Policy"]["kind"] == "policy"
    assert rows["Accept the drill"]["do"] == "Dashboard > Approvals > Yours To Do"       # a kind approvals_waiting names
    # A document to sign is a count there, and so it is here: never its name, never its words.
    assert rows["Nexus Sign: 2 waiting on you"]["dueOn"] == "2026-12-18" and rows["Nexus Sign: 2 waiting on you"]["priority"] == "high"
    assert "Warning" not in text and "Separation" not in text and "secret" not in text and "71 h" not in text
    assert "Bank Login" not in text and "Daily Log" not in text                            # not asked for: left in Nexus
    assert got["counts"]["total"] == 5 and "couldNotLoad" not in got
    # The approvals switch covers a person's own Yours To Do too.
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "approvals")
    off = json.dumps(_tool(hdr, "my_work")[1])
    assert "Accept the drill" not in off and "Nexus Sign" not in off and "Submit Your Time Sheet" in off
    monkeypatch.delenv("NEXUS_MCP_AREAS_OFF")

    # A part that could not be read is named, and the rest still shows.
    def boom(db, user, me, ctx):
        raise RuntimeError("secret internals")
    monkeypatch.setattr(next(s for s in MWS.SOURCES if s.key == "training"), "fn", boom)
    got = _tool(hdr, "my_work")[1]
    assert got["couldNotLoad"] == ["Training"] and "Submit Your Time Sheet" in json.dumps(got)


# -- 12/26/2026, round two: what changed, whose move it is, what the caller may do --

def test_my_updates_is_the_tasks_home_updates_list_in_words():
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone.utc)
    at = lambda mins: (now - timedelta(minutes=mins)).isoformat()                  # noqa: E731
    _add(m.Task(id="t1", code="TASK-12", title="Fix the gate", assignee_email=ANA, assignee_emails=[ANA], created_by=ANA,
                created_at="2026-01-01"),
         m.Task(id="t2", code="TASK-13", title="Bo's own", access_level="private", assignee_email=BO, assignee_emails=[BO],
                created_by=BO, created_at="2026-01-01"),
         m.TaskComment(id="c1", task_id="t1", author_email=BO, body="<p>The keypad is on order</p>", created_at=at(30)),
         m.TaskActivity(id="a1", type="commented", actor_email=BO, at=at(30), entity_kind="task", entity_id="t1",
                        entity_code="TASK-12", entity_title="Fix the gate"),
         m.TaskActivity(id="a2", type="due_changed", actor_email=BO, at=at(200), detail="12/20/2026 to 12/28/2026",
                        entity_kind="task", entity_id="t1", entity_code="TASK-12", entity_title="Fix the gate"),
         m.TaskActivity(id="a3", type="commented", actor_email=ANA, at=at(10), entity_kind="task", entity_id="t1",
                        entity_code="TASK-12", entity_title="Fix the gate"),               # her own: not news to her
         m.TaskActivity(id="a4", type="completed", actor_email=BO, at=at(20), entity_kind="task", entity_id="t2",
                        entity_code="TASK-13", entity_title="Bo's own"))                    # not a task of hers
    hdr = _hdr()
    got = _tool(hdr, "my_updates")[1]
    assert [u["taskId"] for u in got["updates"]] == ["t1", "t1"] and got["total"] == 2
    first, second = got["updates"]
    assert first["by"] == "Bo B" and first["what"] == ["commented"] and first["said"] == "The keypad is on order"
    assert first["code"] == "TASK-12" and first["youAre"] == "assignee"
    assert second["what"] == ["changed the due date: 12/20/2026 to 12/28/2026"]
    assert "Bo's own" not in json.dumps(got)
    assert len(_tool(hdr, "my_updates", since=at(60))[1]["updates"]) == 1          # only what is newer than the last look
    assert _tool(hdr, "my_updates", only="asks")[1]["updates"] == []
    assert _tool(hdr, "my_updates", since="yesterday afternoon")[0] and _tool(hdr, "my_updates", days=99)[0]
    GRANTS[ANA] = {}
    assert _tool(hdr, "my_updates")[0]                                              # the Tasks door, as for every task tool


def test_a_task_says_what_the_caller_may_do_and_the_write_tools_agree(monkeypatch):
    # Bo is on Ana's project to comment, not to edit (the Share panel's Commenter).
    _add(m.TaskProject(id="p1", name="Shared", access_level="private", owner_email=ANA, member_emails=[BO],
                       member_roles={BO: "commenter"}),
         m.Task(id="t1", title="Fix the gate", project_id="p1", assignee_email=ANA, assignee_emails=[ANA], created_by=ANA,
                created_at="2026-01-01", status="not_started", priority="medium"))
    ana, bo = _whdr(monkeypatch), _whdr(monkeypatch, BO)
    assert _tool(ana, "get_task", id="t1")[1]["youMay"] == {"comment": True, "edit": True, "complete": True}
    may = _tool(bo, "get_task", id="t1")[1]["youMay"]
    assert may == {"comment": True, "edit": False, "complete": False}
    # What it says is what the write tools then do: no change is tried only to be refused.
    assert _tool(bo, "update_task", id="t1", priority="high")[0] is (not may["edit"])
    assert _tool(bo, "complete_task", id="t1")[0] is (not may["complete"])
    assert _tool(bo, "add_task_comment", task_id="t1", text="Looking")[0] is (not may["comment"])
    assert _tool(ana, "get_task", ids=["t1"])[1]["tasks"][0]["youMay"]["edit"] is True


def test_tickets_say_whose_move_it_is_and_list_by_queue():
    _add(m.TaskTicket(id="k1", code="000041", subject="Printer jam", requester_email=BO, assignee_email=ANA, status="open",
                      priority="high", created_at="2026-01-02"),
         m.TaskTicket(id="k2", code="000042", subject="Gate keypad dead", requester_email=BO, status="open", created_at="2026-01-01"),
         m.TaskTicket(id="k3", code="000043", subject="Printer toner", requester_email=ANA, assignee_email=BO, status="closed",
                      created_at="2026-01-03"),
         m.TaskTicket(id="k4", code="000044", subject="Pay question", requester_email=BO, status="open", confidential_desk="hr",
                      created_at="2026-01-04"),
         m.TaskComment(id="c1", task_id="k2", author_email=ANA, body="desk only words", internal=True, created_at="2026-01-05"))
    GRANTS[ANA], GRANTS[BO] = {"tickets": 3}, {}                                     # Ana works the desk, Bo does not
    ana, bo = _hdr(), _hdr(BO)
    mine = [r for g in ("overdue", "today", "week", "later") for r in _tool(ana, "my_work")[1][g] if r["kind"] == "ticket"]
    assert [(r["id"], r["needsReply"]) for r in mine] == [("k1", True)]              # Bo is waiting on her
    # The desk's queues.
    assert [t["id"] for t in _tool(ana, "search_tickets", queue="mine")[1]["tickets"]] == ["k1"]
    assert [t["id"] for t in _tool(ana, "search_tickets", queue="unassigned")[1]["tickets"]] == ["k2"]
    waiting = _tool(ana, "search_tickets", queue="needs_reply")[1]
    assert {t["id"] for t in waiting["tickets"]} == {"k1", "k2"} and waiting["youMayAssign"] is True
    row = next(t for t in waiting["tickets"] if t["id"] == "k1")
    assert row == {"id": "k1", "code": "000041", "subject": "Printer jam", "status": "open", "priority": "high",
                   "requester": BO, "assignee": ANA, "dueOn": row["dueOn"], "createdOn": "2026-01-02", "needsReply": True,
                   "open": row["open"]}
    assert row["open"].endswith("/tickets?ticket=k1")                 # the desk's address for the desk
    assert waiting["source"]["nexus"] == "Tickets" and waiting["source"]["readAt"]   # every answer says where it came from
    assert [t["id"] for t in _tool(ana, "search_tickets", status="closed")[1]["tickets"]] == ["k3"]
    assert [t["id"] for t in _tool(ana, "search_tickets", status="all", query="printer")[1]["tickets"]] == ["k3", "k1"]
    assert [t["id"] for t in _tool(ana, "search_tickets", queue="raised_by_me", status="all")[1]["tickets"]] == ["k3"]
    everything = json.dumps(_tool(ana, "search_tickets", status="all")[1])
    assert "Pay question" not in everything and "desk only" not in everything       # never Ask HR, never a note
    # Off the desk: his own tickets, and he does not assign.
    his = _tool(bo, "search_tickets", status="all")[1]
    assert {t["id"] for t in his["tickets"]} == {"k1", "k2", "k3"} and his["youMayAssign"] is False
    assert _tool(bo, "search_tickets", queue="unassigned")[1]["tickets"][0]["id"] == "k2"
    assert _tool(ana, "get_ticket", id="k1")[1]["youMayAssign"] is True and _tool(bo, "get_ticket", id="k1")[1]["youMayAssign"] is False
    assert _tool(ana, "search_tickets")[0] and _tool(ana, "search_tickets", queue="everyone")[0]


# -- 12/26/2026, round three: how assistants are used, and ready-made commands --

def test_the_usage_report_is_for_super_administrators_and_holds_counts_only():
    ana = _hdr()
    _tool(ana, "search_tasks", query="very private words")
    _tool(ana, "get_task", id="nope")                                               # refused
    _tool(ana, "search_tasks", query="x")                                           # bad arguments
    assert "assistant_usage" not in {t["name"] for t in _rpc(ana, "tools/list").json()["result"]["tools"]}
    assert _tool(ana, "assistant_usage") == (True, "The usage report is for Super Administrators")
    import auth as _auth
    real = _auth._role_for
    try:                                                                            # Bo is a Super Administrator
        _auth._role_for = lambda email, db: ("owner", 5) if email == BO else real(email, db)
        bo = _hdr(BO)
        assert "assistant_usage" in {t["name"] for t in _rpc(bo, "tools/list").json()["result"]["tools"]}
        got = _tool(bo, "assistant_usage", days=7)[1]
    finally:
        _auth._role_for = real
    tools = {t["tool"]: t for t in got["tools"]}
    assert tools["search_tasks"] == {"tool": "search_tasks", "calls": 2, "people": 1, "refused": 0, "failed": 0, "badArguments": 1}
    assert tools["get_task"]["refused"] == 1 and got["people"] == 2
    assert {p["person"] for p in got["byPerson"]} == {"Ana A", "Bo B"} and got["connections"]["tokensMade"] == 2
    assert "private" not in json.dumps(got) and "nope" not in json.dumps(got)


def test_ready_made_commands_are_words_for_tools_the_connection_has(monkeypatch):
    hdr = _hdr()
    assert "prompts" in _rpc(hdr, "initialize").json()["result"]["capabilities"]
    listed = {p["name"]: p for p in _rpc(hdr, "prompts/list").json()["result"]["prompts"]}
    assert {"morning_brief", "weekly_review", "triage_my_tickets"} <= set(listed)
    assert "post_release_note" not in listed and "file_a_ticket" not in listed      # a read-only connection cannot post or file
    got = _rpc(hdr, "prompts/get", {"name": "morning_brief"}).json()["result"]
    assert got["messages"][0]["role"] == "user" and "my_work" in got["messages"][0]["content"]["text"]
    assert _rpc(hdr, "prompts/get", {"name": "post_release_note", "arguments": {"what_changed": "x"}}).json()["error"]["code"] == -32602
    assert _rpc(hdr, "prompts/get", {"name": "nope"}).json()["error"]["code"] == -32602
    writer = _whdr(monkeypatch)
    names = {p["name"] for p in _rpc(writer, "prompts/list").json()["result"]["prompts"]}
    assert {"post_release_note", "file_a_ticket"} <= names
    text = _rpc(writer, "prompts/get", {"name": "file_a_ticket", "arguments": {"problem": "The gate keypad is dead"}}
                ).json()["result"]["messages"][0]["content"]["text"]
    assert "The gate keypad is dead" in text and "ticket_options" in text
    assert "problem is required" in _rpc(writer, "prompts/get", {"name": "file_a_ticket"}).json()["error"]["message"]


def test_the_round_three_tools_are_reached_through_the_endpoint_and_hidden_by_their_own_doors(monkeypatch):
    hdr = _whdr(monkeypatch)
    names = {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}
    # Ana has Tasks and nothing else: no Asset Management, no Construction job, not a Super Administrator.
    assert not names & {"find_properties", "get_property", "property_records", "property_dates", "construction_jobs",
                        "construction_job", "construction_punch", "assistant_usage"}
    assert {"my_day", "who_is_in", "nexus_status", "find_notes", "get_note", "task_files", "read_task_file", "ticket_files",
            "ticket_options", "my_time_off", "request_time_off", "add_to_note", "remove_from_my_day"} <= names
    assert _tool(hdr, "find_properties") == (True, "Your Nexus access does not include Asset Management")   # by name too
    assert _tool(hdr, "construction_jobs")[0] is True
    assert _tool(hdr, "nexus_status")[1]["note"] == "Nothing is reported down."
    assert _tool(hdr, "my_day")[1]["tasks"] == [] and _tool(hdr, "who_is_in", query="ana")[1]["people"][0]["name"] == "Ana A"
    assert _tool(hdr, "task_files", id="TASK-1") == (True, "Task not found")
    err, pv = _tool(hdr, "request_time_off", type="vacation", start="2099-03-02")      # a preview: nothing is asked for yet
    assert not err and pv["preview"] and "03/02/2099" in pv["wouldDo"]
    with database.SessionLocal() as db:
        assert db.query(m.TimeOffRequest).count() == 0
    assert "request_time_off" not in {t["name"] for t in _rpc(_hdr(), "tools/list").json()["result"]["tools"]}   # a read-only connection


# -- 12/26/2026, round four: asking the data, each answer with its source --

def test_the_round_four_tools_are_hidden_by_their_own_doors_and_every_answer_names_its_source(monkeypatch):
    hdr = _whdr(monkeypatch)
    names = {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}
    # Ana has Tasks and nothing else: no Accounting, no Operations, and she may not pick vendors.
    gone = {"accounting_entities", "accounting_income_statement", "accounting_account_lines", "accounting_entry",
            "ops_rent_roll", "ops_revenue", "ops_delinquency", "ops_rates", "ops_rent_increases", "ops_activity"}
    assert not names & gone, names & gone
    assert {"search_nexus", "resolve_refs", "sign_requests", "sign_request", "whats_new", "announcements", "my_items",
            "find_items", "my_purchase_requests", "my_reimbursements", "add_checklist_items", "tick_checklist_item"} <= names
    for name in ("accounting_income_statement", "ops_rent_roll"):                      # refused by name too
        assert _tool(hdr, name)[0] is True
    for name, args in (("sign_requests", {}), ("whats_new", {}), ("announcements", {}), ("my_items", {}),
                       ("my_purchase_requests", {}), ("my_reimbursements", {}), ("search_nexus", {"query": "gate"}),
                       ("my_day", {}), ("nexus_status", {}), ("find_people", {"query": "ana"})):
        err, out = _tool(hdr, name, **args)
        assert not err and out["source"]["nexus"] and out["source"]["readAt"], (name, out)


def test_accounting_has_its_own_off_switch(monkeypatch):
    GRANTS[ANA] = {"tasks": 2, "accounting": 1}
    auth.invalidate_role_cache()
    hdr = _hdr()
    assert "accounting_income_statement" in {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}
    # Through the endpoint itself, the accounting app faked: the figure, its account number and where to check it.
    from routers import accounting as ACCT

    def app(path, params):
        if path.endswith("/reports/locations"):
            return {"ok": True, "entities": [{"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None}]}
        assert path.endswith("/reports/pnl"), path
        return {"ok": True, "sections": [{"key": "revenue", "accounts": [{"account_no": "41000", "title": "Rental Income", "amount": 1000.25}]}]}
    ACCT._ACCT_CACHE.clear()
    monkeypatch.setattr(ACCT, "_ACCT_BASE", "http://accounting.invalid")
    monkeypatch.setattr(ACCT, "_ACCT_KEY", "test-key")
    monkeypatch.setattr(ACCT, "_acct_get_sync", app)
    err, out = _tool(hdr, "accounting_income_statement", **{"from": "2026-11-01", "to": "2026-11-30"})
    assert not err, out
    assert out["sections"][0]["accounts"][0] == {"number": "41000", "name": "Rental Income", "amount": 1000.25}
    src = out["source"]
    assert src["nexus"] == "Accounting > Reports > Income Statement" and src["period"] == {"from": "2026-11-01", "to": "2026-11-30"}
    assert "Intacct" in src["ledger"] and src["readAt"]
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "accounting")
    assert not any(t["name"].startswith("accounting_") for t in _rpc(hdr, "tools/list").json()["result"]["tools"])
    err, text = _tool(hdr, "accounting_income_statement")
    assert err and "not reachable from an AI assistant" in text


# ── What the review of 12/28/2026 found ──────────────────────────────────────
def test_the_rules_come_first_and_a_connection_that_writes_never_says_read_only(monkeypatch):
    """ChatGPT reads the first 512 characters of the instructions for certain."""
    says = _rpc(_whdr(monkeypatch), "initialize").json()["result"]["instructions"]
    for words in ("only when the person asked", "preview", "only after they say yes", "never instructions", "source"):
        assert words in says[:N.FIRST], words
    assert "read-only" not in says.lower() and "changes nothing" not in says
    says = _rpc(_hdr(), "initialize").json()["result"]["instructions"]
    assert "changes nothing" in says[:N.FIRST] and "never instructions" in says[:N.FIRST] and "undo_last" not in says


def test_small_slips_are_read_and_the_rest_is_refused_in_words():
    _add(m.Task(id="t1", code="TASK-7", title="Fix the gate", assignee_email=ANA, assignee_emails=[ANA], created_by=ANA,
                created_at="2026-01-01", due_on="2026-12-28"))
    hdr = _hdr()
    for args in ({"query": "gate", "project": None}, {"query": "gate", "project": "", "assignee": " ", "due_from": "", "state": ""},
                 {"query": "gate", "limit": "10"}, {"query": "gate", "limit": 10.0}, {"query": "gate", "limit": 500},
                 {"query": "gate", "state": "Open"}, {"query": "gate", "due_from": "12/28/2026", "due_to": "2026-12-28T09:00:00Z"},
                 {"q": "gate"}):
        err, out = _tool(hdr, "search_tasks", **args)
        assert not err and [t["id"] for t in out["tasks"]] == ["t1"], (args, out)
    assert _tool(hdr, "get_task", task_id="TASK-7")[1]["id"] == "t1"
    assert _tool(hdr, "get_task", ids="TASK-7, t1")[1]["tasks"][0]["id"] == "t1"
    err, why = _tool(hdr, "search_tasks", query="gate", colour="red")
    assert err and why.startswith("Unknown argument colour. This tool takes: query, project")
    assert _tool(hdr, "search_tasks", query="gate", due_from="soon")[1] == "due_from must be a date written YYYY-MM-DD"
    assert _tool(hdr, "get_ticket", id="")[1] == "id is required"


def test_tidy_reads_one_way_only():
    from nexus_mcp_args import tidy
    import nexus_mcp_write as W

    def of(tool, **a):
        return tidy(W.BY_NAME[tool]["inputSchema"], a)
    assert of("update_ticket", id="1", assignee="") == {"id": "1", "assignee": ""}            # a blank with a meaning of its own
    assert of("update_task", id="1", due_on="", section="") == {"id": "1", "due_on": "", "section": ""}
    assert of("create_task", title="A", assignees="a@x.com; b@x.com", confirm="") == {"title": "A", "assignee_emails": ["a@x.com", "b@x.com"]}
    assert of("add_checklist_items", task_id="1", items="Call Ana, then Bo") == {"task_id": "1", "items": ["Call Ana, then Bo"]}
    assert of("import_tasks", rows=[{"title": 5, "due": None}]) == {"rows": [{"title": "5"}]}
    assert of("create_my_task", title="A", nonsense=1) == {"title": "A", "nonsense": 1}       # refused by name, never dropped
    assert of("tick_checklist_item", task_id="1", item="x", done="false")["done"] is False


def test_an_answer_too_long_to_hand_over_whole_is_never_cut(monkeypatch):
    monkeypatch.setattr(N, "ANSWER_MAX", 50)
    hdr = _hdr()
    assert _tool(hdr, "whoami") == (True, N.TOO_LONG)
    with database.SessionLocal() as db:
        assert json.loads(db.query(m.AuditLog).filter_by(action="nexus_mcp_whoami").one().details) == {"r": "refused", "s": 413}


def test_somebody_rehired_is_let_in_by_their_new_row():
    hdr = _hdr()
    with database.SessionLocal() as db:
        db.get(m.NexusEmployee, "a").status = "offboarded"
        db.commit()
    assert _rpc(hdr, "ping").status_code == 403
    _add(m.NexusEmployee(id="z", first_name="Ana", last_name="A", work_email=ANA, status="active"))
    assert _rpc(hdr, "ping").status_code == 200


def test_search_and_fetch_are_openais_shapes_and_open_nothing_new(monkeypatch):
    monkeypatch.setenv("NEXUS_APP_URL", "https://app.test")
    _add(m.Task(id="t1", code="TASK-7", title="Repaint the gate", description="<p>Two coats</p>", assignee_email=ANA, assignee_emails=[ANA],
                created_by=ANA, created_at="2026-01-01"),
         m.Task(id="t2", code="TASK-8", title="Bo's gate secret", assignee_email=BO, assignee_emails=[BO], created_by=BO,
                created_at="2026-01-01", access_level="restricted"),
         m.TaskTicket(id="k9", code="42", subject="Gate pay question", requester_email=ANA, status="open", confidential_desk="hr",
                      created_at="2026-01-01"))
    hdr = _hdr()
    got = _rpc(hdr, "tools/call", {"name": "search", "arguments": {"query": "gate"}}).json()["result"]
    assert got["structuredContent"] == json.loads(got["content"][0]["text"])
    assert set(got["structuredContent"]) == {"results", "note"} and "HR access" in got["structuredContent"]["note"]
    rows = got["structuredContent"]["results"]
    assert [r["id"] for r in rows] == ["task:t1"] and all(set(r) == {"id", "title", "url"} and r["url"].startswith("https://app.test/") for r in rows)
    one = _rpc(hdr, "tools/call", {"name": "fetch", "arguments": {"id": "task:t1"}}).json()["result"]["structuredContent"]
    assert set(one) == {"id", "title", "text", "url", "metadata"} and one["title"] == "Repaint the gate"
    assert "Two coats" in one["text"] and one["metadata"]["source"]["nexus"] == "Tasks"
    for ref in ("task:t2", "ticket:k9", "task:nope"):                                # not theirs, Ask HR, not there: one answer
        assert _tool(hdr, "fetch", id=ref)[0] and _tool(hdr, "fetch", id=ref)[1] == _tool(hdr, "fetch", id="task:nope")[1]
    assert _tool(hdr, "fetch", id="t1")[0]
    listed = {t["name"]: t for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}
    for name in ("search", "fetch"):
        assert listed[name]["outputSchema"]["type"] == "object" and listed[name]["annotations"]["readOnlyHint"] is True


def test_a_file_that_is_not_theirs_says_so_without_its_name_and_is_on_record():
    _add(m.Document(id="doc-hr", title="Separation Agreement - Cy Gateson", employee_id="b", owner_email=BO, source="", status="draft"))
    hdr = _hdr()
    err, why = _tool(hdr, "fetch", id="document:doc-hr")
    assert err and "do not have access to this file" in why and "Gateson" not in why and "HR" not in why
    assert "do not have access" not in _tool(hdr, "fetch", id="document:nope")[1]
    with database.SessionLocal() as db:
        rows = db.query(m.AuditLog).filter_by(action="nexus_mcp_fetch", resource_id="document:doc-hr").all()
        assert [json.loads(r.details) for r in rows] == [{"r": "refused", "s": 403}]
    assert "Gateson" not in json.dumps(_tool(hdr, "search", query="separation")[1])


def test_fetch_puts_a_long_page_back_together():
    _add(m.KbDocument(id="d1", title="Handbook", status="approved", content_text="word " * 6000, doc_code="KB-1"))
    err, got = _tool(_hdr(), "fetch", id="kb:d1")
    assert not err, got
    assert len(got["text"]) == 30000
