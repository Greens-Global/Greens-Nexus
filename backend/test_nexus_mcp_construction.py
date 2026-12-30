"""Construction Jobs on the Nexus MCP server: Construction's own door at every
call, a job the caller may not read is not there, the tabs' own reads, and
never a dollar figure, a file link or a vendor id.

Run: python -m pytest test_nexus_mcp_construction.py -q   (one file per process)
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
import nexus_mcp_construction as X  # noqa: E402

A, B = "co-a", "co-b"
MGR_A, MGR_B = "mgr.a@greensglobal.com", "mgr.b@greensglobal.com"
CREW, CREW2, OUT = "crew@greensglobal.com", "crew2@greensglobal.com", "other@greensglobal.com"
MANAGER_A = {"email": MGR_A, "role": "manager", "level": 3}
MANAGER_B = {"email": MGR_B, "role": "manager", "level": 3}
WORKER = {"email": CREW, "role": "employee", "level": 1}
WORKER2 = {"email": CREW2, "role": "employee", "level": 1}
NOBODY = {"email": OUT, "role": "employee", "level": 1}      # an employee in A, on no job

TODAY = datetime.now(timezone.utc).date()
FILE = "https://abc.supabase.co/storage/v1/object/public/construction-media/pa/secret-file.jpg"
# What must never leave: seeded below as money, codes, links, ids and contacts.
NEVER = ("987654", "4321", "55555", "66666", "12.5", "V-100", "V-200", "INTACCT", "CUST-9", "http", "supabase",
         "secret-file", "construction-media", "/Shared/", "555-0100", "client@owner.example", "tok-outside")


def _iso(days=0):
    return (TODAY + timedelta(days=days)).isoformat()


def _now():
    return datetime.now(timezone.utc).isoformat()


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _job(pid, name, company, managers=(), workers=(), **kw):
    base = dict(id=pid, name=name, company_id=company, status="active", archived=False, deleted_at="",
                manager_emails=list(managers), worker_emails=list(workers), executive_emails=[],
                week_starts_on=1, report_day=5, created_at=_now(), modified_at=_now(),
                time_zone="America/Los_Angeles", job_type="project", task_project_id="")
    base.update(kw)
    return m.ConstructionProject(**base)


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: {})
    people = [m.NexusEmployee(id=f"e-{em}", first_name=first, last_name="Person", work_email=em, status="active",
                              deleted_at="", company=co, phone="949-555-0100")
              for em, first, co in ((MGR_A, "Mona", A), (MGR_B, "Bert", B), (CREW, "Cruz", A), (CREW2, "Dee", A), (OUT, "Otis", A))]
    _add(*people, m.HrEntity(id=A, name="Greens Build"), m.HrEntity(id=B, name="Greens Books"),
         m.NexusSetting(key="company_walls", value="on"),
         m.PropertyAsset(id="prop-1", name="Rancho Vista Storage", payload={"name": "Rancho Vista Storage"}),
         m.PropertyAsset(id="prop-2", name="Hidden Ranch", payload={"name": "Hidden Ranch", "private": True}),
         _job("pa", "Temecula Expansion", A, [MGR_A], [CREW, CREW2], property_id="prop-1", task_project_id="tp-a",
              superintendent_email=CREW, start_on=_iso(-60), target_finish_on=_iso(90), units=120, square_feet=48000,
              description="Phase two: 120 more units.", contract_value=987654.32, intacct_project_id="INTACCT-PJ-77",
              intacct_entity="INTACCT-67000", client_id="CUST-9", client_contact_email="client@owner.example"),
         _job("pa2", "Temecula Roof Repair", A, [MGR_A], job_type="work_order", property_id="prop-2", contract_value=4321.0),
         _job("pa3", "Old Gate", A, [MGR_A], status="complete"),
         _job("pb", "Books Office", B, [MGR_B], contract_value=55555.0),
         _job("gone", "Deleted Job", A, [MGR_A], deleted_at=_now()))
    cache.settings_config.invalidate()
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    yield
    cache.settings_config.invalidate()


def _seed_job_a():
    """Everything on job pa: punch, logs, permits and inspections, subs, drawings - and the things that never leave."""
    ver = "st-verified"
    _add(m.TaskProject(id="tp-a", name="Temecula Expansion", owner_email=MGR_A, company_id=A),
         m.TaskSection(id="sec-s", project_id="tp-a", name="Schedule", position=0),
         m.TaskSection(id="sec-p", project_id="tp-a", name="Punch", position=1),
         m.TaskCustomStatus(id=ver, label="Verified", project_ids=["tp-a"]),
         m.Task(id="t-open", code="TASK-31", title="Fix the latch", project_id="tp-a", section_id="sec-p", assignee_email=CREW,
                assignee_emails=[CREW], due_on=_iso(2), created_by=MGR_A, deleted_at=""),
         m.Task(id="t-done", title="Touch up paint", project_id="tp-a", section_id="sec-p", completed=True,
                status="completed", created_by=MGR_A, deleted_at=""),
         m.Task(id="t-ver", title="Caulk window", project_id="tp-a", section_id="sec-p", completed=True, status=ver,
                created_by=MGR_A, deleted_at=""),
         m.Task(id="t-sched", title="Pour slab", project_id="tp-a", section_id="sec-s", created_by=MGR_A, deleted_at=""),
         m.Task(id="t-binned", title="Binned item", project_id="tp-a", section_id="sec-p", created_by=MGR_A, deleted_at=_now()),
         m.ConstructionPunchMeta(task_id="t-open", project_id="pa", location_text="Unit B12", sub_vendor_id="V-100"),
         m.ConstructionPunchMeta(task_id="t-done", project_id="pa", sub_vendor_id="V-200", done_photo_url=FILE, done_by=CREW),
         m.VendorCompliance(vendor_id="V-100", vendor_name="Acme Plumbing", coi_expires_on=_iso(-5), license_number="LIC-1"),
         m.ConstructionJobLink(id="lk-1", project_id="pa", kind="sub", ref_id="V-100", note="Plumbing", created_at=_now(), ended_at=""),
         m.ConstructionJobLink(id="lk-2", project_id="pa", kind="sub", ref_id="V-200", note="Electrical", created_at=_now(), ended_at=""),
         m.ConstructionDailyLog(id="log-1", project_id="pa", log_date=_iso(-1), author_email=CREW, status="submitted",
                                notes_raw="Poured the east slab. " + "x" * 2000, weather="Sunny", temperature_f=71.0,
                                crew_size=6, hours_worked=48.0, subs=[{"name": "Acme Plumbing", "headcount": 3, "hours": 24}],
                                submitted_at=_now(), created_at=_now(), deleted_at=""),
         m.ConstructionDailyLog(id="log-2", project_id="pa", log_date=_iso(-3), author_email=CREW, status="approved",
                                notes_raw="Framing on building C.", weather="Windy", crew_size=4, hours_worked=30.5,
                                created_at=_now(), deleted_at=""),
         m.ConstructionDailyLog(id="log-3", project_id="pa", log_date=_iso(0), author_email=CREW, status="draft",
                                notes_raw="Half written draft.", created_at=_now(), deleted_at=""),
         m.ConstructionMedia(id="m-1", project_id="pa", daily_log_id="log-1", kind="photo", url=FILE, deleted_at="",
                             egnyte_path="/Shared/Jobs/pa/secret-file.jpg", egnyte_web_url=FILE),
         m.ConstructionMedia(id="m-2", project_id="pa", daily_log_id="log-1", kind="photo", url=FILE, deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-next", project_id="pa", kind="inspection", title="Framing inspection",
                                      ahj="City of Temecula", due_on=_iso(3), result="", notes="Call the day before.",
                                      created_at=_now(), deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-far", project_id="pa", kind="inspection", title="Final inspection",
                                      due_on=_iso(40), result="pending", created_at=_now(), deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-past", project_id="pa", kind="inspection", title="Footing inspection",
                                      due_on=_iso(-10), date_on=_iso(-10), result="passed", created_at=_now(), deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-permit", project_id="pa", kind="permit", title="Building permit", number="BP-1",
                                      date_on=_iso(-70), result="passed", doc_url=FILE, doc_name="secret-file.pdf",
                                      created_at=_now(), deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-warranty", project_id="pa", kind="warranty", title="Roof warranty",
                                      doc_url=FILE, created_at=_now(), deleted_at=""),
         m.ConstructionCloseoutRecord(id="r-removed", project_id="pa", kind="inspection", title="Removed inspection",
                                      due_on=_iso(1), created_at=_now(), deleted_at=_now()),
         m.ConstructionDrawing(id="d-1", project_id="pa", sheet_number="A-201", title="Floor plan", revision="2",
                               status="current", file_url=FILE, file_name="secret-file.pdf", created_at=_now(), deleted_at=""),
         m.ConstructionDrawing(id="d-0", project_id="pa", sheet_number="A-201", title="Floor plan", revision="1",
                               status="superseded", file_url=FILE, created_at=_now(), deleted_at=""),
         m.ConstructionActivity(id="a-1", project_id="pa", entity_kind="project", entity_id="pa", type="target_moved",
                                actor_email=MGR_A, at=_now(), before={"target_finish_on": _iso(60)},
                                after={"target_finish_on": _iso(90), "reason": "Rain took two weeks."}),
         m.ConstructionChangeOrder(id="co-1", project_id="pa", number="CO-001", title="Add a gate", amount=66666.0,
                                   contract_before=987654.32, contract_after=1054320.32, status="approved", deleted_at=""),
         m.ConstructionCommitment(id="cm-1", project_id="pa", vendor_id="V-100", vendor_name="Acme Plumbing",
                                  amount=55555.0, original_amount=55555.0, retainage_pct=12.5, contract_url=FILE),
         m.ConstructionOutsideLink(id="ol-1", project_id="pa", kind="sub", ref_id="V-100", token_hash="tok-outside"))


def _run(tool, user, **args):
    with database.SessionLocal() as db:
        return X.RUN[tool](args, user, db)


def _refused(tool, user, **args):
    with pytest.raises(HTTPException) as e:
        _run(tool, user, **args)
    return e.value.status_code, e.value.detail


def _hidden(user):
    with database.SessionLocal() as db:
        return X.hidden(X.READS | {"my_work"}, user, db)


def test_the_tools_are_read_only_and_their_schemas_are_ones_the_server_checks():
    assert X.READS == set(X.RUN) == {"construction_jobs", "construction_job", "construction_punch",
                                     "construction_inspections", "construction_daily_logs"}
    for t in X.READ_TOOLS:
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
        s = t["inputSchema"]
        assert s["type"] == "object" and s["additionalProperties"] is False and set(s["required"]) <= set(s["properties"])
        for rule in s["properties"].values():
            assert rule["type"] in ("string", "integer")
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else "minimum" in rule
        assert "\u2014" not in json.dumps(t, ensure_ascii=False)


def test_someone_with_no_way_into_construction_sees_no_tool_and_is_refused():
    assert _hidden(NOBODY) == X.READS                      # theirs hidden, somebody else's tool left alone
    assert _hidden(MANAGER_A) == _hidden(WORKER) == set()
    for tool, args in (("construction_jobs", {}), ("construction_job", {"job": "pa"}), ("construction_punch", {"job": "pa"}),
                       ("construction_inspections", {"job": "pa"}), ("construction_daily_logs", {"job": "pa"})):
        assert _refused(tool, NOBODY, **args) == (403, X.NO_JOBS)


def test_a_job_behind_the_wall_or_one_the_caller_is_not_on_is_not_there():
    _seed_job_a()
    assert [j["id"] for j in _run("construction_jobs", MANAGER_B, status="all")["jobs"]] == ["pb"]
    assert [j["id"] for j in _run("construction_jobs", WORKER, status="all")["jobs"]] == ["pa"]       # the crew: their own job only
    for tool in ("construction_job", "construction_punch", "construction_inspections", "construction_daily_logs"):
        # The same words for another company's job, a deleted one and one that never existed.
        assert _refused(tool, MANAGER_B, job="pa") == (404, "Job not found")
        assert _refused(tool, MANAGER_B, job="Temecula Expansion") == (404, "Job not found")
        assert _refused(tool, MANAGER_A, job="gone") == (404, "Job not found")
        assert _refused(tool, MANAGER_A, job="no-such-job") == (404, "Job not found")
        assert _refused(tool, WORKER, job="pa2") == (404, "Job not found")                           # same company, not on it


def test_the_list_filters_pages_and_names_things():
    _seed_job_a()
    out = _run("construction_jobs", MANAGER_A)
    assert [j["name"] for j in out["jobs"]] == ["Temecula Expansion", "Temecula Roof Repair"] and out["total"] == 2
    assert out["next_offset"] is None
    row = out["jobs"][0]
    assert row == {"id": "pa", "name": "Temecula Expansion", "type": "project", "status": "active", "company": "Greens Build",
                   "property": "Rancho Vista Storage", "targetFinish": _iso(90), "superintendent": "Cruz Person",
                   "managers": ["Mona Person"], "openPunchItems": 1}
    assert out["jobs"][1]["property"] == ""                # a private property is not named
    assert [j["id"] for j in _run("construction_jobs", MANAGER_A, status="complete")["jobs"]] == ["pa3"]
    assert [j["id"] for j in _run("construction_jobs", MANAGER_A, type="work_order")["jobs"]] == ["pa2"]
    assert [j["id"] for j in _run("construction_jobs", MANAGER_A, query="build expansion")["jobs"]] == ["pa"]   # company + name words
    assert [j["id"] for j in _run("construction_jobs", MANAGER_A, query="vista rancho")["jobs"]] == ["pa"]       # the property
    assert _run("construction_jobs", MANAGER_A, query="hidden ranch")["jobs"] == []
    page = _run("construction_jobs", MANAGER_A, status="all", limit=2, offset=0)
    assert page["total"] == 3 and page["next_offset"] == 2 and len(page["jobs"]) == 2
    assert [j["id"] for j in _run("construction_jobs", MANAGER_A, status="all", limit=2, offset=2)["jobs"]] == ["pa2"]


def test_the_lists_open_punch_count_is_the_punch_tabs_own():
    _seed_job_a()
    from routers import construction_jobs as J
    with database.SessionLocal() as db:
        view = J._project_view(db, db.get(m.ConstructionProject, "pa"), dict(MANAGER_A))
    assert view["punch"] == {"open": 1, "done": 1, "verified": 1, "total": 3}        # the binned item is not counted
    assert _run("construction_jobs", MANAGER_A)["jobs"][0]["openPunchItems"] == view["punch"]["open"]


def test_a_name_that_fits_several_jobs_is_refused_with_the_candidates():
    status, words = _refused("construction_job", MANAGER_A, job="temecula")
    assert status == 409 and "Temecula Expansion (id pa)" in words and "Temecula Roof Repair (id pa2)" in words
    assert "Books Office" not in words
    assert _run("construction_job", MANAGER_A, job="temecula expansion")["id"] == "pa"        # the whole name is one job
    assert _run("construction_job", MANAGER_A, job="roof")["id"] == "pa2"
    assert _run("construction_job", MANAGER_A, job="pa")["id"] == "pa"


def test_one_job_reads_its_overview_moves_counts_subs_and_newest_logs():
    _seed_job_a()
    out = _run("construction_job", MANAGER_A, job="pa")
    assert (out["start"], out["units"], out["squareFeet"], out["description"]) == (_iso(-60), 120, 48000, "Phase two: 120 more units.")
    # The day it moved is the JOBSITE's (12/29/2026), never UTC's: the job is in Los Angeles.
    from zoneinfo import ZoneInfo
    assert out["targetFinishMoves"] == [{"from": _iso(60), "to": _iso(90), "reason": "Rain took two weeks.",
                                         "on": datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat(),
                                         "by": "Mona Person"}]
    assert out["counts"] == {"punchOpen": 1, "punchWaitingToBeVerified": 1, "punchVerified": 1, "inspectionsComingUp": 2,
                             "inspections": 3, "permits": 1, "subsOnTheJob": 2, "drawingSheets": 1, "dailyLogs": 3}
    assert sorted((s["name"], s["trade"], s["papers"]) for s in out["subs"]) == [
        (X.NO_NAME, "Electrical", "missing"), ("Acme Plumbing", "Plumbing", "expired")]
    assert all(set(s) == {"name", "trade", "papers"} for s in out["subs"])
    logs = out["newestDailyLogs"]
    assert [lg["date"] for lg in logs] == [_iso(0), _iso(-1), _iso(-3)]            # a reviewer reads the crew's draft
    assert len(logs[1]["notes"]) == 803 and logs[1]["notes"].endswith("...")       # cut at 800
    # The crew's own job: the same page, and another worker's draft is not there.
    assert [lg["date"] for lg in _run("construction_job", WORKER2, job="pa")["newestDailyLogs"]] == [_iso(-1), _iso(-3)]


def test_the_punch_list_reads_states_people_and_the_subs_name(monkeypatch):
    monkeypatch.setenv("NEXUS_APP_URL", "https://nexus.test")
    _seed_job_a()
    out = _run("construction_punch", WORKER, job="pa")
    assert out["counts"] == {"open": 1, "done": 1, "verified": 1, "total": 3} and out["total"] == 3
    assert out["items"] == [
        {"id": "t-open", "code": "TASK-31", "title": "Fix the latch", "state": "open", "assignedTo": ["Cruz Person"],
         "sub": "Acme Plumbing", "dueOn": _iso(2), "open": "https://nexus.test/tasks/mine?task=t-open"},
        {"id": "t-done", "code": "", "title": "Touch up paint", "state": "done", "assignedTo": [], "sub": X.NO_NAME, "dueOn": "",
         "open": "https://nexus.test/tasks/mine?task=t-done"},
        {"id": "t-ver", "code": "", "title": "Caulk window", "state": "verified", "assignedTo": [], "sub": "", "dueOn": "",
         "open": "https://nexus.test/tasks/mine?task=t-ver"}]
    assert [i["title"] for i in _run("construction_punch", WORKER, job="pa", state="done")["items"]] == ["Touch up paint"]
    assert [i["title"] for i in _run("construction_punch", WORKER, job="pa", state="verified")["items"]] == ["Caulk window"]
    page = _run("construction_punch", WORKER, job="pa", limit=1, offset=1)
    assert [i["title"] for i in page["items"]] == ["Touch up paint"] and page["next_offset"] == 2
    empty = _run("construction_punch", MANAGER_A, job="pa2")                       # a job with no task project yet
    assert empty["items"] == [] and empty["counts"]["total"] == 0


def test_permits_and_inspections_come_soonest_first_and_take_a_window():
    _seed_job_a()
    out = _run("construction_inspections", WORKER, job="pa")
    assert [r["name"] for r in out["records"]] == ["Framing inspection", "Final inspection", "Footing inspection", "Building permit"]
    assert out["total"] == 4                                                       # no warranty, no removed row
    assert out["records"][0] == {"kind": "inspection", "name": "Framing inspection", "scheduledOn": _iso(3), "doneOn": "",
                                 "result": "pending", "comingUp": True, "notes": "Call the day before.", "documents": 0}
    permit = out["records"][3]
    assert (permit["kind"], permit["result"], permit["doneOn"], permit["documents"]) == ("permit", "passed", _iso(-70), 1)
    assert [r["name"] for r in _run("construction_inspections", WORKER, job="pa", days=7)["records"]] == ["Framing inspection"]


def test_daily_logs_come_newest_first_with_hours_and_take_dates():
    _seed_job_a()
    out = _run("construction_daily_logs", WORKER2, job="pa")
    assert out["total"] == 2 and [lg["date"] for lg in out["logs"]] == [_iso(-1), _iso(-3)]      # not Cruz's draft
    first = out["logs"][0]
    assert {k: first[k] for k in ("status", "filedBy", "weather", "temperatureF", "crewSize", "hoursWorked", "files")} == {
        "status": "submitted", "filedBy": "Cruz Person", "weather": "Sunny", "temperatureF": 71.0, "crewSize": 6,
        "hoursWorked": 48.0, "files": 2}
    assert first["subsOnSite"] == [{"name": "Acme Plumbing", "headcount": 3, "hours": 24.0}]
    assert first["notes"].startswith("Poured the east slab.") and len(first["notes"]) == 1503
    assert set(first) == {"date", "status", "filedBy", "weather", "temperatureF", "crewSize", "hoursWorked", "notes", "subsOnSite", "files"}
    assert [lg["date"] for lg in _run("construction_daily_logs", WORKER, job="pa")["logs"]] == [_iso(0), _iso(-1), _iso(-3)]
    ranged = _run("construction_daily_logs", WORKER, job="pa", **{"from": _iso(-3), "to": _iso(-2)})
    assert [lg["date"] for lg in ranged["logs"]] == [_iso(-3)]
    page = _run("construction_daily_logs", WORKER, job="pa", limit=1, offset=1)
    assert [lg["date"] for lg in page["logs"]] == [_iso(-1)] and page["next_offset"] == 2


def test_no_money_file_link_code_or_vendor_id_ever_leaves():
    _seed_job_a()
    for user in (MANAGER_A, WORKER):                       # a manager sees the money in Nexus; never here
        outs = [_run("construction_jobs", user, status="all", limit=50), _run("construction_job", user, job="pa"),
                _run("construction_punch", user, job="pa", limit=50), _run("construction_inspections", user, job="pa"),
                _run("construction_daily_logs", user, job="pa", limit=30)]
        assert all(i.pop("open").endswith(f"/tasks/mine?task={i['id']}") for i in outs[2]["items"])   # the item's own page in Nexus
        text = json.dumps(outs)
        for bad in NEVER:
            assert bad not in text, bad
        for word in ("contract", "amount", "cost", "budget", "vendorId", "url", "Url", "intacct", "currency", "retainage",
                     "changeOrder", "client", "phone", "token"):
            assert f'"{word}' not in text and f'{word}"' not in text, word
    refused = json.dumps([_refused("construction_job", MANAGER_A, job="temecula"), _refused("construction_job", MANAGER_B, job="pa")])
    assert not any(bad in refused for bad in NEVER)


# ── What the review found (12/28/2026) ───────────────────────────────────────
def test_what_people_typed_is_scrubbed_everywhere_it_leaves():
    _seed_job_a()
    typed = "CO 3 at $48,500. Gate code 4411#, call Pat 949-555-0199 pat@sub.test, see https://x.test/a"
    _add(m.ConstructionDailyLog(id="log-9", project_id="pa", log_date=_iso(-2), author_email=CREW, status="submitted",
                                notes_raw=typed + " - 6 pours on 12/20/2026", weather="Sunny", created_at=_now(), deleted_at=""),
         m.ConstructionActivity(id="act-9", project_id="pa", entity_kind="project", entity_id="pa", type="target_moved",
                                actor_email=MGR_A, at=_now(), before={}, after={"reason": "Owner added 125,000 dollars of scope"}),
         m.ConstructionCloseoutRecord(id="r-9", project_id="pa", kind="permit", title="Permit, fee $912", notes=typed,
                                      due_on=_iso(9), created_at=_now(), deleted_at=""),
         m.Task(id="t-9", title="Pay Bo $300 for the latch", project_id="tp-a", section_id="sec-p", created_by=MGR_A, deleted_at=""))
    with database.SessionLocal() as db:
        db.get(m.ConstructionProject, "pa").description = typed
        db.commit()
    outs = [_run("construction_job", WORKER, job="pa"), _run("construction_punch", WORKER, job="pa"),
            _run("construction_inspections", WORKER, job="pa"), _run("construction_daily_logs", WORKER, job="pa")]
    for out in outs:
        text = json.dumps(out)
        assert not any(bad in text for bad in ("$", "4411", "555-0199", "@", "x.test", "125,000")), text
        assert "left out)" in text
    assert "6 pours on 12/20/2026" in json.dumps(outs[3])                # a date and a quantity stay
