"""Construction, 12/29/2026 - the punch list keeps its rules from every door.

Pins:
  * Verified is the job manager's from Tasks' own screens too: a crew member
    cannot pick the Verified status on a punch item (single or bulk), cannot
    take a manager's Verified away through Tasks, and cannot take Done back
    on a verified item through Construction; a job manager can do all three;
  * the job keeps its Punch section and Verified status BY ID (written when
    the project is stamped, found by name once for an older job), so the
    list does not depend on a name;
  * the Punch section of a live job cannot be renamed or deleted in Tasks,
    and only a job manager moves an item out of it;
  * Done taken back - from Construction or from Tasks - clears the Done
    photo: the next Done needs a new one;
  * a manager of the job's company who is not on its lists can add an item
    and send one back, as they could already verify;
  * punch_waiting counts Done-not-Verified for the attention line.

Run: python -m pytest test_construction_r3_b_punch.py -q -p no:cacheprovider
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import cache                # noqa: E402
import construction_tasks   # noqa: E402
import models               # noqa: E402
from construction_jobs_testkit import (CREW, CREW2, MGR_A, MGR_A2, JobsBase)  # noqa: E402

PHOTO = {"url": "data:image/png;base64,iVBORw0KGgo=", "mime_type": "image/png", "size_bytes": 8}


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        # The ordinary Tasks grant, as the crew have in production.
        self.db.add(models.NexusGroup(id="grp-tasks", name="Everyone", allowed_modules="tasks:editor"))
        for em in (CREW, CREW2, MGR_A, MGR_A2):
            self.db.add(models.NexusGroupMember(group_id="grp-tasks", email=em))
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/task-project", json={})
        self.assertEqual(r.status_code, 201, r.text)
        self.job_row = self.fresh(models.ConstructionProject, "pa")
        self.tp = self.job_row.task_project_id

    def punch(self, pid, done=True, who=CREW):
        self.as_(who)
        r = self.client.post("/construction/projects/pa/punch", json={"id": pid, "title": "Touch up paint"})
        self.assertEqual(r.status_code, 201, r.text)
        if done:
            r = self.client.post(f"/construction/punch/{pid}/done", json={"done": True, "photo": PHOTO})
            self.assertEqual(r.status_code, 200, r.text)

    def verify(self, pid):
        self.as_(MGR_A)
        self.assertEqual(self.client.post(f"/construction/punch/{pid}/verify", json={"verified": True}).status_code, 200)

    def counts(self):
        self.as_(MGR_A)
        return self.client.get("/construction/projects/pa/schedule").json()["punch"]

    def ver_id(self):
        return self.fresh(models.ConstructionProject, "pa").verified_status_id


class VerifiedIsTheManagers(Base):
    def test_a_crew_member_cannot_verify_through_tasks(self):
        self.punch("p-1")
        self.verify("p-1")
        self.punch("p-2")
        ver = self.ver_id()
        self.assertTrue(ver)
        self.as_(CREW)
        r = self.client.patch("/tasks/p-2", json={"status": ver, "completed": True})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("job manager", r.json()["detail"])
        self.assertEqual(self.client.patch("/tasks/p-2", json={"status": ver}).status_code, 403)
        r = self.client.post("/tasks/bulk", json={"ids": ["p-2"], "patch": {"status": ver}})
        self.assertEqual(r.status_code, 403, r.text)       # the bulk door asks the same
        self.assertEqual(self.counts(), {"open": 0, "done": 1, "verified": 1, "total": 2})

    def test_a_crew_member_cannot_take_verified_away(self):
        self.punch("p-1")
        self.verify("p-1")
        self.as_(CREW2)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"status": "completed"}).status_code, 403)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"completed": False}).status_code, 403)
        r = self.client.post("/construction/punch/p-1/done", json={"done": False})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self.counts()["verified"], 1)

    def test_a_job_manager_still_does_all_of_it(self):
        self.punch("p-1")
        ver = None
        self.verify("p-1")
        ver = self.ver_id()
        self.as_(MGR_A)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"status": "completed"}).status_code, 200)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"status": ver, "completed": True}).status_code, 200)
        self.assertEqual(self.counts()["verified"], 1)
        # Sent back by the manager: Done and Verified both go.
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": False}).status_code, 200)
        self.assertEqual(self.counts(), {"open": 1, "done": 0, "verified": 0, "total": 1})

    def test_a_task_outside_the_punch_list_is_not_asked_about(self):
        sec = next(s for s in self.db.query(models.TaskSection).filter_by(project_id=self.tp).all()
                   if s.name != construction_tasks.PUNCH)
        self.as_(MGR_A)
        r = self.client.post("/tasks", json={"title": "Order the doors", "project_id": self.tp, "section_id": sec.id,
                                             "assignee_emails": [CREW]})
        self.assertIn(r.status_code, (200, 201), r.text)
        self.as_(CREW)
        self.assertEqual(self.client.patch(f"/tasks/{r.json()['id']}", json={"completed": True}).status_code, 200)


class ByIdNotByName(Base):
    def test_the_job_keeps_both_ids_from_the_stamp(self):
        sec = self.db.get(models.TaskSection, self.job_row.punch_section_id)
        self.assertEqual((sec.name, sec.project_id), ("Punch", self.tp))
        ver = self.db.get(models.TaskCustomStatus, self.job_row.verified_status_id)
        self.assertEqual(ver.label, "Verified")

    def test_an_older_job_finds_them_by_name_once(self):
        job = self.fresh(models.ConstructionProject, "pa")
        sid = job.punch_section_id
        job.punch_section_id = job.verified_status_id = ""
        self.db.commit()
        self.punch("p-1")
        self.verify("p-1")
        job = self.fresh(models.ConstructionProject, "pa")
        self.assertEqual(job.punch_section_id, sid)
        self.assertTrue(job.verified_status_id)

    def test_the_punch_section_cannot_be_renamed_or_deleted(self):
        self.punch("p-1", done=False)
        sid = self.job_row.punch_section_id
        for who in (CREW, MGR_A):
            self.as_(who)
            r = self.client.patch(f"/tasks/meta/sections/{sid}", json={"name": "Deficiencies", "project_id": self.tp})
            self.assertEqual(r.status_code, 409, r.text)
            self.assertIn("punch list of the job Job A", r.json()["detail"])
            self.assertEqual(self.client.delete(f"/tasks/meta/sections/{sid}").status_code, 409)
        self.assertEqual(self.db.get(models.TaskSection, sid).name, "Punch")
        self.assertEqual(self.counts()["total"], 1)
        # Any other section of the job is Tasks' own.
        other = next(s for s in self.db.query(models.TaskSection).filter_by(project_id=self.tp).all() if s.id != sid)
        self.as_(MGR_A)
        self.assertEqual(self.client.patch(f"/tasks/meta/sections/{other.id}",
                                           json={"name": "Site Prep", "project_id": self.tp}).status_code, 200)

    def test_a_name_changed_behind_the_door_no_longer_loses_the_list(self):
        self.punch("p-1", done=False)
        sec = self.db.get(models.TaskSection, self.job_row.punch_section_id)
        sec.name = "Deficiencies"          # as an older rename left it
        self.db.commit()
        self.assertEqual(self.counts()["total"], 1)
        self.as_(CREW)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"completed": True}).status_code, 422)   # still needs its photo

    def test_only_a_job_manager_moves_an_item_off_the_list(self):
        self.punch("p-1", done=False)
        other = next(s for s in self.db.query(models.TaskSection).filter_by(project_id=self.tp).all()
                     if s.id != self.job_row.punch_section_id)
        self.as_(CREW)
        r = self.client.patch("/tasks/p-1", json={"section_id": other.id})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"project_id": ""}).status_code, 403)
        self.as_(MGR_A)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"section_id": other.id}).status_code, 200)


class TheDonePhoto(Base):
    def test_done_taken_back_needs_a_new_photo(self):
        self.punch("p-1")
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": False}).status_code, 200)
        meta = self.fresh(models.ConstructionPunchMeta, "p-1")
        self.assertEqual((meta.done_media_id, meta.done_photo_url, meta.done_by), ("", "", ""))
        # The photo itself stays on the job.
        self.assertEqual(self.db.query(models.ConstructionMedia).filter_by(task_id="p-1", deleted_at="").count(), 1)
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": True}).status_code, 422)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"completed": True}).status_code, 422)
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": True, "photo": PHOTO}).status_code, 200)

    def test_reopened_from_tasks_needs_a_new_photo_too(self):
        self.punch("p-1")
        self.as_(CREW)
        self.assertEqual(self.client.patch("/tasks/p-1", json={"completed": False}).status_code, 200)
        self.assertEqual(self.fresh(models.ConstructionPunchMeta, "p-1").done_media_id, "")
        self.assertEqual(self.client.patch("/tasks/p-1", json={"completed": True}).status_code, 422)


class TheCompanyManager(Base):
    def test_a_manager_not_on_the_lists_adds_and_sends_back(self):
        self.punch("p-1")
        self.as_(MGR_A2)                 # a manager in the job's company, on neither list
        view = self.client.get("/construction/projects/pa/schedule").json()
        self.assertEqual((view["canEdit"], view["canLog"]), (True, True))
        r = self.client.post("/construction/projects/pa/punch", json={"id": "p-walk", "title": "Walk item"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(self.client.post("/construction/punch/p-walk/spot", json={"location_text": "Unit 4"}).status_code, 200)
        self.assertEqual(self.client.post("/construction/punch/p-1/done", json={"done": False}).status_code, 200)


class Waiting(Base):
    def test_punch_waiting_counts_done_not_verified(self):
        self.punch("p-1")
        self.punch("p-2")
        self.punch("p-3", done=False)
        self.verify("p-1")
        job = self.fresh(models.ConstructionProject, "pa")
        self.assertEqual(construction_tasks.punch_waiting(self.db, [job]), {"pa": 1})
        self.assertEqual(construction_tasks.punch_waiting(self.db, ["pa", "pb"]), {"pa": 1, "pb": 0})
        self.assertEqual(construction_tasks.punch_waiting(self.db, [self.tp]), {self.tp: 1})
        self.assertEqual(construction_tasks.punch_waiting(self.db, []), {})


class EveryDoorAsks(Base):
    """01/01/2027, the Tasks review: delete, create, import, a subtask pull and
    a move INTO the list asked nothing."""
    def setUp(self):
        super().setUp()
        self.sid = self.job_row.punch_section_id

    def delete(self, tid, who):
        self.as_(who)
        return self.client.delete(f"/tasks/{tid}").status_code

    def task(self, who=CREW, **body):
        self.as_(who)
        return self.client.post("/tasks", json={"title": "Item", "project_id": self.tp, **body})

    def test_crew_delete_only_their_own_unverified_item(self):
        for pid in ("p-1", "p-2", "p-3", "p-4"):
            self.punch(pid, done=pid != "p-3")
        self.verify("p-1")
        self.assertEqual(self.delete("p-1", CREW), 403)         # Verified, though theirs
        self.assertEqual(self.delete("p-2", CREW2), 403)        # somebody else's
        self.assertEqual(self.delete("p-3", CREW), 204)         # theirs, open
        self.assertEqual(self.delete("p-4", CREW), 204)         # theirs, done and not verified yet
        self.assertEqual(self.delete("p-1", MGR_A), 204)
        self.assertEqual(self.delete("p-2", MGR_A2), 204)
        self.assertEqual(self.counts()["total"], 0)

    def test_deleting_a_task_over_a_punch_item_asks_too(self):
        self.punch("p-1")
        self.verify("p-1")
        top = self.task().json()["id"]
        row = self.db.get(models.Task, "p-1")
        row.parent_task_id = top                                # older data: still in the section
        self.db.commit()
        self.assertEqual(self.delete(top, CREW), 403)
        self.assertEqual(self.delete(top, MGR_A), 204)

    def test_an_item_is_never_born_done_or_verified(self):
        self.punch("p-1")
        self.verify("p-1")
        ver = self.ver_id()
        self.assertEqual(self.task(section_id=self.sid, status=ver).status_code, 403)
        self.assertEqual(self.task(section_id=self.sid, status="completed").status_code, 422)
        self.assertEqual(self.task(MGR_A, section_id=self.sid, status=ver).status_code, 422)
        self.assertEqual(self.task(section_id=self.sid).status_code, 201)       # an ordinary one is the crew's to add
        self.assertEqual(self.task(status="completed").status_code, 201)        # outside the list nothing changes
        self.assertEqual(self.counts(), {"open": 1, "done": 0, "verified": 1, "total": 2})

    def test_a_done_or_verified_task_is_not_moved_into_the_list(self):
        self.punch("p-1")
        self.verify("p-1")
        ver = self.ver_id()
        done = self.task(status="completed").json()["id"]
        fake = self.task().json()["id"]
        self.client.patch(f"/tasks/{fake}", json={"completed": True})
        self.assertEqual(self.client.patch(f"/tasks/{fake}", json={"status": ver, "completed": True}).status_code, 200)
        self.assertEqual(self.client.patch(f"/tasks/{done}", json={"section_id": self.sid}).status_code, 422)
        self.assertEqual(self.client.patch(f"/tasks/{fake}", json={"section_id": self.sid}).status_code, 403)
        r = self.client.post("/tasks/bulk", json={"ids": [fake], "patch": {"section_id": self.sid}})
        self.assertEqual(r.status_code, 403, r.text)
        open_one = self.task().json()["id"]
        self.assertEqual(self.client.patch(f"/tasks/{open_one}", json={"section_id": self.sid}).status_code, 200)

    def test_an_item_is_not_pulled_off_the_list_as_a_subtask(self):
        self.punch("p-1", done=False)
        top = self.task().json()["id"]
        self.assertEqual(self.client.patch(f"/tasks/{top}", json={"subtask_ids": ["p-1"]}).status_code, 403)
        self.assertEqual(self.fresh(models.Task, "p-1").section_id, self.sid)
        self.as_(MGR_A)
        self.assertEqual(self.client.patch(f"/tasks/{top}", json={"subtask_ids": ["p-1"]}).status_code, 200)

    def test_a_phones_resend_racing_the_first_try_answers_with_the_item(self):
        from unittest import mock
        import database
        from routers import tasks as T
        real, once = T._next_code, [1]

        def first(db):
            if once:
                once.pop()
                other = database.SessionLocal()
                other.add(models.Task(id="p-race", code="T-first", title="Touch up paint", project_id=self.tp,
                                      section_id=self.sid, created_by=CREW, created_at="2026-12-31T00:00:00+00:00",
                                      modified_at="2026-12-31T00:00:00+00:00"))
                other.commit()
                other.close()
            return real(db)
        self.as_(CREW)
        with mock.patch.object(T, "_next_code", first):
            r = self.client.post("/construction/projects/pa/punch", json={"id": "p-race", "title": "Touch up paint"})
        self.assertEqual((r.status_code, r.json()["id"]), (201, "p-race"), r.text)
        self.assertEqual(self.counts()["total"], 1)

    def test_import_cannot_make_a_done_item(self):
        # A Punch section that came with a project template can be one the
        # import files under (custom); the one Nexus makes itself is not.
        self.db.get(models.TaskSection, self.sid).custom = True
        self.db.commit()
        rows = [{"row": 2, "title": "Door sticks", "status": "Completed"}, {"row": 3, "title": "Paint the trim"}]
        self.as_(CREW)
        r = self.client.post("/tasks/import", json={"project_id": self.tp, "section_id": self.sid, "rows": rows,
                                                    "dry_run": False})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["created"], [e["row"] for e in r.json()["errors"]]), (1, [2]))
        self.assertEqual(self.counts(), {"open": 1, "done": 0, "verified": 0, "total": 1})


if __name__ == "__main__":
    import unittest
    unittest.main()
