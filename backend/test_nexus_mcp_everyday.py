"""The everyday reads on the Nexus MCP server (nexus_mcp_everyday.py): My Day,
who is in, Nexus Status and notes - each its module's own rule, and never the
reason somebody is away, a phone, a poster's name or a board's drawing.

Throwaway SQLite, no network.  python -m pytest test_nexus_mcp_everyday.py
"""
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_everyday as E  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
from routers import notes as N  # noqa: E402
from routers import status as S  # noqa: E402
from routers import task_my_day as D  # noqa: E402

ANA, BO, CY = "ana@greensglobal.com", "bo@greensglobal.com", "cy@greensglobal.com"
GRANTS = {}
_UTC = datetime.now(timezone.utc).date()


def _u(email=ANA, level=1):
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
    GRANTS.update({ANA: {"tasks": 1}, BO: {"tasks": 1}})
    _add(m.NexusEmployee(id="a", first_name="Ana", last_name="Avery", work_email=ANA, status="active", time_zone="UTC",
                         department="Accounting", job_title="Staff Accountant", work_start="08:00", work_end="17:00"),
         m.NexusEmployee(id="b", first_name="Bo", last_name="Brand", work_email=BO, status="active", time_zone="UTC",
                         department="IT", job_title="Support Specialist", phone="555-0100", office_phone="555-0199",
                         personal_email="bo.home@example.com"),
         m.NexusEmployee(id="c", first_name="Cy", last_name="Cole", work_email=CY, status="active", time_zone="UTC",
                         department="Facilities", job_title="Site Lead"))
    cache.contact_directory.invalidate()      # the roster is kept per process, not per database
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _run(name, user=None, **args):
    with database.SessionLocal() as db:
        return E.RUN[name](args, user or _u(), db)


def _refused(name, user=None, **args) -> HTTPException:
    with pytest.raises(HTTPException) as e:
        _run(name, user, **args)
    return e.value


def test_the_tools_are_read_only_and_fit_the_servers_validator(monkeypatch):
    assert E.READS == set(E.RUN) == {"my_day", "who_is_in", "nexus_status", "find_notes", "get_note"}
    for t in E.READ_TOOLS:
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True,
                                    "openWorldHint": False}
        schema = t["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert set(schema["required"]) <= set(schema["properties"])
        for rule in schema["properties"].values():
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else \
                (rule["type"] == "integer" and "minimum" in rule)
    # The server's own check takes what the descriptions promise and refuses the rest.
    for t in E.READ_TOOLS:
        monkeypatch.setitem(T.BY_NAME, t["name"], t)
    assert T.check_args("who_is_in", {"query": "ana", "limit": 20}) == ""
    assert T.check_args("who_is_in", {"query": "a"}) and T.check_args("who_is_in", {"query": "ana", "limit": 21})
    assert T.check_args("who_is_in", {"query": "ana", "phone": "yes"}) and T.check_args("find_notes", {})
    assert T.check_args("get_note", {"id": "note_1", "offset": 0}) == "" and T.check_args("get_note", {"offset": 0})
    assert T.check_args("my_day", {}) == "" and T.check_args("nexus_status", {}) == ""
    assert T.check_args("nexus_status", {"module": "Tasks"}) == ""


# ── My Day ───────────────────────────────────────────────────────────────────
def test_my_day_is_the_persons_own_list_behind_the_tasks_door():
    now = datetime.now(timezone.utc).isoformat()
    _add(m.TaskProject(id="p1", name="Close the Books", owner_email=ANA, member_emails=[ANA]),
         m.Task(id="t1", code="TASK-7", title="Reconcile the bank", status="in_progress", priority="high", project_id="p1",
                owner_email=ANA, created_by=ANA, created_at=now, modified_at=now),
         m.Task(id="t2", code="TASK-8", title="Send the statements", status="not_started", owner_email=ANA,
                created_by=ANA, assignee_email=ANA, assignee_emails=[ANA], created_at=now, modified_at=now,
                due_on=(_UTC - timedelta(days=3)).isoformat()))
    with database.SessionLocal() as db:
        D.add_to_my_day(D.MyDayTask(day="", task_id="t1"), user=T._tasks_user(_u(), db), db=db)
    out = _run("my_day")
    assert out["day"] == _UTC.isoformat()
    assert out["tasks"] == [{"id": "t1", "code": "TASK-7", "title": "Reconcile the bank", "dueOn": "", "priority": "high",
                             "status": "in_progress", "completed": False, "projectName": "Close the Books"}]
    groups = {g["group"]: [t["id"] for t in g["tasks"]] for g in out["suggestions"]}
    assert list(groups) == list(D.GROUPS) and groups["overdue"] == ["t2"]
    assert _run("my_day", _u(BO))["tasks"] == []                      # nobody else's list
    # No Tasks door: refused, and not offered.
    assert _refused("my_day", _u(CY)).status_code == 403
    with database.SessionLocal() as db:
        assert E.hidden(E.READS, _u(CY), db) == {"my_day"}
        assert E.hidden(E.READS, _u(), db) == set() and E.hidden({"who_is_in"}, _u(CY), db) == set()


# ── Who is in ────────────────────────────────────────────────────────────────
def test_who_is_in_finds_by_name_department_and_title():
    out = _run("who_is_in", query="bo")
    assert [p["email"] for p in out["people"]] == [BO] and out["total"] == 1
    assert out["people"][0] == {"name": "Bo Brand", "email": BO, "jobTitle": "Support Specialist", "department": "IT",
                                "today": "Not known", "timeZone": "UTC", "localTime": out["people"][0]["localTime"]}
    assert [p["email"] for p in _run("who_is_in", query="accounting")["people"]] == [ANA]
    assert _run("who_is_in", query="Avery Ana")["people"][0]["workingHours"] == "08:00 - 17:00"
    assert [p["email"] for p in _run("who_is_in", query="site lead")["people"]] == [CY]
    # Two letters start a word: "IT" is the department, not the "it" inside Facilities.
    assert [p["email"] for p in _run("who_is_in", query="IT")["people"]] == [BO]
    none = _run("who_is_in", query="zed")
    assert none["people"] == [] and "Nobody" in none["note"]
    assert len(_run("who_is_in", query="s", limit=1)["people"]) == 1


def test_who_is_in_says_away_and_never_why_and_never_a_phone():
    far = (_UTC + timedelta(days=4)).isoformat()
    _add(m.TimeOffRequest(id="o1", employee_email=BO, type="bereavement", note="Funeral for my grandfather",
                          decide_note="So sorry - take the week", status="approved", confidential=0,
                          start_date=(_UTC - timedelta(days=2)).isoformat(), end_date=far),
         m.HrLeaveRequest(id="l1", employee_id="c", leave_type="medical", reason="Knee surgery recovery",
                          status="approved", start_date=(_UTC - timedelta(days=2)).isoformat(), end_date=far),
         m.TimePunch(id="k1", employee_email=ANA, kind="in", at=datetime.now(timezone.utc).isoformat(),
                     local_date=_UTC.isoformat(), tz_offset_min=0, voided=0))
    out = _run("who_is_in", query="s")                                # Staff, Support, Site: all three
    by = {p["email"]: p for p in out["people"]}
    assert by[BO]["today"] == by[CY]["today"] == "Away"               # time off and leave read the same
    assert by[BO]["awayThrough"] == by[CY]["awayThrough"] == far
    assert by[ANA]["today"] == "On Shift" and by[ANA]["detail"].startswith("since ")
    said = json.dumps(out).lower()
    for word in ("bereavement", "funeral", "grandfather", "sorry", "medical", "surgery", "leave", "time off",
                 "555-0100", "555-0199", "bo.home@example.com", "phone", "mobile", "presence", "photo", "manager"):
        assert word not in said, word
    for p in out["people"]:
        assert set(p) <= {"name", "email", "jobTitle", "department", "today", "detail", "holiday", "awayThrough",
                          "timeZone", "localTime", "workingHours"}


def test_a_state_the_directory_adds_later_says_nothing():
    assert E._state({"state": "off", "label": "On Leave", "detail": "medical - through 01/02/2027"}) == {"today": "Away"}
    assert E._state({"state": "partial", "label": "Out Part of Today", "detail": "Doctor 1:00 PM - 3:00 PM"}) == \
        {"today": "Out Part of Today"}
    assert E._state({"state": "partial", "label": "Out Part of Today", "detail": "1:00 PM - 3:00 PM"})["detail"] == "1:00 PM - 3:00 PM"
    assert E._state({"state": "new", "label": "On Jury Duty", "detail": "x"}) == E._state(None) == {"today": "Not known"}


# ── Nexus Status ─────────────────────────────────────────────────────────────
def _post(**kw):
    with database.SessionLocal() as db:
        S.post(S.PostIn(**kw), BackgroundTasks(), user=_u(ANA, 4), db=db)


def test_nexus_status_lists_what_is_live_and_nothing_about_people():
    empty = _run("nexus_status")
    assert empty["posts"] == [] and empty["note"] == "Nothing is reported down."
    with database.SessionLocal() as db:       # a read: the route's one-time Known Issues import is not run from here
        assert db.get(m.NexusSetting, S.IMPORTED_KEY) is None
    _post(title="Tasks are loading slowly", impact="slow", modules=["tasks"], stage="identified", body="Fix " + "x" * 700)
    start = (datetime.now(timezone.utc) + timedelta(days=2)).replace(microsecond=0)
    _post(kind="planned", title="Database upgrade", modules=["*"], body="About ten minutes.",
          startsAt=start.isoformat(), endsAt=(start + timedelta(hours=1)).isoformat())
    old = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="seconds")
    _add(m.StatusIncident(id="r1", kind="incident", title="Email was down", impact="down", modules=["tickets"],
                          stage="resolved", updates=[], starts_at=old, resolved_at=old, created_by=BO, created_at=old,
                          told=[CY], also_tell=[CY]),
         m.StatusIncident(id="j1", kind="incident", title="Crane is out on the Smith job", impact="down", modules=[],
                          scope="job", job_id="no-such-job", stage="investigating", updates=[], starts_at=old,
                          created_by=BO, created_at=old),
         m.StatusMeToo(id="m1", incident_id="j1", email=CY, created_at=old))
    with database.SessionLocal() as db:
        live = db.query(m.StatusIncident).filter_by(title="Tasks are loading slowly").one()
        db.add(m.StatusMeToo(id="m2", incident_id=live.id, email=CY, created_at=old))
        db.commit()
    out = _run("nexus_status", _u(BO))
    assert [p["title"] for p in out["posts"]] == ["Database upgrade", "Tasks are loading slowly"]   # newest first
    plan, slow = out["posts"]
    assert slow["kind"] == "Incident" and slow["severity"] == "Slow" and slow["stage"] == "Identified"
    assert slow["modules"] == ["Tasks & Projects"] and slow["state"] == "Open" and slow["alsoHaveIt"] == 1   # its name, not its key
    assert slow["latestUpdate"].startswith("Fix xxx") and slow["latestUpdate"].endswith("(cut)") and len(slow["latestUpdate"]) < 620
    assert plan["kind"] == "Planned Window" and plan["severity"] == "Maintenance" and plan["modules"] == ["All of Nexus"]
    assert plan["started"] == S._iso(start) and plan["ends"] == S._iso(start + timedelta(hours=1))
    said = json.dumps(out)
    assert "note" not in out and "Email was down" not in said and "Crane" not in said      # resolved; a job not theirs
    assert "@" not in said and "told" not in said and "createdBy" not in said
    # Narrowed to a module: its own posts and the ones about all of Nexus.
    assert [p["title"] for p in _run("nexus_status", module="Tasks")["posts"]] == ["Database upgrade", "Tasks are loading slowly"]
    only = _run("nexus_status", module="Tickets")
    assert [p["title"] for p in only["posts"]] == ["Database upgrade"]


def test_nexus_status_says_so_when_a_module_has_nothing():
    _post(title="Tasks are loading slowly", impact="slow", modules=["tasks"], body="Looking.")
    out = _run("nexus_status", module="Accounting")
    assert out["posts"] == [] and out["note"] == "Nothing is reported for \"Accounting\" right now."
    assert "note" not in _run("nexus_status")


# ── Notes ────────────────────────────────────────────────────────────────────
def _note(owner, title, body="", shared=(), **kw):
    n = N._new_note(owner, title=title, day=_UTC.isoformat(), **kw)
    if body:
        N._set_body(n, body)
    n.shared_with = json.dumps([{"email": e, "can": "read"} for e in shared])
    nid = n.id                                # read before the commit expires the row
    _add(n)
    return nid


def test_find_notes_is_the_callers_own_and_shared_never_a_strangers():
    mine = _note(ANA, "Budget plan", "<p>The <b>walrus</b> budget for next year.</p>")
    theirs = _note(BO, "Server room", "<p>Ask about the walrus rack before Friday.</p>", shared=[ANA])
    _note(CY, "Private", "<p>My walrus secrets.</p>")
    _note(ANA, "Old walrus", "<p>gone</p>", trashed_at="2026-12-01T00:00:00+00:00")
    out = _run("find_notes", query="Walrus")
    assert {n["id"]: n["whose"] for n in out["notes"]} == {mine: "yours", theirs: "shared with you"}
    by = {n["id"]: n for n in out["notes"]}
    assert by[mine]["snippet"] == "The walrus budget for next year." and by[mine]["kind"] == "note" and "owner" not in by[mine]
    assert by[theirs]["owner"] == BO and "walrus rack" in by[theirs]["snippet"] and by[theirs]["updatedAt"]
    assert "secrets" not in json.dumps(out) and "note" not in out
    assert len(_run("find_notes", query="walrus", limit=1)["notes"]) == 1
    assert _run("find_notes", _u(CY), query="budget") == {"notes": [], "note": "No note of yours, or shared with you, holds that."}


def test_get_note_pages_its_text_and_leaves_no_mark():
    long = _note(BO, "Runbook", "".join(f"<p>Step {i} of the runbook, done slowly.</p>" for i in range(700)), shared=[ANA])
    first = _run("get_note", id=long)
    assert first["title"] == "Runbook" and first["whose"] == "shared with you" and first["kind"] == "note"
    assert len(first["text"]) == E.TEXT_MAX == first["next_offset"] and first["text"].startswith("Step 0 of the runbook")
    assert "<p>" not in first["text"]
    parts, at = [first["text"]], first["next_offset"]
    while at is not None:
        nxt = _run("get_note", id=long, offset=at)
        parts.append(nxt["text"])
        at = nxt["next_offset"]
    assert "".join(parts).endswith("Step 699 of the runbook, done slowly.") and len(parts) > 2
    assert _run("get_note", _u(BO), id=long)["whose"] == "yours"
    # A stranger gets the module's own words; and reading through here is not "Seen By".
    e = _refused("get_note", _u(CY), id=long)
    assert (e.status_code, e.detail) == (404, "Note not found")
    assert _refused("get_note", id="note_nope").detail == "Note not found"
    with database.SessionLocal() as db:
        n = db.get(m.NexusNote, long)
        assert ANA not in N._seen(n)["by"] and (n.rev or 1) == 1


def test_a_board_never_hands_over_its_drawing():
    scene = json.dumps({"type": N.SCENE_TYPE, "elements": [{"id": "e1", "type": "text", "text": "SECRETSHAPE"}]})
    board = _note(ANA, "Site sketch", kind="board", scene=scene, text="SECRETSHAPE")
    out = _run("get_note", id=board)
    assert out["kind"] == "board" and out["title"] == "Site sketch" and out["text"] == "" and out["next_offset"] is None
    assert "drawing" in out["note"] and "SECRETSHAPE" not in json.dumps(out) and "elements" not in json.dumps(out)
    assert _run("find_notes", query="site sketch")["notes"][0]["kind"] == "board"


# ── What the review found (12/28/2026) ───────────────────────────────────────
def test_find_notes_finds_every_word_however_many_notes_hold_one():
    rows = []
    for i in range(25):
        rows += [N._new_note(ANA, title=f"{w} {i:02d}", day="2026-12-01") for w in ("Budget", "Riverside")]
    hit = N._new_note(ANA, title="Zoning call", day="2026-12-01")
    hit.text = "met at riverside about the gate and the budget"
    theirs = N._new_note(BO, title="Riverside budget of Bo", day="2026-12-01")
    _add(*rows, hit, theirs)
    out = _run("find_notes", query="budget riverside")
    assert [n["title"] for n in out["notes"]] == ["Zoning call"] and "riverside" in out["notes"][0]["snippet"]
    assert "more" not in out and _run("find_notes", query="budget", limit=5)["more"] is True


def test_nexus_status_knows_a_module_by_its_menu_name():
    _post(title="Punches are slow", impact="slow", modules=["myhr"], body="Looking.")
    for asked in ("Workday", "myhr"):
        out = _run("nexus_status", module=asked)
        assert [p["title"] for p in out["posts"]] == ["Punches are slow"] and out["posts"][0]["modules"] == ["Workday"], asked
    for other in ("Security", "IT", "Operations"):
        assert _run("nexus_status", module=other)["posts"] == [], other
    # A short name is that name alone: "it" is inside Security.
    assert E.module_said("IT", ["it"]) and not E.module_said("Security", ["it"]) and not E.module_said("Operations", ["ops"])
    assert E.module_said("Construction", ["ops"]) and E.module_said("ops", ["operations"])
