"""Nexus Sign status, What's New and Announcements on the Nexus MCP server
(nexus_mcp_company.py): each the screen's own list for the caller, whose turn
an envelope is and for how long, an HR document counted and never named, and
nothing sent, signed, published or marked read by a read.

Throwaway SQLite, no network.  python -m pytest test_nexus_mcp_company.py
"""
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_company as C  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
from routers import task_config as TC  # noqa: E402

D = "@greensglobal.com"
SAM, FAY, DEE, HRR, ADM, BO, CY = ("sam" + D, "fay" + D, "dee" + D, "hana" + D, "ada" + D, "bo" + D, "cy" + D)
GRANTS = {}
NOW = datetime.now(timezone.utc)
SECRETS = ("tok-SECRET", "9911-CODE", "SECRET-VALUE", "SIGDATA", "10.9.8.7", "secret/path.pdf", "VERIFYTOK",
           "final/sealed.pdf", "field-1")


def ago(**kw) -> str:
    return (NOW - timedelta(**kw)).isoformat()


def _u(email=SAM, level=1):
    return {"email": email, "role": {1: "employee", 4: "administrator"}[level], "level": level}


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    GRANTS.clear()
    GRANTS.update({SAM: {"documents": 2}, FAY: {"documents": 2}, HRR: {"hr": 1}})     # Files Editors; an HR reader
    people = [("s", "Sam", "Sender", SAM, ""), ("f", "Fay", "Files", FAY, ""), ("d", "Dee", "Dane", DEE, ""),
              ("h", "Hana", "Reader", HRR, ""), ("a", "Ada", "Admin", ADM, ""), ("b", "Bo", "Brand", BO, '["yard"]'),
              ("c", "Cy", "Cole", CY, "")]
    _add(*[m.NexusEmployee(id=i, first_name=f, last_name=ln, work_email=e, status="active", department="Operations",
                           work_site_ids=sites) for i, f, ln, e, sites in people],
         m.HrWorkSite(id="yard", name="The Yard"))
    for c in (cache.people_directory, cache.settings_config):
        c.invalidate()
    TC._released_cache.update(key=None, rows=[])          # kept per process, not per database
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _run(name, user=None, **args):
    with database.SessionLocal() as db:
        return C.RUN[name](args, user or _u(), db)


def _refused(name, user=None, **args) -> HTTPException:
    with pytest.raises(HTTPException) as e:
        _run(name, user, **args)
    return e.value


def _count(model) -> int:
    with database.SessionLocal() as db:
        return db.query(model).count()


def _envelope(rid, title, by=SAM, kind="", sent=5, status="pending", routing="sequential", parties=(), **more):
    """parties: (name, email, order, status, signed days ago or None)."""
    rows = [m.HrSignRequest(id=rid, title=title, created_by=by, created_at=ago(days=sent), status=status, routing=routing,
                            link_kind=kind, current_order=min([p[2] for p in parties if p[3] != "signed"] or [1]),
                            source="pdf", pdf_storage_path="esign/secret/path.pdf", final_pdf_path="final/sealed.pdf",
                            verify_token="VERIFYTOK", fields=[{"id": "field-1", "role": "signer", "type": "text"}], **more)]
    for i, (name, email, order, state, days) in enumerate(parties):
        rows.append(m.HrSignParty(id=f"{rid}-p{i}", request_id=rid, name=name, email=email, ordinal=order, status=state,
                                  signed_at=ago(days=days) if days is not None else "", token="tok-SECRET",
                                  access_code="9911-CODE", field_values={"field-1": "SECRET-VALUE"}, ip="10.9.8.7",
                                  signature_data="data:image/png;base64,SIGDATA", role_key=f"r{i}",
                                  kind="internal" if email.endswith(D) else "external"))
    _add(*rows)


JORDAN = ("Jordan Avery", "jordan@example.com", 1, "signed", 3)
BO_NEXT = ("Bo Brand", BO, 2, "notified", None)


def _lease(rid="lease", by=SAM, **kw):
    _envelope(rid, "Rental Addendum - Unit B12", by=by, parties=(JORDAN, BO_NEXT), **kw)
    _add(*[m.HrSignEvent(id=f"{rid}-e{i}", request_id=rid, seq=i + 1, type=t, party_id=p, detail=d, ip="10.9.8.7",
                         at=ago(days=days))
           for i, (t, p, d, days) in enumerate([
               ("created", "", f"by {by}", 5), ("acknowledged", "", f"{by} confirmed this is not a record excluded", 5),
               ("sent", f"{rid}-p0", "notified Jordan Avery (external)", 5), ("viewed", f"{rid}-p0", "opened", 4),
               ("code_failed", f"{rid}-p0", "Jordan Avery entered a wrong access code 9911-CODE", 4),
               ("signed", f"{rid}-p0", "typed", 3), ("link_copied", f"{rid}-p1", "signing link tok-SECRET copied", 3),
               ("sent", f"{rid}-p1", "notified Bo Brand (internal)", 3), ("reminded", f"{rid}-p1", f"Bo Brand reminded by {by}", 1),
               ("expiration_changed", "", f"expires 01/15/2027 (had none) - by {by}", 1)])])


# ── The tools themselves ─────────────────────────────────────────────────────
def test_the_tools_are_read_only_and_fit_the_servers_validator(monkeypatch):
    assert C.READS == set(C.RUN) == {"sign_requests", "sign_request", "whats_new", "announcements"}
    for t in C.READ_TOOLS:
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True,
                                    "openWorldHint": False}
        schema = t["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert set(schema["required"]) <= set(schema["properties"])
        for rule in schema["properties"].values():
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else \
                (rule["type"] == "integer" and "minimum" in rule)
        monkeypatch.setitem(T.BY_NAME, t["name"], t)
    assert T.check_args("sign_requests", {}) == "" and T.check_args("whats_new", {}) == "" and T.check_args("announcements", {}) == ""
    assert T.check_args("sign_requests", {"box": "inbox", "state": "all", "query": "lease", "limit": 50, "offset": 0}) == ""
    assert T.check_args("sign_requests", {"box": "drafts"}) and T.check_args("sign_requests", {"limit": 51})
    assert T.check_args("sign_requests", {"state": "pending"}) and T.check_args("sign_requests", {"send": "yes"})
    assert T.check_args("sign_request", {"id": "lease"}) == "" and T.check_args("sign_request", {})
    assert T.check_args("whats_new", {"days": 90, "kind": "bug_fix", "module": "Tasks", "limit": 5}) == ""
    assert T.check_args("whats_new", {"days": 91}) and T.check_args("whats_new", {"kind": "draft"})
    assert T.check_args("announcements", {"state": "all", "limit": 20}) == "" and T.check_args("announcements", {"limit": 21})
    with database.SessionLocal() as db:
        assert C.hidden(C.READS, _u(CY), db) == set()


# ── Nexus Sign: the list ─────────────────────────────────────────────────────
def test_sent_requests_say_whose_turn_it_is_and_for_how_long():
    _lease()
    _envelope("today", "Parking Agreement", parties=(("Rae Park", "rae@example.com", 1, "notified", None),), sent=0)
    _envelope("both", "Vendor Agreement", routing="parallel", sent=9,
              parties=(("Ana Diaz", "ana@example.com", 1, "viewed", None), ("Lee Wong", "lee@example.com", 1, "notified", None),
                       ("Copy Clerk", "clerk@example.com", 2, "waiting", None)))
    _envelope("done", "Old Lease", status="completed", sent=40, completed_at=ago(days=30),
              parties=(("Jordan Avery", "jordan@example.com", 1, "signed", 30),))
    _envelope("theirs", "Cy's Private Deal", by=CY, parties=(JORDAN,))
    with database.SessionLocal() as db:       # the clerk only receives a copy
        db.get(m.HrSignParty, "both-p2").party_role = "cc"
        db.commit()
    out = _run("sign_requests")
    assert [r["id"] for r in out["requests"]] == ["both", "lease", "today"]         # Longest Waiting first
    by = {r["id"]: r for r in out["requests"]}
    # The first signer signed 3 days ago: the wait on Bo runs from that signature, not from the send 5 days ago.
    assert by["lease"]["stateLine"] == "Waiting on Bo Brand, 3 days" and by["lease"]["daysWaiting"] == 3
    assert by["lease"]["waitingOn"] == ["Bo Brand"] and (by["lease"]["signed"], by["lease"]["signers"]) == (1, 2)
    assert by["lease"]["sentByYou"] is True and by["lease"]["sentOn"].startswith(ago(days=5)[:10])
    assert by["lease"]["open"].endswith("/documents/documents-esign-requests?request=lease")
    assert by["today"]["stateLine"] == "Waiting on Rae Park, sent today"
    assert by["both"]["stateLine"] == "Waiting on Ana Diaz and Lee Wong, 9 days" and by["both"]["signers"] == 2
    assert out["state"] == "out" and out["total"] == 3 and out["notNamed"] == [] and out["note"] == ""
    assert out["source"]["nexus"] == "Documents > Nexus Sign > Sent Requests" and out["source"]["readAt"]
    # Not a stranger's envelope, by any state or search - and no signer's email or token on any row.
    everything = _run("sign_requests", state="all")
    assert {r["id"] for r in everything["requests"]} == {"both", "lease", "today", "done"}
    assert next(r for r in everything["requests"] if r["id"] == "done")["stateLine"] == "Fully Executed"
    assert _run("sign_requests", state="all", query="private")["requests"] == []
    assert [r["id"] for r in _run("sign_requests", state="all", query="rental addendum")["requests"]] == ["lease"]
    assert [r["id"] for r in _run("sign_requests", limit=1, offset=1)["requests"]] == ["lease"]
    text = json.dumps(everything)
    assert "Cy's Private Deal" not in text and "@example.com" not in text and not any(s in text for s in SECRETS)
    assert [r["id"] for r in _run("sign_requests", _u(CY))["requests"]] == ["theirs"]
    assert _run("sign_requests", _u(DEE))["requests"] == []
    # An HR reader is given what Sent Requests lists them: everyone's.
    assert {r["id"] for r in _run("sign_requests", _u(HRR))["requests"]} == {"both", "lease", "today", "theirs"}


def test_an_envelope_past_its_last_day_reads_expired_and_nothing_is_written():
    _envelope("late", "Late One", parties=(BO_NEXT,), expires_on=(NOW - timedelta(days=3)).strftime("%Y-%m-%d"))
    events = _count(m.HrSignEvent)
    assert _run("sign_requests")["requests"] == []
    assert [(r["id"], r["stateLine"]) for r in _run("sign_requests", state="expired")["requests"]] == [("late", "Expired")]
    with database.SessionLocal() as db:
        assert db.get(m.HrSignRequest, "late").status == "pending" and _count(m.HrSignEvent) == events


def test_the_inbox_names_what_waits_on_the_caller():
    _lease()
    _envelope("queued", "Site Rules", sent=2, parties=(("Jordan Avery", "jordan@example.com", 1, "notified", None),
                                                        ("Bo Brand", BO, 2, "waiting", None)))
    out = _run("sign_requests", _u(BO), box="inbox")
    by = {r["id"]: r for r in out["requests"]}
    assert set(by) == {"lease", "queued"}
    assert by["lease"]["stateLine"] == "Your turn to sign, 3 days" and by["lease"]["yourTurn"] is True
    assert by["lease"]["open"].endswith("/myhr/sign:lease-p1")
    assert by["queued"]["stateLine"] == "Waiting on Jordan Avery, 2 days" and by["queued"]["yourTurn"] is False
    assert out["source"]["nexus"] == "Documents > Nexus Sign > Inbox"
    assert _run("sign_requests", _u(CY), box="inbox")["requests"] == []
    assert _run("sign_requests", _u(BO), box="inbox", state="completed")["requests"] == []
    assert not any(s in json.dumps(out) for s in SECRETS)


def test_an_hr_document_is_counted_and_never_named_for_anybody():
    quiet = {"notice": "Written Warning - Bo Brand", "packet": "Hiring Packet - Bo Brand", "letter": "Promotion Letter - Bo Brand",
             "w4": "Form W-4 - Bo Brand", "sheet": "Time Sheet 12/01 - Bo Brand", "review": "2026 Review - Bo Brand",
             "offer": "Offer - Pat Candidate", "novel": "Something New - Bo Brand"}
    bo = (("Bo Brand", BO, 1, "notified", None),)
    _envelope("notice", quiet["notice"], by=DEE, kind="corrective_action", parties=bo)      # a manager issued it
    _envelope("packet", quiet["packet"], by=HRR, kind="life_event", parties=bo)
    _envelope("letter", quiet["letter"], by=HRR, kind="", prints_pay=1, parties=bo)        # pay, whatever its kind
    _envelope("w4", quiet["w4"], by=HRR, kind="federal_form", parties=bo)
    _envelope("sheet", quiet["sheet"], by=DEE, kind="timesheet", parties=bo)
    _envelope("review", quiet["review"], by=DEE, kind="perf_review", parties=bo)
    _envelope("offer", quiet["offer"], by=HRR, kind="", candidate_id="cand-1",
              parties=(("Pat Candidate", "pat@example.com", 1, "notified", None),))
    _envelope("novel", quiet["novel"], by=DEE, kind="a_kind_added_later", parties=bo)       # not on the allow-list
    _lease(by=DEE)

    def said(user, **args):
        out = _run("sign_requests", user, **args)
        text = json.dumps(out)
        assert not any(title in text for title in quiet.values()) and "Pat Candidate" not in text, text
        assert all(r["id"] == "lease" for r in out["requests"])
        return {k["kind"]: k["count"] for k in out["notNamed"]}, out["note"]

    # Its sender (a manager), its signer, the HR reader and an administrator - alike.
    assert said(_u(DEE), state="all")[0] == {"HR documents": 1, "Time Sheets": 1, "performance reviews": 1, "other documents": 1}
    counts, note = said(_u(BO), box="inbox")
    assert counts == {"HR documents": 4, "Time Sheets": 1, "performance reviews": 1, "other documents": 1}
    assert "4 HR documents are waiting on you - sign them in Nexus Sign." in note
    assert "1 Time Sheet is waiting on you - sign it in Nexus Sign." in note
    for user in (_u(HRR), _u(ADM, 4)):       # Sent Requests never lists them a Time Sheet, review or notice at all
        counts, note = said(user)
        assert counts == {"HR documents": 4, "other documents": 1} and "4 HR documents are not named here" in note
        assert said(user, query="warning")[0] == counts          # a search never probes the names
    # Nor opened one at a time, by anyone who could open it in Nexus.
    for rid, user in (("packet", _u(BO)), ("packet", _u(HRR)), ("packet", _u(ADM, 4)), ("letter", _u(ADM, 4)),
                      ("w4", _u(BO)), ("sheet", _u(BO)), ("review", _u(DEE)), ("notice", _u(BO)), ("notice", _u(DEE)),
                      ("offer", _u(HRR)), ("novel", _u(DEE))):
        e = _refused("sign_request", user, id=rid)
        assert e.status_code == 403 and e.detail == C.IN_NEXUS and quiet[rid] not in str(e.detail)
    # Someone who could not open it is told nothing, not even that it is an HR document.
    for rid, user in (("notice", _u(ADM, 4)), ("packet", _u(CY)), ("sheet", _u(SAM))):
        e = _refused("sign_request", user, id=rid)
        assert (e.status_code, e.detail) == (404, "Request not found")


# ── Nexus Sign: one envelope ─────────────────────────────────────────────────
def test_one_envelope_shows_signers_and_trail_and_never_a_value_a_token_or_a_file():
    _lease()
    before = _count(m.HrSignEvent)
    out = _run("sign_request", id="lease")                      # its sender, a Files Editor: the panel's own read
    assert (out["name"], out["state"], out["stateLine"]) == ("Rental Addendum - Unit B12", "out", "Waiting on Bo Brand, 3 days")
    one, two = out["signerList"]
    assert (one["name"], one["order"], one["role"], one["state"]) == ("Jordan Avery", 1, "Signer", "signed")
    assert one["signedOn"].startswith(ago(days=3)[:10])
    assert (two["name"], two["order"], two["state"], two["daysWaiting"]) == ("Bo Brand", 2, "waiting", 3)
    assert two["waitingSince"] == one["signedOn"] and out["copiesTo"] == 0
    assert [t["line"] for t in out["trail"]] == [
        "Envelope created", "Invitation sent - Jordan Avery", "Document viewed - Jordan Avery", "Signed - Jordan Avery",
        "Invitation sent - Bo Brand", "Reminder sent - Bo Brand", "Expiration date changed: expires 01/15/2027 (had none)"]
    assert all(t["at"].endswith("Z") for t in out["trail"])
    assert out["source"] == {"nexus": "Documents > Nexus Sign > Sent Requests", "readAt": out["source"]["readAt"], "envelope": "lease"}
    text = json.dumps(out)
    assert not any(s in text for s in SECRETS) and "@example.com" not in text and "access code" not in text.lower()
    # A signer reads the same through their own door - and opening it here is not recorded as a view.
    theirs = _run("sign_request", _u(BO), id="lease")
    assert [s["state"] for s in theirs["signerList"]] == ["signed", "waiting"] and theirs["yourTurn"] is True
    assert theirs["stateLine"] == "Your turn to sign, 3 days" and theirs["open"].endswith("/myhr/sign:lease-p1")
    assert [t["line"] for t in theirs["trail"]][:2] == ["Envelope created", "Invitation sent - Jordan Avery"]
    assert not any(s in json.dumps(theirs) for s in SECRETS) and theirs["source"]["nexus"].endswith("Inbox")
    with database.SessionLocal() as db:
        assert _count(m.HrSignEvent) == before
        assert (db.get(m.HrSignParty, "lease-p1").status, db.get(m.HrSignParty, "lease-p1").viewed_at or "") == ("notified", "")
    # An HR reader opens it; a stranger, and a Files Editor who did not send it, get the module's own words.
    assert _run("sign_request", _u(HRR), id="lease")["name"] == "Rental Addendum - Unit B12"
    for user in (_u(CY), _u(FAY), _u(DEE)):
        e = _refused("sign_request", user, id="lease")
        assert (e.status_code, e.detail) == (404, "Request not found")
    assert _refused("sign_request", id="no-such-envelope").status_code == 404


def test_a_sender_with_neither_door_sees_who_is_on_it_but_no_trail():
    _lease("co", by=DEE)                # a change order's manager: no People grant, no Files grant
    out = _run("sign_request", _u(DEE), id="co")
    assert [(s["name"], s["state"]) for s in out["signerList"]] == [("Jordan Avery", "signed"), ("Bo Brand", "waiting")]
    assert out["trail"] == [] and not any(s in json.dumps(out) for s in SECRETS)


# ── What's New ───────────────────────────────────────────────────────────────
def _update(id_, hours=24, **payload):
    base = {"title": id_, "type": "Bug Fix", "module": "Tickets", "status": "Released", "releasedAt": ago(hours=hours),
            "description": f"What **{id_}** is.\n\nMore."}
    _add(m.TaskChangelogEntry(id=id_, payload={**base, **payload}, created_at=ago(hours=hours), updated_at=""))


def test_whats_new_lists_released_updates_only_with_people_as_builders():
    _update("fix", prNumber=1631, developers=[{"login": "neilkadakia", "name": "nk"}, {"login": "claude", "name": "Claude"},
                                              {"login": "octo-dev", "name": "Octo Dev"}])
    _update("feature", hours=48, type="New Feature", module="", mapModules=[{"key": "tasks", "files": 2}, {"key": "notes", "files": 9}])
    _update("fix2", hours=72)
    _update("draft", status="Pending Review")
    _update("pr-draft", status="", origin="pr")
    _update("scheduled", status="Scheduled", scheduledFor=ago(hours=1))       # due - and still not this tool's to publish
    _update("hidden", hidden=True)
    _update("old", hours=24 * 30)
    _update("for-accounting", audience={"modules": ["accounting"]})
    out = _run("whats_new")
    assert [u["id"] for u in out["updates"]] == ["fix", "feature", "fix2"] and out["total"] == 3
    fix, feature = out["updates"][0], out["updates"][1]
    assert fix == {"id": "fix", "title": "fix", "kind": "Bug Fix", "summary": "What fix is. More.", "place": "Tickets",
                   "date": fix["date"], "builtBy": ["Neil Kadakia", "Octo Dev"], "pr": 1631}       # never the assistant
    assert fix["date"].startswith(ago(hours=24)[:10]) and feature["place"] == "Notes" and "pr" not in feature
    assert out["summary"] == "3 updates in the last 7 days - 2 Bug Fixes, 1 New Feature"
    assert out["source"]["nexus"] == "What's New > Latest" and out["source"]["days"] == 7
    assert [u["id"] for u in _run("whats_new", kind="new_feature")["updates"]] == ["feature"]
    assert [u["id"] for u in _run("whats_new", module="notes")["updates"]] == ["feature"]
    assert _run("whats_new", module="tickets", limit=1)["summary"] == "2 updates in the last 7 days - 2 Bug Fixes"
    assert "old" in [u["id"] for u in _run("whats_new", days=60)["updates"]]
    # An administrator sees the one aimed at Accounting, and still no draft, scheduled or hidden one.
    assert [u["id"] for u in _run("whats_new", _u(ADM, 4))["updates"]] == ["fix", "for-accounting", "feature", "fix2"]
    with database.SessionLocal() as db:           # the read published nothing
        assert db.get(m.TaskChangelogEntry, "scheduled").payload["status"] == "Scheduled"
        assert _count(m.NexusNotification) == 0
    none = _run("whats_new", days=1, kind="improvement")     # read once: two reads can fall in two seconds
    assert none == {"days": 1, "total": 0, "updates": [], "summary": "0 updates in the last 1 day", "source": none["source"]}
    assert (none["source"]["nexus"], none["source"]["days"], none["source"]["kind"]) == ("What's New > Latest", 1, "improvement")


# ── Announcements ────────────────────────────────────────────────────────────
def _post(id_, title, days=1, **more):
    more.setdefault("notified_at", ago(days=days))
    _add(m.Announcement(id=id_, title=title, body=more.pop("body", f"{title} body"), author_email=ADM, deleted_at="",
                        created_at=ago(days=days), updated_at=ago(days=days), **more))


def test_announcements_keep_to_the_audience_and_mark_nothing_read():
    link = "https://x.supabase.co/storage/v1/object/public/task-files/announcements/a1/secret.pdf"
    _post("all", "Office Closed Friday", body="The office is closed.\n<b>See you Monday</b>", image_url=link, file_url=link,
          file_name="secret.pdf")
    _post("yard", "Yard Gate Code Changes", audience="site", work_site_id="yard")
    _post("it", "IT Only", audience="department", department="IT")
    _post("ack", "Read The New Policy", days=3, requires_ack=True)
    _post("old", "Summer Picnic", days=60)
    _post("old-ack", "Sign The Handbook", days=90, requires_ack=True)
    _post("soon", "Next Week's Surprise", notified_at="", publish_at=(NOW + timedelta(days=2)).isoformat())
    _add(m.AnnouncementRead(id="r1", announcement_id="ack", email=SAM, read_at=ago(days=2), acknowledged_at=ago(days=2)),
         m.AnnouncementRead(id="r2", announcement_id="ack", email=BO, read_at=ago(days=1), acknowledged_at=ago(days=1)))
    marks = _count(m.AnnouncementRead)
    out = _run("announcements")
    by = {a["id"]: a for a in out["announcements"]}
    assert set(by) == {"all", "ack", "old-ack"}                     # not the yard's, IT's, the old one or the one not out yet
    assert by["all"] == {"id": "all", "title": "Office Closed Friday", "text": "The office is closed.\nSee you Monday",
                         "postedOn": by["all"]["postedOn"], "by": "Ada Admin", "to": "Everyone", "pinned": False,
                         "asksToAcknowledge": False, "youAcknowledged": False,
                         "attachments": "1 picture and 1 file - opened in Nexus"}
    assert by["ack"]["asksToAcknowledge"] and by["ack"]["youAcknowledged"] and by["ack"]["acknowledgedOn"].startswith(ago(days=2)[:10])
    assert by["old-ack"]["youAcknowledged"] is False               # still asking, so still current
    assert out["source"]["nexus"] == "Dashboard > Announcements"
    assert set(a["id"] for a in _run("announcements", state="all")["announcements"]) == {"all", "ack", "old", "old-ack"}
    assert len(_run("announcements", state="all", limit=2)["announcements"]) == 2
    # The yard's post reaches the yard's people; Bo has acknowledged where Sam's own mark says nothing about Bo.
    theirs = {a["id"]: a for a in _run("announcements", _u(BO))["announcements"]}
    assert theirs["yard"]["to"] == "The Yard" and theirs["ack"]["youAcknowledged"] is True and "it" not in theirs
    # An administrator: every audience, never the unpublished one, never who has acknowledged, never a file's link.
    admin = _run("announcements", _u(ADM, 4), state="all")
    assert {a["id"] for a in admin["announcements"]} == {"all", "yard", "it", "ack", "old", "old-ack"}
    for text in (json.dumps(out), json.dumps(theirs), json.dumps(admin)):
        assert "supabase" not in text and "secret.pdf" not in text and "Surprise" not in text
        assert "Bo Brand" not in text and "ack_names" not in text and "read_count" not in text
    assert _count(m.AnnouncementRead) == marks and _count(m.NexusNotification) == 0
    with database.SessionLocal() as db:
        assert db.query(m.AnnouncementRead).filter(m.AnnouncementRead.email == SAM).count() == 1


# ── What the independent review found (12/27/2026) ───────────────────────────
def test_an_hr_document_sent_through_the_ordinary_wizard_is_counted_too():
    """No link kind, but it is about an employee, or filed as an employment document."""
    _envelope("sep", "Separation Agreement and Final Pay - Jane Doe", by=HRR, parties=(BO_NEXT,), employee_id="e-jane")
    _envelope("emp", "Promotion Letter - Jo Roe", by=HRR, parties=(BO_NEXT,), document_class="employment")
    _lease("ok", by=HRR)
    for user in (_u(HRR), _u(ADM, 4)):
        out = _run("sign_requests", user)
        assert [r["id"] for r in out["requests"]] == ["ok"], out
        assert out["notNamed"] == [{"kind": "HR documents", "count": 2}]
        assert "Separation" not in json.dumps(out) and "Promotion" not in json.dumps(out)
    assert "Separation" not in json.dumps(_run("sign_requests", _u(BO), box="inbox"))            # its signer too
    for rid in ("sep", "emp"):
        assert _refused("sign_request", _u(HRR), id=rid).status_code == 403
        assert _refused("sign_request", _u(BO), id=rid).status_code == 403


def test_reading_as_hr_expires_nothing_and_rings_nobody():
    _envelope("late", "Late One", by=FAY, parties=(BO_NEXT,), expires_on=(NOW - timedelta(days=3)).strftime("%Y-%m-%d"))
    events, bells = _count(m.HrSignEvent), _count(m.NexusNotification)
    for user in (_u(HRR), _u(ADM, 4)):
        assert [r["id"] for r in _run("sign_requests", user, state="expired")["requests"]] == ["late"]
        assert _run("sign_request", user, id="late")["stateLine"] == "Expired"
    assert _run("sign_requests", _u(BO), box="inbox")["requests"] == []                           # lapsed: nothing to sign
    with database.SessionLocal() as db:
        assert db.get(m.HrSignRequest, "late").status == "pending"
    assert (_count(m.HrSignEvent), _count(m.NexusNotification)) == (events, bells)


def test_a_signers_address_never_stands_in_for_their_name():
    """Send To Many stores the email as the name when none is typed."""
    _envelope("many", "Parking Notice", parties=(("pat@tenant.example", "pat@tenant.example", 1, "notified", None),))
    row = _run("sign_requests")["requests"][0]
    assert row["waitingOn"] == ["a signer"] and row["stateLine"].startswith("Waiting on a signer")
    one = _run("sign_request", id="many")
    assert one["signerList"][0]["name"] == "a signer" and "tenant.example" not in json.dumps(one)


# ── What the review found (12/28/2026) ───────────────────────────────────────
def test_an_envelope_can_be_signed_through_the_whole_pacific_day(monkeypatch):
    from routers import documents
    from routers import esign as E
    _envelope("last", "Rental Addendum", parties=(BO_NEXT,), expires_on="2026-12-28")
    real = datetime

    def at(*when):
        class Then(real):
            @classmethod
            def now(cls, tz=None):
                return real(*when, tzinfo=timezone.utc).astimezone(tz)
        monkeypatch.setattr(documents, "datetime", Then)
        monkeypatch.setattr(E, "datetime", Then)
    at(2026, 12, 29, 2, 0)                                   # 6:00 PM in California, still 12/28
    assert [r["id"] for r in _run("sign_requests", _u(BO), box="inbox")["requests"]] == ["last"]
    with database.SessionLocal() as db:
        assert [r["requestId"] for r in E.my_signatures(user=_u(BO), db=db)] == ["last"]          # as the Inbox says
    at(2026, 12, 29, 9, 0)                                   # 1:00 AM on 12/29
    assert _run("sign_requests", _u(BO), box="inbox")["requests"] == []


def test_a_policy_to_sign_is_named_unless_something_else_makes_it_hrs():
    """kb_policy_sign files every policy as an employment document: the class alone does not hide it."""
    bo = (("Bo Brand", BO, 1, "notified", None),)
    _envelope("pol", "Visitor Policy v2", kind="kb_policy", parties=bo, document_class="employment")
    _envelope("pol-pay", "Bonus Policy v1", kind="kb_policy", parties=bo, document_class="employment", prints_pay=1)
    _envelope("pol-cand", "Offer Policy v1", kind="kb_policy", parties=bo, document_class="employment", candidate_id="c1")
    out = _run("sign_requests", _u(BO), box="inbox")
    assert [r["name"] for r in out["requests"]] == ["Visitor Policy v2"]
    assert out["notNamed"] == [{"kind": "HR documents", "count": 2}]
    assert _run("sign_request", _u(BO), id="pol")["name"] == "Visitor Policy v2"
    assert _refused("sign_request", _u(BO), id="pol-pay").status_code == 403


def test_a_list_reads_only_its_state_and_never_the_large_columns():
    from sqlalchemy import event
    _lease()
    _envelope("done", "Old Lease", status="completed", certificate_html="<p>cert</p>", parties=(JORDAN,))
    sent = []

    def note(conn, cursor, statement, params, *rest):
        sent.append((statement, params))
    event.listen(database.engine, "before_cursor_execute", note)
    try:
        for user in (_u(SAM), _u(HRR)):
            sent.clear()
            assert [r["id"] for r in _run("sign_requests", user)["requests"]] == ["lease"]
            asked = [(q, p) for q, p in sent if "FROM hr_sign_requests" in q or "FROM hr_sign_parties" in q]
            assert len(asked) == 2 and "pending" in asked[0][1] and "done" not in asked[1][1]
            for column in ("certificate_html", "body_snapshot", "certificate_snapshot", "signature_data", "field_values"):
                assert not any(column in q for q, _ in asked), column
    finally:
        event.remove(database.engine, "before_cursor_execute", note)


def test_whats_new_says_when_a_module_search_stopped_and_knows_a_module_by_its_name(monkeypatch):
    for i in range(6):
        _update(f"u{i}", hours=i + 1)
    _update("wd", hours=8, module="", mapModules=[{"key": "myhr", "files": 5}, {"key": "tickets", "files": 1}])
    for asked in ("Workday", "myhr"):
        assert [u["id"] for u in _run("whats_new", module=asked)["updates"]] == ["wd"], asked
    assert _run("whats_new", module="Workday")["updates"][0]["place"] == "Workday"
    full = _run("whats_new", module="Tickets")
    assert full["total"] == 6 and "more" not in full and full["summary"].startswith("6 updates")
    monkeypatch.setattr(C, "LOAD_MAX", 3)
    cut = _run("whats_new", module="Tickets")
    assert cut["total"] == 3 and cut["more"] is True and cut["summary"].startswith("At least 3 updates")
    assert "newest 3 updates" in cut["note"]
    assert _run("whats_new")["total"] == 7 and "more" not in _run("whats_new")           # the whole count is never cut
