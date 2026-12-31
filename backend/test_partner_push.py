"""Vendor and customer changes written to Intacct (Neil, 12/29/2026):
partner_push.py, the approval rule, Clean Up, bulk changes and what an
assistant may propose. Intacct is a dict here - nothing leaves the machine.

    python -m pytest test_partner_push.py -q
"""
import asyncio
import json
import os
import tempfile
from datetime import date, datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_ENCRYPTION_KEY"] = os.environ.get("NEXUS_ENCRYPTION_KEY") or "0" * 43 + "="

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import accounting_assumptions as assumptions  # noqa: E402
import acct_store  # noqa: E402
import database  # noqa: E402
import intacct_client as ic  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_partners as RP  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
import partner_cleanup as PC  # noqa: E402
import partner_push as PP  # noqa: E402
from routers import accounting as acct  # noqa: E402
from routers import accounting_partners as P  # noqa: E402

KIM, ANA = "kim@greensglobal.com", "ana@greensglobal.com"      # a bookkeeper; someone with the grant only
C = m.AccountingPartnerChange


def _vendor(n, name, **more):
    return {"recordNo": str(n), "id": f"V{n:05d}", "name": name, "status": "active", "terms": "", "taxId": "", "totalDue": "0", "contactName": f"{name}(V{n:05d})",
            "countryCode": "US", "displayName": name, "phone": "", "email": "", "address.line1": "", "address.line2": "", "address.city": "",
            "address.state": "", "address.zip": "", "address.country": "", **more}


class Books:
    """Intacct, and the accounting app's copy of it."""

    def __init__(self):
        self.rows, self.sent, self.fail, self.quiet = {}, [], None, False

    def add(self, *rows):
        self.rows.update({r["id"]: r for r in rows})

    def read_master(self, kind, record_id="", record_no="", post=None):
        return next((dict(r) for r in self.rows.values() if r["id"] == record_id or (record_no and r["recordNo"] == record_no)), None)

    def find_master(self, kind, name, post=None):
        return [dict(r) for r in self.rows.values() if r["name"] == name]

    def contact_users(self, contact, post=None):
        return [("vendor", r["id"], r["name"]) for r in self.rows.values() if r["contactName"] == contact]

    def update_master(self, kind, live, to, post=None):
        self.sent.append((live["id"], dict(to)))
        if not (self.fail and self.quiet):
            self.rows[live["id"]].update(to)
        if self.fail:
            raise self.fail

    def create_master(self, kind, fields, post=None):
        self.sent.append(("new", dict(fields)))
        if not (self.fail and self.quiet):
            self.add(_vendor(9001, fields["name"], **{k: v for k, v in fields.items() if k != "name"}))
        if self.fail:
            raise self.fail
        return "9001"

    async def copy(self, params):
        if params.get("kind") != "vendor":
            return []
        q = (params.get("q") or "").lower()
        return [{"id": r["id"], "kind": "vendor", "name": r["name"], "displayName": r["displayName"], "taxId": r["taxId"][-4:], "email": r["email"], "phone": r["phone"],
                 "address": {k.split(".")[1]: v for k, v in r.items() if k.startswith("address.")}, "terms": r["terms"], "status": r["status"],
                 "contactName": r["contactName"], "entity": ""} for r in self.rows.values() if q in f"{r['id']} {r['name']}".lower()]


@pytest.fixture(autouse=True)
def books(monkeypatch):
    assert str(database.engine.url) == f"sqlite:///{_tmp.name}"
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    b = Books()
    b.add(_vendor(1, "Acme Plumbing", email="old@acme.com", phone="760-555-0100", **{"address.line1": "1 Main St", "address.city": "Escondido", "address.state": "CA"}),
          _vendor(2, "Bay Electric", totalDue="125.50"), _vendor(3, "Acme Plumbing, Inc."))
    for f in ("read_master", "find_master", "update_master", "create_master", "contact_users"):
        monkeypatch.setattr(ic, f, getattr(b, f))
    monkeypatch.setattr(ic, "configured", lambda: True)
    monkeypatch.setattr(assumptions, "PARTNER_PUSH", True)
    monkeypatch.setattr(P, "_get", b.copy)
    monkeypatch.setattr(P, "_intacct_as_of", _nothing)
    monkeypatch.setattr(acct_store, "want_sync", lambda: None)
    monkeypatch.setattr(PP, "kick", lambda: None)              # the tests turn the queue themselves
    _add(m.NexusGroup(id="g-post", name="Bookkeepers", allowed_modules="intacct-post:full"), m.NexusGroupMember(group_id="g-post", email=KIM),
         *(m.NexusEmployee(id=e, first_name=e[:3].title(), last_name="Doe", work_email=e, status="active") for e in (KIM, ANA)))
    return b


async def _nothing():
    return ""


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _scope(email, allowed=None):
    return {"user": {"email": email, "role": "employee", "level": 1}, "allowed": allowed}


def _run(route, email=KIM, allowed=None, **kw):
    with database.SessionLocal() as db:
        return asyncio.run(route(scope=_scope(email, allowed), db=db, **kw))


def _ask(changes, email=KIM, pid="V00001", name="Acme Plumbing", **kw):
    return _run(P.create_change, email, body=P.ChangeRequestBody(kind="vendor", partnerId=pid, partnerName=name, changes=changes, **kw))


def _row(cid):
    with database.SessionLocal() as db:
        return db.get(C, cid)


def _bells(to, kind=None):
    with database.SessionLocal() as db:
        N = m.NexusNotification
        return [n.title for n in db.query(N).filter(N.recipient == to, N.actioned.is_(False), *((N.type == kind,) if kind else ())).all()]


def _queue():
    asyncio.run(PP.run_queue())


GET = P._get                # the real one: the fixture below reads Intacct itself
EMAIL = {"email": {"from": "old@acme.com", "to": "ap@acme.com"}}


# ── who, and what is sent ────────────────────────────────────────────────────
def test_a_bookkeepers_own_edit_goes_straight_in(books):
    out = _ask({**EMAIL, "phone": {"from": "760-555-0100", "to": "760-555-0100"}})
    assert out["status"] == "in_intacct" and books.rows["V00001"]["email"] == "ap@acme.com"
    assert books.sent == [("V00001", {"email": "ap@acme.com"})]                       # only what changed
    log = _row(out["id"]).push_log
    assert log["before"]["email"] == "old@acme.com" and log["after"]["email"] == "ap@acme.com"
    assert _bells(KIM) == [] and _bells(ANA) == []


def test_anyone_else_waits_for_one(books):
    out = _ask(EMAIL, ANA)
    assert out["status"] == "pending" and books.sent == [] and len(_bells(KIM, "acct_partner_change")) == 1
    for who in (ANA,):                                                                # the grant alone does not decide
        with pytest.raises(HTTPException) as e:
            _run(P.approve_change, who, change_id=out["id"], body=P.DecisionBody())
        assert e.value.status_code == 403
    assert _run(P.approve_change, change_id=out["id"], body=P.DecisionBody())["status"] == "pushing"
    assert _bells(KIM) == []
    _queue()
    assert _row(out["id"]).status == "in_intacct" and any("Is In Intacct" in t for t in _bells(ANA))


def test_with_the_switch_off_an_approval_waits_for_the_import_file(books, monkeypatch):
    monkeypatch.setattr(assumptions, "PARTNER_PUSH", False)
    cid = _ask(EMAIL)["id"]
    assert _row(cid).status == "approved" and books.sent == []
    monkeypatch.setattr(assumptions, "PARTNER_PUSH", True)                            # switched on later: what waited can go now
    assert _run(P.decide_changes, body=P.DecideBody(ids=[cid], decision="approve"))["status"] == "pushing"
    _queue()
    assert _row(cid).status == "in_intacct"


# ── what stops it ────────────────────────────────────────────────────────────
def test_a_value_changed_in_intacct_meanwhile_stops_it(books):
    cid = _ask(EMAIL, ANA)["id"]
    books.rows["V00001"]["email"] = "newer@acme.com"
    _run(P.approve_change, change_id=cid, body=P.DecisionBody())
    _queue()
    r = _row(cid)
    assert (r.status, books.sent) == ("pending", []) and "newer@acme.com" in r.push_error
    assert r.changes["email"] == {"from": "newer@acme.com", "to": "ap@acme.com"}      # seen as it is now, for the next approval
    assert _bells(KIM, PP.FAILED_BELL) == ["Intacct Push: 1 Record Did Not Go Through"]
    _run(P.approve_change, change_id=cid, body=P.DecisionBody())
    _queue()
    assert _row(cid).status == "in_intacct" and _bells(KIM, PP.FAILED_BELL) == []


def test_an_open_balance_is_never_made_inactive(books):
    out = _ask({"status": {"from": "active", "to": "Inactive"}}, pid="V00002", name="Bay Electric")
    assert out["status"] == "failed" and "$125.50" in out["pushError"] and books.sent == []
    assert _ask({"status": {"from": "active", "to": "Inactive"}}, pid="V00003", name="Acme Plumbing, Inc.")["status"] == "in_intacct"
    assert books.sent == [("V00003", {"status": "inactive"})]


def test_a_contact_card_two_records_share_is_left_alone(books):
    books.rows["V00002"]["contactName"] = books.rows["V00001"]["contactName"]
    out = _ask(EMAIL)
    assert out["status"] == "failed" and "V00002 Bay Electric" in out["pushError"] and books.sent == []


def test_already_so_in_intacct_sends_nothing(books):
    books.rows["V00001"]["email"] = "ap@acme.com"
    assert _ask(EMAIL)["status"] == "in_intacct" and books.sent == []


def test_a_change_of_case_only_is_a_change(books):
    assert _ask({"name": {"from": "Acme Plumbing", "to": "ACME Plumbing"}})["status"] == "in_intacct"
    assert books.sent == [("V00001", {"name": "ACME Plumbing"})]


# ── when Intacct refuses or does not answer ──────────────────────────────────
def test_refused_says_why(books):
    books.fail, books.quiet = ic.IntacctError("Invalid term"), True
    out = _ask({"terms": {"from": "", "to": "Net 99"}})
    assert (out["status"], out["pushError"]) == ("failed", "Invalid term")


def test_no_answer_is_read_and_never_sent_twice(books):
    books.fail = ic.IntacctUnsure("timeout")
    assert _ask(EMAIL)["status"] == "in_intacct"                                      # it had gone through
    books.quiet = True
    out = _ask({"phone": {"from": "760-555-0100", "to": "760-555-0199"}})
    assert out["status"] == "check" and len(books.sent) == 2
    assert _run(P.check_change, change_id=out["id"])["status"] == "pending" and len(books.sent) == 2
    with database.SessionLocal() as db:
        db.query(C).filter(C.id == out["id"]).update({"status": "check"})
        db.commit()
    books.rows["V00001"]["phone"] = "(760) 555-0199"
    assert _run(P.check_change, change_id=out["id"])["status"] == "in_intacct" and len(books.sent) == 2


def test_a_stopped_server_never_sends_again(books):
    old = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    now = datetime.now(timezone.utc).isoformat()
    base = dict(kind="vendor", partner_id="V00001", partner_name="Acme", changes=EMAIL, status="pushing", requested_by=ANA, push_by=KIM, decided_at=old)
    _add(C(id="sent", push_step="sending", push_at=old, **base), C(id="busy", push_step="sending", push_at=now, **{**base, "partner_id": "V00002"}))
    _queue()
    assert _row("sent").status == "pending" and "Nothing was sent again" in _row("sent").push_error
    assert _row("busy").status == "pushing" and books.sent == []                      # another worker still has that one


# ── tax ID ───────────────────────────────────────────────────────────────────
def test_a_tax_id_is_never_kept_or_shown_whole(books):
    cid = _ask({"taxId": {"from": "", "to": "95-1234567"}}, ANA)["id"]
    r = _row(cid)
    assert r.changes["taxId"]["to"] == "*****4567" and "1234567" not in r.secret
    _run(P.approve_change, change_id=cid, body=P.DecisionBody())
    _queue()
    r = _row(cid)
    assert (r.status, r.secret, books.rows["V00001"]["taxId"]) == ("in_intacct", "", "95-1234567")
    assert "1234567" not in json.dumps([r.push_log, r.intacct_check, r.changes])
    with pytest.raises(HTTPException):
        _ask({"taxId": {"from": "", "to": "4567"}})


# ── a new vendor ─────────────────────────────────────────────────────────────
def test_a_new_vendor_and_its_number(books):
    new = {"name": {"to": "Cove Roofing"}, "email": {"to": "hi@cove.com"}}
    out = _ask(new, pid="", name="", op="create")
    assert (out["status"], out["partnerId"]) == ("in_intacct", "V09001") and books.sent == [("new", {"name": "Cove Roofing", "email": "hi@cove.com"})]
    with pytest.raises(HTTPException) as e:
        _ask({"name": {"to": "The Cove Roofing, LLC"}}, pid="", name="", op="create")
    assert e.value.status_code == 409 and "V09001" in e.value.detail


def test_a_new_vendor_intacct_never_answered_about(books):
    books.fail = ic.IntacctUnsure("timeout")
    assert _ask({"name": {"to": "Cove Roofing"}}, pid="", name="", op="create")["partnerId"] == "V09001"      # found by its name
    books.quiet = True
    out = _ask({"name": {"to": "Dune Paving"}}, pid="", name="", op="create")
    assert out["status"] == "check" and len(books.sent) == 2


# ── many at once ─────────────────────────────────────────────────────────────
def test_many_in_one_press_ring_once(books):
    items = [P.BulkItem(partnerId=p, partnerName=n, changes={"terms": {"from": "", "to": "Net 30"}}) for p, n in (("V00001", "Acme"), ("V00002", "Bay"), ("V00003", "Acme Inc"))]
    out = _run(P.create_changes, ANA, body=P.BulkBody(kind="vendor", items=items, check="no_email"))
    assert (out["filed"], out["status"], out["skipped"]) == (3, "pending", []) and _bells(KIM) == ["3 Vendor Changes to Approve"]
    again = _run(P.create_changes, ANA, body=P.BulkBody(kind="vendor", items=items[:1]))
    assert again["filed"] == 0 and "already waiting" in again["skipped"][0]["why"]
    assert _run(P.decide_changes, body=P.DecideBody(ids=out["ids"][:2], decision="approve"))["decided"] == 2
    assert len(_bells(KIM, "acct_partner_change")) == 1                               # one is still waiting
    _run(P.decide_changes, body=P.DecideBody(ids=out["ids"], decision="decline"))
    assert _bells(KIM, "acct_partner_change") == []
    _queue()
    assert sorted(_row(i).status for i in out["ids"]) == ["declined", "in_intacct", "in_intacct"] and len(books.sent) == 2


def test_a_limited_person_stays_inside_their_entities(books, monkeypatch):
    async def none(scope, kinds):
        return None if scope["allowed"] is None else {("vendor", "V00001")}
    monkeypatch.setattr(P, "_visible_partners", none)
    with pytest.raises(HTTPException) as e:
        _run(P.create_change, KIM, ["15000"], body=P.ChangeRequestBody(kind="vendor", partnerId="V00002", changes=EMAIL))
    assert e.value.status_code == 403
    for kind in ("item", "class", "department"):
        with pytest.raises(HTTPException) as e:
            _run(P.create_change, KIM, ["15000"], body=P.ChangeRequestBody(kind=kind, partnerId="X", changes={"name": {"from": "a", "to": "b"}}))
        assert e.value.status_code == 403


def test_the_list_goes_past_what_the_accounting_app_answers_at_once(monkeypatch):
    every = [{"id": f"V{n:05d}"} for n in range(1, 2500)]
    monkeypatch.setattr(P, "_APP_CAP", 1000)
    monkeypatch.setattr(P, "_get_sync", lambda c: [r for r in every if c.get("q", "") in r["id"]][:1000])
    assert len(P._get_all({"kind": "vendor"})) == 2499 and len(P._get_all({"kind": "vendor", "q": "V00001"})) == 1


# ── Clean Up ─────────────────────────────────────────────────────────────────
def _ledger(monkeypatch, recent, before, lines):
    async def used(kind, from_, to):
        return recent if (date.today() - to).days < 5 else before

    async def dimension(kind):
        return [{"code": c, "lines": n} for c, n in lines.items()]
    monkeypatch.setattr(PC, "_used", used)
    monkeypatch.setattr(P, "_ledger_dimension", dimension)


def test_clean_up_finds_what_it_says(books, monkeypatch):
    books.add(_vendor(4, "Long Gone Co"), _vendor(5, "Never Paid"), _vendor(900, "Brand New"), _vendor(6, "Already Off", status="inactive"))
    _ledger(monkeypatch, {"V00001", "V00002"}, {"V00003", "V00010"}, {"V00001": 50, "V00002": 9, "V00003": 4, "V00004": 2})

    def ids(check):
        return [r["id"] for r in _run(PC.cleanup, kind="vendor", check=check)["rows"]]
    assert ids("no_email") == ["V00002"] and ids("no_address") == ["V00002"]
    assert ids("unused") == ["V00004"]
    assert ids("never") == ["V00005"]                                                 # V00900 is new, V00006 already inactive
    dup = _run(PC.cleanup, kind="vendor", check="duplicates")
    assert [(r["id"], r["keep"]) for r in dup["rows"]] == [("V00001", True), ("V00003", False)]
    assert next(c for c in dup["checks"] if c["key"] == "duplicates")["count"] == 1
    with pytest.raises(HTTPException):
        _run(PC.cleanup, KIM, ["15000"], kind="vendor", check="")
    _ledger(monkeypatch, set(), {"V00003"}, {"V00001": 50})                           # no answer is never "nobody used them"
    with pytest.raises(HTTPException) as e:
        _run(PC.cleanup, kind="vendor", check="")
    assert e.value.status_code == 424


# ── what an assistant may do ─────────────────────────────────────────────────
@pytest.fixture
def assistant(monkeypatch):
    import auth
    monkeypatch.setattr(auth, "require_module_grant", lambda *a, **k: lambda user, db: user)
    monkeypatch.setattr(acct, "entity_scope", lambda user, db: {"user": user, "allowed": None})

    def call(email, **args):
        with database.SessionLocal() as db:
            assert W.check_args(RP.TOOL, args) == ""
            return W.call(RP.TOOL, args, {"email": email, "role": "employee", "level": 1}, db, None, "Claude")
    return call


FROM_EMAIL = {"email_from": "Pat <pat@acme.com>", "email_date": "2026-12-20", "email_subject": "We moved"}


def test_an_assistant_only_ever_proposes(books, assistant):
    args = {"records": [{"id": "V00001", "address_line1": "9 Oak Ave", **FROM_EMAIL}, {"id": "V00002", "email": "ap@bay.com", "why": "their invoice"}]}
    pv = assistant(KIM, **args)
    assert pv["preview"] and "1 Main St -> 9 Oak Ave" in pv["records"][0] and "call the vendor first" in pv["beforeApproving"]
    out = assistant(KIM, **args, confirm=pv["confirm"])
    assert out["done"] and books.sent == []
    with database.SessionLocal() as db:
        rows = {r.partner_id: r for r in db.query(C).all()}
        assert {r.status for r in rows.values()} == {"pending"}                       # even for someone who may push
        assert P._out(rows["V00001"], db)["callFirst"] and not P._out(rows["V00002"], db)["callFirst"]
    assert rows["V00001"].source == {"via": "Claude", "from": "Pat <pat@acme.com>", "date": "2026-12-20", "subject": "We moved"}


def test_an_assistant_is_refused_a_tax_id_a_guess_and_no_reason(books, assistant):
    assert "taxId" not in json.dumps(RP.WRITE_TOOLS + RP.READ_TOOLS) and W.check_args(RP.TOOL, {"records": [{"id": "V00001", "tax_id": "95-1234567"}]})
    for bad, code in (({"id": "V00001", "email": "x@y.com"}, 422), ({"id": "V77777", "email": "x@y.com", "why": "a"}, 404), ({"id": "V00001", "why": "a"}, 422),
                      ({"name": "ACME Plumbing LLC", "why": "a"}, 409), ({"id": "V00001", "email": "not one", "why": "a"}, 400)):
        with pytest.raises(HTTPException) as e:
            assistant(ANA, records=[bad])
        assert e.value.status_code == code, bad


def test_a_record_that_moved_since_the_preview_is_shown_again(books, assistant):
    args = {"records": [{"id": "V00001", "email": "ap@acme.com", **FROM_EMAIL}]}
    pv = assistant(ANA, **args)
    books.rows["V00001"]["email"] = "newer@acme.com"
    again = assistant(ANA, **args, confirm=pv["confirm"])
    assert again["preview"] and "newer@acme.com" in again["records"][0]
    with database.SessionLocal() as db:
        assert db.query(C).count() == 0


# ── The accounting app reads the vendors once a day (12/29/2026) ─────────────
def test_the_list_shows_what_nexus_wrote_until_the_daily_copy_has_it(books, monkeypatch):
    yesterday = asyncio.run(books.copy({"kind": "vendor"}))
    asked = {"as_of": "2026-01-01T04:00:28.671+00:00"}

    async def copy(params):
        q = (params.get("q") or "").lower()
        return [{**r, "entity": "E1"} for r in yesterday if q in f"{r['id']} {r['name']}".lower()]

    async def as_of():
        return asked["as_of"]
    monkeypatch.setattr(P, "_copy", copy)
    monkeypatch.setattr(P, "_get", GET)
    monkeypatch.setattr(P, "_intacct_as_of", as_of)

    def listed(q=""):
        return {r["id"]: r for r in asyncio.run(P._get({"kind": "vendor", "q": q}))}
    assert len(listed()) == 3
    made = _run(P.create_change, body=P.ChangeRequestBody(kind="vendor", op="create", partnerId="", changes={"name": {"to": "ZZ Test"}, "address.city": {"to": "Irvine"}}))
    new = made["partnerId"]
    assert listed()[new]["address"]["city"] == "Irvine" and set(listed("zz te")) == set(listed(new)) == {new} and new not in listed("acme")
    assert _ask({"address.city": {"from": "Irvine", "to": "Tustin"}}, pid=new, name="ZZ Test")["status"] == "in_intacct"       # opened by its number, a new one shows its later edits too
    assert listed(new)[new]["address"]["city"] == listed()[new]["address"]["city"] == "Tustin"
    with pytest.raises(HTTPException) as e:                                           # a second one is seen at once
        _run(P.create_change, body=P.ChangeRequestBody(kind="vendor", op="create", partnerId="", changes={"name": {"to": "ZZ Test, Inc."}}))
    assert e.value.status_code == 409

    # Two edits of one field, hours apart: the second starts from the first, not from yesterday.
    _ask(EMAIL)
    with database.SessionLocal() as db:
        for r in db.query(C).all():
            r.push_at = (datetime.now(timezone.utc) - timedelta(hours=9)).isoformat()
        db.commit()
    seen = listed("V00001")["V00001"]
    assert (seen["email"], seen["entity"]) == ("ap@acme.com", "E1") and yesterday[0]["email"] == "old@acme.com"
    assert _ask({"email": {"from": seen["email"], "to": "billing@acme.com"}})["status"] == "in_intacct"
    assert listed()["V00001"]["email"] == "billing@acme.com"

    asked["as_of"] = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()    # the daily read: the copy speaks for itself
    assert listed()["V00001"]["email"] == "old@acme.com" and new not in listed()
    asked["as_of"] = ""                                                               # it cannot say when: a day and two hours
    assert listed()["V00001"]["email"] == "billing@acme.com" and new in listed()
