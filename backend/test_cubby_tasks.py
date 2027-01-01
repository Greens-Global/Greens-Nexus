"""Cubby tasks <-> Nexus Tasks (cubby_tasks.py, Neil, Oct 30 2026). Cubby's
API, its warehouse and the Manager-key write are all faked - nothing here
calls out. Runs on the throwaway SQLite conftest gives the run. Run alone:
python -m pytest test_cubby_tasks.py"""
import json
from datetime import date, datetime, timezone

import pytest
from fastapi import BackgroundTasks

import cubby
import cubby_tasks
import cubby_warehouse
import job_switch
import models
import ops_cubby_push
import task_notify
from database import SessionLocal
from routers.task_util import gen_id, now_iso, task_assignees
from routers.tasks import TaskUpdate, update_task

# The real warehouse readers, kept before the World fixture swaps in fakes.
REAL_TASK_ROWS, REAL_MANAGER_ROWS, REAL_NOTE_ROWS = (cubby_warehouse.task_rows, cubby_warehouse.manager_rows,
                                                    cubby_warehouse.note_rows)
OWNER = "valinda@greensstorage.com"      # the facility project's owner - tasks are created as them
AMY = "amy@greensstorage.com"
SAGAR = "sagar@greensglobal.com"
SM = "store.manager@greensstorage.com"   # the facility's store manager (Settings)
ADMIN = {"email": "admin@greensglobal.com", "level": 4, "role": "administrator"}
OWNER_USER = {"email": OWNER, "level": 3, "role": "manager"}
FAC = "fac_a"
STAFF = [{"manager_id": "m1", "manager_name": "Amy Bolanos", "manager_email": AMY},
         {"manager_id": "m2", "manager_name": "Sagar Shoundik", "manager_email": SAGAR},
         {"manager_id": "m3", "manager_name": "Greens Storage - API", "manager_email": "neil@greensglobal.com"}]

TABLES = (models.Task, models.TaskProject, models.TaskActivity, models.CubbyTaskLink, models.CubbyTask,
          models.CubbyFacility, models.CubbyUnit, models.CubbyRental, models.CubbyCustomer, models.NexusEmployee, models.NexusRole, models.NexusSetting,
          models.NexusNotification, models.TaskComment, models.TaskNotification)


def _note(nid, tid, message, who="Sagar Shoundik", at="2026-11-01T08:00:00"):
    return {"id": nid, "manager_note_id_int": int(nid), "task_id": tid, "message": message,
            "manager_name": who, "manager_id": "m2", "created_at": at}


def _comments(task_id):
    db = SessionLocal()
    try:
        return [(c.author_email, c.body) for c in db.query(models.TaskComment)
                .filter(models.TaskComment.task_id == task_id).order_by(models.TaskComment.created_at).all()]
    finally:
        db.close()


def _bells(email):
    db = SessionLocal()
    try:
        return [n.title for n in db.query(models.TaskNotification)
                .filter(models.TaskNotification.for_email == email).all()]
    finally:
        db.close()


def _api_task(tid, title, due="2026-11-07", unit="u1", updated="2026-10-30T08:54:16Z", desc=""):
    return {"id": tid, "title": title, "description": desc, "dueDate": due, "status": "OPEN", "facilityId": FAC,
            "customerId": "cust_1", "unitId": unit, "createdAt": "2026-10-30T08:54:16Z", "updatedAt": updated}


def _wh_task(tid, title, people=(), groups=(), auto=False, status="OPEN", created_by="Ashley Vizcarra"):
    return {"task_id": tid, "facility_id": FAC, "status": status, "task_title": title, "due_date": "2026-11-07",
            "schedule": None, "assigned_managers": list(people), "assigned_manager_groups": list(groups),
            "created_by": None if auto else created_by, "contact_id": None, "unit_id": "u1",
            "is_workflow_generated": auto, "created_at": "2026-10-30T08:54:16", "updated_at": "2026-10-30T08:54:16"}


class World:
    def __init__(self, monkeypatch):
        self.api_open = {}        # Cubby's open list, as cubby_sync saved it: tid -> API row
        self.api_status = {}      # what tasks/search answers for a task no longer open
        self.wh = {}              # warehouse rows by tid
        self.notes = []           # warehouse manager_notes rows on tasks
        self.events = []          # Cubby's event log: task status changes
        self.events_asked = 0
        self.writes = []          # tasks/update bodies sent to Cubby
        self.write_ok = True
        monkeypatch.setattr(cubby_warehouse, "configured", lambda: True)
        monkeypatch.setattr(cubby_warehouse, "task_rows", lambda since: list(self.wh.values()))
        monkeypatch.setattr(cubby_warehouse, "manager_rows", lambda: list(STAFF))
        monkeypatch.setattr(cubby_warehouse, "note_rows", lambda since: list(self.notes))
        monkeypatch.setattr(cubby_warehouse, "status_events", self._events)
        self.team_steps, self.team_members = [], []      # Cubby's automations and team rosters
        monkeypatch.setattr(cubby_warehouse, "team_steps", lambda: list(self.team_steps))
        monkeypatch.setattr(cubby_warehouse, "team_member_rows", self._members)
        monkeypatch.setattr(cubby, "_post", self._post)
        monkeypatch.setattr(job_switch, "off", lambda key: False)
        monkeypatch.setattr(task_notify, "notify_task_event", lambda *a, **k: None)
        monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "manager-key")
        monkeypatch.setattr(ops_cubby_push.httpx, "post", self._http_post)

    def _members(self):
        if isinstance(self.team_members, Exception):
            raise self.team_members
        return list(self.team_members)

    def _events(self, since):
        self.events_asked += 1
        return list(self.events)

    def _post(self, path, where):
        assert path == "tasks/search" and "taskId" in where
        st = self.api_status.get(where["taskId"])
        return {"tasks": [{"id": where["taskId"], "status": st}]} if st else {"tasks": []}

    def _http_post(self, url, json=None, headers=None, timeout=None):
        assert url.endswith("/tasks/update") and headers["Authorization"] == "Bearer manager-key"
        self.writes.append(dict(json))

        class R:
            status_code = 200 if self.write_ok else 500

            def json(_):
                return {"data": {"taskId": json["taskId"]}} if self.write_ok else {"errors": ["boom"]}
        return R()

    def save_open(self):
        """Replace the cubby_tasks rows the way cubby_sync does."""
        db = SessionLocal()
        try:
            db.query(models.CubbyTask).filter(models.CubbyTask.facility_id == FAC).delete()
            for tid, row in self.api_open.items():
                db.add(models.CubbyTask(id=f"{FAC}:{tid}", facility_id=FAC, task_id=tid, unit_id=row["unitId"],
                                        due_date=row["dueDate"], data=row))
            db.commit()
        finally:
            db.close()

    def sync(self):
        self.save_open()
        return cubby_tasks.after_sync([FAC])


@pytest.fixture
def world(monkeypatch):
    db = SessionLocal()
    try:
        for t in TABLES:
            db.query(t).delete()
        for who in (OWNER, AMY, SAGAR, SM, ADMIN["email"]):
            db.add(models.NexusEmployee(id=gen_id(), work_email=who, first_name=who.split("@")[0], status="active"))
        db.add(models.NexusRole(email=OWNER, role="manager"))
        db.add(models.NexusRole(email=ADMIN["email"], role="administrator"))
        db.add(models.CubbyFacility(facility_id=FAC, name="Greens Storage Temecula", enabled=True,
                                    data={"internalName": "01 - GS Temecula"}))
        db.add(models.CubbyFacility(facility_id="fac_b", name="Greens Storage Valley Center", enabled=True))
        db.add(models.CubbyUnit(id=f"{FAC}:u1", facility_id=FAC, unit_id="u1", unit_name="A014"))
        p = models.TaskProject(id="proj_temecula", name="GS Temecula Operations", access_level="org",
                               owner_email=OWNER, member_emails=[], created_at=now_iso(), modified_at=now_iso())
        db.add(p)
        db.commit()
        cubby_tasks.save(db, {"on": True, "projects": {FAC: p.id}, "managers": {FAC: SM}}, ADMIN)
    finally:
        db.close()
    import auth
    auth.invalidate_role_cache()
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)   # as production
    return World(monkeypatch)


def _tasks():
    db = SessionLocal()
    try:
        return {t.cubby_task_id: t for t in db.query(models.Task).all()}
    finally:
        db.close()


def _link(tid):
    db = SessionLocal()
    try:
        return db.query(models.CubbyTaskLink).filter(models.CubbyTaskLink.task_id == tid).first()
    finally:
        db.close()


def _history(task_id):
    db = SessionLocal()
    try:
        t = db.query(models.Task).filter(models.Task.id == task_id).first()
        rows = db.query(models.TaskActivity).filter(models.TaskActivity.id.in_(t.activity_ids or [])).all()
        return [r.detail for r in rows]
    finally:
        db.close()


# ── Cubby -> Nexus ───────────────────────────────────────────────────────────

def test_open_cubby_tasks_become_nexus_tasks_in_the_facility_project(world):
    world.api_open = {"task_1": _api_task("task_1", "Sample Task for Nexus Test", desc="Check unit A014"),
                      "task_2": _api_task("task_2", "30th - Final Collection Call")}
    world.wh = {"task_1": _wh_task("task_1", "Sample Task for Nexus Test", people=["Amy Bolanos"]),
                "task_2": _wh_task("task_2", "30th - Final Collection Call", groups=["Operations"], auto=True)}
    s = world.sync()
    assert s["status"] == "ok" and s["created"] == 2 and s["errors"] == []
    tasks = _tasks()
    manual, auto = tasks["task_1"], tasks["task_2"]
    assert manual.project_id == "proj_temecula" and task_assignees(manual) == [AMY]
    assert manual.due_on == "2026-11-07" and manual.description == "Check unit A014"
    # Never the run-as owner: a creator Nexus does not know is Cubby itself.
    assert manual.created_by == cubby_tasks.CUBBY_ACTOR and "Cubby" in manual.tags
    assert OWNER not in (manual.follower_emails or [])
    # The group's: the facility's store manager (Neil, 12/09/2026).
    assert auto.project_id == "proj_temecula" and task_assignees(auto) == [SM]
    assert auto.created_by == cubby_tasks.CUBBY_ACTOR
    assert "Automated" in auto.tags
    link = _link("task_1")
    assert link.nexus_task_id == manual.id and link.unit_name == "A014" and link.assigned_names == ["Amy Bolanos"]
    assert _link("task_2").group_names == ["Operations"] and _link("task_2").workflow_generated is True
    hist = _history(manual.id)
    assert any("Imported from Cubby (Greens Storage Temecula, unit A014) - created in Cubby by Ashley Vizcarra" in h
               for h in hist)
    # Running again imports nothing twice.
    s2 = world.sync()
    assert s2["created"] == 0 and len(_tasks()) == 2


def test_a_facility_with_no_project_is_skipped_and_counted(world):
    row = _api_task("task_b", "Move-out")
    row["facilityId"] = "fac_b"
    db = SessionLocal()
    try:
        db.add(models.CubbyTask(id="fac_b:task_b", facility_id="fac_b", task_id="task_b", data=row))
        db.commit()
    finally:
        db.close()
    s = cubby_tasks.after_sync([FAC, "fac_b"])
    assert s["unmapped"] == {"fac_b": 1} and _tasks() == {}


def test_an_assignee_without_a_nexus_account_is_noted_never_dropped(world):
    world.api_open = {"task_3": _api_task("task_3", "Add Senior Discount")}
    world.wh = {"task_3": _wh_task("task_3", "Add Senior Discount", people=["Vicki Hale", "Amy Bolanos"])}
    s = world.sync()
    assert s["unmatchedPeople"] == {"Vicki Hale": 1}
    t = _tasks()["task_3"]
    assert task_assignees(t) == [AMY]
    assert any("assigned in Cubby to Vicki Hale, who has no Nexus account" in h for h in _history(t.id))


def test_completed_or_archived_in_cubby_closes_the_nexus_task(world):
    world.api_open = {"task_4": _api_task("task_4", "Enroll Tenant in Protection Plan"),
                      "task_5": _api_task("task_5", "Remind Tenant of POI Obligation")}
    world.wh = {"task_4": _wh_task("task_4", "Enroll Tenant in Protection Plan", groups=["Operations"], auto=True),
                "task_5": _wh_task("task_5", "Remind Tenant of POI Obligation", groups=["Operations"], auto=True)}
    world.sync()
    # Both leave Cubby's open list: one completed (the warehouse says so), one
    # archived (the warehouse is behind, so Cubby's API is asked).
    world.api_open = {}
    world.wh["task_4"]["status"] = "COMPLETED"
    world.api_status["task_5"] = "ARCHIVED"
    s = world.sync()
    assert s["completedFromCubby"] == 2 and s["errors"] == []
    tasks = _tasks()
    assert tasks["task_4"].completed is True and tasks["task_4"].status == "completed"
    assert tasks["task_5"].completed is True
    assert _link("task_4").status == "COMPLETED" and _link("task_5").status == "ARCHIVED"
    assert any("Completed - completed in Cubby" in h for h in _history(tasks["task_4"].id))
    assert any("archived in Cubby (dismissed, not done)" in h for h in _history(tasks["task_5"].id))
    # Nothing was sent to Cubby: Cubby did this.
    assert world.writes == [] and _link("task_4").push_status == ""


def test_reopened_in_cubby_reopens_the_nexus_task(world):
    world.api_open = {"task_6": _api_task("task_6", "No lock on unit yet")}
    world.wh = {"task_6": _wh_task("task_6", "No lock on unit yet", people=["Amy Bolanos"])}
    world.sync()
    world.api_open = {}
    world.wh["task_6"]["status"] = "COMPLETED"
    world.sync()
    assert _tasks()["task_6"].completed is True
    world.api_open = {"task_6": _api_task("task_6", "No lock on unit yet")}
    world.wh["task_6"]["status"] = "OPEN"
    s = world.sync()
    assert s["reopenedFromCubby"] == 1
    assert _tasks()["task_6"].completed is False and _link("task_6").status == "OPEN"


def test_cubbys_own_fields_follow_cubby_and_nexus_edits_stand(world):
    world.api_open = {"task_7": _api_task("task_7", "Move TNT out")}
    world.wh = {"task_7": _wh_task("task_7", "Move TNT out", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_7"]
    # Edited in Nexus; Cubby unchanged (same updatedAt): the Nexus title stands.
    db = SessionLocal()
    try:
        update_task(t.id, TaskUpdate(title="Move tenant out - call first"), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    world.sync()
    assert _tasks()["task_7"].title == "Move tenant out - call first"
    # Cubby changed it: Cubby's title and date win.
    world.api_open["task_7"] = _api_task("task_7", "Move TNT out TODAY", due="2026-11-01", updated="2026-10-31T10:00:00Z")
    s = world.sync()
    assert s["updated"] == 1
    t = _tasks()["task_7"]
    assert t.title == "Move TNT out TODAY - A014" and t.due_on == "2026-11-01"
    assert any("Updated from Cubby: title, due date" in h for h in _history(t.id))


def test_assignment_follows_cubby_while_people_added_in_nexus_stay(world):
    world.api_open = {"task_8": _api_task("task_8", "Make sure Auto pay goes through")}
    world.wh = {"task_8": _wh_task("task_8", "Make sure Auto pay goes through", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_8"]
    db = SessionLocal()
    try:   # a manager adds themselves in Nexus
        update_task(t.id, TaskUpdate(assignee_emails=[AMY, OWNER]), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    world.wh["task_8"]["assigned_managers"] = ["Sagar Shoundik"]        # Cubby: Amy off, Sagar on
    s = world.sync()
    assert s["reassigned"] == 1
    assert sorted(task_assignees(_tasks()["task_8"])) == sorted([OWNER, SAGAR])
    assert _link("task_8").assignee_snapshot == [SAGAR]


def test_switch_off_syncs_nothing(world):
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"on": False}, ADMIN)
    finally:
        db.close()
    world.api_open = {"task_9": _api_task("task_9", "Sweep aisle B")}
    assert world.sync() == {"status": "off"} and _tasks() == {}


def test_settings_refuse_a_project_that_does_not_exist(world):
    db = SessionLocal()
    try:
        with pytest.raises(ValueError):
            cubby_tasks.save(db, {"projects": {FAC: "proj_nope"}}, ADMIN)
        cfg = cubby_tasks.settings(db)
        assert cfg["projects"] == {FAC: "proj_temecula"} and cfg["updatedBy"] == ADMIN["email"]
        audit = db.query(models.AuditLog).filter(models.AuditLog.action == cubby_tasks.AUDIT_ACTION).all()
        assert audit and json.loads(audit[-1].details)["on"] == {"from": False, "to": True}
    finally:
        db.close()


# ── Nexus -> Cubby ───────────────────────────────────────────────────────────

def test_completed_in_nexus_is_queued_and_sent_only_behind_the_switch(world):
    world.api_open = {"task_10": _api_task("task_10", "Merch fulfillment needed for unit B157")}
    world.wh = {"task_10": _wh_task("task_10", "Merch fulfillment needed for unit B157", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_10"]
    db = SessionLocal()
    try:
        update_task(t.id, TaskUpdate(completed=True), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    link = _link("task_10")
    assert link.push_status == "COMPLETED" and link.status == "OPEN"
    # The switch is off (the default): it waits, nothing leaves the server.
    assert cubby_tasks.push_pending() == {"status": "waiting", "sent": 0} and world.writes == []
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"closeInCubby": True}, ADMIN)
    finally:
        db.close()
    assert cubby_tasks.push_pending()["sent"] == 1
    assert world.writes == [{"taskId": "task_10", "status": "COMPLETED"}]
    link = _link("task_10")
    assert link.status == "COMPLETED" and link.push_status == "" and link.pushed_at
    assert any("Completed in Cubby" in h for h in _history(t.id))
    # Cubby then drops it from the open list: that is our own completion, not news.
    world.api_open = {}
    world.wh["task_10"]["status"] = "COMPLETED"
    s = world.sync()
    assert s["completedFromCubby"] == 0 and s["errors"] == []
    # Reopened in Nexus -> reopened in Cubby.
    db = SessionLocal()
    try:
        update_task(t.id, TaskUpdate(completed=False), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    assert _link("task_10").push_status == "OPEN"
    cubby_tasks.push_pending()
    assert world.writes[-1] == {"taskId": "task_10", "status": "OPEN"} and _link("task_10").status == "OPEN"


def test_a_refused_push_is_retried_and_its_error_shown(world):
    world.api_open = {"task_11": _api_task("task_11", "B306 mislocked")}
    world.wh = {"task_11": _wh_task("task_11", "B306 mislocked", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_11"]
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"closeInCubby": True}, ADMIN)
        update_task(t.id, TaskUpdate(completed=True), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    world.write_ok = False
    r = cubby_tasks.push_pending()
    assert r["failed"] == 1 and r["sent"] == 0
    link = _link("task_11")
    assert link.push_status == "COMPLETED" and link.push_attempts == 1 and "boom" in link.push_error
    world.write_ok = True
    assert cubby_tasks.push_pending()["sent"] == 1 and _link("task_11").push_error == ""


def test_a_push_with_no_answer_is_read_before_it_is_sent_again(world):
    _one(world, "task_p")
    _close_switch()
    _edit(_tasks()["task_p"].id, completed=True)
    world.write_ok = False
    assert cubby_tasks.push_pending()["failed"] == 1
    world.write_ok, world.api_status = True, {"task_p": "COMPLETED"}       # it had landed after all
    assert cubby_tasks.push_pending()["sent"] == 1
    assert len(world.writes) == 1 and _link("task_p").status == "COMPLETED"


def _close_switch(on=True):
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"closeInCubby": on}, ADMIN)
    finally:
        db.close()


def test_a_task_finished_here_is_not_reopened_from_an_old_list(world):
    _one(world, "task_p")
    t = _tasks()["task_p"]
    _close_switch()
    _edit(t.id, completed=True)
    assert cubby_tasks.push_pending()["sent"] == 1
    # Sync Now reuses the list Cubby gave before the push: the task is still on it.
    world.api_status = {"task_p": "COMPLETED"}
    s = cubby_tasks.after_sync(None, trigger="manual")
    assert s["reopenedFromCubby"] == 0 and s["errors"] == []
    assert _tasks()["task_p"].completed and _link("task_p").status == "COMPLETED"
    # Cubby really says open again: reopened there.
    world.api_status = {"task_p": "OPEN"}
    assert cubby_tasks.after_sync(None, trigger="manual")["reopenedFromCubby"] == 1
    assert not _tasks()["task_p"].completed and _link("task_p").status == "OPEN"


def test_a_task_reopened_here_is_not_closed_from_an_old_warehouse_row(world):
    _one(world, "task_p")
    t = _tasks()["task_p"]
    _close_switch()
    for done in (True, False):
        _edit(t.id, completed=done)
        cubby_tasks.push_pending()
    world.api_open, world.api_status = {}, {"task_p": "OPEN"}       # neither has caught up with the reopening
    world.wh["task_p"]["status"] = "COMPLETED"
    assert world.sync()["completedFromCubby"] == 0
    assert not _tasks()["task_p"].completed


def test_a_tick_taken_back_before_it_was_sent_never_reopens_cubby(world):
    for tid in ("task_p", "task_q"):
        world.api_open[tid] = _api_task(tid, "Check the gate")
        world.wh[tid] = _wh_task(tid, "Check the gate", people=["Amy Bolanos"])
    world.sync()
    for tid in ("task_p", "task_q"):
        for done in (True, False):
            _edit(_tasks()[tid].id, completed=done)
        assert _link(tid).push_status == "OPEN"
    # Staff close one of them in Cubby while the switch is off; Cubby still lists the other.
    del world.api_open["task_p"]
    world.wh["task_p"]["status"] = "COMPLETED"
    world.sync()
    assert _tasks()["task_p"].completed and _link("task_p").push_status == "" == _link("task_q").push_status
    _close_switch()
    assert cubby_tasks.push_pending()["sent"] == 0 and world.writes == []
    # ... and inside one minute, before any sync saw it.
    for done in (True, False):
        _edit(_tasks()["task_q"].id, completed=done)
    assert cubby_tasks.push_pending() == {"status": "ok", "sent": 0, "failed": 0}
    assert world.writes == [] and _link("task_q").push_status == ""


def test_a_task_reopened_while_cubby_is_answering_is_still_sent(world, monkeypatch):
    _one(world, "task_p")
    t = _tasks()["task_p"]
    _close_switch()
    _edit(t.id, completed=True)
    real = ops_cubby_push.set_task_status

    def answers_slowly(db, tid, status, gate):
        monkeypatch.setattr(ops_cubby_push, "set_task_status", real)
        _edit(t.id, completed=False)
        return real(db, tid, status, gate)
    monkeypatch.setattr(ops_cubby_push, "set_task_status", answers_slowly)
    cubby_tasks.push_pending()
    link = _link("task_p")
    assert (link.status, link.push_status) == ("COMPLETED", "OPEN")
    cubby_tasks.push_pending()
    assert [w["status"] for w in world.writes] == ["COMPLETED", "OPEN"] and _link("task_p").push_status == ""


def test_a_value_cleared_in_cubby_is_cleared_here(world):
    world.api_open = {"task_c": _api_task("task_c", "Call back", desc="Ask for the key")}
    world.wh = {"task_c": _wh_task("task_c", "Call back", people=["Amy Bolanos"])}
    world.sync()
    world.api_open["task_c"] = {**_api_task("task_c", "Call back", due=None, desc=None), "updatedAt": "2026-10-31T10:00:00Z"}
    assert world.sync()["updated"] == 1
    t = _tasks()["task_c"]
    assert (t.due_on or "", t.description or "") == ("", "")
    # A date somebody gives it here afterwards stands: Cubby had none before either.
    _edit(t.id, due_on="2026-12-01")
    world.api_open["task_c"]["updatedAt"] = "2026-11-01T10:00:00Z"
    world.sync()
    assert _tasks()["task_c"].due_on == "2026-12-01"


def test_a_cubby_change_waits_for_somebody_to_act_as(world, monkeypatch):
    _one(world, "task_p")
    world.api_open["task_p"] = _api_task("task_p", "New name", due="2026-11-20", updated="2026-10-31T10:00:00Z")
    with monkeypatch.context() as m:
        m.setattr(cubby_tasks, "_run_as", lambda *a: None)
        assert world.sync()["noCreator"] == [FAC]
    assert world.sync()["updated"] == 1
    t = _tasks()["task_p"]
    assert (t.title, t.due_on) == ("New name - A014", "2026-11-20")


def test_a_completion_that_came_from_cubby_is_never_sent_back(world):
    world.api_open = {"task_12": _api_task("task_12", "D013 mislocked")}
    world.wh = {"task_12": _wh_task("task_12", "D013 mislocked", people=["Amy Bolanos"])}
    world.sync()
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"closeInCubby": True}, ADMIN)
    finally:
        db.close()
    world.api_open = {}
    world.wh["task_12"]["status"] = "COMPLETED"
    world.sync()
    assert _link("task_12").push_status == ""
    assert cubby_tasks.push_pending()["sent"] == 0 and world.writes == []


def test_overview_lists_what_settings_shows(world):
    world.api_open = {"task_13": _api_task("task_13", "Protection Plan Enrollment")}
    world.wh = {"task_13": _wh_task("task_13", "Protection Plan Enrollment", people=["Amy Bolanos"])}
    world.sync()
    db = SessionLocal()
    try:
        o = cubby_tasks.overview(db)
    finally:
        db.close()
    assert o["on"] is True and o["closeInCubby"] is False and o["projects"] == {FAC: "proj_temecula"}
    assert [f["id"] for f in o["facilities"]] == [FAC, "fac_b"]
    assert o["projectOptions"][0]["name"] == "GS Temecula Operations"
    assert o["linked"] == 1 and o["linkedOpen"] == 1 and o["pending"] == 0
    assert o["lastRun"]["created"] == 1 and o["warehouseConfigured"] is True
    db = SessionLocal()
    try:
        info = cubby_tasks.link_for_task(db, _tasks()["task_13"].id)
    finally:
        db.close()
    assert info["facilityName"] == "Greens Storage Temecula" and info["unitName"] == "A014"
    assert info["assignedNames"] == ["Amy Bolanos"] and info["automated"] is False
    assert info["url"] == "https://app.cubbystorage.com/tasks/all"   # Find in Cubby: no deep link exists


def test_a_task_filed_against_a_tenant_shows_their_unit_and_name(world):
    # Cubby files a move-out against the TENANT, not a unit (Sagar, 11/10/2026):
    # the unit comes from the rent roll, else the tenant's latest lease.
    db = SessionLocal()
    try:
        for uid, name, cid in (("u2", "B234", "cust_2"), ("u3", "B236", "cust_2"), ("u4", "C197", ""),
                               ("u5", "C001", "")):
            db.add(models.CubbyUnit(id=f"{FAC}:{uid}", facility_id=FAC, unit_id=uid, unit_name=name, customer_id=cid))
        for lid, uid, moved_in in (("l1", "u5", "2024-01-01"), ("l2", "u4", "2025-06-01")):
            db.add(models.CubbyRental(id=f"{FAC}:{lid}", facility_id=FAC, lease_id=lid, unit_id=uid,
                                      customer_id="cust_3", move_in_date=moved_in, move_out_date="2026-10-31"))
        db.add(models.CubbyCustomer(id=f"{FAC}:cust_2", facility_id=FAC, customer_id="cust_2", name="Pat Renter"))
        db.commit()
    finally:
        db.close()
    renting = {**_api_task("task_20", "Move TNT Out", unit=None), "customerId": "cust_2"}
    moved = _api_task("task_21", "Please make sure to move TNT out", unit=None)
    moved.pop("customerId")                                 # the API left it out; the warehouse has it
    world.api_open = {"task_20": renting, "task_21": moved}
    world.wh = {"task_20": {**_wh_task("task_20", "Move TNT Out"), "unit_id": None, "contact_id": "cust_2"},
                "task_21": {**_wh_task("task_21", "Please make sure to move TNT out"), "unit_id": None,
                            "contact_id": "cust_3"}}
    assert world.sync()["created"] == 2
    assert _link("task_20").unit_name == "B234, B236" and _link("task_21").unit_name == "C197"
    db = SessionLocal()
    try:
        info = cubby_tasks.link_for_task(db, _tasks()["task_20"].id)
    finally:
        db.close()
    assert info["unitName"] == "B234, B236" and info["tenantName"] == "Pat Renter"


# ── Notes, and what Cubby did is Cubby's (Sagar, 11/03/2026) ─────────────────

def test_a_note_typed_in_cubby_becomes_a_comment_once(world):
    world.api_open = {"task_20": _api_task("task_20", "Sample Task for Nexus Test")}
    world.wh = {"task_20": _wh_task("task_20", "Sample Task for Nexus Test", people=["Amy Bolanos"])}
    world.notes = [_note("501", "task_20", "Adding a note from Cubby", at="2026-11-01T08:00:00"),
                   _note("502", "task_other", "On some other task")]
    s = world.sync()
    t = _tasks()["task_20"]
    assert s["notes"] == 1
    assert _comments(t.id) == [(cubby_tasks.CUBBY_ACTOR, "[Cubby · Sagar Shoundik · 2026-11-01]\nAdding a note from Cubby")]
    assert _link("task_20").note_ids == ["501"]
    # The backfill (older than the link) told nobody; a note typed after the
    # link exists bells the task's people like any comment.
    assert "New Comment on a Task" not in _bells(AMY)
    world.notes.append(_note("503", "task_20", "Tenant called back", at="2099-01-01T00:00:00"))
    s = world.sync()
    assert s["notes"] == 1 and len(_comments(t.id)) == 2
    assert "New Comment on a Task" in _bells(AMY)
    # Again: nothing twice.
    assert world.sync()["notes"] == 0 and len(_comments(t.id)) == 2 and _link("task_20").note_ids == ["501", "503"]


def test_a_notes_problem_costs_nothing_else(world, monkeypatch):
    def boom(since):
        raise cubby_warehouse.WarehouseError("BigQuery did not answer (NotFound): manager_notes")
    monkeypatch.setattr(cubby_warehouse, "note_rows", boom)
    world.api_open = {"task_21": _api_task("task_21", "Sweep aisle B")}
    world.wh = {"task_21": _wh_task("task_21", "Sweep aisle B", people=["Amy Bolanos"])}
    s = world.sync()
    assert s["status"] == "ok" and s["created"] == 1 and s["notes"] == 0
    assert s["warehouse"] == "ok" and "manager_notes" in s["notesWarehouse"]
    assert task_assignees(_tasks()["task_21"]) == [AMY]


def test_the_owner_is_not_a_collaborator_and_the_date_is_cubbys(world):
    world.api_open = {"task_22": _api_task("task_22", "Test task from Cubby", due="2026-11-07")}
    world.wh = {"task_22": _wh_task("task_22", "Test task from Cubby", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_22"]
    assert OWNER not in [e.lower() for e in (t.follower_emails or [])]
    assert t.due_history[-1]["by"] == cubby_tasks.CUBBY_ACTOR and t.due_history[-1]["source"] == "cubby"
    assert not t.due_agreement      # Cubby's date: nobody is asked to confirm it
    # Cubby moves the date: still Cubby's move, never the owner's.
    world.api_open["task_22"] = _api_task("task_22", "Test task from Cubby", due="2026-11-06", updated="2026-11-03T13:54:00Z")
    world.sync()
    t = _tasks()["task_22"]
    assert t.due_on == "2026-11-06" and len(t.due_history) == 2
    assert t.due_history[-1] == {**t.due_history[-1], "from": "2026-11-07", "to": "2026-11-06",
                                 "by": cubby_tasks.CUBBY_ACTOR, "source": "cubby"} and "undo" not in t.due_history[-1]
    # Cubby moves it later: not an extension of anybody's.
    world.api_open["task_22"] = _api_task("task_22", "Test task from Cubby", due="2026-11-20", updated="2026-11-04T13:54:00Z")
    world.sync()
    t = _tasks()["task_22"]
    assert t.due_on == "2026-11-20" and not t.due_extension_count and not t.due_agreement
    # Cubby reassigns: the owner is still not subscribed by it...
    world.wh["task_22"]["assigned_managers"] = ["Sagar Shoundik"]
    world.sync()
    assert not _tasks()["task_22"].due_agreement
    assert OWNER not in [e.lower() for e in (_tasks()["task_22"].follower_emails or [])]
    # ...but an owner who chose to follow in Nexus stays.
    db = SessionLocal()
    try:
        update_task(t.id, TaskUpdate(follower_emails=[OWNER]), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()
    world.wh["task_22"]["assigned_managers"] = ["Amy Bolanos"]
    world.sync()
    assert OWNER in [e.lower() for e in (_tasks()["task_22"].follower_emails or [])]


# ── The warehouse query (prod, 11/03-11/05/2026) ─────────────────────────────
# BigQuery's tables differ from the Postgres mirror, and each guessed column
# only uncovered the next gap. The queries are built from the table's REAL
# columns and types (cubby_warehouse._columns).

def _warehouse_with(monkeypatch, tables: dict, rows: dict):
    """A configured warehouse whose tables have `tables[name] = {col: type}`;
    `_run` answers rows[name] and records each SQL."""
    monkeypatch.setenv("CUBBY_BQ_CREDENTIALS_JSON", '{"type": "service_account"}')
    monkeypatch.setattr(cubby_warehouse, "_columns_cache", {})
    monkeypatch.setattr(cubby_warehouse, "_missing", {})
    monkeypatch.setattr(cubby_warehouse, "_columns", lambda table: tables[table.rsplit(".", 1)[-1]])
    asked = []

    def run(sql, params):
        asked.append(sql)
        table = sql.split("FROM `", 1)[1].split("`", 1)[0].rsplit(".", 1)[-1]
        return rows.get(table, [])
    monkeypatch.setattr(cubby_warehouse, "_run", run)
    return asked


PROD_LIKE_TASKS = {"task_id": "STRING", "facility_id": "STRING", "status": "STRING", "title": "STRING",
                   "assignee": "STRING", "created_at": "DATETIME", "completed_at": "DATETIME"}   # no archived_at, no schedule


def test_tasks_are_read_with_only_the_columns_the_table_has(monkeypatch):
    asked = _warehouse_with(monkeypatch, {"tasks": PROD_LIKE_TASKS}, {"tasks": [
        {"task_id": "task_x", "status": "OPEN", "title": "Lock check", "assignee": ["user_TZnGWYd2Ndm"],
         "created_at": "2026-11-06T05:21:00", "completed_at": None}]})
    rows = cubby_warehouse.task_rows(None)
    sql = asked[0]
    assert "archived_at" not in sql and "schedule" not in sql
    assert "created_at >= DATETIME(@since)" in sql and "completed_at >= DATETIME(@since)" in sql
    assert rows[0]["assignee_ids"] == ["user_TZnGWYd2Ndm"] and rows[0]["task_title"] == "Lock check"
    assert rows[0]["updated_at"] == "2026-11-06T05:21:00"
    assert "tasks has no" in cubby_warehouse.missing_note() and "archived_at" in cubby_warehouse.missing_note()


def test_a_tasks_table_without_an_assignee_column_says_so(monkeypatch):
    _warehouse_with(monkeypatch, {"tasks": {"task_id": "STRING", "status": "STRING", "created_at": "DATETIME"}}, {})
    with pytest.raises(cubby_warehouse.WarehouseError) as e:
        cubby_warehouse.task_rows(None)
    assert "no assignee column" in str(e.value) and "task_id" in str(e.value)


def test_the_window_compares_in_the_columns_own_type():
    w = cubby_warehouse._window
    assert w("updated_at", "TIMESTAMP") == "updated_at >= @since"
    assert w("created_at", "DATETIME") == "created_at >= DATETIME(@since)"
    assert w("due", "DATE") == "due >= DATE(@since)"
    assert w("created_at", "STRING") == "SAFE_CAST(created_at AS TIMESTAMP) >= @since"


def test_staff_are_read_whatever_the_name_and_email_columns_are_called(monkeypatch):
    asked = _warehouse_with(monkeypatch, {"managers": {"manager_id": "STRING", "name": "STRING", "email": "STRING"}},
                            {"managers": [{"manager_name": "Sagar Shoundik", "manager_email": "sagar@x.com"}]})
    assert cubby_warehouse.manager_rows() == [{"manager_name": "Sagar Shoundik", "manager_email": "sagar@x.com"}]
    assert "name AS manager_name" in asked[0] and "email AS manager_email" in asked[0]


def test_a_staff_table_with_no_email_says_so(monkeypatch):
    _warehouse_with(monkeypatch, {"managers": {"manager_id": "STRING", "manager_name": "STRING"}}, {})
    with pytest.raises(cubby_warehouse.WarehouseError) as e:
        cubby_warehouse.manager_rows()
    assert "no email column" in str(e.value)


def test_notes_window_uses_the_real_type(monkeypatch):
    asked = _warehouse_with(monkeypatch, {"manager_notes": {"manager_note_id_int": "INTEGER", "task_id": "STRING",
                                                            "message": "STRING", "manager_name": "STRING",
                                                            "created_at": "TIMESTAMP"}}, {})
    cubby_warehouse.note_rows(None)
    assert "created_at >= @since" in asked[0] and "manager_id" not in asked[0]


def test_any_other_warehouse_error_still_raises(monkeypatch):
    _warehouse_with(monkeypatch, {"tasks": PROD_LIKE_TASKS}, {})

    def run(sql, params):
        raise cubby_warehouse.WarehouseError("BigQuery did not answer (Forbidden)")

    monkeypatch.setattr(cubby_warehouse, "_run", run)
    with pytest.raises(cubby_warehouse.WarehouseError):
        cubby_warehouse.task_rows(None)


def test_the_sync_key_writes_when_no_manager_key_is_set(monkeypatch):
    """Sagar, 11/05/2026: our CUBBY_API_KEY carries every role, so Close Tasks
    in Cubby uses it when CUBBY_MANAGER_API_KEY is not set; a Manager key wins."""
    monkeypatch.delenv(ops_cubby_push.WRITE_KEY_ENV, raising=False)
    monkeypatch.delenv("CUBBY_API_KEY", raising=False)
    assert ops_cubby_push.write_configured() is False
    monkeypatch.setenv("CUBBY_API_KEY", "sync-key")
    assert ops_cubby_push.write_configured() is True and ops_cubby_push._write_key() == "sync-key"
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "manager-key")
    assert ops_cubby_push._write_key() == "manager-key"


def test_columns_fall_back_to_a_dry_run_without_metadata_permission(monkeypatch):
    """No bigquery.tables.get: the column list comes from a free dry run."""
    import sys
    import types
    monkeypatch.setattr(cubby_warehouse, "_columns_cache", {})
    seen = {}

    class Field:
        def __init__(self, name, kind):
            self.name, self.field_type = name, kind

    class Client:
        def get_table(self, table):
            raise PermissionError("Forbidden: bigquery.tables.get")

        def query(self, sql, job_config=None):
            seen["sql"], seen["dry"] = sql, job_config.dry_run
            return types.SimpleNamespace(schema=[Field("task_id", "STRING"), Field("created_at", "DATETIME")])

    fake_bq = types.SimpleNamespace(QueryJobConfig=lambda **kw: types.SimpleNamespace(**kw))
    monkeypatch.setitem(sys.modules, "google.cloud.bigquery", fake_bq)
    monkeypatch.setattr(cubby_warehouse, "_client", lambda: Client())
    cols = cubby_warehouse._columns(cubby_warehouse.TASKS_TABLE)
    assert cols == {"task_id": "STRING", "created_at": "DATETIME"}
    assert seen["dry"] is True and seen["sql"].startswith("SELECT * FROM `cubby-partner-data.analytics.tasks`")



# ── End to end against a prod-shaped BigQuery (11/05/2026) ───────────────────
# Prod answered, one guess at a time: no updated_at; a DATETIME compared with
# a TIMESTAMP; no task_title. This fake BigQuery refuses exactly those things
# the way BigQuery does, and the REAL readers (cubby_warehouse) run against it.
import re  # noqa: E402

PROD_SCHEMA = {
    # Cubby's published BigQuery schema, column for column
    # (https://cubbystorage.github.io/docs/data-dictionary/schema.csv, read
    # 11/06/2026). ARRAY<STRING> is written STRING here; the fake treats both
    # alike. Earlier versions of this test were built from guesses and passed
    # while prod failed - this one is Cubby's own description.
    "tasks": {"archived_at": "DATETIME", "assignee": "STRING", "completed_at": "DATETIME", "contact_id": "STRING", "created_at": "DATETIME", "description": "STRING", "due_date": "DATETIME", "facility_id": "STRING", "manager_created_by": "STRING", "org_id": "STRING", "schedule": "STRING", "status": "STRING", "task_id": "STRING", "title": "STRING", "unit_id": "STRING", "workflow_name": "STRING", "workflow_run_id": "INT64"},
    "managers": {"manager_email": "STRING", "manager_id": "STRING", "manager_name": "STRING", "manager_permissions": "INT64", "manager_persona": "STRING", "manager_phone": "STRING", "manager_status": "STRING", "manager_username": "STRING", "org_id": "STRING"},
    "manager_notes": {"contact_name": "STRING", "created_at": "DATETIME", "facility_name": "STRING", "manager_name": "STRING", "note": "STRING", "org_id": "STRING", "unit_name": "STRING", "updated_at": "DATETIME"},
}
_SQL_WORDS = {"select", "from", "where", "or", "and", "is", "not", "null", "true", "as", "order", "by", "desc",
              "limit", "open", "datetime", "date", "safe_cast", "timestamp", "since"}


class StrictBigQuery:
    """Refuses an unknown column ("Unrecognized name") and a DATETIME/DATE
    column compared with the TIMESTAMP parameter ("No matching signature"),
    as prod's BigQuery did."""

    def __init__(self, rows):
        self.rows, self.asked = rows, []

    def get_table(self, table):
        name = table.rsplit(".", 1)[-1]
        Field = type("Field", (), {})
        out = []
        for col, kind in PROD_SCHEMA[name].items():
            f = Field()
            f.name, f.field_type = col, kind
            out.append(f)
        return type("Table", (), {"schema": out})()

    def query(self, sql, job_config=None):
        self.asked.append(sql)
        table = sql.split("FROM `", 1)[1].split("`", 1)[0].rsplit(".", 1)[-1]
        schema = PROD_SCHEMA[table]
        body = sql.split("`", 2)[2]                       # after the table name
        select = sql[len("SELECT "):sql.index(" FROM ")]
        aliases = {}
        for part in select.split(","):
            bits = part.split()
            aliases[bits[-1]] = bits[0]
        idents = set(aliases.values()) | {w for w in re.findall(r"[a-z_]+", re.sub(r"'[^']*'", "", body))
                                         if w not in _SQL_WORDS}
        for w in sorted(idents):
            if w not in schema:
                raise RuntimeError(f"Unrecognized name: {w}")
        for col in re.findall(r"(?<![(\w])([a-z_]+) >= @since", body):
            if schema[col] != "TIMESTAMP":
                raise RuntimeError(f"No matching signature for operator >= for argument types: {schema[col]}, TIMESTAMP")
        rows = [{alias: r.get(src) for alias, src in aliases.items()} for r in self.rows.get(table, [])]
        return type("Job", (), {"result": lambda _self, timeout=None: rows})()


def test_prod_shaped_warehouse_assigns_the_task_end_to_end(world, monkeypatch):
    """Prod, 11/06/2026: "Assignee Test Task" on 04 - GS Escondido, assigned in
    Cubby to Sagar Shoundik, came in unassigned. Cubby's BigQuery keeps the
    assignee as manager IDs in `tasks.assignee`; the run must read it, match
    the ID to Sagar's work email and assign him."""
    # 1. Linked while the warehouse could not be read: the store manager has
    #    it, and Cubby is named as its creator (who made it is not known yet).
    world.api_open = {"task_aTest": _api_task("task_aTest", "Assignee Test Task")}
    monkeypatch.setattr(cubby_warehouse, "task_rows",
                        lambda since: (_ for _ in ()).throw(cubby_warehouse.WarehouseError("Unrecognized name: task_title")))
    world.sync()
    assert task_assignees(_tasks()["task_aTest"]) == [SM]
    assert _tasks()["task_aTest"].created_by == cubby_tasks.CUBBY_ACTOR
    # 2. The REAL readers against a BigQuery with Cubby's published columns.
    bq = StrictBigQuery({
        "tasks": [{"task_id": "task_aTest", "facility_id": FAC, "status": "OPEN", "title": "Assignee Test Task",
                   "assignee": ["m2"], "manager_created_by": "m2", "unit_id": "u1",
                   "created_at": "2026-11-06 05:21:00", "due_date": "2026-11-10 00:00:00"}],
        "managers": [{"manager_id": "m1", "manager_name": "Amy Bolanos", "manager_email": AMY},
                     {"manager_id": "m2", "manager_name": "Sagar Shoundik", "manager_email": SAGAR},
                     # a second "Sagar Shoundik" with another email must not be the one matched
                     {"manager_id": "m9", "manager_name": "Sagar Shoundik", "manager_email": "other@x.com"}],
        "manager_notes": [],
    })
    monkeypatch.setattr(cubby_warehouse, "_client", lambda: bq)
    monkeypatch.setattr(cubby_warehouse, "_columns_cache", {})
    monkeypatch.setattr(cubby_warehouse, "_missing", {})
    monkeypatch.setattr(cubby_warehouse, "task_rows", REAL_TASK_ROWS)
    monkeypatch.setattr(cubby_warehouse, "manager_rows", REAL_MANAGER_ROWS)
    monkeypatch.setattr(cubby_warehouse, "note_rows", REAL_NOTE_ROWS)
    s = world.sync()
    assert s["warehouse"] == "ok" and s["errors"] == [], s
    assert s["reassigned"] == 1 and s["unmatchedPeople"] == {}
    t = _tasks()["task_aTest"]
    assert task_assignees(t) == [SAGAR]                      # Cubby's person takes over from the store manager
    # Made in Cubby by Sagar (manager_created_by m2): Sagar is its creator now.
    assert t.created_by == SAGAR and s["creatorsFixed"] == 1
    assert OWNER not in (t.follower_emails or [])          # the project owner is not made a collaborator
    assert s["warehouseGaps"] == ""                          # every column the reader asks for exists
    # Task notes: Cubby's warehouse links notes to tenants only - said plainly.
    assert "tenants only" in s["notesWarehouse"]
    # Every query BigQuery saw was one it accepts (the fake raises otherwise).
    assert any("assignee" in q for q in bq.asked)
    # 3. The next run changes nothing.
    assert world.sync()["reassigned"] == 0


def test_an_assignee_with_no_nexus_account_is_named(world, monkeypatch):
    bq = StrictBigQuery({
        "tasks": [{"task_id": "task_b", "facility_id": FAC, "status": "OPEN", "title": "Lock check",
                   "assignee": ["m7"], "created_at": "2026-11-06 05:00:00"}],
        "managers": [{"manager_id": "m7", "manager_name": "Pat Lee", "manager_email": "pat@nowhere.com"}],
        "manager_notes": [],
    })
    monkeypatch.setattr(cubby_warehouse, "_client", lambda: bq)
    monkeypatch.setattr(cubby_warehouse, "_columns_cache", {})
    monkeypatch.setattr(cubby_warehouse, "_missing", {})
    monkeypatch.setattr(cubby_warehouse, "task_rows", REAL_TASK_ROWS)
    monkeypatch.setattr(cubby_warehouse, "manager_rows", REAL_MANAGER_ROWS)
    world.api_open = {"task_b": _api_task("task_b", "Lock check")}
    s = world.sync()
    assert s["unmatchedPeople"] == {"Pat Lee": 1}             # by name, not "m7"
    assert task_assignees(_tasks()["task_b"]) == [SM]         # nobody in Nexus: the store manager


def test_close_in_cubby_works_with_only_the_sync_key(world, monkeypatch):
    """Sagar, 11/05/2026: no CUBBY_MANAGER_API_KEY on prod - the sync's
    CUBBY_API_KEY (every role) sends the completion."""
    monkeypatch.delenv(ops_cubby_push.WRITE_KEY_ENV, raising=False)
    monkeypatch.setenv("CUBBY_API_KEY", "sync-key")
    sent = []

    def post(url, json=None, headers=None, timeout=None):
        sent.append((url, headers["Authorization"], dict(json)))
        return type("R", (), {"status_code": 200, "json": lambda _s: {"data": {"taskId": json["taskId"]}}})()

    monkeypatch.setattr(ops_cubby_push.httpx, "post", post)
    world.api_open = {"task_20": _api_task("task_20", "Lock check")}
    world.wh = {"task_20": _wh_task("task_20", "Lock check", people=["Amy Bolanos"])}
    world.sync()
    t = _tasks()["task_20"]
    db = SessionLocal()
    try:
        update_task(t.id, TaskUpdate(completed=True), BackgroundTasks(), OWNER_USER, db)
        cubby_tasks.save(db, {"closeInCubby": True}, ADMIN)
    finally:
        db.close()
    assert cubby_tasks.push_pending()["sent"] == 1
    url, auth_header, body = sent[-1]
    assert url.endswith("/tasks/update") and auth_header == "Bearer sync-key"
    assert body == {"taskId": "task_20", "status": "COMPLETED"} and _link("task_20").status == "COMPLETED"


# ── Who made it, and nobody left without a person (Neil, 12/09/2026) ─────────

def _world_with_ids(world, tid, title, assignee_ids=(), created_by_id="", auto=False):
    world.api_open = {tid: _api_task(tid, title)}
    row = _wh_task(tid, title, auto=auto)
    row.update({"assignee_ids": list(assignee_ids), "created_by_id": created_by_id})
    world.wh = {tid: row}


def test_a_task_made_by_a_person_in_cubby_names_them_as_its_creator(world):
    """"If a task is made from cubby from Miranda to Neil it should say
    created by Miranda" - never the project owner the module runs as."""
    _world_with_ids(world, "task_m", "Call tenant back", assignee_ids=["m1"], created_by_id="m2")
    world.sync()
    t = _tasks()["task_m"]
    assert t.created_by == SAGAR and task_assignees(t) == [AMY]
    assert SAGAR in (t.follower_emails or []) and OWNER not in (t.follower_emails or [])
    db = SessionLocal()
    try:
        made = db.query(models.TaskActivity).filter(models.TaskActivity.entity_id == t.id,
                                                    models.TaskActivity.type == "created").one()
        assert made.actor_email == SAGAR
    finally:
        db.close()


def test_a_system_task_is_cubbys_and_goes_to_the_store_manager(world):
    """"If a task is made from cubby by the system it should say created by
    Cubby" - and a task in Nexus always has a person: the store manager."""
    _world_with_ids(world, "task_s", "30th - Final Collection Call", auto=True)
    s = world.sync()
    t = _tasks()["task_s"]
    assert t.created_by == cubby_tasks.CUBBY_ACTOR and task_assignees(t) == [SM]
    assert s["toStoreManager"] == 1
    assert any("given to the facility's store manager" in h for h in _history(t.id))


def test_no_store_manager_means_the_task_waits_and_is_counted(world):
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"managers": {}}, ADMIN)
    finally:
        db.close()
    _world_with_ids(world, "task_n", "Remind Tenant of POI Obligation", auto=True)
    s = world.sync()
    assert s["noStoreManager"] == {FAC: 1} and _tasks() == {}


def test_tasks_linked_before_are_restamped_from_the_owner(world):
    """Every Cubby task said "Rajesh Kadakia": the next sync names the real
    creator on the row and on its "created" line."""
    _world_with_ids(world, "task_old", "Lock check", assignee_ids=["m1"], created_by_id="m2")
    world.sync()
    db = SessionLocal()
    try:
        t = db.query(models.Task).filter(models.Task.cubby_task_id == "task_old").one()
        t.created_by = OWNER                                # as every task was stamped before
        t.follower_emails = [OWNER]
        db.query(models.TaskActivity).filter(models.TaskActivity.entity_id == t.id,
                                             models.TaskActivity.type == "created").update({"actor_email": OWNER})
        db.commit()
    finally:
        db.close()
    s = world.sync()
    t = _tasks()["task_old"]
    assert s["creatorsFixed"] == 1 and t.created_by == SAGAR and OWNER not in (t.follower_emails or [])
    assert world.sync()["creatorsFixed"] == 0


def test_a_store_manager_must_be_a_current_person(world):
    db = SessionLocal()
    try:
        with pytest.raises(ValueError):
            cubby_tasks.save(db, {"managers": {FAC: "nobody@x.com"}}, ADMIN)
    finally:
        db.close()


# ── Who closed it in Cubby, and when (Sagar, 12/11/2026) ─────────────────────

def _event(title, who="Amy Bolanos", mid="m1", at="2026-11-16T16:23:40", status="COMPLETED", unit="u1"):
    return {"facility_id": FAC, "unit_id": unit, "contact_id": "", "manager_id": mid, "manager_name": who,
            "at": at, "title": title, "status": status}


def _rows(task_id):
    db = SessionLocal()
    try:
        return [(r.type, r.actor_email, r.at, r.detail) for r in db.query(models.TaskActivity)
                .filter(models.TaskActivity.entity_id == task_id).order_by(models.TaskActivity.at).all()]
    finally:
        db.close()


def _close_in_cubby(world, tid, title, completed_at="2026-11-17T00:23:40"):
    world.api_open = {tid: _api_task(tid, title)}
    world.wh = {tid: _wh_task(tid, title, groups=["Operations"], auto=True)}
    world.sync()
    world.api_open = {}
    world.wh[tid]["status"] = "COMPLETED"
    world.wh[tid]["completed_at"] = completed_at


def test_a_task_completed_in_cubby_is_completed_by_that_person_at_cubbys_time(world):
    _close_in_cubby(world, "task_c1", "10th - Call Past Due Mailbox Customer")
    # The event log keeps Pacific time: 4:23 PM on 11/16 is 00:23 UTC on 11/17.
    world.events = [_event("10th - Call Past Due Mailbox Customer", at="2026-11-16T16:23:41")]
    s = world.sync()
    assert s["completedFromCubby"] == 1 and s["closingsWarehouse"] == "ok"
    t = _tasks()["task_c1"]
    assert t.completed_at.startswith("2026-11-17T00:23:40")
    done = [r for r in _rows(t.id) if r[0] == "completed"]
    assert done == [("completed", AMY, done[0][2], "completed this task")] and done[0][2].startswith("2026-11-17T00:23:40")
    assert any(r[3] == "Completed - completed in Cubby by Amy Bolanos" and r[2].startswith("2026-11-17T00:23:40")
               for r in _rows(t.id))


def test_someone_with_no_nexus_account_is_named_and_the_line_is_cubbys(world):
    _close_in_cubby(world, "task_c2", "15th - Pre-Lien Notice")
    world.events = [_event("15th - Pre-Lien Notice", who="Beth Takehana", mid="m9", at="2026-11-17T00:23:40")]
    world.sync()
    t = _tasks()["task_c2"]
    assert [r[1] for r in _rows(t.id) if r[0] == "completed"] == [cubby_tasks.CUBBY_ACTOR]
    assert any(r[3] == "Completed - completed in Cubby by Beth Takehana" for r in _rows(t.id))


def test_an_unclear_match_names_nobody(world):
    _close_in_cubby(world, "task_c3", "Remind Tenant of POI Obligation")
    world.events = [
        _event("Remind Tenant of POI Obligation", at="2026-11-16T10:00:00"),                       # hours off
        _event("Remind Tenant of POI Obligation", who="Sagar Shoundik", mid="m2", unit="u9",
               at="2026-11-17T00:23:40"),                                                          # another unit
        _event("Something else", who="Sagar Shoundik", mid="m2", at="2026-11-17T00:23:40"),        # another title
    ]
    world.sync()
    t = _tasks()["task_c3"]
    assert [r[1] for r in _rows(t.id) if r[0] == "completed"] == [cubby_tasks.CUBBY_ACTOR]
    assert any(r[3] == "Completed - completed in Cubby" for r in _rows(t.id))


def test_the_event_log_is_read_only_when_something_closes(world):
    world.api_open = {"task_c4": _api_task("task_c4", "No lock on unit yet")}
    world.wh = {"task_c4": _wh_task("task_c4", "No lock on unit yet", people=["Amy Bolanos"])}
    world.sync()
    world.sync()
    assert world.events_asked == 0


def test_created_line_is_at_cubbys_time_and_names_the_automation(world):
    world.api_open = {"task_c5": _api_task("task_c5", "10th - Call Past Due Mailbox Customer")}
    world.wh = {"task_c5": {**_wh_task("task_c5", "10th - Call Past Due Mailbox Customer", auto=True),
                            "workflow_name": "Mailbox"}}
    world.sync()
    t = _tasks()["task_c5"]
    rows = _rows(t.id)
    created = [r for r in rows if r[0] == "created"]
    assert created[0][1] == cubby_tasks.CUBBY_ACTOR and created[0][2].startswith("2026-10-30T08:54:16")
    assert any("raised by the Mailbox automation in Cubby" in r[3] for r in rows)


def test_tasks_closed_before_are_put_right_once(world):
    """The screenshot: made by an automation, completed by Beth in Cubby,
    shown in Nexus as created and completed by the project's owner at the
    sync's time."""
    world.api_open = {"task_c6": _api_task("task_c6", "10th - Call Past Due Mailbox Customer")}
    world.wh = {"task_c6": _wh_task("task_c6", "10th - Call Past Due Mailbox Customer", auto=True)}
    world.sync()
    world.api_open = {}
    world.wh["task_c6"]["status"] = "COMPLETED"
    world.sync()                                   # closed the old way: no event log yet
    db = SessionLocal()
    try:
        t = db.query(models.Task).filter(models.Task.cubby_task_id == "task_c6").first()
        t.created_by = OWNER                       # as before 12/09/2026
        for r in db.query(models.TaskActivity).filter(models.TaskActivity.entity_id == t.id,
                                                      models.TaskActivity.type.in_(["created", "completed"])):
            r.actor_email = OWNER
        db.query(models.NexusSetting).filter(models.NexusSetting.key == cubby_tasks.CLOSED_REPAIR_MARK).delete()
        db.commit()
        tid = t.id
    finally:
        db.close()
    world.wh["task_c6"]["completed_at"] = "2026-11-17T00:23:40"
    world.events = [_event("10th - Call Past Due Mailbox Customer", who="Beth Takehana", mid="m9",
                           at="2026-11-16T16:23:40")]
    s = world.sync()
    assert s["closedRepaired"]["tasks"] == 1 and s["closedRepaired"]["named"] == 1
    rows = _rows(tid)
    assert [r[1] for r in rows if r[0] == "created"] == [cubby_tasks.CUBBY_ACTOR]
    assert [r[1] for r in rows if r[0] == "completed"] == [cubby_tasks.CUBBY_ACTOR]
    assert [r[2][:19] for r in rows if r[0] == "completed"] == ["2026-11-17T00:23:40"]
    assert any(r[3] == "Completed - completed in Cubby by Beth Takehana" for r in rows)
    assert _tasks()["task_c6"].completed_at.startswith("2026-11-17T00:23:40")
    # Once: the next run leaves it.
    assert "closedRepaired" not in world.sync()


def test_the_repair_waits_when_the_warehouse_cannot_be_read(world, monkeypatch):
    _close_in_cubby(world, "task_c7", "15th - Pre-Lien Notice")
    world.sync()
    db = SessionLocal()
    try:
        db.query(models.NexusSetting).filter(models.NexusSetting.key == cubby_tasks.CLOSED_REPAIR_MARK).delete()
        db.commit()
    finally:
        db.close()

    def boom(since):
        raise cubby_warehouse.WarehouseError("down")
    monkeypatch.setattr(cubby_warehouse, "status_events", boom)
    assert "closedRepaired" not in world.sync()
    db = SessionLocal()
    try:
        assert db.query(models.NexusSetting).filter(models.NexusSetting.key == cubby_tasks.CLOSED_REPAIR_MARK).first() is None
    finally:
        db.close()


def test_events_are_read_from_the_log_with_their_title_and_status(monkeypatch):
    asked = _warehouse_with(monkeypatch, {"cubby_events": {
        "type": "STRING", "facility_id": "STRING", "unit_id": "STRING", "contact_id": "STRING", "manager_id": "STRING",
        "manager_name": "STRING", "created_at": "DATETIME", "data": "STRING"}}, {"cubby_events": [
        {"facility_id": FAC, "unit_id": "u1", "manager_id": "m9", "manager_name": "Beth Takehana",
         "created_at": "2026-11-16T16:23:40", "data": '{"title":"15th - Pre-Lien Notice","status":"COMPLETED"}'},
        {"facility_id": FAC, "data": "not json"}]})
    rows = cubby_warehouse.status_events(None)
    assert rows == [{"facility_id": FAC, "unit_id": "u1", "contact_id": "", "manager_id": "m9",
                     "manager_name": "Beth Takehana", "at": "2026-11-16T16:23:40",
                     "title": "15th - Pre-Lien Notice", "status": "COMPLETED"}]
    assert "type = 'TASK_STATUS_CHANGED'" in asked[0] and "DATETIME(@since)" in asked[0]


# ── Made and completed in Cubby between two syncs (12/11/2026) ───────────────

def _between_syncs_from(when="2026-11-01T00:00:00+00:00"):
    """Step 3 has been on since `when` (its mark)."""
    db = SessionLocal()
    try:
        db.query(models.NexusSetting).filter(models.NexusSetting.key == cubby_tasks.BETWEEN_SYNCS_MARK).delete()
        db.add(models.NexusSetting(key=cubby_tasks.BETWEEN_SYNCS_MARK, value=json.dumps(when), updated_at=when))
        db.commit()
    finally:
        db.close()


def _done_between(tid, title, made="2026-11-16T23:58:00", done="2026-11-17T00:23:40", **kw):
    row = _wh_task(tid, title, status="COMPLETED", **kw)
    return {**row, "created_at": made, "updated_at": done, "completed_at": done}


def test_a_task_made_and_completed_between_syncs_comes_in_completed_by_that_person(world):
    _between_syncs_from()
    world.wh = {"task_b1": _done_between("task_b1", "Lock check B12", people=["Amy Bolanos"])}
    world.events = [_event("Lock check B12", at="2026-11-16T16:23:40")]     # Pacific
    s = world.sync()
    assert s["closedBetweenSyncs"] == 1 and s["created"] == 0
    t = _tasks()["task_b1"]
    assert t.completed and t.completed_at.startswith("2026-11-17T00:23:40")
    assert task_assignees(t) == [AMY]
    rows = _rows(t.id)
    assert [r[1] for r in rows if r[0] == "completed"] == [AMY]
    assert [r[2][:19] for r in rows if r[0] == "created"] == ["2026-11-16T23:58:00"]
    assert any("made and completed in Cubby between two syncs" in r[3] for r in rows)
    assert any(r[3] == "Completed - completed in Cubby by Amy Bolanos" for r in rows)
    assert _link("task_b1").status == "COMPLETED"
    assert _bells(AMY) == []                    # it arrives done: nobody is told
    # Never sent back to Cubby, never made twice.
    s = world.sync()
    assert world.writes == [] and s.get("closedBetweenSyncs", 0) == 0 and len(_tasks()) == 1


def test_old_and_archived_tasks_never_come_in_this_way(world):
    s = world.sync()                            # the first run marks the start: nothing before it
    world.wh = {"task_b2": _done_between("task_b2", "Made before the start", people=["Amy Bolanos"])}
    s = world.sync()
    assert s.get("closedBetweenSyncs", 0) == 0 and "task_b2" not in _tasks()
    _between_syncs_from()
    world.wh = {"task_b3": {**_done_between("task_b3", "Dismissed", people=["Amy Bolanos"]),
                            "status": "ARCHIVED", "archived_at": "2026-11-17T00:23:40"}}
    s = world.sync()
    assert s.get("closedBetweenSyncs", 0) == 0 and _tasks() == {}


def test_quiet_drops_only_the_task_notices():
    ran = []

    def notify_task_event(*a, **k):
        ran.append("notify")

    def other(*a, **k):
        ran.append("other")
    q = cubby_tasks._Now(cubby_tasks.CUBBY_ACTOR, quiet=True)
    q.add_task(notify_task_event, "t1", "completed", "x@y")
    q.add_task(other)
    assert ran == ["other"]


def test_every_task_email_from_the_sync_is_held_for_the_batch():
    seen = []

    def notify_task_event(*a, **k):
        seen.append((a, k))
    cubby_tasks._Now("cubby").add_task(notify_task_event, "t1", "assigned", "someone@greensglobal.com")
    cubby_tasks._Now(quiet=True).add_task(notify_task_event, "t2", "created", "cubby")
    assert seen == [(("t1", "assigned", "cubby"), {"hold": True})]


# ── Edits made in Nexus go to Cubby (Neil, 11/12/2026; built 12/14/2026) ─────

def _edit(task_id, **fields):
    db = SessionLocal()
    try:
        update_task(task_id, TaskUpdate(**fields), BackgroundTasks(), OWNER_USER, db)
    finally:
        db.close()


def _edits_on(monkeypatch, on=True):
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"editInCubby": on}, ADMIN)
    finally:
        db.close()


def _one(world, tid="task_e", **kw):
    world.api_open = {tid: _api_task(tid, "Check the gate", **kw)}
    world.wh = {tid: _wh_task(tid, "Check the gate", people=["Amy Bolanos"])}
    world.sync()
    return _tasks()[tid]


def test_edits_stay_in_nexus_until_the_switch_is_on_and_no_backlog_follows(world, monkeypatch):
    t = _one(world)
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    _edit(t.id, due_on="2027-01-05")
    assert _link("task_e").edit_fields == "" and cubby_tasks.push_edits()["status"] == "waiting"
    _edits_on(monkeypatch)
    assert cubby_tasks.push_edits()["sent"] == 0 and world.writes == []


def test_description_and_due_date_go_to_cubby_and_the_title_never(world, monkeypatch):
    t = _one(world)
    _edits_on(monkeypatch)
    _edit(t.id, title="Nexus title", description="<p>Call first</p><p>Then R&amp;R</p>", due_on="2027-01-05")
    assert _link("task_e").edit_fields == "description,due_on"
    assert cubby_tasks.push_edits() == {"status": "ok", "sent": 1, "failed": 0}
    assert world.writes == [{"taskId": "task_e", "description": "Call first\nThen R&R"},
                            {"taskId": "task_e", "dueDate": "2027-01-05"}]
    assert _link("task_e").edit_fields == ""
    assert any("Sent to Cubby: description, due date" in h for h in _history(t.id))
    # Cubby's updatedAt moved because of US: the Nexus title and formatting stand.
    world.api_open["task_e"] = _api_task("task_e", "Check the gate", due="2027-01-05", desc="Call first\nThen R&R",
                                         updated="2026-12-14T10:00:00Z")
    world.sync()
    t = _tasks()["task_e"]
    assert t.title == "Nexus title" and t.description.startswith("<p>") and t.due_on == "2027-01-05"
    assert cubby_tasks.push_edits()["sent"] == 0 and len(world.writes) == 2
    # A change made in Cubby afterwards still comes in, and is not sent back.
    world.api_open["task_e"] = _api_task("task_e", "Check the gate", due="2027-02-01", desc="Call first\nThen R&R",
                                         updated="2026-12-15T10:00:00Z")
    world.sync()
    t = _tasks()["task_e"]
    assert t.due_on == "2027-02-01" and t.title == "Nexus title" and _link("task_e").edit_fields == ""


def test_clearing_a_date_clears_it_in_cubby(world, monkeypatch):
    t = _one(world)
    _edits_on(monkeypatch)
    _edit(t.id, due_on="")
    cubby_tasks.push_edits()
    assert world.writes == [{"taskId": "task_e", "dueDate": None}]


def test_formatting_alone_is_not_sent(world, monkeypatch):
    t = _one(world, desc="Call first")
    _edits_on(monkeypatch)
    _edit(t.id, description="<p><strong>Call</strong> first</p>")
    assert _link("task_e").edit_fields == ""


def test_a_failed_edit_is_retried_and_stands_meanwhile(world, monkeypatch):
    t = _one(world)
    _edits_on(monkeypatch)
    _edit(t.id, due_on="2027-01-05")
    world.write_ok = False
    assert cubby_tasks.push_edits()["failed"] == 1
    link = _link("task_e")
    assert link.edit_fields == "due_on" and link.edit_attempts == 1 and "boom" in link.edit_error
    world.api_open["task_e"] = _api_task("task_e", "Check the gate", due="2027-03-03", updated="2026-12-15T10:00:00Z")
    world.sync()
    assert _tasks()["task_e"].due_on == "2027-01-05"
    world.write_ok = True
    assert cubby_tasks.push_edits()["sent"] == 1 and _link("task_e").edit_error == ""


def test_a_date_cubby_refuses_stops_and_does_not_hold_the_description(world, monkeypatch):
    import cubby as cubby_api
    t = _one(world)
    _edits_on(monkeypatch)
    real = ops_cubby_push.edit_task

    def refuse_dates(db, tid, field, value, gate):
        if field == "dueDate":
            raise cubby_api.CubbyError(400, "dueDate cannot be in the past")
        return real(db, tid, field, value, gate)
    monkeypatch.setattr(ops_cubby_push, "edit_task", refuse_dates)
    _edit(t.id, description="Call first", due_on="2026-01-05")
    cubby_tasks.push_edits()
    link = _link("task_e")
    assert world.writes == [{"taskId": "task_e", "description": "Call first"}]
    assert link.edit_fields == "due_on" and link.edit_attempts == cubby_tasks.PUSH_MAX_ATTEMPTS
    assert "past" in link.edit_error
    assert cubby_tasks.push_edits() == {"status": "ok", "sent": 0, "failed": 0}
    # Cubby moves the date itself: Cubby's wins and the refused edit is gone.
    world.api_open["task_e"] = _api_task("task_e", "Check the gate", due="2027-03-03", desc="Call first",
                                         updated="2026-12-15T10:00:00Z")
    world.sync()
    assert _tasks()["task_e"].due_on == "2027-03-03" and _link("task_e").edit_fields == ""


def test_dev_never_closes_a_task_in_cubby(world, monkeypatch):
    t = _one(world)
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"closeInCubby": True}, ADMIN)
    finally:
        db.close()
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: False)
    _edit(t.id, completed=True)
    assert cubby_tasks.push_pending() == {"status": "waiting", "sent": 0} and world.writes == []


def test_dev_never_sends_an_edit(world, monkeypatch):
    t = _one(world)
    _edits_on(monkeypatch)
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: False)
    _edit(t.id, due_on="2027-01-05")
    assert cubby_tasks.push_edits()["status"] == "waiting" and world.writes == []


def test_an_edit_to_a_task_cubby_closed_is_dropped(world, monkeypatch):
    t = _one(world)
    _edits_on(monkeypatch)
    _edit(t.id, due_on="2027-01-05")
    world.api_open = {}
    world.wh["task_e"]["status"] = "COMPLETED"
    world.sync()
    assert cubby_tasks.push_edits()["sent"] == 0 and world.writes == [] and _link("task_e").edit_fields == ""


# ── A task Cubby gave to nobody never emails by itself (Sagar, 12/14/2026) ───

REAL_NOTIFY = task_notify.notify_task_event


class _Mail:
    """The real notify path with the Outlook send recorded instead."""
    def __init__(self, monkeypatch):
        self.sent = []
        db = SessionLocal()
        for m in (models.TaskEmailLog, models.TaskEmailQueue, models.TaskNotifyPref):
            db.query(m).delete()
        db.commit()
        db.close()
        monkeypatch.setattr(task_notify, "_send_one", lambda db, **kw: self.sent.append((kw["recipient"], kw["event_type"])))

    def event(self, *a, **k):
        REAL_NOTIFY(*a, **k)

    def queued(self):
        db = SessionLocal()
        try:
            return [(q.recipient, q.event_type) for q in db.query(models.TaskEmailQueue).all()]
        finally:
            db.close()

    def reminders(self):
        db = SessionLocal()
        try:
            task_notify._due_reminders_once(db, datetime(2026, 12, 11, 20, 0, tzinfo=timezone.utc))
        finally:
            db.close()


def _unassigned(world, n, due="2026-12-10", start=0):
    db = SessionLocal()
    try:
        cubby_tasks.save(db, {"managers": {FAC: SM}}, ADMIN)
    finally:
        db.close()
    for i in range(start, start + n):
        tid = f"task_u{i}"
        world.api_open[tid] = _api_task(tid, "10th - Call Past Due Tenants", due=due)
        world.wh[tid] = _wh_task(tid, "10th - Call Past Due Tenants", groups=["Operations"], auto=True)
    world.sync()


def test_an_unassigned_cubby_task_sends_no_email_but_a_mention_does(world, monkeypatch):
    mail = _Mail(monkeypatch)
    _unassigned(world, 8)
    t = _tasks()["task_u0"]
    assert task_assignees(t) == [SM] and _link("task_u0").by_default is True
    for ev in ("created", "assigned", "modified", "completed", "commented"):
        mail.event(t.id, ev, "cubby@nexus", hold=True)
    mail.reminders()
    assert mail.sent == [] and mail.queued() == []
    mail.event(t.id, "mentioned", OWNER, mentioned=[SM], comment_body="<p>please call</p>")
    assert mail.sent == [(SM, "mentioned")]


def test_a_person_given_the_task_is_emailed_as_usual(world, monkeypatch):
    mail = _Mail(monkeypatch)
    _unassigned(world, 1)
    t = _tasks()["task_u0"]
    _edit(t.id, assignee_emails=[AMY])                        # someone hands it over in Nexus
    mail.event(t.id, "assigned", OWNER)
    assert mail.sent == [(AMY, "assigned")]
    mail.reminders()
    assert (AMY, "overdue") in mail.sent and all(who == AMY for who, _ in mail.sent)
    # Cubby names Sagar: no longer anyone's by default.
    world.wh["task_u0"] = _wh_task("task_u0", "10th - Call Past Due Tenants", people=["Sagar Shoundik"])
    world.sync()
    assert _link("task_u0").by_default is False


def test_a_run_without_the_warehouse_does_not_call_assigned_tasks_unassigned(world, monkeypatch):
    _unassigned(world, 0)
    _one(world)
    monkeypatch.setattr(cubby_warehouse, "configured", lambda: False)
    world.sync()
    assert _link("task_e").by_default is False


def test_the_daily_briefing_lists_them_as_one_line_a_store(world):
    import daily_briefing
    import weekly_digest
    _unassigned(world, 30)
    _unassigned(world, 2, due="2026-12-11", start=30)
    _unassigned(world, 1, due="2027-08-08", start=32)         # a lien date months out
    db = SessionLocal()
    try:
        # Nothing new since the last briefing: the far-off one waits.
        got = daily_briefing.build_sections(db, SM, "2099-01-01T00:00:00", "2026-12-11")
        rows = [r for r in got["action_required"] if r["module"] == "tasks"]
        assert [(r["title"], r["detail"], r["overdue_count"]) for r in rows] == [
            ("GS Temecula Operations: 32 Cubby Tasks to Handle",
             "10th - Call Past Due Tenants - A014, 10th - Call Past Due Tenants - A014, "
             "10th - Call Past Due Tenants - A014 and 29 more", 30)]
        assert "needs_to_know" not in got
        week = weekly_digest.build_sections(db, SM, date(2026, 12, 11))
        assert weekly_digest.SECTION not in week and weekly_digest.DUE_SECTION not in week
        assert [r["title"] for r in week[weekly_digest.PENDING_SECTION]] == [
            "GS Temecula Operations: 33 Cubby Tasks to Handle"]
        html = daily_briefing.render_email("Sam", "2026-12-11", got)[1]
        assert "32 Cubby Tasks to Handle" in html and "30 overdue" in html
        other = daily_briefing.build_sections(db, AMY, "2099-01-01T00:00:00", "2026-12-11")
        assert other == {}
    finally:
        db.close()
    world.api_open = {}
    for w in world.wh.values():
        w["status"] = "COMPLETED"
    world.sync()
    db = SessionLocal()
    try:
        # Finished in Cubby by somebody else: not this person's doing.
        assert daily_briefing.build_sections(db, SM, "2020-01-01T00:00:00", "2026-12-12") == {}
        db.query(models.TaskActivity).filter(models.TaskActivity.type == "completed").update(
            {models.TaskActivity.actor_email: SM}, synchronize_session=False)
        db.commit()
        got = daily_briefing.build_sections(db, SM, "2020-01-01T00:00:00", "2026-12-12")
        assert [r["title"] for r in got["completed"]] == ["GS Temecula Operations: 33 Cubby Tasks Completed"]
        assert "action_required" not in got and "needs_to_know" not in got
    finally:
        db.close()


# ── A Cubby team's task goes to everyone on the team (Neil, 12/14/2026) ──────

CALL = "10th - Call Past Due Tenants"


def _ops(world, *ids):
    world.team_steps = [{"workflow_name": "Overdue", "title": CALL, "team_ids": ["7"]}]
    world.team_members = [{"team_id": "7", "team_name": "[Calls] Operations", "manager_id": m,
                           "manager_name": {"m9": "Denise"}.get(m, m)} for m in ids]


def test_a_team_task_goes_to_everyone_on_the_team_and_follows_the_roster(world, monkeypatch):
    mail = _Mail(monkeypatch)
    _ops(world, "m1", "m2", "m9")
    _unassigned(world, 3)
    t = _tasks()["task_u0"]
    assert sorted(task_assignees(t)) == [AMY, SAGAR] and t.title == f"{CALL} - A014"
    assert _link("task_u0").group_names == ["Operations"] and _link("task_u0").title == CALL
    assert _bells(AMY) == [] and _bells(SAGAR) == []
    mail.event(t.id, "created", "cubby@nexus", hold=True)
    mail.reminders()
    assert mail.sent == [] and mail.queued() == []
    db = SessionLocal()
    run = cubby_tasks.last_run(db)
    db.close()
    assert run["toTeam"] == 3 and run["toStoreManager"] == 0
    assert run["teams"] == {"Operations": {"people": 2, "noAccount": ["Denise"]}}
    _ops(world, "m1")                                        # Sagar is taken off the team in Cubby
    world.sync()
    assert task_assignees(_tasks()["task_u0"]) == [AMY]
    _ops(world, "m1", "m2")
    world.sync()
    assert sorted(task_assignees(_tasks()["task_u0"])) == [AMY, SAGAR] and _bells(SAGAR) == []


def test_a_team_task_somebody_picked_up_stays_theirs(world, monkeypatch):
    mail = _Mail(monkeypatch)
    _ops(world, "m1", "m2")
    _unassigned(world, 1)
    t = _tasks()["task_u0"]
    _edit(t.id, assignee_emails=[AMY])
    _ops(world, "m1", "m2", "m3")                            # the roster changes
    world.sync()
    world.sync()
    assert task_assignees(_tasks()["task_u0"]) == [AMY]
    mail.reminders()                                         # hers now: reminded like any task
    assert {who for who, _ in mail.sent} == {AMY}


def _followers(tid):
    return sorted(_tasks()[tid].follower_emails or [])


def test_the_rest_of_the_team_stay_as_collaborators_without_email(world, monkeypatch):
    mail = _Mail(monkeypatch)
    _ops(world, "m1", "m2")
    _unassigned(world, 1)
    t = _tasks()["task_u0"]
    assert _followers("task_u0") == []
    _edit(t.id, assignee_emails=[AMY])
    assert task_assignees(_tasks()["task_u0"]) == [AMY] and SAGAR in _followers("task_u0")
    world.sync()
    assert task_assignees(_tasks()["task_u0"]) == [AMY] and SAGAR in _followers("task_u0")
    for kind, kw in (("follower_added", {"new_follower": SAGAR}), ("modified", {"update_kind": "Priority changed"}), ("completed", {})):
        mail.event(t.id, kind, AMY, **kw)
    assert SAGAR not in {who for who, _ in mail.sent + mail.queued()}
    mail.event(t.id, "follower_added", AMY, new_follower=SM)      # added by hand: told
    assert SM in {who for who, _ in mail.sent + mail.queued()}
    _edit(t.id, follower_emails=[])                               # taken off: stays off
    world.sync()
    assert _followers("task_u0") == []
    _edit(t.id, assignee_emails=[SAGAR])                          # handed on inside the team
    assert AMY in _followers("task_u0") and SAGAR not in _followers("task_u0")
    _edit(t.id, assignee_emails=[AMY, SAGAR])                     # back to both
    assert AMY not in _followers("task_u0")


def test_the_store_manager_hands_out_a_team_task_even_once_it_is_taken(world):
    """Sagar, 12/15/2026. In a project the person holds no role in: the rest
    of a team see who took a task, only the store manager may move it."""
    from fastapi import HTTPException
    from routers.task_projects import project_to_dict
    _ops(world, "m1", "m2")
    _unassigned(world, 1)
    tid = _tasks()["task_u0"].id
    db = SessionLocal()

    def sagar_gives(to):
        update_task(tid, TaskUpdate(assignee_emails=to), BackgroundTasks(),
                    {"email": SAGAR, "role": "employee", "level": 1, "name": "Sagar"}, db)
        assert task_assignees(db.get(models.Task, tid)) == to

    def refused(to):
        with pytest.raises(HTTPException) as e:
            sagar_gives(to)
        assert e.value.status_code == 403
        db.rollback()
    p = db.get(models.TaskProject, db.get(models.Task, tid).project_id)
    try:
        p.access_level = "restricted"
        db.commit()
        sagar_gives([AMY])                                    # the whole team has it: any of them may
        refused([SM])                                         # a collaborator now, not the store manager
        cubby_tasks.save(db, {"managers": {FAC: SAGAR}}, ADMIN)
        assert project_to_dict(p)["cubbyManagerIds"] == [SAGAR]
        sagar_gives([SM])                                     # the store manager: after it is taken too
        db.get(models.Task, tid).cubby_task_id = ""           # any other task there: no say
        db.commit()
        refused([AMY])
    finally:
        p.access_level = "org"
        db.commit()
        db.close()


def test_a_team_task_given_to_one_person_in_cubby_keeps_the_team_on_it(world):
    _ops(world, "m1", "m2")
    _unassigned(world, 1)
    world.wh["task_u0"]["assigned_managers"] = ["Amy Bolanos"]
    world.sync()
    assert task_assignees(_tasks()["task_u0"]) == [AMY] and _followers("task_u0") == [SAGAR]


def test_the_store_managers_task_moves_to_the_team_once_it_is_known(world):
    _unassigned(world, 1)
    assert task_assignees(_tasks()["task_u0"]) == [SM]
    _ops(world, "m1", "m2")
    world.sync()
    assert sorted(task_assignees(_tasks()["task_u0"])) == [AMY, SAGAR]


def test_a_roster_that_cannot_be_read_moves_nothing(world):
    _ops(world, "m1", "m2")
    _unassigned(world, 1)
    world.team_members = cubby_warehouse.WarehouseError("BigQuery did not answer")
    world.sync()
    assert sorted(task_assignees(_tasks()["task_u0"])) == [AMY, SAGAR]
    assert _link("task_u0").by_default is True and _link("task_u0").group_names == ["Operations"]
    _unassigned(world, 1, start=1)                           # a new one still has somebody
    assert task_assignees(_tasks()["task_u1"]) == [SM]


def test_a_task_with_no_team_still_goes_to_the_store_manager(world):
    _ops(world, "m1", "m2")
    _unassigned(world, 0)
    world.api_open["task_m"] = _api_task("task_m", "Merch fulfillment needed for unit A014")
    world.wh["task_m"] = _wh_task("task_m", "Merch fulfillment needed for unit A014")
    world.sync()
    t = _tasks()["task_m"]
    assert task_assignees(t) == [SM] and t.title == "Merch fulfillment needed for unit A014"


def test_steps_that_disagree_name_no_team():
    two = [{"workflow_name": "A", "title": CALL, "team_ids": ["7"]}, {"workflow_name": "B", "title": CALL, "team_ids": ["8"]}]
    teams = cubby_tasks._Teams(two, [])
    assert teams.team_for(CALL.upper(), "A") == ["7"] and teams.team_for(CALL, "") == []
    assert teams.team_for("Something else", "A") == []


def test_the_unit_goes_on_the_name_once():
    n = cubby_tasks.named
    assert n("Call", "B123") == "Call - B123" and n("Call B123 back", "b123") == "Call B123 back"
    assert n("Call", "") == "Call" and n("Call", "A1, A2, A3, A4, A5") == "Call - A1, A2, A3 and 2 more"


def test_a_task_linked_before_gets_its_unit_and_one_renamed_here_keeps_its_name(world):
    _unassigned(world, 2)
    db = SessionLocal()
    for tid, title in (("task_u0", CALL), ("task_u1", "Ask for Bob")):
        db.query(models.Task).filter(models.Task.cubby_task_id == tid).update({models.Task.title: title})
    db.commit()
    db.close()
    world.sync()
    assert _tasks()["task_u0"].title == f"{CALL} - A014" and _tasks()["task_u1"].title == "Ask for Bob"


def test_the_weekly_counts_a_team_task_for_its_finisher_only(world):
    import weekly_digest
    _ops(world, "m1", "m2")
    _unassigned(world, 2)
    _edit(_tasks()["task_u0"].id, completed=True)            # finished by OWNER, who is not on the team
    db = SessionLocal()
    try:
        tasks = db.query(models.Task).all()
        left = cubby_tasks.not_their_work(db, tasks)
        assert all(v == {AMY, SAGAR} for v in left.values()) and len(left) == 2
        boss = {AMY: None}
        assert weekly_digest.overdue_rows(db, "boss@greensglobal.com", date(2026, 12, 20), boss)[1] == []
    finally:
        db.close()


def test_performance_and_the_persons_page_count_a_team_task_for_its_finisher_only(world):
    import perf_metrics
    from routers.tasks import person_profile
    _ops(world, "m1", "m2")
    _unassigned(world, 3, due="2026-11-05")
    db = SessionLocal()
    try:
        # Amy finishes one, late; the other two are still open, and nobody's yet.
        tid = db.query(models.Task).filter_by(cubby_task_id="task_u0").one().id
        update_task(tid, TaskUpdate(completed=True), BackgroundTasks(), {"email": AMY, "level": 3, "role": "manager"}, db)
        got = perf_metrics._tasks(db, [AMY, SAGAR], "2020-01-01", "2099-01-01", "2099-01-01")
        assert (got[AMY]["tasks_done"]["value"], got[AMY]["tasks_on_time"]["value"]) == (1, 0)
        assert got[AMY]["tasks_overdue"]["value"] == 0
        assert got[SAGAR] == perf_metrics._tasks(db, ["nobody@x.com"], "2020-01-01", "2099-01-01", "2099-01-01")["nobody@x.com"]
        amy = person_profile(AMY, user=ADMIN, db=db)
        assert amy["stats"] == {"open": 0, "completed": 1, "overdue": 0}
        assert len(amy["tasks"]["assigned"]) == 3                        # the lists still show them all
        assert [r["teamsWork"] for r in amy["tasks"]["assigned"]].count(True) == 2
        sagar = person_profile(SAGAR, user=ADMIN, db=db)
        assert sagar["stats"] == {"open": 0, "completed": 0, "overdue": 0}
        import task_due
        assert sagar["deadlineRecord"] == task_due.person_record([], SAGAR)
    finally:
        db.close()


def test_the_team_queries_shape_rows(monkeypatch):
    seen = []

    def run(sql, params):
        seen.append(sql)
        return ([{"workflow_name": "Overdue", "title": CALL, "assigned_team_ids": [7]}] if "workflow_steps" in sql else
                [{"team_id": 7, "team_name": "Operations", "manager_id": "m1", "manager_name": "Amy"}])
    monkeypatch.setattr(cubby_warehouse, "configured", lambda: True)
    monkeypatch.setattr(cubby_warehouse, "_run", run)
    assert cubby_warehouse.team_steps() == [{"workflow_name": "Overdue", "title": CALL, "team_ids": ["7"]}]
    assert cubby_warehouse.team_member_rows()[0]["team_id"] == "7"
    assert "QUALIFY" in seen[1]


# ── Cubby task rows get their real id (12/27/2026) ───────────────────────────

def test_the_change_of_row_ids_makes_no_copy_and_closes_nothing(world):
    """cubby_sync kept a task under a hash of its title, day and unit; it now
    keeps Cubby's own id. The link was always Cubby's id (read from the row
    itself), so the same tasks stay the same tasks - and the ones that shared a
    title, day and unit, which never arrived, come in."""
    one, two, done = (_api_task(t, "10th - Call Past Due Tenants") for t in ("task_1", "task_2", "task_3"))
    db = SessionLocal()
    db.add(models.CubbyTask(id=f"{FAC}:h0123456789abcdef0123", facility_id=FAC, task_id="h0123456789abcdef0123",
                            unit_id="u1", due_date=one["dueDate"], data=one))       # as the old sync saved all three
    db.commit()
    db.close()
    world.api_status = {"task_1": "OPEN", "task_2": "OPEN"}
    s = cubby_tasks.after_sync([FAC])
    assert s["created"] == 1 and _link("task_1") and _link("h0123456789abcdef0123") is None
    first = _tasks()["task_1"].id

    world.api_open = {"task_1": one, "task_2": two, "task_3": done}                 # as the sync saves them now
    s = world.sync()
    assert (s["created"], s["completedFromCubby"], s["reopenedFromCubby"], s["errors"]) == (2, 0, 0, [])
    tasks = _tasks()
    assert sorted(tasks) == ["task_1", "task_2", "task_3"] and tasks["task_1"].id == first
    assert not any(t.completed for t in tasks.values())
    s = world.sync()
    assert s["created"] == 0 and len(_tasks()) == 3


def test_a_finished_task_stays_finished_through_the_change(world):
    row = _api_task("task_1", "Lock check")
    world.api_open = {"task_1": row}
    world.sync()
    world.api_open, world.api_status = {}, {"task_1": "COMPLETED"}
    assert world.sync()["completedFromCubby"] == 1
    s = world.sync()
    assert (s["created"], s["reopenedFromCubby"], s["completedFromCubby"]) == (0, 0, 0)
    assert _tasks()["task_1"].completed


# ── The December review of Tasks (12/31/2026) ────────────────────────────────

def _statements(world):
    """How many statements one sync sends."""
    from sqlalchemy import event
    import database
    seen = []

    def count(*_a):
        seen.append(1)
    world.save_open()
    event.listen(database.engine, "before_cursor_execute", count)
    try:
        s = cubby_tasks.after_sync([FAC])
    finally:
        event.remove(database.engine, "before_cursor_execute", count)
    assert s["errors"] == []
    return len(seen), s


def test_a_sync_costs_the_same_however_many_tasks_were_ever_closed(world):
    """It read every link ever made again, one at a time, after every save."""
    counts = []
    for old in (0, 400):
        db = SessionLocal()
        for i in range(old):
            db.add(models.CubbyTaskLink(task_id=f"old_{i}", status="COMPLETED", facility_id=FAC, nexus_task_id="gone",
                                        created_at="2026-11-01", updated_at="2026-11-01", last_seen_at="2026-11-01"))
        db.commit()
        db.close()
        tids = [f"n{old}_{i}" for i in range(6)]
        for tid in tids:
            world.api_open[tid] = _api_task(tid, f"Task {tid}")
            world.wh[tid] = _wh_task(tid, f"Task {tid}", people=["Amy Bolanos"])
        world.sync()
        for tid in tids[:3]:                                  # three closed in Cubby, three still open
            world.api_open.pop(tid)
            world.wh[tid].update(status="COMPLETED", completed_at="2026-12-30T08:00:00")
        n, s = _statements(world)
        assert s["completedFromCubby"] == 3
        for tid in tids[3:]:
            world.api_open.pop(tid)
            world.wh[tid].update(status="COMPLETED", completed_at="2026-12-30T08:00:00")
        world.sync()
        counts.append(n)
    assert counts[1] <= counts[0] + 3


def test_a_task_closed_long_ago_still_reopens_from_cubby(world):
    world.api_open = {"t1": _api_task("t1", "Call")}
    world.wh = {"t1": _wh_task("t1", "Call", people=["Amy Bolanos"])}
    world.sync()
    row = world.api_open.pop("t1")
    world.wh["t1"].update(status="COMPLETED", completed_at="2026-11-02T08:00:00")
    world.sync()
    assert _tasks()["t1"].completed and _link("t1").status == "COMPLETED"
    world.api_open["t1"] = row
    world.wh["t1"].update(status="OPEN", completed_at=None)
    s = world.sync()
    assert s["reopenedFromCubby"] == 1 and not _tasks()["t1"].completed and len(_tasks()) == 1


def _repeating(world):
    world.api_open = {"t1": _api_task("t1", "Walk the lot", due="2026-12-30")}
    world.wh = {"t1": _wh_task("t1", "Walk the lot", people=["Amy Bolanos"])}
    world.sync()
    db = SessionLocal()
    t = db.query(models.Task).filter(models.Task.cubby_task_id == "t1").first()
    update_task(t.id, TaskUpdate(recurrence={"freq": "daily"}), BackgroundTasks(), OWNER_USER, db)
    return db, t


def test_a_task_closed_as_missed_is_never_completed_in_cubby(world):
    from routers.tasks import spawn_scheduled_occurrences
    db, t = _repeating(world)
    try:
        assert len(spawn_scheduled_occurrences(db, "2026-12-31")) == 1
        db.refresh(t)
        assert t.status == "missed" and t.completed
        assert _link("t1").push_status == ""
        # Done late after all: now it is work somebody did.
        update_task(t.id, TaskUpdate(status="completed"), BackgroundTasks(), OWNER_USER, db)
        assert _link("t1").push_status == "COMPLETED"
    finally:
        db.close()


def test_a_missed_task_opened_again_has_nothing_to_send(world):
    from routers.tasks import spawn_scheduled_occurrences
    db, t = _repeating(world)
    try:
        spawn_scheduled_occurrences(db, "2026-12-31")
        db.refresh(t)
        update_task(t.id, TaskUpdate(completed=False), BackgroundTasks(), OWNER_USER, db)
        assert _link("t1").push_status == ""
        update_task(t.id, TaskUpdate(completed=True), BackgroundTasks(), OWNER_USER, db)
        assert _link("t1").push_status == "COMPLETED"
    finally:
        db.close()


def test_notes_cut_short_halfway_are_not_posted_again(world, monkeypatch):
    from routers import task_util
    world.api_open = {"t1": _api_task("t1", "Call")}
    world.wh = {"t1": _wh_task("t1", "Call", people=["Amy Bolanos"])}
    world.sync()
    world.notes = [_note("1", "t1", "first"), _note("2", "t1", "second")]
    real = task_util.create_comment

    def stops(db, t, **kw):
        if "second" in kw["body"]:
            raise RuntimeError("the worker was restarted")
        return real(db, t, **kw)
    monkeypatch.setattr(task_util, "create_comment", stops)
    world.sync()
    monkeypatch.setattr(task_util, "create_comment", real)
    world.sync()
    world.sync()
    tid = _tasks()["t1"].id
    assert [b.split("\n")[1] for _, b in _comments(tid)] == ["first", "second"]
