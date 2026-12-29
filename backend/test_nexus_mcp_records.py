"""One search across Nexus and vendor lookup on the Nexus MCP server
(nexus_mcp_records.py): every kind by its own module's rule, never an Ask HR
ticket, a vendor's contact only with Accounting, never a bank detail, a tax id
or a dollar figure, and a source on every answer.

Throwaway SQLite, no network.  python -m pytest test_nexus_mcp_records.py
"""
import json
import os
import tempfile
from datetime import timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import construction_company  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_records as R  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
import ticket_roles  # noqa: E402
from routers import accounting, accounting_partners  # noqa: E402
from routers import notes as N  # noqa: E402

ANA, BO, CY = "ana@greensglobal.com", "bo@greensglobal.com", "cy@greensglobal.com"
MEL, DEE = "mel@greensglobal.com", "dee@greensglobal.com"       # a manager; Accounting's grant holder
GRANTS = {}
BOOKS = {"down": False}
ASKED = []
# What the accounting app holds, with everything this server must never hand on.
VENDORS = [
    {"id": "V-100", "name": "Acme Plumbing LLC", "displayName": "Acme Plumbing", "status": "active", "terms": "Net 30",
     "taxId": "12-3456789", "email": "office@acmeplumbing.test", "phone": "(555) 010-0100", "contactName": "Pat Pipe",
     "address": {"line1": "1 Pipe Way", "city": "Irvine", "state": "CA", "zip": "92602"}, "entity": "",
     "bankAccount": "000111222333", "routingNumber": "021000021", "balance": 5400.25, "form1099Amount": 18250.0},
    {"id": "V-200", "name": "Acme Electric", "status": "inactive", "entity": ""},
    {"id": "V-300", "name": "Family Trust Roofing", "status": "active", "phone": "(555) 010-0300", "entity": "900"},
    {"id": "V-400", "name": "Twin Vendor", "status": "active", "entity": ""},
    {"id": "V-401", "name": "Twin Vendor", "status": "active", "entity": ""},
]
SECRETS = ("12-3456789", "000111222333", "021000021", "5400.25", "18250", "98765.43", "4321.09", "250.00")


async def _fake_partners(params):
    if BOOKS["down"]:
        raise HTTPException(424, "Accounting is not answering.")
    q = (params.get("q") or "").lower()
    return [v for v in VENDORS if q in v["id"].lower() or q in v["name"].lower()]


def _fake_acct(path, params):
    """The accounting app's other reads: the entities, and a vendor's ledger activity (dollars)."""
    ASKED.append(path)
    if BOOKS["down"]:
        raise HTTPException(424, "Accounting is not answering.")
    if path.endswith("/reports/locations"):
        return {"ok": True, "entities": [{"code": "100"}, {"code": "900"}]}
    return {"ok": True, "total": 2, "debit": 98765.43, "credit": 4321.09, "facets": {},
            "rows": [{"line_id": 1, "memo": "ACH 021000021", "debit": 98765.43, "credit": 0}]}


def _u(email=ANA, level=1):
    return {"email": email, "role": {1: "employee", 3: "manager", 4: "administrator"}[level], "level": level}


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    monkeypatch.setattr(accounting_partners, "_get", _fake_partners)
    monkeypatch.setattr(accounting, "_acct_get_sync", _fake_acct)
    monkeypatch.setattr(accounting, "_ACCT_BASE", "http://accounting.test")
    monkeypatch.setattr(accounting, "_ACCT_KEY", "k")
    monkeypatch.setenv("NEXUS_APP_URL", "https://nexus.test")
    accounting._ACCT_CACHE.clear()
    accounting_partners._CACHE.clear()
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    BOOKS["down"] = False
    ASKED.clear()
    GRANTS.clear()
    GRANTS.update({ANA: {"tasks": 1}, BO: {"tasks": 1}, MEL: {"tasks": 1}, DEE: {"accounting": 1}})
    _add(m.NexusEmployee(id="a", first_name="Ana", last_name="Avery", work_email=ANA, status="active",
                         department="Accounting", job_title="Staff Accountant", phone="555-0111"),
         m.NexusEmployee(id="b", first_name="Bo", last_name="Brand", work_email=BO, status="active"),
         m.NexusEmployee(id="c", first_name="Cy", last_name="Gateson", work_email=CY, status="active",
                         department="Facilities", job_title="Site Lead", phone="555-0100",
                         personal_email="cy.home@example.com"),
         m.NexusEmployee(id="m", first_name="Mel", last_name="Moss", work_email=MEL, status="active"),
         m.NexusEmployee(id="d", first_name="Dee", last_name="Dunn", work_email=DEE, status="active"))
    cache.people_directory.invalidate()       # the picker's list is kept per process, not per database
    with database.SessionLocal() as db:       # the desk is the Tickets grant's alone: a Tasks grant is no desk agent here
        ticket_roles.set_desk_access_mode(db, ticket_roles.EXPLICIT, "test")
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _run(tool, user=None, /, **args):
    with database.SessionLocal() as db:
        out = R.RUN[tool](args, user or _u(), db)
    assert out["source"]["nexus"] and out["source"]["readAt"]        # every answer says where it came from
    return out


def _refused(tool, user=None, /, **args) -> HTTPException:
    with pytest.raises(HTTPException) as e:
        _run(tool, user, **args)
    return e.value


def _note(owner, title, nid):
    n = N._new_note(owner, title=title, day="2026-12-01")
    n.id = nid
    _add(n)


def _seed():
    """Things called "gate": Ana's own, Bo's that Ana may not open, and one Ask HR ticket of Ana's."""
    _add(m.Task(id="t1", code="TASK-1", title="Gate repair", assignee_email=ANA, assignee_emails=[ANA], created_by=ANA,
                created_at="2026-01-01"),
         m.Task(id="t2", code="TASK-2", title="Gate secret plan", access_level="private", assignee_email=BO,
                assignee_emails=[BO], created_by=BO, created_at="2026-01-01"),
         m.TaskTicket(id="k1", code="000041", subject="Gate keypad dead", requester_email=ANA, status="open",
                      created_at="2026-01-01"),
         m.TaskTicket(id="k2", code="000042", subject="Gate pay question", requester_email=ANA, status="open",
                      confidential_desk="hr", created_at="2026-01-01"),
         m.TaskTicket(id="k3", code="000043", subject="Gate lock stuck", requester_email=BO, status="open",
                      created_at="2026-01-01"),
         m.KbDocument(id="d1", title="Gate policy", status="approved", content_text="gate rules"),
         m.Document(id="doc1", title="Gate agreement", owner_email=ANA, status="draft", source=""),
         m.UwDeal(id="u1", name="Gate Storage", kind="acquisition", city="Irvine", state="CA", created_by=MEL,
                  updated_at="2026-12-01"))
    _note(ANA, "Gate notes", "n1")
    _note(BO, "Gate plans of Bo", "n2")


def _refs(out) -> dict:
    return {g["kind"]: [r["ref"] for r in g["rows"]] for g in out["groups"]}


def test_the_tools_are_read_only_and_fit_the_servers_validator(monkeypatch):
    assert R.READS == set(R.RUN) == {"search_nexus", "resolve_refs", "find_vendors", "get_vendor"}
    for t in R.READ_TOOLS:
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True,
                                    "openWorldHint": False}
        schema = t["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert set(schema["required"]) <= set(schema["properties"])
        for rule in schema["properties"].values():
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else \
                (rule["type"] == "integer" and "minimum" in rule)
        assert "\u2014" not in t["description"]
        monkeypatch.setitem(T.BY_NAME, t["name"], t)
    assert T.check_args("search_nexus", {"query": "gate", "kinds": "task,ticket", "limit": 20}) == ""
    assert T.check_args("search_nexus", {"query": "gate", "kinds": ""}) == ""
    assert T.check_args("search_nexus", {"query": "g"}) and T.check_args("search_nexus", {"query": "gate", "limit": 21})
    assert T.check_args("search_nexus", {}) and T.check_args("search_nexus", {"query": "gate", "all": "yes"})
    assert T.check_args("resolve_refs", {"refs": "task:t1,ticket:k1"}) == "" and T.check_args("resolve_refs", {})
    assert T.check_args("find_vendors", {"query": "acme", "limit": 5}) == "" and T.check_args("find_vendors", {})
    assert T.check_args("get_vendor", {"id": "V-100"}) == "" and T.check_args("get_vendor", {"name": "Acme Plumbing"}) == ""
    assert T.check_args("get_vendor", {"id": ""}) and T.check_args("get_vendor", {"id": "x" * 61})
    # The kinds are the one list's: everything it finds, and the five with a search of their own.
    assert R.SEARCHED == [k for k in R.record_kinds.KINDS if k not in ("entry", "expense")]
    assert set(R.READ_WITH) <= set(R.SEARCHED) and set(R.PLACE) == set(R.record_kinds.KINDS)


def test_search_finds_what_the_caller_may_open_each_with_a_ref():
    _seed()
    out = _run("search_nexus", query="gate")
    assert _refs(out) == {"note": ["note:n1"], "task": ["task:t1"], "kb": ["kb:d1"], "ticket": ["ticket:k1"],
                          "person": ["person:c"], "document": ["document:doc1"]}
    text = json.dumps(out)
    for hidden in ("t2", "secret", "n2", "Bo", "k2", "pay question", "k3", "lock stuck", "u1", "Gate Storage"):
        assert hidden not in text
    by = {g["kind"]: g for g in out["groups"]}
    assert [g["kind"] for g in out["groups"]] == ["note", "task", "kb", "ticket", "person", "document"]   # the list's order
    assert by["document"]["rows"] == [{"ref": "document:doc1", "title": "Gate agreement", "detail": "Document"}]
    assert "readWith" not in by["document"] and by["document"]["in"] == "Documents"
    assert by["task"]["readWith"] == "get_task" and by["task"]["in"] == "Tasks" and by["task"]["label"] == "Tasks"
    assert by["task"]["rows"][0] == {"ref": "task:t1", "title": "Gate repair", "code": "TASK-1",
                                     "open": "https://nexus.test/tasks/mine?task=t1"}
    assert by["ticket"]["rows"][0] == {"ref": "ticket:k1", "title": "Gate keypad dead", "code": "000041", "status": "open",
                                       "open": "https://nexus.test/help-center?ticket=k1"}
    assert by["note"]["rows"][0]["open"] == "https://nexus.test/dashboard/notes:n1"
    assert by["kb"]["rows"][0]["open"] == "https://nexus.test/sop/page:d1"
    # A person: name, work email and job title - and no address of their own to open.
    assert by["person"]["rows"] == [{"ref": "person:c", "title": "Cy Gateson", "email": CY, "jobTitle": "Site Lead"}]
    for private in ("555-0100", "cy.home", "Facilities"):
        assert private not in text
    assert out["source"]["query"] == "gate" and out["source"]["kinds"] == R.SEARCHED
    assert "couldNotSearch" not in out
    # Bo, the other way round: his own, never Ana's note or her tickets.
    bo = _refs(_run("search_nexus", _u(BO), query="gate"))
    assert bo["note"] == ["note:n2"] and bo["ticket"] == ["ticket:k3"] and sorted(bo["task"]) == ["task:t1", "task:t2"]
    # Somebody with no Tasks access finds no task, and nothing says why.
    cy = _run("search_nexus", _u(CY), query="gate")
    assert "task" not in _refs(cy) and "couldNotSearch" not in cy
    assert _run("search_nexus", query="zzzz")["note"] == "Nothing you can open in Nexus matches that."
    # An Underwriting deal is found only by Underwriting's own gate (an Administrator here): what and where, no figure.
    adm = _run("search_nexus", _u(MEL, 4), query="gate storage")
    assert "couldNotSearch" not in adm and _refs(adm)["deal"] == ["deal:u1"]
    assert adm["groups"][-1]["rows"] == [{"ref": "deal:u1", "title": "Gate Storage", "detail": "Acquisition · Irvine, CA",
                                         "open": "https://nexus.test/underwriting/d:u1"}]


def test_an_ask_hr_ticket_never_leaves_even_for_its_own_requester(monkeypatch):
    _seed()
    from routers import tickets
    with database.SessionLocal() as db:        # the header search does find Ana's own - this server drops it
        own = tickets.search_tickets(q="pay question", limit=5, header=True, user=_u(), db=db)["tickets"]
    assert [t["id"] for t in own] == ["k2"] and own[0]["confidential"] is True
    assert _run("search_nexus", query="pay question")["groups"] == []
    assert _run("search_nexus", query="000042", kinds="ticket")["groups"] == []
    got = _run("resolve_refs", refs="ticket:k2,ticket:k1")
    assert [r["ref"] for r in got["records"]] == ["ticket:k1"]
    assert got["notFound"] == [{"ref": "ticket:k2", "note": R.NOT_THERE}]
    assert "pay question" not in json.dumps(got)
    # The backstop: should the ticket search ever stop flagging one, an ordinary read still does not find it.
    monkeypatch.setattr(tickets, "search_tickets", lambda **kw: {"tickets": [{**own[0], "confidential": False}]})
    assert _run("search_nexus", query="pay question")["groups"] == []


def test_kinds_narrow_the_search_and_an_unknown_one_is_refused_naming_them():
    _seed()
    assert _refs(_run("search_nexus", query="gate", kinds="ticket, Task")) == {"task": ["task:t1"], "ticket": ["ticket:k1"]}
    assert _run("search_nexus", query="gate", kinds="person", limit=1)["source"]["kinds"] == ["person"]
    for bad in ("invoice", "task,invoice", "expense"):
        e = _refused("search_nexus", query="gate", kinds=bad)
        assert e.status_code == 422 and bad.split(",")[-1] in e.detail
        assert all(k in e.detail for k in R.SEARCHED)


def test_one_source_failing_is_named_and_the_rest_still_answer(monkeypatch):
    _seed()

    def broken(**kw):
        raise RuntimeError("the notes table is on fire")
    monkeypatch.setattr(N, "search_notes", broken)
    out = _run("search_nexus", query="gate")
    assert out["couldNotSearch"] == [{"kind": "note", "label": "Notes"}] and "not everything" in out["note"]
    assert _refs(out) == {"task": ["task:t1"], "kb": ["kb:d1"], "ticket": ["ticket:k1"], "person": ["person:c"],
                          "document": ["document:doc1"]}
    assert "fire" not in json.dumps(out)
    # The one list failing names every kind it finds; the modules' own searches still answer.
    monkeypatch.setattr(R.record_kinds, "search", lambda *a, **kw: broken())
    out = _run("search_nexus", query="gate")
    assert {c["kind"] for c in out["couldNotSearch"]} == {"note"} | {k for k in R.SEARCHED if k not in R._SOURCES}
    assert _refs(out) == {"task": ["task:t1"], "kb": ["kb:d1"], "ticket": ["ticket:k1"], "document": ["document:doc1"]}


def test_resolve_refs_names_what_the_caller_may_open_and_says_the_same_for_the_rest():
    _seed()
    got = _run("resolve_refs", refs="task:t1, note:n1, person:c, kb:d1, task:t2, note:n2, ticket:k3, task:nope, junk, task:t1")
    assert [r["ref"] for r in got["records"]] == ["task:t1", "note:n1", "person:c", "kb:d1"]
    task = got["records"][0]
    assert task["title"] == "Gate repair" and task["kind"] == "Task" and task["readWith"] == "get_task"
    assert task["open"] == "https://nexus.test/tasks/mine?task=t1"
    assert got["records"][2] == {"ref": "person:c", "title": "Cy Gateson", "email": CY, "jobTitle": "Site Lead",
                                 "kind": "Person", "in": "Team > Contact Directory", "readWith": "find_people"}
    # Forbidden (Bo's private task, Bo's note, Bo's ticket), missing and malformed: identical words.
    assert [x["ref"] for x in got["notFound"]] == ["task:t2", "note:n2", "ticket:k3", "task:nope", "junk"]
    assert {x["note"] for x in got["notFound"]} == {R.NOT_THERE}
    assert "secret" not in json.dumps(got) and "Bo" not in json.dumps(got)
    assert got["source"]["refs"][0] == "task:t1" and len(got["source"]["refs"]) == 9      # a repeat is asked once
    assert _refused("resolve_refs", refs=",".join(f"task:x{i}" for i in range(21))).status_code == 422
    assert _refused("resolve_refs", refs=" , ,").status_code == 422


def test_vendor_tools_are_hidden_and_refused_for_someone_who_may_not_pick():
    names = sorted(R.READS)
    with database.SessionLocal() as db:
        assert R.hidden(names, _u(ANA), db) == {"find_vendors", "get_vendor"}
        assert R.hidden(names, _u(MEL, 3), db) == set() and R.hidden(names, _u(DEE), db) == set()
        assert R.hidden(["search_nexus", "resolve_refs"], _u(ANA), db) == set()
    for tool, args in (("find_vendors", {"query": "acme"}), ("get_vendor", {"id": "V-100"})):
        e = _refused(tool, _u(ANA), **args)
        assert (e.status_code, e.detail) == (403, R.NO_VENDORS)


def _papers(vid, **kw):
    _add(m.VendorCompliance(vendor_id=vid, updated_at="2026-12-01T00:00:00+00:00", updated_by=MEL, **kw))


def _today():
    with database.SessionLocal() as db:
        return construction_company.local_today(db, None)


def test_find_vendors_is_the_pickers_list_with_the_papers_in_words():
    _papers("V-100", coi_expires_on=(_today() - timedelta(days=3)).isoformat(), w9_on_file=True)
    out = _run("find_vendors", _u(MEL, 3), query="acme")
    assert out["total"] == 2
    acme, electric = out["vendors"]
    assert (acme["id"], acme["name"], acme["active"], acme["papers"]) == ("V-100", "Acme Plumbing", True, "expired")
    assert acme["papersIssues"] and "expired" in acme["papersIssues"][0]
    assert electric == {"id": "V-200", "name": "Acme Electric", "active": False, "papers": "nothing on file",
                        "papersIssues": ["No insurance certificate on file."]}
    assert "ref" not in acme                       # a manager without Accounting: the vendor kind is not theirs
    text = json.dumps(out)
    assert all(s not in text for s in SECRETS + ("Pat Pipe", "office@", "Pipe Way", "(555)"))
    dee = _run("find_vendors", _u(DEE), query="acme", limit=1)
    assert [v["ref"] for v in dee["vendors"]] == ["vendor:V-100"] and dee["total"] == 2
    assert _run("find_vendors", _u(MEL, 3), query="nobody here")["note"] == "No vendor in the books matches that."
    # The one search finds a vendor only for Accounting (the vendor kind's own rule) - a name and an id, no more.
    found = _run("search_nexus", _u(DEE), query="acme", kinds="vendor")["groups"]
    assert [g["readWith"] for g in found] == ["get_vendor"]
    assert found[0]["rows"] == [{"ref": "vendor:V-200", "title": "Acme Electric", "detail": "V-200"},
                                {"ref": "vendor:V-100", "title": "Acme Plumbing", "detail": "V-100"}]
    assert _run("search_nexus", _u(MEL, 3), query="acme", kinds="vendor")["groups"] == []
    BOOKS["down"] = True                           # down is said, never passed off as "no such vendor"
    e = _refused("find_vendors", _u(MEL, 3), query="acme")
    assert e.status_code == 424 and "did not answer" in e.detail


def _work_rows():
    """Where V-100 has worked: a ticket Mel is on (with a cost) and one she is not."""
    _add(m.TaskTicket(id="w1", code="000050", subject="Leak at the office", requester_email=MEL, status="resolved",
                      maintenance_vendor_id="V-100", maintenance_cost="250.00", created_at="2026-11-01T10:00:00+00:00"),
         m.TaskTicket(id="w2", code="000051", subject="Ask HR about a plumber", requester_email=MEL, status="open",
                      confidential_desk="hr", maintenance_vendor_id="V-100", created_at="2026-11-02T10:00:00+00:00"))


def test_get_vendor_gives_contact_only_with_accounting_and_never_money():
    _papers("V-100", coi_expires_on=(_today() + timedelta(days=200)).isoformat(),
            wc_expires_on=(_today() + timedelta(days=10)).isoformat(), license_number="LIC-778899", w9_on_file=True)
    _work_rows()
    # A manager who may pick, no Accounting: name, id, active, papers and work - no contact.
    mel = _run("get_vendor", _u(MEL, 3), id="V-100")
    assert (mel["id"], mel["name"], mel["active"]) == ("V-100", "Acme Plumbing", True)
    assert not {"contact", "address", "status", "terms", "ref"} & set(mel)
    assert "Accounting access" in mel["notes"][0]
    assert mel["papers"]["state"] == "expiring" and mel["papers"]["w9OnFile"] is True
    assert mel["papers"]["insuranceExpiresOn"] == (_today() + timedelta(days=200)).isoformat()
    assert mel["papers"]["licenseExpiresOn"] is None
    assert mel["work"]["tickets"] == [{"ref": "ticket:w1", "title": "Leak at the office", "code": "000050",
                                       "status": "resolved", "createdOn": "2026-11-01",
                                       "open": "https://nexus.test/help-center?ticket=w1"}]
    assert mel["work"]["jobs"] == [] and "properties" not in mel["work"]       # no Asset Management: the section is left out
    # Accounting's grant holder: what the vendor record shows her, cut to the allow-list.
    dee = _run("get_vendor", _u(DEE), id="V-100")
    assert dee["ref"] == "vendor:V-100" and dee["status"] == "active" and dee["terms"] == "Net 30"
    assert dee["contact"] == {"name": "Pat Pipe", "phone": "(555) 010-0100", "email": "office@acmeplumbing.test"}
    assert dee["address"] == {"line1": "1 Pipe Way", "city": "Irvine", "state": "CA", "zip": "92602"}
    assert dee["work"]["tickets"] == [] and "notes" not in dee                # not on the ticket, so it is not there
    assert dee["source"]["vendorId"] == "V-100" and dee["source"]["record"].startswith("Intacct")
    assert any(p.endswith("/search") for p in ASKED)      # the record screen's read did fetch ledger dollars: none left
    assert "record" not in mel["source"]
    for out in (mel, dee):
        text = json.dumps(out)
        assert all(s not in text for s in SECRETS + ("LIC-778899", "Ask HR", "w2", "taxId", "cost", "debit"))
    assert all(s not in json.dumps(mel) for s in ("Pat Pipe", "office@", "Pipe Way", "(555)", "Net 30"))


def test_get_vendor_follows_the_callers_entity_access_and_finds_by_exact_name():
    _add(m.NexusAccessScope(id="s1", email=DEE, module_id="accounting", scope_type="ledger", scope_id="100"))
    # Entity 900 is not hers to read in Accounting: its vendor is not there by name, by id or in a search
    # (the wall Accounting > Vendors keeps - the picker would name it, an assistant does not carry it out).
    assert _refused("get_vendor", _u(DEE), name="family trust roofing").status_code == 404
    assert _refused("get_vendor", _u(DEE), id="V-300").status_code == 404
    assert "V-300" not in json.dumps(_run("find_vendors", _u(DEE), query="family"))
    assert _run("get_vendor", _u(MEL, 3), id="V-300")["name"] == "Family Trust Roofing"        # no limit on Mel: there
    assert _run("get_vendor", _u(DEE), name="Acme Plumbing")["contact"]["name"] == "Pat Pipe"   # no entity: everyone's
    e = _refused("get_vendor", _u(MEL, 3), name="Twin Vendor")
    assert e.status_code == 409 and "V-400" in e.detail and "V-401" in e.detail
    e = _refused("get_vendor", _u(MEL, 3), name="Acme")
    assert e.status_code == 404 and "Acme Plumbing (V-100)" in e.detail and "find_vendors" in e.detail
    assert _refused("get_vendor", _u(MEL, 3), id="V-999").status_code == 404
    assert _refused("get_vendor", _u(MEL, 3), id="bad id!").status_code == 404
    assert _refused("get_vendor", _u(MEL, 3)).status_code == 422


def test_get_vendor_still_answers_papers_and_work_when_the_accounting_app_is_down():
    _papers("V-100", vendor_name="Acme Plumbing", coi_expires_on=(_today() - timedelta(days=1)).isoformat())
    _work_rows()
    BOOKS["down"] = True
    for who in (_u(DEE), _u(MEL, 3)):
        out = _run("get_vendor", who, id="V-100")
        assert out["name"] == "Acme Plumbing" and "active" not in out and "contact" not in out and "ref" not in out
        assert out["papers"]["state"] == "expired" and out["papers"]["issues"]
        assert any("did not answer" in n for n in out["notes"])
    assert "(424)" in _run("get_vendor", _u(DEE), id="V-100")["notes"][0]
    assert [t["ref"] for t in _run("get_vendor", _u(MEL, 3), id="V-100")["work"]["tickets"]] == ["ticket:w1"]
    e = _refused("get_vendor", _u(MEL, 3), name="Acme Plumbing")             # a name needs the books
    assert e.status_code == 424 and "id" in e.detail


# ── What the review found (12/28/2026) ───────────────────────────────────────
def test_an_hr_paper_is_found_only_by_someone_with_hr_access():
    """Neil, 12/28/2026: "if they have access to HR they should see it" - by HR's own door, and nobody else is told."""
    def doc(did, title, **kw):
        return m.Document(id=did, title=title, owner_email=ANA, status="draft", source="", **kw)

    def env(rid, **kw):
        return m.HrSignRequest(id=rid, title="x", created_by=ANA, created_at="2026-12-01", status="pending", **kw)
    _add(doc("h1", "Agreement about Cy", employee_id="c"), doc("h2", "Agreement for a hire", candidate_id="cand"),
         doc("h3", "Agreement of a move", life_event_id="ev"), doc("h4", "Agreement sent to HR", sign_request_id="e1"),
         doc("h5", "Agreement with pay", sign_request_id="e2"), doc("ok1", "Agreement - Unit B12", sign_request_id="e3"),
         doc("ok2", "Agreement draft"),
         env("e1", document_class="employment"), env("e2", prints_pay=1), env("e3", document_class="lease"))
    for who in (_u(ANA), _u(BO), _u(MEL, 3)):              # its owner and an employee, and a manager without HR
        assert _refs(_run("search_nexus", who, query="agreement"))["document"] == ["document:ok1", "document:ok2"]
        got = _run("resolve_refs", who, refs="document:h1,document:h2,document:h3,document:h4,document:h5,document:ok1,document:no")
        assert [r["ref"] for r in got["records"]] == ["document:ok1"]
        # Each says it is there and not theirs, so a mistake can be granted - never what it is (Neil, 12/28/2026).
        assert got["notFound"] == [{"ref": f"document:h{i}", "noAccess": True, "note": R.NO_ACCESS} for i in range(1, 6)] + [
            {"ref": "document:no", "note": R.NOT_THERE}]
    GRANTS[DEE] = {"hr": 1}                    # an HR reader: every one the library lists her, by both tools
    every = ["document:h1", "document:h2", "document:h3", "document:h4", "document:h5", "document:ok1", "document:ok2"]
    assert sorted(_refs(_run("search_nexus", _u(DEE), query="agreement"))["document"]) == every
    got = _run("resolve_refs", _u(DEE), refs=",".join(every))
    assert [r["ref"] for r in got["records"]] == every and got["notFound"] == []
    assert "notIncluded" not in _run("search_nexus", _u(DEE), query="agreement")
    # A hiring packet's own document is not the library's: HR's screens alone, whoever asks.
    _add(m.Document(id="pk", title="Agreement packet", owner_email=ANA, status="draft", source="hr-packet", employee_id="c"))
    assert "document:pk" not in _refs(_run("search_nexus", _u(DEE), query="agreement"))["document"]
    assert _run("resolve_refs", _u(DEE), refs="document:pk")["notFound"] == [
        {"ref": "document:pk", "note": R.IN_HR_RECORDS}]
    assert _run("resolve_refs", _u(BO), refs="document:pk")["notFound"][0]["note"] == R.NO_ACCESS
    with database.SessionLocal() as db:        # the app's own search is as it was
        assert len(R.record_kinds.search(db, _u(ANA), "agreement", ["document"], 8)[0]["rows"]) == 7


def test_a_search_never_hints_that_a_hidden_file_matched():
    def asked(**more):
        out = _run("search_nexus", _u(BO), query="separation agreement cy", **more)
        out["source"].pop("readAt")
        return out
    before, narrow = asked(), asked(kinds="document")
    _add(m.Document(id="sep", title="Separation Agreement Cy", owner_email=ANA, status="draft", source="", employee_id="c"))
    assert before == asked() and narrow == asked(kinds="document")              # word for word, with and without a match
    assert before["notIncluded"] == narrow["notIncluded"] == R.HR_LEFT_OUT and before["groups"] == []
    assert "notIncluded" not in asked(kinds="ticket")                           # documents were not asked for


def test_only_a_file_says_it_is_there_and_not_yours():
    _seed()
    _add(m.DocFolder(id="fp", key="personal", name="Personal", owner_email=ANA),
         m.Document(id="mine", title="Ana's own draft", owner_email=ANA, status="draft", source="", folder_id="fp"))
    got = _run("resolve_refs", _u(BO), refs="document:mine,document:gone,note:n1,ticket:k2,task:nope,deal:u1")
    assert got["records"] == [] and "Ana" not in json.dumps(got)
    assert got["notFound"] == [{"ref": "document:mine", "noAccess": True, "note": R.NO_ACCESS}] + [
        {"ref": r, "note": R.NOT_THERE} for r in ("document:gone", "note:n1", "ticket:k2", "task:nope", "deal:u1")]


def test_books_that_are_down_are_named_never_passed_off_as_nothing_found():
    BOOKS["down"] = True
    out = _run("search_nexus", _u(DEE), query="acme")
    assert out["couldNotSearch"] == [{"kind": "vendor", "label": "Vendors"}] and "not everything" in out["note"]
    assert _run("resolve_refs", _u(DEE), refs="vendor:V-100,task:nope")["notFound"] == [
        {"ref": "vendor:V-100", "note": R.NOT_READ}, {"ref": "task:nope", "note": R.NOT_THERE}]
    # Someone who may not open vendors is told nothing about the books.
    assert "couldNotSearch" not in _run("search_nexus", _u(ANA), query="acme")
    assert _run("resolve_refs", _u(ANA), refs="vendor:V-100")["notFound"] == [{"ref": "vendor:V-100", "note": R.NOT_THERE}]


def test_words_are_found_in_any_order_when_no_record_holds_the_phrase():
    _add(m.Task(id="w1", code="TASK-7", title="Water heater at Riverside", assignee_email=ANA, assignee_emails=[ANA],
                created_by=ANA, created_at="2026-01-01"),
         m.Task(id="w2", code="TASK-8", title="Riverside water heater secret", access_level="private", assignee_email=BO,
                assignee_emails=[BO], created_by=BO, created_at="2026-01-01"),
         m.TaskTicket(id="wk", code="000077", subject="Water heater leaking at Riverside", requester_email=ANA, status="open",
                      created_at="2026-01-01"),
         m.TaskTicket(id="wb", code="000078", subject="Heater, water, Riverside - Bo's", requester_email=BO, status="open",
                      created_at="2026-01-01"),
         m.TaskTicket(id="wh", code="000079", subject="Water heater pay Riverside", requester_email=ANA, status="open",
                      confidential_desk="hr", created_at="2026-01-01"),
         m.ConstructionProject(id="wj", name="Riverside heater and water lines", status="active", archived=False, deleted_at="",
                               manager_emails=[ANA], worker_emails=[], executive_emails=[]),
         m.Document(id="wd", title="Heater manual: water, Riverside", owner_email=ANA, status="draft", source=""))
    _note(ANA, "Heater for Riverside water", "wn")
    asked = "the riverside water heater"
    out = _run("search_nexus", query=asked)
    assert _refs(out) == {"note": ["note:wn"], "task": ["task:w1"], "job": ["job:wj"], "ticket": ["ticket:wk"],
                          "document": ["document:wd"]}
    assert "pay" not in json.dumps(out) and "secret" not in json.dumps(out) and "Bo's" not in json.dumps(out)
    assert _run("search_nexus", query="riverside water boiler")["groups"] == []
    vendors = _run("search_nexus", _u(DEE), query="plumbing acme", kinds="vendor")["groups"]
    assert [r["ref"] for r in vendors[0]["rows"]] == ["vendor:V-100"]
    assert [r["ref"] for r in _run("search_nexus", query="gateson cy", kinds="person")["groups"][0]["rows"]] == ["person:c"]


def test_a_group_cut_at_its_cap_says_there_is_more():
    _add(*[m.Document(id=f"m{i:02d}", title=f"Meadow {i:02d}", owner_email=ANA, status="draft", source="") for i in range(12)],
         *[m.NexusEmployee(id=f"z{i}", first_name="Meadow", last_name=f"P{i}", work_email=f"meadow{i}@greensglobal.com",
                           status="active") for i in range(9)])
    cache.people_directory.invalidate()
    by = {g["kind"]: g for g in _run("search_nexus", query="meadow", limit=20)["groups"]}
    assert len(by["person"]["rows"]) == 8 and by["person"]["more"] is True          # its own cap of 8, whatever was asked
    assert len(by["document"]["rows"]) == 12 and "more" not in by["document"]
    few = _run("search_nexus", query="meadow", kinds="document", limit=5)["groups"][0]
    assert few["more"] is True and few["total"] == 12 and len(few["rows"]) == 5


def test_a_vendors_entity_wall_holds_while_the_books_are_down():
    _add(m.NexusAccessScope(id="s1", email=DEE, module_id="accounting", scope_type="ledger", scope_id="100"))
    _papers("V-300", vendor_name="Family Trust Roofing")
    BOOKS["down"] = True
    e = _refused("get_vendor", _u(DEE), id="V-300")
    assert e.status_code == 424 and "Family" not in e.detail
    assert _run("get_vendor", _u(MEL, 3), id="V-300")["name"] == "Family Trust Roofing"      # nobody walls Mel: as before


def test_a_search_and_a_resolve_read_the_properties_once_however_many_match():
    from sqlalchemy import event
    sent = []

    def note(conn, cursor, statement, *rest):
        sent.append(statement)
    event.listen(database.engine, "before_cursor_execute", note)

    def count(tool, **args):
        sent.clear()
        _run(tool, _u(MEL, 4), **args)
        return len(sent)
    try:
        _add(*[m.PropertyAsset(id=f"p{i}", name=f"Storage {i}", payload={"name": f"Storage {i}"}) for i in range(1)])
        one = count("search_nexus", query="storage", kinds="property"), count("resolve_refs", refs="property:p0")
        _add(*[m.PropertyAsset(id=f"p{i}", name=f"Storage {i}", payload={"name": f"Storage {i}"}) for i in range(1, 8)])
        eight = (count("search_nexus", query="storage", kinds="property"),
                 count("resolve_refs", refs=",".join(f"property:p{i}" for i in range(8))))
    finally:
        event.remove(database.engine, "before_cursor_execute", note)
    assert eight[0] <= one[0] and eight[1] <= one[1] and max(one) <= 8, (one, eight)
