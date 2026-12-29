"""Items & Equipment and Purchase Requests on the Nexus MCP server
(nexus_mcp_requests.py): what the caller holds and when it is due back, the
catalog inside their company wall with no dollar figure, their OWN purchase
requests and reimbursements, and one previewed purchase request filed as the
caller through the form's own route - every answer with its source.

Throwaway SQLite, no network.  python -m pytest test_nexus_mcp_requests.py
"""
import json
import os
import tempfile
from datetime import date, datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import item_due  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_requests as R  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
import nexus_mcp_write as W  # noqa: E402

ANA, BO, MIA, MAX, ZED = (f"{n}@greensglobal.com" for n in ("ana", "bo", "mia", "max", "zed"))
GRANTS = {}
PHOTO = "https://abc.supabase.co/storage/v1/object/public/checkout-photos/t/1.jpg"
_NOW = datetime.now(timezone.utc)
SOON = (date.today() + timedelta(days=30)).isoformat()


def _u(email=ANA, level=1):
    return {"email": email, "role": {1: "employee", 3: "manager"}[level], "level": level}


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    monkeypatch.setattr(auth, "_company_walls_on", lambda db: False)
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    GRANTS.clear()

    def person(pid, first, last, email, company="co1", **more):
        return m.NexusEmployee(id=pid, first_name=first, last_name=last, work_email=email, status="active",
                               time_zone="UTC", company=company, **more)

    _add(person("a", "Ana", "Avery", ANA, department="Accounting", manager_email=MIA),
         person("b", "Bo", "Brand", BO, department="Operations"),          # nobody on file as his manager
         person("m", "Mia", "Marsh", MIA, department="Operations"), person("x", "Max", "Stone", MAX),
         person("z", "Zed", "Zane", ZED, company="co2", department="Marketing"),
         m.NexusRole(email=MIA, role="manager"), m.NexusRole(email=MAX, role="manager"))
    for c in (cache.role_holders, cache.module_grants, cache.settings_config):   # kept per process, not per database
        c.invalidate()
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _count(model, **by):
    with database.SessionLocal() as db:
        return db.query(model).filter_by(**by).count()


def _run(name, user=None, **args):
    with database.SessionLocal() as db:
        return R.RUN[name](args, user or _u(), db)


def _ask(user=None, go=False, **args):
    with database.SessionLocal() as db:
        return R.CONFIRMED["request_purchase"](args, user or _u(), db, BackgroundTasks(), go)


def _refused(user=None, **args) -> HTTPException:
    with pytest.raises(HTTPException) as e:
        _ask(user, **args)
    return e.value


def _item(iid, name, company="co1", **more):
    return m.Item(id=iid, name=name, company_id=company, item_type="Tools", asset_value=4321.99,
                  custom_fields={"Purchase Price": "4321.99"}, **more)


def _checkout(cid, iid, name, who, status="allocated", days=2, ago=5, **more):
    at = (_NOW - timedelta(days=ago)).isoformat()
    handed = {} if status in ("pending", "approved") else {"handed_over_at": at, "allocated_at": at}
    return m.ItemCheckout(id=cid, item_id=iid, item_name=name, requested_by=who.split("@")[0].title(), requested_by_email=who,
                          raised_by="x", status=status, days=days, created_at=at, **handed, **more)


def _assignment(aid, iid, name, who, status="active", **more):
    return m.ItemAssignment(id=aid, item_id=iid, item_name=name, assignee_email=who, assignee_name=who.split("@")[0].title(),
                            status=status, created_at="2026-10-01T10:00:00+00:00", **more)


# ── the tool list ────────────────────────────────────────────────────────────
def test_the_tools_fit_the_servers_validators(monkeypatch):
    assert R.READS == set(R.RUN) == {"my_items", "find_items", "my_purchase_requests", "my_reimbursements"}
    assert R.WRITES == set(R.CONFIRMED) == {"request_purchase"}
    for t in R.READ_TOOLS:
        assert t["annotations"]["readOnlyHint"] is True and "level" not in t
        monkeypatch.setitem(T.BY_NAME, t["name"], t)
        for rule in t["inputSchema"]["properties"].values():
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else "minimum" in rule
    assert T.check_args("my_items", {}) == "" and T.check_args("my_items", {"whose": BO})
    assert T.check_args("find_items", {"query": "drill", "limit": 20}) == ""
    assert T.check_args("find_items", {}) and T.check_args("find_items", {"query": "d"})
    assert T.check_args("find_items", {"query": "drill", "limit": 21})
    for name in ("my_purchase_requests", "my_reimbursements"):
        assert T.check_args(name, {}) == "" and T.check_args(name, {"state": "decided", "limit": 5}) == ""
        assert T.check_args(name, {"state": "theirs"}) and T.check_args(name, {"email": BO})
    tool = R.WRITE_TOOLS[0]
    assert tool["level"] == 2 and tool["annotations"]["readOnlyHint"] is False and "confirm" in tool["inputSchema"]["properties"]
    schema, ok = tool["inputSchema"], dict(item="Label printer", why="The old one died")
    full = dict(ok, quantity=2, expected_cost="$1,250.50", vendor="Uline", property="GS Fairfield", needed_by=SOON,
                department="Accounting", approver="Mia Marsh", confirm="x" * 40)
    assert W._bad_args(schema, ok) == "" and W._bad_args(schema, full) == ""
    for bad in (dict(item="Label printer"), dict(ok, quantity=0), dict(ok, expected_cost="about 50"),
                dict(ok, needed_by="01/15/2027"), dict(ok, department="Bakery"), dict(ok, for_person=BO),
                dict(ok, vendor_id="V100"), dict(ok, why=" ")):
        assert W._bad_args(schema, bad), bad


# ── Items ────────────────────────────────────────────────────────────────────
def test_my_items_is_what_the_caller_holds_with_its_due_date_and_never_a_colleagues():
    _add(_item("i1", "Hammer Drill", serial_number="GG-00007", status="checked_out"),
         _item("i2", "Laptop 14", serial_number="GG-00008", status="permanently_assigned"), _item("i3", "Site Keys"),
         _item("i4", "Ladder"), _item("i5", "Bo's Generator", status="checked_out"),
         _checkout("c1", "i1", "Hammer Drill", ANA, checkout_photo_url=PHOTO),            # due 3 days ago
         _checkout("c2", "i4", "Ladder", ANA, status="pending_receipt", ago=0),
         _checkout("c5", "i5", "Bo's Generator", BO, assigned_allocator_email=ANA),       # Ana only hands it over
         _assignment("a2", "i2", "Laptop 14", ANA, accept_photo_url=PHOTO),
         _assignment("a3", "i3", "Site Keys", ANA, status="pending_acceptance"),
         _assignment("a9", "i5", "Bo's Tablet", BO))
    got = _run("my_items")
    rows = {r["id"]: r for r in got["items"]}
    assert set(rows) == {"c1", "c2", "a2", "a3"} and (got["total"], got["waitingOnYou"], got["overdue"]) == (4, 2, 1)
    with database.SessionLocal() as db:                    # the module's ONE clock: from the handover, the borrower's zone
        due = item_due.due_date(db.get(m.ItemCheckout, "c1"), "UTC").isoformat()
    assert due == (_NOW.date() - timedelta(days=3)).isoformat()
    c1 = rows["c1"]
    assert (c1["item"], c1["code"], c1["kind"], c1["dueBack"], c1["overdue"]) == ("Hammer Drill", "GG-00007", "checked out", due, True)
    assert c1["state"] == "3 days overdue" and c1["since"] == (_NOW - timedelta(days=5)).date().isoformat()
    assert rows["c2"]["waitingOnYou"] and "confirm you received it" in rows["c2"]["state"] and not rows["c2"]["overdue"]
    assert (rows["a2"]["kind"], rows["a2"]["state"]) == ("assigned", "Assigned to you") and "dueBack" not in rows["a2"]
    assert rows["a3"]["waitingOnYou"] and "accept" in rows["a3"]["state"]
    assert [r["id"] for r in got["items"]] == ["c2", "a3", "c1", "a2"]    # what waits on the caller, then what is late
    said = json.dumps(got)
    assert "Bo" not in said and "supabase" not in said and "4321" not in said and c1["hasPhotos"] is True
    assert got["source"]["nexus"] == "Item Management > My Items" and got["source"]["readAt"]
    # A manager's own lists hold the whole company's rows: still only their own leave.
    assert _run("my_items", _u(MIA, 3))["items"] == []
    assert {r["id"] for r in _run("my_items", _u(BO))["items"]} == {"c5", "a9"}


def test_find_items_respects_the_company_wall_and_shows_no_dollar_figure(monkeypatch):
    _add(_item("i1", "Hammer Drill", serial_number="GG-00007", status="checked_out", location="Yard", make="Hilti"),
         _item("i2", "Cordless Drill", serial_number="GG-00008", status="permanently_assigned", assigned_to_name="Bo Brand",
               assigned_to_email=BO, ownership_type="permanent", photo_url=PHOTO),
         _item("i3", "Drill Press"), _item("i9", "Core Drill", company="co2"),
         _checkout("c1", "i1", "Hammer Drill", BO, ago=1, days=3))
    monkeypatch.setattr(auth, "_company_walls_on", lambda db: True)
    got = _run("find_items", query="drill")
    rows = {r["id"]: r for r in got["items"]}
    assert set(rows) == {"i1", "i2", "i3"} and got["found"] == 3                 # co2's Core Drill is behind the wall
    assert (rows["i1"]["state"], rows["i1"]["available"]) == ("Checked Out", False)
    assert "withWhom" not in rows["i1"]                                           # who has it is Inventory's, for items managers
    assert rows["i1"]["dueBack"] == (_NOW.date() + timedelta(days=2)).isoformat() and rows["i1"]["code"] == "GG-00007"
    assert rows["i2"]["state"] == "Assigned" and "withWhom" not in rows["i2"]     # who it is assigned to is Inventory's
    assert rows["i3"]["state"] == "Available" and rows["i3"]["available"] is True and rows["i3"]["category"] == "Tools"
    said = json.dumps(got)
    for never in ("4321", "assetValue", "Purchase Price", "supabase", BO):
        assert never not in said, never
    assert got["source"]["nexus"] == "Item Management > Borrow" and got["source"]["search"] == "drill"
    assert [r["id"] for r in _run("find_items", query="GG-00008 cordless")["items"]] == ["i2"]
    assert _run("find_items", query="drill", limit=1)["found"] == 3 and len(_run("find_items", query="drill", limit=1)["items"]) == 1
    assert _run("find_items", query="core drill")["items"] == []                 # the wall, said as nothing found
    assert [r["id"] for r in _run("find_items", _u(ZED), query="drill")["items"]] == ["i9"]
    mgr = _run("find_items", _u(MIA, 3), query="cordless")                       # an items manager reads Who Has What
    assert mgr["items"][0]["withWhom"] == "Bo Brand" and mgr["source"]["nexus"] == "Item Management > Inventory"
    assert "4321" not in json.dumps(mgr)
    monkeypatch.setattr(auth, "_company_walls_on", lambda db: False)
    assert {r["id"] for r in _run("find_items", query="drill")["items"]} == {"i1", "i2", "i3", "i9"}


# ── Purchase requests and reimbursements: reading ────────────────────────────
def test_my_purchase_requests_and_reimbursements_are_only_the_callers_own():
    def req(rid, who, name, item, status="pending_manager", **more):
        return m.Requisition(id=rid, employee_name=name, employee_email=who, submitted_by_email=who, employee_dept="Accounting",
                             item=item, quantity=1, reason="Needed", status=status, created_at="2026-12-20T10:00:00",
                             updated_at="2026-12-20T10:00:00", **more)

    def claim(cid, who, item, status="submitted", history=()):
        return m.ExpenseReimbursement(id=cid, employee_email=who, employee_name=who, item=item, details="Client visit",
                                      amount=86.4, currency="USD", approver_email=MIA, status=status,
                                      receipts=[{"path": f"reimbursements/{who}/r.pdf", "name": "r.pdf"}],
                                      history=list(history), created_at="2026-12-19T09:00:00+00:00")

    _add(req("REQ-1", ANA, "Ana Avery", "Label Printer", est_amount="1250.50", vendor_name="Uline", property_name="GS Fairfield"),
         req("REQ-2", ANA, "Ana Avery", "Standing Desk", status="rejected", rejection_reason="Next quarter"),
         req("REQ-3", BO, "Bo Brand", "Bo's Monitor", est_amount="777.00"),
         m.ApprovalHistory(requisition_id="REQ-2", action="Rejected", action_by="Mia Marsh", action_role="Manager",
                           comment="Next quarter", created_at="2026-12-21T08:00:00"),
         m.NexusNotification(id="n1", type="req_pending", recipient=MIA, title="New Purchase Requisition", body="x",
                             ref_id="REQ-1", created_at="2026-12-20T10:00:00"),
         claim("RB-1", ANA, "Parking"),
         claim("RB-2", ANA, "Taxi", status="rejected",
               history=[{"at": "2026-12-22T09:00:00+00:00", "by": MIA, "action": "rejected", "note": "No receipt"}]),
         claim("RB-3", BO, "Bo's Lunch"))
    got = _run("my_purchase_requests")
    assert [r["id"] for r in got["requests"]] == ["REQ-1"] and got["found"] == 1
    r1 = got["requests"][0]
    assert (r1["state"], r1["waitingOn"], r1["vendor"], r1["expectedCost"], r1["property"], r1["requestedOn"]) == \
        ("Pending Approval", "Mia Marsh", "Uline", 1250.5, "GS Fairfield", "2026-12-20")
    r2 = _run("my_purchase_requests", state="decided")["requests"][0]
    assert (r2["id"], r2["state"], r2["decidedOn"], r2["decidedBy"], r2["decisionNote"]) == \
        ("REQ-2", "Rejected", "2026-12-21", "Mia Marsh", "Next quarter") and "waitingOn" not in r2
    everything = _run("my_purchase_requests", state="all")
    assert {r["id"] for r in everything["requests"]} == {"REQ-1", "REQ-2"} and "Bo" not in json.dumps(everything)
    assert everything["source"]["nexus"] == "Workday > Purchase Requests" and everything["source"]["state"] == "all"
    # A manager's own panel lists every request in their companies: none of them is hers.
    assert _run("my_purchase_requests", _u(MIA, 3), state="all")["requests"] == []
    assert [r["id"] for r in _run("my_purchase_requests", _u(BO))["requests"]] == ["REQ-3"]

    got = _run("my_reimbursements")
    assert [r["id"] for r in got["reimbursements"]] == ["RB-1"]
    c1 = got["reimbursements"][0]
    assert (c1["what"], c1["amount"], c1["currency"], c1["state"], c1["waitingOn"], c1["submittedOn"], c1["receipts"]) == \
        ("Parking", 86.4, "USD", "Waiting for Approval", "Mia Marsh", "2026-12-19", 1)
    c2 = _run("my_reimbursements", state="decided")["reimbursements"][0]
    assert (c2["id"], c2["state"], c2["decidedOn"], c2["decisionNote"]) == ("RB-2", "Rejected", "2026-12-22", "No receipt")
    everything = _run("my_reimbursements", state="all")
    said = json.dumps(everything)
    assert {r["id"] for r in everything["reimbursements"]} == {"RB-1", "RB-2"} and "Bo" not in said
    assert "r.pdf" not in said and "reimbursements/" not in said               # a receipt is a count, never a path
    assert everything["source"]["nexus"] == "Workday > Reimbursements"
    assert _run("my_reimbursements", _u(MIA, 3), state="all")["reimbursements"] == []   # the approver's own list is empty


# ── Filing a purchase request ────────────────────────────────────────────────
def test_request_purchase_previews_then_files_once_as_the_caller_and_bells_the_approver(monkeypatch):
    _add(m.PropertyAsset(id="gs-fairfield", name="GS Fairfield", payload={"name": "GS Fairfield"}))
    monkeypatch.setitem(W._CONFIRMED, "request_purchase", R.request_purchase)   # as nexus_mcp_write will hold it
    args = dict(item="Label  printer", why="The old one died", quantity=2, expected_cost="$1,250.50", vendor="Uline",
                property="fairfield", needed_by=SOON)
    with database.SessionLocal() as db:
        pv = W.call("request_purchase", dict(args), _u(), db, BackgroundTasks())
    us = f"{SOON[5:7]}/{SOON[8:10]}/{SOON[:4]}"
    for words in ("as you (Ana Avery, Accounting): 2 x Label printer", "The old one died", "$1,250.50", "Uline (a typed name",
                  "Property: GS Fairfield.", f"Needed by {us}.", "goes to Mia Marsh for approval, who is told by bell at once",
                  "cannot be taken back from here"):
        assert words in pv["wouldDo"], words
    assert pv["preview"] is True and pv["source"]["nexus"].startswith("Workday > Purchase Requests")
    assert _count(m.Requisition) == _count(m.NexusNotification) == _count(m.AuditLog) == 0     # a preview writes nothing
    with database.SessionLocal() as db:
        done = W.call("request_purchase", dict(args, confirm=pv["confirm"]), _u(), db, BackgroundTasks())
    assert done["done"] is True and done["approver"] == "Mia Marsh" and "undo" not in done and done["source"]["id"] == done["id"]
    with database.SessionLocal() as db:
        r = db.query(m.Requisition).one()
        assert (r.id, r.status, r.employee_email, r.submitted_by_email, r.employee_name, r.employee_dept) == \
            (done["id"], "pending_manager", ANA, ANA, "Ana Avery", "Accounting")
        assert (r.item, r.quantity, r.est_amount, r.vendor_name, r.vendor_id, r.property_asset_id, r.property_name) == \
            ("Label printer", 2, "1250.50", "Uline", "", "gs-fairfield", "GS Fairfield")
        assert r.reason == f"The old one died\nNeeded by {us}\n{W.MARK}"
        bell = db.query(m.NexusNotification).one()                              # the approver, and nobody else
        assert (bell.type, bell.recipient, bell.ref_id) == ("req_pending", MIA, r.id) and "Label printer" in bell.body
        log = db.query(m.AuditLog).one()
        assert (log.action, log.user_email, log.resource_id) == ("nexus_mcp_did_request_purchase", ANA, r.id)
    with database.SessionLocal() as db, pytest.raises(HTTPException) as again:   # the code is used once
        W.call("request_purchase", dict(args, confirm=pv["confirm"]), _u(), db, BackgroundTasks())
    assert again.value.status_code == 409 and _count(m.Requisition) == 1
    mine = _run("my_purchase_requests")["requests"]
    assert [(x["id"], x["state"], x["waitingOn"], x["expectedCost"]) for x in mine] == [(done["id"], "Pending Approval", "Mia Marsh", 1250.5)]
    assert _run("my_purchase_requests", _u(MIA, 3), state="all")["requests"] == []   # hers to decide in Nexus, not her own


def test_the_expected_cost_is_read_as_text_or_as_a_number():
    """12/28/2026: assistants send 1250 as a number as often as text."""
    for asked, said in ((1250, "$1,250.00"), (1250.5, "$1,250.50"), ("$1,250.50", "$1,250.50")):
        assert f"Expected cost: {said}." in _ask(item="Desk", why="New hire", expected_cost=asked)["wouldDo"], asked
    assert "Expected cost" not in _ask(item="Desk", why="New hire")["wouldDo"]


def test_a_vendor_typed_by_name_stays_a_typed_name_and_the_approver_is_one_the_form_offers():
    # Mia may pick vendors from the books in Nexus; from here a name is all there is.
    pv = _ask(_u(MIA, 3), item="Pallet jack", why="Dock", vendor="  Uline   Inc ", approver="max")
    assert "goes to Max Stone for approval" in pv["wouldDo"] and "Uline Inc (a typed name" in pv["wouldDo"]
    done = _ask(_u(MIA, 3), go=True, item="Pallet jack", why="Dock", vendor="  Uline   Inc ", approver="max")
    with database.SessionLocal() as db:
        r = db.get(m.Requisition, done["id"])
        assert (r.vendor_name, r.vendor_id, r.employee_email, r.employee_dept) == ("Uline Inc", "", MIA, "Operations")
        assert db.query(m.NexusNotification).one().recipient == MAX
    # Nobody on file as Bo's manager: it is never sent to every manager - he says who, from the form's own list.
    e = _refused(_u(BO), item="Gloves", why="Site")
    assert e.status_code == 422 and "Say who should approve it" in e.detail and "Mia Marsh" in e.detail and "Max Stone" in e.detail
    e = _refused(_u(BO), item="Gloves", why="Site", approver="Ana Avery")        # not a manager: not on the form's list
    assert e.status_code == 422 and "not somebody the form offers" in e.detail
    assert _refused(_u(BO), item="Gloves", why="Site", approver="ma").status_code == 422      # Mia Marsh or Max Stone
    assert "goes to Mia Marsh" in _ask(_u(BO), item="Gloves", why="Site", approver=MIA)["wouldDo"]
    assert "goes to Max Stone" in _ask(_u(MIA, 3), item="Gloves", why="Site", approver="Max Stone", department="Admin")["wouldDo"]
    assert _refused(_u(MIA, 3), item="Gloves", why="Site", approver=MIA).status_code == 422   # never your own approver
    assert _count(m.Requisition) == 1


def test_what_the_form_would_refuse_is_refused_and_an_ambiguous_property_lists_the_candidates():
    _add(m.PropertyAsset(id="gs-east", name="GS Fairfield East", payload={"name": "GS Fairfield East"}),
         m.PropertyAsset(id="gs-west", name="GS Fairfield West", payload={"name": "GS Fairfield West"}),
         m.PropertyAsset(id="gs-secret", name="GS Hidden", payload={"name": "GS Hidden", "private": True}))
    e = _refused(item="Gate opener", why="Broken", property="fairfield")
    assert e.status_code == 422 and "more than one property" in e.detail
    assert "GS Fairfield East (id gs-east)" in e.detail and "GS Fairfield West (id gs-west)" in e.detail
    assert "Property: GS Fairfield West." in _ask(item="Gate opener", why="Broken", property="gs-west")["wouldDo"]
    assert "No property you can pick" in _refused(item="Gate opener", why="Broken", property="GS Hidden").detail
    e = _refused(item="Gate opener", why="Broken", expected_cost="12.345")       # the route's own words for a bad figure
    assert e.status_code == 400 and e.detail == "Cost must be an amount like 1250 or 1250.50."
    assert "already passed" in _refused(item="Gate opener", why="Broken", needed_by="2026-01-05").detail
    with database.SessionLocal() as db:                                          # no department on file: asked, not guessed
        db.query(m.NexusEmployee).filter_by(work_email=ANA).update({"department": ""})
        db.commit()
    assert "no department on file" in _refused(item="Gate opener", why="Broken").detail
    assert "(Ana Avery, IT Support)" in _ask(item="Gate opener", why="Broken", department="IT Support")["wouldDo"]
    assert _count(m.Requisition) == _count(m.NexusNotification) == 0


def test_someone_the_form_can_offer_no_approver_is_refused_and_the_tool_is_hidden(monkeypatch):
    names = R.READS | R.WRITES
    with database.SessionLocal() as db:
        assert R.hidden(names, _u(), db) == set() and R.hidden(names, _u(ZED), db) == set()
        assert R.hidden(R.READS, _u(ZED), db) == set()
    monkeypatch.setattr(auth, "_company_walls_on", lambda db: True)              # Zed's company has no manager
    with database.SessionLocal() as db:
        assert R.hidden(names, _u(ZED), db) == {"request_purchase"} and R.hidden(names, _u(), db) == set()
    e = _refused(_u(ZED), item="Banner", why="Event")
    assert e.status_code == 403 and e.detail == R.NOBODY
    assert _refused(_u(ZED), item="Banner", why="Event", approver=MIA).status_code == 403    # not across the wall either
    assert _count(m.Requisition) == 0
    assert _run("my_items", _u(ZED))["items"] == [] and _run("my_purchase_requests", _u(ZED))["requests"] == []


def test_every_answer_says_where_it_came_from():
    for name, args in (("my_items", {}), ("find_items", {"query": "nothing here"}), ("my_purchase_requests", {}),
                       ("my_reimbursements", {"state": "all"})):
        got = _run(name, **args)
        assert got["source"]["nexus"] and got["source"]["readAt"].endswith("Z") and "/" in got["source"]["open"], name
        assert got.get("note"), name                                             # an empty answer says so in words
    pv = _ask(item="Gloves", why="Site")
    assert pv["source"]["approver"] == "Mia Marsh" and pv["source"]["readAt"]
