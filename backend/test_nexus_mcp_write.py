"""The Nexus MCP WRITE tools (nexus_mcp_write.py): off unless the server, the
person and the token all say so; a preview and a one-use confirm code before
anything that reaches other people; the module's own rules; a daily cap; undo."""
import json
import os
import tempfile
from datetime import timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
from routers import nexus_mcp as N  # noqa: E402

ANA, BO, CY = "ana@greensglobal.com", "bo@greensglobal.com", "cy@greensglobal.com"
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
    monkeypatch.setenv("NEXUS_MCP_USERS", "everyone")
    monkeypatch.setenv("NEXUS_MCP_WRITE", "true")
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", f"{ANA}, {BO}")
    monkeypatch.delenv("NEXUS_MCP_WRITE_DAILY", raising=False)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    CURRENT["user"] = {"email": ANA, "role": "employee", "level": 1}
    GRANTS.clear()
    GRANTS.update({ANA: {"tasks": 2}, BO: {"tasks": 2}, CY: {"tasks": 2}})
    _add(*[m.NexusEmployee(id=e[:2], first_name=e[:2], last_name="X", work_email=e, status="active") for e in (ANA, BO, CY)])
    yield


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _hdr(email=ANA, can_write=True):
    CURRENT["user"] = {"email": email, "role": "employee", "level": 1}
    r = client.post("/nexus-mcp/tokens", json={"label": "Laptop", "can_write": can_write})
    assert r.status_code == 201, r.text
    return {"Authorization": "Bearer " + r.json()["token"]}


def _rpc(hdr, method, params=None):
    return client.post("/nexus-mcp/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})


def _tool(hdr, name, **args):
    out = _rpc(hdr, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = out["content"][0]["text"]
    return out["isError"], (text if out["isError"] else json.loads(text))


def _names(hdr):
    return {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}


def _task(tid="t1", **kw):
    base = dict(id=tid, title="Fix the gate", assignee_email=ANA, assignee_emails=[ANA], created_by=ANA,
                created_at="2026-01-01", status="not_started", priority="medium")
    return m.Task(**{**base, **kw})


def _count(model, **flt):
    with database.SessionLocal() as db:
        return db.query(model).filter_by(**flt).count()


# ── who gets the write tools ─────────────────────────────────────────────────
def test_write_tools_need_the_switch_the_list_and_a_write_token(monkeypatch):
    reader = _hdr(can_write=False)
    writer = _hdr()
    assert "create_task" not in _names(reader) and "create_task" in _names(writer)
    err, said = _tool(reader, "create_my_task", title="x")                          # refused, and told how it is turned on
    assert err and said == N.READ_ONLY and _count(m.Task) == 0
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", BO)                                 # taken off the list: gone at once
    assert "create_task" not in _names(writer)
    assert client.post("/nexus-mcp/tokens", json={"can_write": True}).status_code == 403
    assert client.get("/nexus-mcp/tokens").json()["canWrite"] is False
    monkeypatch.delenv("NEXUS_MCP_WRITE")
    assert "create_task" not in _names(_hdr(BO, can_write=False))


def test_tools_say_they_write_and_the_list_is_the_list():
    assert set(W.BY_NAME) == {"create_my_task", "complete_task", "reopen_task", "add_task_comment", "add_to_my_day",
                              "create_note", "create_task", "update_task", "file_ticket", "update_ticket",
                              "reply_to_ticket",
                              "import_tasks", "undo_last", "teams_places", "add_picture",
                              "mark_up_picture", "post_to_teams",
                              "reply_to_review", "reply_to_reviews",
                              # The Shift Planner and time off (Neil, 12/24/2026): drafts at once, the rest confirmed.
                              "schedule_add_shifts", "schedule_change_shift", "schedule_remove_shifts",
                              "schedule_copy_week", "schedule_discard_changes", "schedule_share", "schedule_day_note",
                              "schedule_nudge", "decide_time_off",
                              # Round three (Neil, 12/26/2026): a note of one's own, My Day, the caller's own time off.
                              "add_to_note", "remove_from_my_day", "request_time_off",
                              "add_checklist_items", "tick_checklist_item",
                              # Round four: a purchase request, by the Workday form's own route.
                              "request_purchase",
                              # Vendor and customer changes, always for a person to approve (Neil, 12/29/2026).
                              "propose_record_changes",
                              # Who is out, and a manager's Time Sheet corrections (Neil, 12/31/2026).
                              "mark_out", "undo_mark_out", "time_sheet_add", "time_sheet_fix", "time_sheet_breaks"}
    assert set(W.BY_NAME) == set(W._LEVEL1) | set(W._CONFIRMED) | set(W.S.DRAFTS)
    # What reaches people is never a draft tool: sharing, a note, a reminder and a decision all take the code.
    assert {"schedule_share", "schedule_day_note", "schedule_nudge", "decide_time_off", "schedule_discard_changes",
            "schedule_copy_week"} <= set(W._CONFIRMED)
    assert not any(t["annotations"]["readOnlyHint"] for t in W.TOOLS)
    assert all("confirm" in W.BY_NAME[n]["inputSchema"]["properties"] for n in W._CONFIRMED)
    assert all("level" not in t for t in W.public_tools())


# ── the confirm code ─────────────────────────────────────────────────────────
def test_level_two_previews_first_and_a_code_works_once():
    hdr = _hdr()
    err, pv = _tool(hdr, "create_task", title="Paint the fence", assignee_emails=[BO], due_on="2026-12-20")
    assert not err and pv["preview"] and "12/20/2026" in pv["wouldDo"] and BO in pv["wouldDo"]
    assert _count(m.Task) == 0                                                      # a preview writes nothing
    err, done = _tool(hdr, "create_task", title="Paint the fence", assignee_emails=[BO], due_on="2026-12-20",
                      confirm=pv["confirm"])
    assert not err and done["done"], done
    assert _count(m.Task) == 1
    again = _tool(hdr, "create_task", title="Paint the fence", assignee_emails=[BO], due_on="2026-12-20",
                  confirm=pv["confirm"])
    assert again[0] is True and "already used" in again[1]
    assert _count(m.Task) == 1


def test_a_code_is_bound_to_its_arguments_person_and_time(monkeypatch):
    hdr = _hdr()
    pv = _tool(hdr, "create_task", title="Paint", assignee_emails=[BO])[1]
    # Not what was previewed: nothing is made, and the answer IS the new preview, to be shown again.
    err, changed = _tool(hdr, "create_task", title="Paint", assignee_emails=[CY], confirm=pv["confirm"])
    assert not err and changed["preview"] and "details changed" in changed["note"] and CY in changed["wouldDo"]
    assert changed["confirm"] != pv["confirm"] and _count(m.Task) == 0
    other = _tool(_hdr(BO), "create_task", title="Paint", assignee_emails=[BO], confirm=pv["confirm"])
    assert other[0] is True and "another person" in other[1]
    forged = pv["confirm"][:-4] + "AAAA"
    assert "not valid" in _tool(hdr, "create_task", title="Paint", assignee_emails=[BO], confirm=forged)[1]
    import time as _t
    real = _t.time
    monkeypatch.setattr(W.time, "time", lambda: real() + W.CONFIRM_MIN * 60 + 5)
    err, late = _tool(hdr, "create_task", title="Paint", assignee_emails=[BO], confirm=pv["confirm"])
    assert not err and late["preview"] and "ran out" in late["note"] and _count(m.Task) == 0   # a new preview, nothing made
    err, done = _tool(hdr, "create_task", title="Paint", assignee_emails=[BO], confirm=late["confirm"])
    assert not err and done["done"] and _count(m.Task) == 1                                     # its own code works, once


def test_a_refused_write_frees_its_code_to_try_again(monkeypatch):
    hdr = _hdr()
    pv = _tool(hdr, "create_task", title="Paint", assignee_emails=[BO])[1]
    import routers.tasks as tasks_router
    real = tasks_router._create_task

    def refuse(*a, **k):
        raise W.HTTPException(422, "Nope today")
    monkeypatch.setattr(tasks_router, "_create_task", refuse)
    assert _tool(hdr, "create_task", title="Paint", assignee_emails=[BO], confirm=pv["confirm"]) == (True, "Nope today")
    monkeypatch.setattr(tasks_router, "_create_task", real)
    assert _tool(hdr, "create_task", title="Paint", assignee_emails=[BO], confirm=pv["confirm"])[1]["done"]


def test_strangers_are_refused_at_the_preview():
    hdr = _hdr()
    err, text = _tool(hdr, "create_task", title="Paint", assignee_emails=["nobody@else.com"])
    assert err and "Not Nexus people" in text


# ── level one ────────────────────────────────────────────────────────────────
def test_create_my_task_complete_reopen_and_undo():
    hdr = _hdr()
    err, made = _tool(hdr, "create_my_task", title="Call the vendor", due_on="2026-12-09")
    assert not err, made
    tid = made["id"]
    assert _tool(hdr, "complete_task", id=tid)[1]["done"]
    with database.SessionLocal() as db:
        assert db.get(m.Task, tid).completed
    assert _tool(hdr, "undo_last")[1]["done"]                                       # undoes the completion
    with database.SessionLocal() as db:
        assert not db.get(m.Task, tid).completed
    assert _tool(hdr, "undo_last")[1]["done"]                                       # then the task itself
    assert _count(m.Task, id=tid) == 0                                              # in the Trash (hidden)
    assert _tool(hdr, "undo_last")[1]["done"] is False


def test_completing_someone_elses_task_needs_the_confirmed_path():
    _add(_task("t9", assignee_email=BO, assignee_emails=[BO], created_by=BO))
    err, text = _tool(_hdr(), "complete_task", id="t9")
    assert err and ("not yours" in text or "not found" in text.lower())


def test_a_comment_is_marked_and_can_be_taken_back():
    _add(_task())
    hdr = _hdr()
    err, c = _tool(hdr, "add_task_comment", task_id="t1", text="On it")
    assert not err, c
    with database.SessionLocal() as db:
        assert db.get(m.TaskComment, c["id"]).body.endswith(W.MARK)
    assert _tool(hdr, "undo_last")[1]["done"]
    assert _count(m.TaskComment, id=c["id"]) == 0


def test_a_note_is_private_and_escaped():
    err, n = _tool(_hdr(), "create_note", title="Call notes", text="<script>x</script>\n\nSecond")
    assert not err, n
    with database.SessionLocal() as db:
        row = db.get(m.NexusNote, n["id"])
        assert row.owner_email == ANA and "<script>" not in row.body


# ── level two and three ──────────────────────────────────────────────────────
def test_update_task_shows_before_and_after_and_undo_puts_it_back():
    _add(_task(due_on="2026-12-01"))
    hdr = _hdr()
    pv = _tool(hdr, "update_task", id="t1", due_on="2026-12-15", priority="high")[1]
    assert "12/01/2026 -> 12/15/2026" in pv["wouldDo"]
    assert _tool(hdr, "update_task", id="t1", due_on="2026-12-15", priority="high", confirm=pv["confirm"])[1]["done"]
    with database.SessionLocal() as db:
        assert (db.get(m.Task, "t1").due_on, db.get(m.Task, "t1").priority) == ("2026-12-15", "high")
    _tool(hdr, "undo_last")
    with database.SessionLocal() as db:
        assert (db.get(m.Task, "t1").due_on, db.get(m.Task, "t1").priority) == ("2026-12-01", "medium")


# ── people: found by name, added and taken off as collaborators (Neil, 12/23/2026) ──
def _people():
    _add(m.NexusEmployee(id="pn", first_name="Priya", last_name="Nair", display_name="Priya Nair", work_email="priya@greensglobal.com",
                         job_title="Site Manager", department="Operations", status="active"),
         m.NexusEmployee(id="ps", first_name="Priya", last_name="Shah", work_email="pshah@greensglobal.com", status="active"),
         m.NexusEmployee(id="ol", first_name="Olin", last_name="Gone", work_email="olin@greensglobal.com", status="offboarded"),
         m.NexusEmployee(id="gu", first_name="Gil", last_name="Guest", work_email="gil@gmail.com", status="active", identity_type="guest"))


def test_find_people_reads_the_pickers_own_list():
    _people()
    hdr = _hdr(can_write=False)                                                     # a read only connection finds people too
    got = _tool(hdr, "find_people", query="priya nair")[1]["people"]
    assert [(p["name"], p["email"], p["title"]) for p in got] == [("Priya Nair", "priya@greensglobal.com", "Site Manager")]
    assert len(_tool(hdr, "find_people", query="priya")[1]["people"]) == 2
    assert _tool(hdr, "find_people", query="site man")[1]["people"][0]["name"] == "Priya Nair"
    assert _tool(hdr, "find_people", query="olin")[1]["people"] == []                # left
    assert _tool(hdr, "find_people", query="gil")[1]["people"][0]["external"] is True   # an Editor in Tasks may assign to a guest
    GRANTS[ANA] = {"tasks": auth._MODULE_LEVEL_RANK["viewer"]}
    assert _tool(hdr, "find_people", query="gil")[1]["people"] == []                 # a Viewer may not, so is not shown one


def test_collaborators_are_shown_added_by_name_taken_off_and_put_back():
    _people()
    _add(_task(follower_emails=[BO]))
    hdr, priya = _hdr(), "priya@greensglobal.com"
    seen = _tool(hdr, "get_task", id="t1")[1]
    assert seen["collaborators"] == [BO] and seen["names"][BO] == "bo X"
    err, why = _tool(hdr, "update_task", id="t1", add_collaborators=["Priya"])
    assert err and "Priya Nair (priya@greensglobal.com)" in why and "Priya Shah" in why
    pv = _tool(hdr, "update_task", id="t1", add_collaborators=["Priya Nair", CY])[1]
    assert f"collaborators: {BO} -> {BO}, {priya}, {CY}" in pv["wouldDo"]
    assert _tool(hdr, "get_task", id="t1")[1]["collaborators"] == [BO]               # a preview adds nobody
    assert _tool(hdr, "update_task", id="t1", add_collaborators=["Priya Nair", CY], confirm=pv["confirm"])[1]["done"]
    assert _tool(hdr, "get_task", id="t1")[1]["collaborators"] == [BO, priya, CY]
    pv = _tool(hdr, "update_task", id="t1", remove_collaborators=["priya"])[1]
    assert _tool(hdr, "update_task", id="t1", remove_collaborators=["priya"], confirm=pv["confirm"])[1]["done"]
    assert _tool(hdr, "get_task", id="t1")[1]["collaborators"] == [BO, CY]
    assert _tool(hdr, "undo_last")[1]["done"]
    assert _tool(hdr, "get_task", id="t1")[1]["collaborators"] == [BO, priya, CY]
    assert _tool(hdr, "get_task", id="t1")[1]["assignees"] == [ANA]                  # nobody else moved


def test_a_collaborator_who_left_can_come_off_but_not_go_on():
    _people()
    _add(_task(follower_emails=["olin@greensglobal.com"]))
    hdr = _hdr()
    assert _tool(hdr, "update_task", id="t1", add_collaborators=["olin@greensglobal.com"])[0] is True
    assert _tool(hdr, "update_task", id="t1", remove_collaborators=["Cy"])[0] is True   # not on this task
    pv = _tool(hdr, "update_task", id="t1", remove_collaborators=["Olin Gone"])[1]
    assert _tool(hdr, "update_task", id="t1", remove_collaborators=["Olin Gone"], confirm=pv["confirm"])[1]["done"]
    assert _tool(hdr, "get_task", id="t1")[1]["collaborators"] == []


def test_create_task_with_a_collaborator_by_name():
    _people()
    hdr = _hdr()
    args = {"title": "Paint the fence", "assignee_emails": ["Priya Nair"], "collaborators": [BO]}
    pv = _tool(hdr, "create_task", **args)[1]
    assert "assigned to Priya Nair (priya@greensglobal.com)" in pv["wouldDo"] and f"({BO}) as collaborators" in pv["wouldDo"]
    tid = _tool(hdr, "create_task", **args, confirm=pv["confirm"])[1]["id"]
    got = _tool(hdr, "get_task", id=tid)[1]
    assert got["assignees"] == ["priya@greensglobal.com"] and BO in got["collaborators"]


def test_update_needs_edit_rights():
    _add(m.TaskProject(id="p1", name="Private", access_level="private", owner_email=BO),
         _task("t2", project_id="p1", access_level="private", assignee_email=BO, assignee_emails=[BO], created_by=BO))
    err, _ = _tool(_hdr(), "update_task", id="t2", priority="low")
    assert err


def test_reply_never_reaches_an_ask_hr_ticket_and_is_never_undone():
    _add(m.TaskTicket(id="k1", code="41", subject="Printer jam", requester_email=ANA, status="open", created_at="2026-01-01"),
         m.TaskTicket(id="k2", code="42", subject="Pay", requester_email=ANA, status="open", confidential_desk="hr",
                      created_at="2026-01-01"))
    hdr = _hdr()
    assert _tool(hdr, "reply_to_ticket", ticket_id="k2", text="hi") == (True, "Ticket not found")
    pv = _tool(hdr, "reply_to_ticket", ticket_id="k1", text="Still jammed")[1]
    assert "cannot be unsent" in pv["wouldDo"]
    err, done = _tool(hdr, "reply_to_ticket", ticket_id="k1", text="Still jammed", confirm=pv["confirm"])
    assert not err and "undo" not in done, done
    with database.SessionLocal() as db:
        c = db.query(m.TaskComment).filter_by(task_id="k1").one()
        assert not c.internal and c.body.endswith(W.MARK)
    assert "cannot be undone" in _tool(hdr, "undo_last")[1]["summary"]


def test_import_previews_by_dry_run_and_trashes_the_lot_on_undo():
    hdr = _hdr()
    rows = [{"title": "One", "assignees": BO}, {"title": "Two", "due": "12/20/2026"}, {"title": "Three"}]
    pv = _tool(hdr, "import_tasks", rows=rows)[1]
    assert pv["preview"] and "Adds 3 tasks" in pv["wouldDo"] and _count(m.Task) == 0
    err, done = _tool(hdr, "import_tasks", rows=rows, confirm=pv["confirm"])
    assert not err and len(done["ids"]) == 3, done
    assert _count(m.Task) == 3
    assert _tool(hdr, "import_tasks", rows=rows, confirm=pv["confirm"])[0] is True    # once
    assert _count(m.Task) == 3
    _tool(hdr, "undo_last")
    assert _count(m.Task) == 0


def test_import_is_capped_per_call():
    err, text = _tool(_hdr(), "import_tasks", rows=[{"title": f"T{i}"} for i in range(W.IMPORT_MAX + 1)])
    assert err and "list of 1 to 50" in text


def test_the_daily_cap(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_WRITE_DAILY", "2")
    hdr = _hdr()
    assert not _tool(hdr, "create_my_task", title="A")[0]
    assert not _tool(hdr, "create_my_task", title="B")[0]
    err, text = _tool(hdr, "create_my_task", title="C")
    assert err and "limit" in text
    rows = [{"title": "x"}, {"title": "y"}]
    assert "limit" in _tool(hdr, "import_tasks", rows=rows)[1]


def test_each_write_is_on_record_without_its_words():
    _add(_task())
    _tool(_hdr(), "add_task_comment", task_id="t1", text="very private words")
    with database.SessionLocal() as db:
        rows = db.query(m.AuditLog).filter(m.AuditLog.action.like("nexus_mcp_%add_task_comment")).all()
        assert len(rows) == 2 and all("private" not in (r.details or "") for r in rows)


def test_file_ticket_previews_then_files_one_plain_ticket():
    hdr = _hdr()
    pv = _tool(hdr, "file_ticket", subject="Badge reader down", description="Front door")[1]
    assert pv["preview"] and "cannot be undone" in pv["wouldDo"] and _count(m.TaskTicket) == 0
    err, done = _tool(hdr, "file_ticket", subject="Badge reader down", description="Front door", confirm=pv["confirm"])
    assert not err and "undo" not in done, done
    with database.SessionLocal() as db:
        t = db.query(m.TaskTicket).one()
        assert t.subject == "Badge reader down" and not t.confidential_desk and t.requester_email == ANA


# ── who is on a ticket (Neil, 12/24/2026) ────────────────────────────────────
@pytest.fixture
def explicit(monkeypatch):
    """The desk is who the Tickets grant names, not everyone with Tasks."""
    import ticket_roles
    monkeypatch.setattr(ticket_roles, "desk_access_mode", lambda db: ticket_roles.EXPLICIT)


def _desk(email=ANA):
    GRANTS[email] = {"tasks": 2, "tickets": 99}
    return _hdr(email)


def _ticket(tid="k1", **kw):
    return m.TaskTicket(**{**dict(id=tid, code="000081", subject="Approve permissions", requester_email=ANA, status="open",
                                  type="request", priority="medium", created_at="2026-01-01"), **kw})


def _row(tid="k1"):
    with database.SessionLocal() as db:
        t = db.get(m.TaskTicket, tid)
        return t.assignee_email or "", list(t.watcher_emails or []), t.status


def test_a_filed_ticket_is_assigned_with_collaborators_by_name(explicit):
    _add(m.NexusEmployee(id="dd", first_name="Dee", last_name="Stone", work_email="dee@greensglobal.com", status="active"),
         _ticket())
    hdr = _desk()
    ask = dict(id="k1", assignee=BO, add_collaborators=["Dee Stone", CY])
    err, pv = _tool(hdr, "update_ticket", **ask)
    assert not err and pv["preview"], pv
    for words in ("assignee: nobody -> bo X (bo@greensglobal.com)", "Open -> In Progress", "Dee Stone (dee@greensglobal.com)",
                  "Nexus tells"):
        assert words in pv["wouldDo"], pv["wouldDo"]
    assert _row() == ("", [], "open")                                                 # a preview writes nothing
    err, done = _tool(hdr, "update_ticket", **ask, confirm=pv["confirm"])
    assert not err and "undo" not in done and done["assignee"] == BO, done
    assert _row() == (BO, ["dee@greensglobal.com", CY], "in_progress")
    with database.SessionLocal() as db:                                               # the module's own bells
        assert {(n.for_email, n.kind) for n in db.query(m.TaskNotification).all()} >= {
            (BO, "ticket_assigned"), (CY, "ticket_collaborator"), ("dee@greensglobal.com", "ticket_collaborator")}
    got = _tool(hdr, "get_ticket", id="k1")[1]
    assert got["assignee"] == BO and got["collaborators"] == ["dee@greensglobal.com", CY]
    assert got["names"]["dee@greensglobal.com"] == "Dee Stone"
    assert _tool(hdr, "update_ticket", **ask, confirm=pv["confirm"])[0] is True       # the code works once
    assert "cannot be undone" in _tool(hdr, "undo_last")[1]["summary"]
    off = dict(id="k1", assignee="", remove_collaborators=["Dee Stone"])
    assert "being worked by bo X" in _tool(hdr, "update_ticket", **off)[1]             # in progress: its assignee's to hand on
    bo = _desk(BO)
    pv = _tool(bo, "update_ticket", **off)[1]
    assert not _tool(bo, "update_ticket", **off, confirm=pv["confirm"])[0]
    assert _row()[:2] == ("", [CY])


def test_a_new_ticket_is_filed_with_its_assignee_and_collaborators(explicit):
    hdr = _desk()
    ask = dict(subject="Approve permissions", description="Three of them", assignee=BO, collaborators=[CY, BO])
    pv = _tool(hdr, "file_ticket", **ask)[1]
    assert "Assigned to bo X (bo@greensglobal.com)" in pv["wouldDo"] and "Collaborators: cy X" in pv["wouldDo"]
    err, done = _tool(hdr, "file_ticket", **ask, confirm=pv["confirm"])
    assert not err and (done["assignee"], done["collaborators"]) == (BO, [CY]), done
    assert _row(done["id"]) == (BO, [CY], "in_progress")


def test_assigning_a_ticket_is_the_desks(explicit):
    _add(_ticket())
    hdr = _hdr()                                                                      # an employee with no ticket desk
    for name, args in (("update_ticket", {"id": "k1", "assignee": BO}),
                       ("file_ticket", {"subject": "x", "description": "y", "assignee": BO})):
        err, text = _tool(hdr, name, **args)
        assert err and "Only the service desk can assign" in text
    pv = _tool(hdr, "update_ticket", id="k1", add_collaborators=[CY])[1]               # their own ticket: collaborators are fine
    assert not _tool(hdr, "update_ticket", id="k1", add_collaborators=[CY], confirm=pv["confirm"])[0]
    assert _row()[1] == [CY]


def test_what_a_ticket_change_refuses(explicit):
    _add(_ticket("k2", confidential_desk="hr"), _ticket("k3", requester_email=CY),
         _ticket("k4", approval_status="pending"), _ticket("k5", status="in_progress", assignee_email=CY, requester_email=BO),
         _ticket("k6"), m.NexusEmployee(id="gg", first_name="Gus", last_name="Guest", work_email="gus@partner.example",
                                       status="active", identity_type="guest"),
         m.NexusEmployee(id="ll", first_name="Lee", last_name="Left", work_email="lee@greensglobal.com", status="offboarded"))
    assert _tool(_hdr(), "update_ticket", id="k3", add_collaborators=[BO]) == (True, "Ticket not found")   # not on it
    hdr = _desk()
    assert _tool(hdr, "update_ticket", id="k2", assignee=BO) == (True, "Ticket not found")                 # Ask HR
    assert "awaiting approval" in _tool(hdr, "update_ticket", id="k4", assignee=BO)[1]
    assert "being worked by cy X" in _tool(hdr, "update_ticket", id="k5", assignee=BO)[1]
    assert "Nothing would change" in _tool(hdr, "update_ticket", id="k6")[1]
    for who in ("gus@partner.example", "lee@greensglobal.com", "stranger@example.com"):
        assert _tool(hdr, "update_ticket", id="k6", add_collaborators=[who])[0] is True
    assert _tool(hdr, "update_ticket", id="k6", assignee="lee@greensglobal.com")[0] is True
    assert "not a collaborator on this ticket" in _tool(hdr, "update_ticket", id="k6", remove_collaborators=[CY])[1]
    assert _row("k6") == ("", [], "open")


# ── Teams (12/15/2026) ───────────────────────────────────────────────────────
import teams_places as TP  # noqa: E402

PLACES = [{"id": "chat|19:ops@thread.v2", "kind": "chat", "name": "Operations", "type": "Group chat"},
          {"id": "channel|team-ops|19:ops@thread.tacv2", "kind": "channel", "name": "Operations > General",
           "type": "Channel in the Operations team"},
          {"id": "channel|team-ops|19:opsc@thread.tacv2", "kind": "channel", "name": "Operations > Operations",
           "type": "Channel in the Operations team"},
          {"id": "channel|team-it|19:dev@thread.tacv2", "kind": "channel", "name": "IT > IT Development Team",
           "type": "Channel in the IT team"},
          {"id": "channel|team-it|19:gen@thread.tacv2", "kind": "channel", "name": "IT > General",
           "type": "Channel in the IT team"},
          {"id": "chat|19:abc@thread.v2", "kind": "chat", "name": "Nexus - Feedback and Bugs", "type": "Group chat"}]


def _teams(monkeypatch, posted):
    monkeypatch.setattr(TP, "places", lambda db, email: {"places": list(PLACES), "missing": []})

    def fake_post(db, email, place, body):
        posted.append((email, place["id"], body))
        return {"id": "m1", "webUrl": "https://teams.example/m1"}
    monkeypatch.setattr(TP, "post", fake_post)


def test_teams_places_lists_and_filters_and_counts_nothing(monkeypatch):
    _teams(monkeypatch, [])
    hdr = _hdr()
    err, out = _tool(hdr, "teams_places", filter="it")
    assert not err and {p["name"] for p in out["places"]} == {"IT > IT Development Team", "IT > General"}
    assert out["places"][0]["type"] == "Channel in the IT team"
    assert W.used_today(database.SessionLocal(), ANA) == 0


def test_post_to_teams_previews_then_posts_as_the_caller_once(monkeypatch):
    posted = []
    _teams(monkeypatch, posted)
    hdr = _hdr()
    text = "Release 12/15\n\n- Merge notices post to channels\n- **Ramp** next"
    err, pv = _tool(hdr, "post_to_teams", to="operations > general", text=text)
    assert not err and pv["preview"] and posted == []
    assert "the Teams channel Operations > General (Channel in the Operations team)" in pv["wouldDo"]
    err, done = _tool(hdr, "post_to_teams", to="operations > general", text=text, confirm=pv["confirm"])
    assert not err and done["done"] and done["link"] == "https://teams.example/m1", done
    (email, pid, body), = posted
    assert email == ANA and pid == "channel|team-ops|19:ops@thread.tacv2"
    assert "<ul><li>Merge notices post to channels</li><li><strong>Ramp</strong> next</li></ul>" in body
    assert W.MARK in body
    again = _tool(hdr, "post_to_teams", to="operations > general", text=text, confirm=pv["confirm"])
    assert again[0] is True and len(posted) == 1
    err, other = _tool(hdr, "post_to_teams", to="operations > general", text=text + "!", confirm=pv["confirm"])
    assert not err and other["preview"] and len(posted) == 1            # the code is bound to the words: a new preview


def test_post_to_teams_refuses_a_place_that_is_not_theirs_or_is_ambiguous(monkeypatch):
    posted = []
    _teams(monkeypatch, posted)
    hdr = _hdr()
    err, why = _tool(hdr, "post_to_teams", to="Finance > General", text="hi")
    assert err and "No Teams channel or chat" in why
    err, why = _tool(hdr, "post_to_teams", to="General", text="hi")
    assert err and "More than one" in why
    err, pv = _tool(hdr, "post_to_teams", to="IT Development Team", text="hi")
    assert not err and "IT > IT Development Team" in pv["wouldDo"]     # a channel name alone, when only one team has it
    err, pv = _tool(hdr, "post_to_teams", to="Operations", text="hi")
    assert not err and "the Teams channel Operations > Operations" in pv["wouldDo"]   # a channel beats a chat
    err, pv = _tool(hdr, "post_to_teams", to="chat|19:ops@thread.v2", text="hi")
    assert not err and "the Teams chat Operations (Group chat)" in pv["wouldDo"]      # the chat by its id
    assert posted == []


def test_teams_places_puts_channels_first_and_says_what_each_is(monkeypatch):
    _teams(monkeypatch, [])
    err, out = _tool(_hdr(), "teams_places", filter="operations")
    assert not err
    assert [(p["kind"], p["type"]) for p in out["places"]] == [
        ("channel", "Channel in the Operations team"), ("channel", "Channel in the Operations team"),
        ("chat", "Group chat")]


def test_my_day_is_the_persons_own_today_not_utcs():
    # After 4 PM Pacific the UTC default filed under tomorrow and emptied today's list.
    import item_due
    _add(_task("t1"), _task("t2", title="Paint"))
    zone = "Pacific/Pago_Pago"                                # UTC-11: behind UTC for all but one hour a day
    with database.SessionLocal() as db:
        db.query(m.NexusEmployee).filter_by(work_email=ANA).update({"time_zone": zone})
        db.commit()
    today = item_due.local_today(zone)
    hdr = _hdr()
    for args in ({"task_id": "t1"}, {"task_id": "t2", "day": (today + timedelta(days=1)).isoformat()}):
        err, out = _tool(hdr, "add_to_my_day", **args)
        assert not err and today.strftime("%m/%d/%Y") in out["summary"], out
    with database.SessionLocal() as db:
        doc = db.query(m.TaskTablePref).filter_by(owner_email=ANA).one().my_day
    assert (doc["day"], doc["added"]) == (today.isoformat(), ["t2", "t1"])


def test_message_html_escapes_and_keeps_shape():
    out = TP.message_html("Hi <team>\nline two\n\n* one\n* two", "(mark)")
    gap = "<p>&nbsp;</p>"
    assert out == ("<p>Hi &lt;team&gt;<br>line two</p>" + gap + "<ul><li>one</li><li>two</li></ul>"
                   + gap + '<p data-nexus-sig="1"><span style="color:#8a8886;font-size:12px">'
                   '<em>(mark)</em></span></p>')
    import teams_post
    signed = teams_post.with_signature(out)                  # the mark stands in for "Sent by Nexus"
    assert "Sent by Nexus" not in signed and signed.count("(mark)") == 1


def test_message_html_keeps_a_blank_line_between_paragraphs():
    out = TP.message_html("One.\n\nTwo.")
    assert out == "<p>One.</p><p>&nbsp;</p><p>Two.</p>"


def test_channels_and_chats_are_read_from_the_persons_teams(monkeypatch):
    pages = {
        "/me/joinedTeams": {"value": [{"id": "t1", "displayName": "IT"}]},
        "/teams/t1/channels": {"value": [{"id": "19:a@thread.tacv2", "displayName": "IT Development Team"}]},
        "/me/chats": {"value": [{"id": "c1", "chatType": "oneOnOne", "topic": None,
                                 "members": [{"displayName": "Ana X", "email": ANA},
                                             {"displayName": "Neil K", "email": "neil@x.com"}]},
                                {"id": "c2", "chatType": "meeting", "topic": "Standup"}]}}

    def fake_get(url, token):
        return next(v for k, v in pages.items() if k + "?" in url or url.endswith(k))
    monkeypatch.setattr(TP, "_get", fake_get)
    monkeypatch.setattr(TP, "_tokens", lambda db, email: ("chan", "chat"))
    got = TP.places(None, ANA)
    assert got["missing"] == []
    assert got["places"] == [
        {"id": "channel|t1|19:a@thread.tacv2", "kind": "channel", "name": "IT > IT Development Team",
         "type": "Channel in the IT team"},
        {"id": "chat|c1", "kind": "chat", "name": "Neil K", "type": "One-on-one chat"}]


# ── 12/25/2026: codes people say, and a Teams post that does not list every team twice ──
def test_write_tools_take_the_code_people_say():
    _add(_task("t1", code="TASK-12"), m.Task(id="t9", code="TASK-12", title="Bo's twelve", access_level="private",
                                              assignee_email=BO, assignee_emails=[BO], created_by=BO, created_at="2026-01-01"),
         m.TaskTicket(id="k1", code="000041", subject="Printer jam", requester_email=ANA, status="open", created_at="2026-01-01"))
    hdr = _hdr()
    err, done = _tool(hdr, "add_task_comment", task_id="TASK-12", text="On it")
    assert not err and _count(m.TaskComment, task_id="t1") == 1 and _count(m.TaskComment, task_id="t9") == 0
    err, done = _tool(hdr, "complete_task", id="task 12")
    assert not err and done["id"] == "t1"
    with database.SessionLocal() as db:
        assert db.get(m.Task, "t1").completed and not db.get(m.Task, "t9").completed       # never the one that is not theirs
    err, pv = _tool(hdr, "update_task", id="#12", priority="high")
    assert not err and "TASK-12" in pv["wouldDo"]
    err, done = _tool(hdr, "update_task", id="#12", priority="high", confirm=pv["confirm"])
    assert not err and done["id"] == "t1"
    err, pv = _tool(hdr, "reply_to_ticket", ticket_id="41", text="Thank you")
    assert not err and "Printer jam" in pv["wouldDo"]
    assert _tool(_hdr(BO), "complete_task", id="TASK-99") == (True, "Task not found")


def test_a_teams_post_lists_the_places_once_and_never_at_the_yes(monkeypatch):
    posted, listed, asked = [], [], []
    _teams(monkeypatch, posted)
    monkeypatch.setattr(TP, "places", lambda db, email: listed.append(email) or {"places": list(PLACES), "missing": []})
    monkeypatch.setattr(TP, "one_place", lambda db, email, pid: asked.append(pid) or next((p for p in PLACES if p["id"] == pid), None))
    hdr = _hdr()
    # By name: one listing for the preview, none for the yes - the place rides in the signed code.
    err, pv = _tool(hdr, "post_to_teams", to="operations > general", text="Hello")
    assert not err and listed == [ANA] and asked == []
    err, done = _tool(hdr, "post_to_teams", to="operations > general", text="Hello", confirm=pv["confirm"])
    assert not err and done["done"] and listed == [ANA] and "Operations > General" in done["summary"]
    assert posted[-1][1] == "channel|team-ops|19:ops@thread.tacv2"
    # By id (from teams_places): Teams is asked about that one place, and nothing is listed at all.
    err, pv = _tool(hdr, "post_to_teams", to="chat|19:abc@thread.v2", text="Hello")
    assert not err and listed == [ANA] and asked == ["chat|19:abc@thread.v2"] and "Nexus - Feedback and Bugs" in pv["wouldDo"]
    err, done = _tool(hdr, "post_to_teams", to="chat|19:abc@thread.v2", text="Hello", confirm=pv["confirm"])
    assert not err and listed == [ANA] and asked == ["chat|19:abc@thread.v2"] and posted[-1][1] == "chat|19:abc@thread.v2"
    # An id Teams does not answer for falls back to the list, which refuses a place that is not theirs.
    err, why = _tool(hdr, "post_to_teams", to="chat|19:stranger@thread.v2", text="Hello")
    assert err and "No Teams channel or chat" in why and len(listed) == 2 and len(posted) == 2


def test_the_place_in_a_code_cannot_be_swapped(monkeypatch):
    posted = []
    _teams(monkeypatch, posted)
    hdr = _hdr()
    pv = _tool(hdr, "post_to_teams", to="IT Development Team", text="Hello")[1]
    body, sig = pv["confirm"].split(".", 1)
    claims = json.loads(W._unb64(body))
    assert json.loads(claims["s"])["id"] == "channel|team-it|19:dev@thread.tacv2"
    claims["s"] = json.dumps({"id": "channel|team-ops|19:ops@thread.tacv2", "kind": "channel", "name": "x", "type": "y"})
    forged = W._b64(json.dumps(claims, separators=(",", ":")).encode()) + "." + sig
    err, why = _tool(hdr, "post_to_teams", to="IT Development Team", text="Hello", confirm=forged)
    assert err and "not valid" in why and posted == []


def test_one_place_is_asked_of_teams_by_itself_and_channels_are_read_side_by_side(monkeypatch):
    seen = []
    pages = {
        "/me/joinedTeams": {"value": [{"id": f"t{i}", "displayName": f"Team {i:02d}"} for i in range(12)]},
        "/teams/t3?": {"id": "t3", "displayName": "Team 03"},
        "/teams/t3/channels/19:a@thread.tacv2": {"id": "19:a@thread.tacv2", "displayName": "General"},
        "/chats/c1": {"id": "c1", "chatType": "group", "topic": "Ops Leads"},
        "/chats/c2": {"id": "c2", "chatType": "meeting", "topic": "Standup"}}

    def fake_get(url, token):
        seen.append(url)
        for k, v in pages.items():
            if k in url:
                return v
        if "/channels?" in url:
            team = url.split("/teams/")[1].split("/")[0]
            if team == "t5":
                raise TP.TeamsUnavailable("Graph 403")
            return {"value": [{"id": f"19:{team}@thread.tacv2", "displayName": "General"}]}
        raise TP.TeamsUnavailable("Graph 404")
    monkeypatch.setattr(TP, "_get", fake_get)
    monkeypatch.setattr(TP, "_token", lambda db, email, kind: "tok")
    assert TP.one_place(None, ANA, "channel|t3|19:a@thread.tacv2") == {
        "id": "channel|t3|19:a@thread.tacv2", "kind": "channel", "name": "Team 03 > General", "type": "Channel in the Team 03 team"}
    assert TP.one_place(None, ANA, "chat|c1") == {"id": "chat|c1", "kind": "chat", "name": "Ops Leads", "type": "Group chat"}
    assert len(seen) == 3                                                           # two for the channel, one for the chat
    assert TP.one_place(None, ANA, "chat|c2") is None and TP.one_place(None, ANA, "chat|nope") is None
    assert TP.one_place(None, ANA, "Operations > General") is None and TP.one_place(None, ANA, "channel|t9") is None
    monkeypatch.setattr(TP, "_token", lambda db, email, kind: "")
    assert TP.one_place(None, ANA, "chat|c1") is None                               # no token: the caller lists, and says why
    # Every team's channels, in the teams' own order, one failing team left out.
    names = [c["name"] for c in TP.channels("tok")]
    assert names == [f"Team {i:02d} > General" for i in range(12) if i != 5]


# ── 12/26/2026, round three: subtasks, the description, pictures, where a ticket goes ──
PIC = "gate-photo-" + "a" * 32
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 2000


def _pictures(monkeypatch, forgotten):
    def load(email, pid):
        if pid != PIC:
            raise W.HTTPException(404, "That picture was not uploaded")
        return PNG
    monkeypatch.setattr(W.P, "load", load)
    monkeypatch.setattr(W.P, "forget", lambda email, ids: forgotten.extend(ids))
    import task_files
    monkeypatch.setattr(task_files, "data_url_to_storage",
                        lambda name, url: f"https://abc.supabase.co/storage/v1/object/public/task-files/mcp/{name}")
    import routers.tasks as tasks_router
    monkeypatch.setattr(tasks_router, "data_url_to_storage",
                        lambda name, url: f"https://abc.supabase.co/storage/v1/object/public/task-files/mcp/{name}")


def test_a_subtask_a_description_and_a_start_date():
    _add(_task("t1", code="TASK-12"), _task("t9", code="TASK-19", title="Bo's", assignee_email=BO, assignee_emails=[BO], created_by=BO))
    hdr = _hdr()
    # A subtask of one's own task runs at once; under somebody else's it asks first.
    err, sub = _tool(hdr, "create_my_task", title="Order the keypad", parent="TASK-12", start_on="2026-12-28")
    assert not err, sub
    with database.SessionLocal() as db:
        kid = db.get(m.Task, sub["id"])
        assert kid.parent_task_id == "t1" and kid.start_on == "2026-12-28" and not kid.project_id
    err, why = _tool(hdr, "create_my_task", title="Sneak", parent="TASK-19")
    assert err and "not yours" in why
    err, pv = _tool(hdr, "create_task", title="Wire it", assignee_emails=[BO], parent="t1")
    assert not err and 'as a subtask of TASK-12 "Fix the gate"' in pv["wouldDo"]
    err, done = _tool(hdr, "create_task", title="Wire it", assignee_emails=[BO], parent="t1", confirm=pv["confirm"])
    assert not err and _count(m.Task, parent_task_id="t1") == 2
    # The description and the start date change, are shown first, and go back with undo.
    err, pv = _tool(hdr, "update_task", id="t1", description="First line\n\nSecond <b>line</b>", start_on="2026-12-27")
    assert not err and '"First line' in pv["wouldDo"] and "12/27/2026" in pv["wouldDo"] and "told" not in pv["wouldDo"]
    assert not _tool(hdr, "update_task", id="t1", description="First line\n\nSecond <b>line</b>", start_on="2026-12-27",
                     confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        t = db.get(m.Task, "t1")
        assert t.description == "<p>First line</p><p>Second &lt;b&gt;line&lt;/b&gt;</p>" and t.start_on == "2026-12-27"
    assert _tool(hdr, "undo_last")[1]["done"]
    with database.SessionLocal() as db:
        assert not db.get(m.Task, "t1").description and not db.get(m.Task, "t1").start_on


def test_a_picture_goes_on_a_task_comment(monkeypatch):
    forgotten = []
    _pictures(monkeypatch, forgotten)
    _add(_task())
    hdr = _hdr()
    err, why = _tool(hdr, "add_task_comment", task_id="t1", text="See", pictures=["nope-" + "b" * 32])
    assert err and _count(m.TaskComment) == 0                                      # a missing picture: nothing is written
    err, c = _tool(hdr, "add_task_comment", task_id="t1", text="See the gate", pictures=[PIC])
    assert not err and "gate-photo.png" in c["summary"] and forgotten == [PIC]
    with database.SessionLocal() as db:
        a = db.query(m.TaskAttachment).one()
        assert (a.task_id, a.comment_id, a.name, a.kind) == ("t1", c["id"], "gate-photo.png", "image")
        assert a.url.startswith("https://abc.supabase.co/") and "base64" not in a.url


def test_a_ticket_is_filed_where_it_belongs_with_its_pictures(monkeypatch, explicit):
    forgotten = []
    _pictures(monkeypatch, forgotten)
    with database.SessionLocal() as db:                                            # Ana's company, and its IT desk
        db.query(m.NexusEmployee).filter_by(work_email=ANA).update({"company": "co1"})
        db.add_all([m.HrDepartment(id="d-it", company_id="co1", name="IT Support"),
                    m.HrDepartment(id="d-other", company_id="co2", name="IT Support"),
                    m.HrDepartment(id="d-acct", company_id="co1", name="Bookkeeping"),
                    m.PropertyAsset(id="gs-fairfield", name="GS Fairfield", payload={"name": "GS Fairfield"}),
                    m.PropertyAsset(id="gs-secret", name="GS Hidden", payload={"name": "GS Hidden", "private": True})])
        db.commit()
    hdr = _hdr()
    opts = _tool(hdr, "ticket_options", property="fairfield")[1]
    assert [t["name"] for t in opts["teams"]] == ["IT Support"] and "Printer or Scanner" in opts["teams"][0]["topics"]
    assert opts["properties"] == [{"id": "gs-fairfield", "name": "GS Fairfield"}] and "incident" in opts["types"]
    assert _tool(hdr, "ticket_options", property="gs")[1]["propertiesFound"] == 1   # a private property is not offered
    args = dict(subject="Printer jam", description="It jams on every page", team="it support", topic="printer or scanner",
                type="incident", property="GS Fairfield", pictures=[PIC])
    err, pv = _tool(hdr, "file_ticket", **args)
    assert not err, pv
    for words in ("Team: IT Support.", "Topic: Printer or Scanner.", "Kind: incident.", "Property: GS Fairfield.", "gate-photo.png"):
        assert words in pv["wouldDo"], words
    assert _count(m.TaskTicket) == 0
    err, done = _tool(hdr, "file_ticket", **args, confirm=pv["confirm"])
    assert not err and "1 picture attached" in done["summary"], done
    with database.SessionLocal() as db:
        t = db.query(m.TaskTicket).one()
        assert (t.hr_department_id, t.application, t.type, t.property_asset_id) == ("d-it", "Printer or Scanner", "incident", "gs-fairfield")
        assert db.query(m.TaskAttachment).filter_by(task_id=t.id).one().name == "gate-photo.png"
    # What the form would not offer is refused with what it would, and nothing is filed.
    for bad, said in ((dict(team="Bookkeeping"), "not a team that takes tickets"), (dict(topic="Coffee"), "is not one of"),
                      (dict(type="party"), "not a kind of ticket"), (dict(property="GS Hidden"), "No property you can pick"),
                      (dict(unit="B12"), "needs its property")):
        err, why = _tool(hdr, "file_ticket", subject="x", description="y", **bad)
        assert err and said in why, (bad, why)
    assert _count(m.TaskTicket) == 1
    # A reply carries a picture the same way.
    forgotten.clear()
    pv = _tool(hdr, "reply_to_ticket", ticket_id=done["id"], text="Still jammed", pictures=[PIC])[1]
    assert "gate-photo.png" in pv["wouldDo"]
    err, sent = _tool(hdr, "reply_to_ticket", ticket_id=done["id"], text="Still jammed", pictures=[PIC], confirm=pv["confirm"])
    assert not err and "1 picture attached" in sent["summary"] and forgotten == [PIC]
    assert _count(m.TaskAttachment, task_id=done["id"]) == 2


def test_a_note_of_ones_own_takes_more_words_and_my_day_gives_a_task_back():
    hdr = _hdr()
    note = _tool(hdr, "create_note", title="Call notes", text="First")[1]
    err, out = _tool(hdr, "add_to_note", id=note["id"], text="Second <script>x</script>")
    assert not err and "Call notes" in out["summary"]
    with database.SessionLocal() as db:
        n = db.get(m.NexusNote, note["id"])
        assert n.body == "<p>First</p><p>Second &lt;script&gt;x&lt;/script&gt;</p>" and n.rev == 2
    assert _tool(_hdr(BO), "add_to_note", id=note["id"], text="Mine now")[0]        # not Bo's note: not there for him
    _add(_task("t1", code="TASK-12"))
    assert not _tool(hdr, "add_to_my_day", task_id="t1")[0]
    err, off = _tool(hdr, "remove_from_my_day", task_id="TASK-12")
    assert not err and off["id"] == "t1"
    with database.SessionLocal() as db:
        assert db.get(m.Task, "t1") is not None and not db.get(m.Task, "t1").completed


# ── 12/26/2026, round four: deeper edits - a checklist, a move, a section, a ticket's status ──
def test_a_checklist_is_added_to_ticked_and_taken_back_on_ones_own_task():
    _add(_task(), _task("t2", title="Theirs", assignee_email=BO, assignee_emails=[BO], created_by=BO))
    hdr = _hdr()
    err, out = _tool(hdr, "add_checklist_items", task_id="t1", items=["Order the motor", "Call the vendor"])
    assert not err and out["done"] and len(out["items"]) == 2, out
    got = _tool(hdr, "get_task", id="t1")[1]
    assert [(c["title"], c["done"]) for c in got["checklist"]] == [("Order the motor", False), ("Call the vendor", False)]
    assert (got["checklistDone"], got["checklistTotal"]) == (0, 2) and got["open"].endswith("task=t1")
    assert not _tool(hdr, "tick_checklist_item", task_id="t1", item="call vendor")[0]            # by its words, any order
    assert [c["done"] for c in _tool(hdr, "get_task", id="t1")[1]["checklist"]] == [False, True]
    assert "already ticked" in _tool(hdr, "tick_checklist_item", task_id="t1", item="Call the vendor")[1]["summary"]
    _tool(hdr, "undo_last")                                                                       # the tick comes back off
    assert [c["done"] for c in _tool(hdr, "get_task", id="t1")[1]["checklist"]] == [False, False]
    err, text = _tool(hdr, "tick_checklist_item", task_id="t1", item="the")                       # two lines fit: neither is ticked
    assert err and "More than one line" in text
    err, text = _tool(hdr, "tick_checklist_item", task_id="t1", item="Paint it")
    assert err and "Order the motor" in text                                                      # says what is there
    assert _tool(hdr, "add_checklist_items", task_id="t2", items=["x"])[0] is True                # not their own task
    assert _count(m.TaskChecklistItem, task_id="t2") == 0


def test_a_task_moves_to_a_project_and_a_section_by_name_and_undo_puts_it_back():
    _add(m.TaskProject(id="p1", name="Fairfield", owner_email=ANA),
         m.TaskProject(id="p2", name="Temecula", owner_email=ANA),
         m.TaskSection(id="s1", project_id="p2", name="This Week"), m.TaskSection(id="s2", project_id="p2", name="Later"),
         _task(project_id="p1"))
    hdr = _hdr()
    err, text = _tool(hdr, "update_task", id="t1", section="This Week")
    assert err and "not a section of that project" in text                                        # Fairfield has none
    ask = dict(id="t1", project="temecula", section="this week")
    pv = _tool(hdr, "update_task", **ask)[1]
    assert "project: Fairfield -> Temecula" in pv["wouldDo"] and "section: none -> This Week" in pv["wouldDo"], pv["wouldDo"]
    assert not _tool(hdr, "update_task", **ask, confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        assert (db.get(m.Task, "t1").project_id, db.get(m.Task, "t1").section_id) == ("p2", "s1")
    got = _tool(hdr, "get_task", id="t1")[1]
    assert (got["project"], got["section"]) == ("Temecula", "This Week")
    err, text = _tool(hdr, "update_task", id="t1", section="Someday")
    assert err and "Later, This Week" in text                                                     # names the sections it has
    pv = _tool(hdr, "update_task", id="t1", section="Later")[1]
    assert "told as usual" not in pv["wouldDo"]                                                   # filing it tells nobody
    assert not _tool(hdr, "update_task", id="t1", section="Later", confirm=pv["confirm"])[0]
    _tool(hdr, "undo_last")
    with database.SessionLocal() as db:
        assert db.get(m.Task, "t1").section_id == "s1"


def test_a_ticket_is_resolved_with_what_fixed_it_and_its_requester_confirms_with_a_rating(explicit):
    _add(_ticket(requester_email=BO, assignee_email=ANA, status="in_progress"))
    desk = _desk()
    err, text = _tool(desk, "update_ticket", id="k1", status="resolved")
    assert err and "what was done to fix it" in text                                              # the save's own rule, asked first
    assert _tool(desk, "update_ticket", id="k1", status="finished")[0] is True                    # not a status
    ask = dict(id="k1", status="resolved", resolution="Reset the permissions on the shared drive.", priority="high")
    pv = _tool(desk, "update_ticket", **ask)[1]
    for words in ("status: in progress -> resolved", "priority: medium -> high", "Reset the permissions", "Nexus tells bo X"):
        assert words in pv["wouldDo"], pv["wouldDo"]
    assert _row()[2] == "in_progress"
    assert not _tool(desk, "update_ticket", **ask, confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        t = db.get(m.TaskTicket, "k1")
        assert (t.status, t.priority) == ("resolved", "high") and t.resolution_note.startswith("Reset the permissions")
    bo = _hdr(BO)                                                                                 # who raised it: confirm or reopen
    err, text = _tool(bo, "update_ticket", id="k1", status="in_progress")
    assert err and "the desk's to make" in text
    err, text = _tool(bo, "update_ticket", id="k1", status="closed")
    assert err and "1 to 5 stars" in text
    pv = _tool(bo, "update_ticket", id="k1", status="closed", rating=5)[1]
    assert not _tool(bo, "update_ticket", id="k1", status="closed", rating=5, confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        assert (db.get(m.TaskTicket, "k1").status, db.get(m.TaskTicket, "k1").csat_rating) == ("closed", 5)
    err, text = _tool(bo, "update_ticket", id="k1", status="reopened")
    assert err and "file a new ticket" in text


def test_whoever_raised_a_ticket_may_resolve_their_own(explicit):
    _add(_ticket(requester_email=ANA, assignee_email=BO, status="in_progress"))
    hdr = _hdr()
    assert _tool(hdr, "update_ticket", id="k1", priority="urgent")[0] is True                     # being worked: not theirs to edit
    pv = _tool(hdr, "update_ticket", id="k1", status="resolved")[1]                               # "a colleague helped me"
    assert not _tool(hdr, "update_ticket", id="k1", status="resolved", confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        t = db.get(m.TaskTicket, "k1")
        assert t.status == "resolved" and "Resolved by the requester" in t.resolution_note


def test_every_answer_says_where_it_came_from():
    _add(_task())
    hdr = _hdr()
    for name, args, place in (("whoami", {}, "My Profile"), ("my_work", {}, "Dashboard > My Work"),
                              ("search_tasks", {"query": "gate"}, "Tasks"), ("get_task", {"id": "t1"}, "Tasks")):
        err, out = _tool(hdr, name, **args)
        assert not err and out["source"]["nexus"] == place and out["source"]["readAt"].endswith("Z"), (name, out)
    assert _tool(hdr, "search_tasks", query="gate")[1]["tasks"][0]["open"].endswith("/tasks/mine?task=t1")
    assert "source" not in _tool(hdr, "update_task", id="t1", priority="high")[1]                 # a preview is not an answer


# ── What the review of 12/28/2026 found ──────────────────────────────────────
def _broken(*a, **k):
    raise RuntimeError("storage timed out")


def test_a_reply_whose_picture_fails_is_sent_once(monkeypatch):
    """The reply is out before its picture is stored. It used to read as failed, and the second try sent it again."""
    _pictures(monkeypatch, [])
    _add(m.TaskTicket(id="k1", code="000081", subject="Gate", requester_email=ANA, assignee_email=BO, status="open", created_at="2026-01-01"))
    import task_files
    monkeypatch.setattr(task_files, "data_url_to_storage", _broken)
    hdr, args = _hdr(), dict(ticket_id="k1", text="On it", pictures=[PIC])
    code = _tool(hdr, "reply_to_ticket", **args)[1]["confirm"]
    err, done = _tool(hdr, "reply_to_ticket", **args, confirm=code)
    assert not err and "1 could not be stored" in done["summary"], done
    err, again = _tool(hdr, "reply_to_ticket", **args, confirm=code)
    assert err and "already used" in again and _count(m.TaskComment, task_id="k1") == 1
    args = dict(subject="Gate", description="Stuck", pictures=[PIC])
    code = _tool(hdr, "file_ticket", **args)[1]["confirm"]
    assert "1 could not be stored" in _tool(hdr, "file_ticket", **args, confirm=code)[1]["summary"] and _count(m.TaskTicket) == 2


def test_a_change_that_was_made_is_never_said_to_have_failed(monkeypatch):
    _add(m.TaskTicket(id="k1", code="000081", subject="Gate", requester_email=ANA, assignee_email=BO, status="open", created_at="2026-01-01"))
    monkeypatch.setattr(W.P, "forget", _broken)                                     # anything at all after the change
    hdr, args = _hdr(), dict(ticket_id="k1", text="On it")
    code = _tool(hdr, "reply_to_ticket", **args)[1]["confirm"]
    err, done = _tool(hdr, "reply_to_ticket", **args, confirm=code)
    assert not err and done["done"] and "do not make it again" in done["summary"]
    assert _tool(hdr, "reply_to_ticket", **args, confirm=code)[0] and _count(m.TaskComment, task_id="k1") == 1


def test_a_task_comment_whose_picture_fails_stands_and_can_be_taken_back(monkeypatch):
    _pictures(monkeypatch, [])
    import routers.tasks as tasks_router
    monkeypatch.setattr(tasks_router, "add_attachment", _broken)
    _add(_task())
    err, done = _tool(_hdr(), "add_task_comment", task_id="t1", text="See", pictures=[PIC])
    assert not err and "1 could not be attached" in done["summary"] and _count(m.TaskComment) == 1
    assert "comment removed" in _tool(_hdr(), "undo_last")[1]["summary"] and _count(m.TaskComment) == 0


def test_a_change_never_writes_over_somebody_elses_edit():
    _add(_task(description="<p>Old</p>"))
    hdr = _hdr()

    def bo_writes(text):
        with database.SessionLocal() as db:
            db.query(m.Task).filter_by(id="t1").update({"description": text})
            db.commit()

    def now():
        with database.SessionLocal() as db:
            return db.get(m.Task, "t1").description
    pv = _tool(hdr, "update_task", id="t1", description="Mine")[1]
    bo_writes("<p>Bo's long brief</p>")
    err, new = _tool(hdr, "update_task", id="t1", description="Mine", confirm=pv["confirm"])
    assert not err and new["preview"] and "Somebody changed this task" in new["note"] and "Bo's long brief" in new["wouldDo"]
    assert now() == "<p>Bo's long brief</p>"
    assert _tool(hdr, "update_task", id="t1", description="Mine", confirm=new["confirm"])[1]["done"] and "Mine" in now()
    bo_writes("<p>Bo again</p>")                                                    # and undo leaves a later edit alone
    err, why = _tool(hdr, "undo_last")
    assert err and "changed that task since" in why and now() == "<p>Bo again</p>"


def test_a_ticket_changed_meanwhile_is_previewed_again(explicit):
    _add(m.TaskTicket(id="k1", code="41", subject="Jam", requester_email=ANA, status="open", priority="low", created_at="2026-01-01"))
    hdr = _hdr()
    pv = _tool(hdr, "update_ticket", id="k1", priority="high")[1]
    with database.SessionLocal() as db:
        db.query(m.TaskTicket).update({"priority": "urgent"})
        db.commit()
    new = _tool(hdr, "update_ticket", id="k1", priority="high", confirm=pv["confirm"])[1]
    assert new["preview"] and "priority: urgent -> high" in new["wouldDo"]
    assert _tool(hdr, "update_ticket", id="k1", priority="high", confirm=new["confirm"])[1]["done"]


def test_a_project_is_named_by_its_name_and_a_wrong_one_is_refused():
    _add(m.TaskProject(id="p1", name="Marketing", owner_email=ANA, created_at="2026-01-01"))
    hdr = _hdr()
    err, done = _tool(hdr, "create_my_task", title="Order signs", project_id="marketing", due_on="2027-01-04")
    assert not err and "in Marketing, due 01/04/2027" in done["summary"]
    assert _count(m.Task, project_id="p1") == 1
    for tool, args in (("create_my_task", {}), ("create_task", {"assignee_emails": [BO]})):
        err, why = _tool(hdr, tool, title="x", project_id="Nowhere", **args)
        assert err and "No project of yours" in why
    assert _tool(hdr, "import_tasks", rows=[{"title": "z"}], project_id="Nowhere")[0] and _count(m.Task) == 1
    assert "to the project Marketing" in _tool(hdr, "import_tasks", rows=[{"title": "z"}], project="Marketing")[1]["wouldDo"]
