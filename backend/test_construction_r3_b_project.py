"""Construction, 12/29/2026 - the job and its task project stay one thing.

Pins:
  * a project a live job points at cannot be binned in Tasks; one already in
    the Recycle Bin is brought back with its tasks, never replaced;
  * taking a person off a job takes them off the assignees and followers of
    its OPEN tasks (finished work stays in their name), and an outside guest
    taken off no longer sees the job's schedule through Tasks;
  * renaming, re-dating or archiving a job carries to its project;
  * meeting notes follow the job's people, and only the people who work the
    job start one.

Run: python -m pytest test_construction_r3_b_project.py -q -p no:cacheprovider
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)

import cache                # noqa: E402
import models               # noqa: E402
from construction_jobs_testkit import (A, ADMIN, CREW, CREW2, MGR_A, OUTSIDER, JobsBase)  # noqa: E402
from routers.task_util import visible_project_ids  # noqa: E402

PHOTO = {"url": "data:image/png;base64,iVBORw0KGgo=", "mime_type": "image/png", "size_bytes": 8}
GUEST = "pat@subco.example"


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self.db.query(models.NexusNote).delete(synchronize_session=False)   # not in the kit's list
        self.db.add(models.NexusGroup(id="grp-tasks", name="Everyone", allowed_modules="tasks:editor"))
        for em in (CREW, CREW2, MGR_A, OUTSIDER):
            self.db.add(models.NexusGroupMember(group_id="grp-tasks", email=em))
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/task-project", json={})
        self.assertEqual(r.status_code, 201, r.text)
        self.tp = self.fresh(models.ConstructionProject, "pa").task_project_id

    def punch(self, pid, who=CREW2, assignee=CREW, done=False):
        self.as_(who)
        r = self.client.post("/construction/projects/pa/punch",
                             json={"id": pid, "title": "Touch up paint", "assignee_emails": [assignee]})
        self.assertEqual(r.status_code, 201, r.text)
        if done:
            self.as_(assignee)
            r = self.client.post(f"/construction/punch/{pid}/done", json={"done": True, "photo": PHOTO})
            self.assertEqual(r.status_code, 200, r.text)

    def edit(self, **body):
        self.as_(MGR_A)
        r = self.client.patch("/construction/projects/pa", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()


class TheProjectIsTheJobs(Base):
    def test_it_cannot_be_binned_in_tasks(self):
        self.as_(ADMIN)
        r = self.client.delete(f"/task-projects/{self.tp}")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(r.json()["detail"], "This is the schedule of the job Job A.")
        self.assertIsNotNone(self.fresh(models.TaskProject, self.tp))

    def test_one_already_in_the_bin_is_brought_back_not_replaced(self):
        self.punch("p-1")
        before = self.db.query(models.Task).filter_by(project_id=self.tp).count()
        # As a delete before today left it: the project and its tasks in the Recycle Bin.
        tp = self.fresh(models.TaskProject, self.tp)
        tp.deleted_at, tp.deleted_by = "2026-12-20T00:00:00+00:00", ADMIN
        for t in self.db.query(models.Task).filter_by(project_id=self.tp).all():
            t.deleted_at, t.deleted_by, t.deleted_with = tp.deleted_at, ADMIN, self.tp
        self.db.commit()
        self.as_(MGR_A)
        self.assertIsNone(self.client.get("/construction/projects/pa/schedule").json()["taskProject"])
        self.as_(CREW)
        r = self.client.post("/construction/projects/pa/punch", json={"id": "p-2", "title": "After"})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(self.fresh(models.ConstructionProject, "pa").task_project_id, self.tp)   # the same project
        self.assertEqual(self.db.query(models.Task).filter_by(project_id=self.tp).count(), before + 1)
        self.as_(MGR_A)
        self.assertEqual(self.client.get("/construction/projects/pa/schedule").json()["punch"]["total"], 2)


class TakenOffTheJob(Base):
    def test_open_work_leaves_their_name_and_finished_work_stays(self):
        self.punch("p-open")
        self.punch("p-done", done=True)
        t = self.fresh(models.Task, "p-open")
        t.follower_emails = [CREW, MGR_A]
        self.db.commit()
        self.edit(worker_emails=[CREW2])
        tp = self.fresh(models.TaskProject, self.tp)
        self.assertNotIn(CREW, tp.member_emails)
        open_, done = self.fresh(models.Task, "p-open"), self.fresh(models.Task, "p-done")
        self.assertEqual((open_.assignee_emails, open_.assignee_email or ""), ([], ""))
        self.assertEqual(open_.follower_emails, [MGR_A])
        self.assertEqual(done.assignee_emails, [CREW])           # the record of who did it
        lines = [a.detail for a in self.db.query(models.TaskActivity).filter_by(entity_id="p-open").all()]
        self.assertTrue(any("no longer on the job Job A" in d for d in lines), lines)
        # The job page, and other people's tasks, are closed to them.
        self.as_(CREW)
        self.assertEqual(self.client.get("/construction/projects/pa/schedule").status_code, 403)

    def test_someone_still_on_the_job_keeps_their_work(self):
        self.punch("p-open", who=CREW, assignee=CREW2)
        self.edit(worker_emails=[CREW2])
        self.assertEqual(self.fresh(models.Task, "p-open").assignee_emails, [CREW2])

    def test_an_outside_guest_taken_off_stops_seeing_the_schedule(self):
        self.db.add(models.NexusEmployee(id="e-guest", first_name="Pat", last_name="Partner", work_email=GUEST,
                                         status="active", deleted_at="", company=A, identity_type="guest"))
        job = self.db.get(models.ConstructionProject, "pa")
        job.worker_emails = list(job.worker_emails) + [GUEST]
        self.db.commit()
        self.punch("p-done", assignee=CREW)
        t = self.fresh(models.Task, "p-done")       # finished work in the guest's name
        t.assignee_emails, t.assignee_email, t.completed, t.status = [GUEST], GUEST, True, "completed"
        self.db.commit()
        guest = {"email": GUEST, "external": True, "level": 1}
        self.assertIn(self.tp, visible_project_ids(self.db, guest))
        self.edit(worker_emails=[CREW, CREW2])
        self.db.expire_all()
        self.assertNotIn(self.tp, visible_project_ids(self.db, guest))
        self.assertEqual(self.fresh(models.Task, "p-done").assignee_emails, [GUEST])


class CarriedToTasks(Base):
    def test_a_rename_new_dates_and_archive_reach_the_project(self):
        self.edit(name="Job A - Phase 2", start_on="2027-01-04", target_finish_on="2027-06-30")
        tp = self.fresh(models.TaskProject, self.tp)
        self.assertEqual((tp.name, tp.start_on, tp.due_on), ("Job A - Phase 2", "2027-01-04", "2027-06-30"))
        self.edit(status="archived")
        self.assertTrue(self.fresh(models.TaskProject, self.tp).archived)
        self.edit(status="active")
        self.assertFalse(self.fresh(models.TaskProject, self.tp).archived)

    def test_an_edit_that_changes_none_of_them_leaves_the_project_alone(self):
        was = self.fresh(models.TaskProject, self.tp).modified_at
        self.edit(phase="Finishes")
        self.assertEqual(self.fresh(models.TaskProject, self.tp).modified_at, was)


class MeetingNotes(Base):
    def _meeting(self, who=MGR_A):
        self.as_(who)
        r = self.client.post("/construction/projects/pa/meetings")
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def test_they_follow_the_jobs_people(self):
        nid = self._meeting()
        self.edit(worker_emails=[CREW2, OUTSIDER])
        self.as_(CREW)                               # taken off
        self.assertIn(self.client.get(f"/notes/{nid}").status_code, (403, 404))
        self.as_(OUTSIDER)                           # added after the meeting was made
        seen = self.client.get("/construction/projects/pa/connected").json()["meetings"]
        self.assertEqual([m["id"] for m in seen], [nid])
        self.assertEqual(self.client.get(f"/notes/{nid}").status_code, 200)
        self.as_(CREW2)                              # was there, still is
        self.assertEqual(self.client.get(f"/notes/{nid}").status_code, 200)

    def test_only_the_people_who_work_the_job_start_one(self):
        self.edit(executive_emails=[OUTSIDER])
        self.as_(OUTSIDER)                           # reads the job, works nothing on it
        self.assertEqual(self.client.get("/construction/projects/pa/connected").status_code, 200)
        self.assertEqual(self.client.post("/construction/projects/pa/meetings").status_code, 403)
        self._meeting(CREW)

    def test_a_second_press_with_the_same_key_makes_one_note(self):
        self.as_(MGR_A)
        key = {"Idempotency-Key": "meeting-key-0001"}
        a = self.client.post("/construction/projects/pa/meetings", headers=key)
        b = self.client.post("/construction/projects/pa/meetings", headers=key)
        self.assertEqual((a.status_code, b.status_code), (201, 201))
        self.assertEqual(a.json()["id"], b.json()["id"])
        self.assertEqual(len(self.client.get("/construction/projects/pa/connected").json()["meetings"]), 1)


if __name__ == "__main__":
    import unittest
    unittest.main()
