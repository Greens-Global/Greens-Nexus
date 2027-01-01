"""
Referential-integrity regressions (QA audit, Aug 2026) plus the Asana
duplicate-comment race.

Covers the leftovers after the permission/validation/notification passes:
  M-2  deleting a section left its tasks pointing at a section that no longer
       resolves, so they vanished from section-grouped views.
  M-8  an attachment could be tagged with a comment belonging to a DIFFERENT
       task.
  L-3  a dependency on a nonexistent task id was accepted.
  L-5  a collaborator that wasn't an email address was accepted.
  ---  a pull racing an outbound push created a SECOND copy of a comment
       Nexus had just pushed (the [Nexus - ...] duplicate seen on dev).

Uses a throwaway sqlite file. No network.

Run with: python -m unittest test_task_integrity -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException, BackgroundTasks

import database
import models
from routers.task_util import gen_id, now_iso
from routers.tasks import (
    delete_section, add_attachment, update_task, AttachmentCreate, TaskUpdate,
)

USER = {"email": "sagar@greensglobal.com", "level": 3}


class ReferentialIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskSection, models.TaskComment,
                  models.TaskAttachment, models.TaskProject, models.TaskActivity, models.NexusEmployee):
            self.db.query(m).delete()
        # A collaborator is a directory person (Oct 21 2026).
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="a.b@greensglobal.com", first_name="A"))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _task(self, **kw):
        t = models.Task(id=gen_id(), title="T", code="TASK-1", status="not_started",
                        created_at=now_iso(), modified_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t

    # ── M-2 ──────────────────────────────────────────────────────────────
    def test_deleting_a_section_releases_its_tasks(self):
        s = models.TaskSection(id=gen_id(), project_id="", name="Doing",
                               position=0, created_at=now_iso())
        self.db.add(s)
        self.db.commit()
        t = self._task(section_id=s.id)
        before = t.modified_at

        delete_section(s.id, user=USER, db=self.db)

        refreshed = self.db.get(models.Task, t.id)
        self.assertEqual(refreshed.section_id, "")
        self.assertNotEqual(refreshed.modified_at, before,
                            "modified_at must bump so GET /tasks/delta carries the change")

    def test_deleting_a_section_leaves_other_sections_tasks_alone(self):
        keep = models.TaskSection(id=gen_id(), project_id="", name="Keep",
                                  position=0, created_at=now_iso())
        drop = models.TaskSection(id=gen_id(), project_id="", name="Drop",
                                  position=1, created_at=now_iso())
        self.db.add_all([keep, drop])
        self.db.commit()
        kept = self._task(section_id=keep.id)

        delete_section(drop.id, user=USER, db=self.db)

        self.assertEqual(self.db.get(models.Task, kept.id).section_id, keep.id)

    # ── M-8 ──────────────────────────────────────────────────────────────
    def test_an_attachment_cannot_borrow_a_comment_from_another_task(self):
        a, b = self._task(), self._task()
        c = models.TaskComment(id=gen_id(), task_id=a.id, author_email=USER["email"],
                               body="<p>on task a</p>", created_at=now_iso())
        self.db.add(c)
        self.db.commit()
        with self.assertRaises(HTTPException) as ctx:
            add_attachment(b.id, AttachmentCreate(name="x.png", url="data:x", comment_id=c.id),
                           user=USER, db=self.db)
        self.assertEqual(ctx.exception.status_code, 422)

    def test_an_attachment_on_its_own_tasks_comment_is_fine(self):
        a = self._task()
        c = models.TaskComment(id=gen_id(), task_id=a.id, author_email=USER["email"],
                               body="<p>hi</p>", created_at=now_iso())
        self.db.add(c)
        self.db.commit()
        out = add_attachment(a.id, AttachmentCreate(name="x.png", url="data:x", comment_id=c.id),
                             user=USER, db=self.db)
        self.assertEqual(out["commentId"], c.id)

    def test_an_unknown_comment_id_is_rejected(self):
        a = self._task()
        with self.assertRaises(HTTPException):
            add_attachment(a.id, AttachmentCreate(name="x.png", url="data:x",
                                                  comment_id="no-such-comment"),
                           user=USER, db=self.db)

    def test_a_task_level_attachment_still_needs_no_comment(self):
        a = self._task()
        out = add_attachment(a.id, AttachmentCreate(name="x.png", url="data:x"),
                             user=USER, db=self.db)
        self.assertIsNone(out["commentId"])

    # ── L-3 ──────────────────────────────────────────────────────────────
    def test_a_dependency_on_a_nonexistent_task_is_rejected(self):
        """It looks blocked in the payload but the completion gate ignores it,
        so the task behaves as if it were not blocked at all."""
        t = self._task()
        with self.assertRaises(HTTPException) as ctx:
            update_task(t.id, TaskUpdate(blocked_by_ids=["ghost-id"]),
                        BackgroundTasks(), user=USER, db=self.db)
        self.assertEqual(ctx.exception.status_code, 422)

    def test_a_dependency_on_a_real_task_still_works(self):
        a, b = self._task(), self._task()
        out = update_task(a.id, TaskUpdate(blocked_by_ids=[b.id]),
                          BackgroundTasks(), user=USER, db=self.db)
        self.assertEqual(out["blockedByIds"], [b.id])

    # ── L-5 ──────────────────────────────────────────────────────────────
    def test_a_collaborator_must_be_an_email_address(self):
        t = self._task()
        with self.assertRaises(HTTPException) as ctx:
            update_task(t.id, TaskUpdate(follower_emails=["not-an-address"]),
                        BackgroundTasks(), user=USER, db=self.db)
        self.assertEqual(ctx.exception.status_code, 422)

    def test_real_addresses_are_still_accepted_and_normalized(self):
        t = self._task()
        out = update_task(t.id, TaskUpdate(follower_emails=["A.B@greensglobal.com", "a.b@greensglobal.com"]),
                          BackgroundTasks(), user=USER, db=self.db)
        self.assertEqual(out["followerIds"], ["a.b@greensglobal.com"])

    # ── sections, the 01/01/2027 review ──────────────────────────────────
    def _section(self, n, **kw):
        s = models.TaskSection(id=gen_id(), project_id="", name="Doing", position=0, created_at=now_iso())
        self.db.add(s)
        self.db.commit()
        return s.id, [self._task(section_id=s.id, created_by=USER["email"], **kw).id for _ in range(n)]

    def test_deleting_a_section_releases_a_task_in_the_trash_too(self):
        sid, [tid] = self._section(1, deleted_at=now_iso())
        delete_section(sid, user=USER, db=self.db)
        t = self.db.query(models.Task).execution_options(include_deleted=True).filter_by(id=tid).one()
        self.assertEqual(t.section_id, "")
        self.assertTrue(t.deleted_at)
        self.assertEqual(self.db.query(models.TaskActivity).filter_by(entity_id=tid, type="field_changed").count(), 1)

    def test_deleting_a_big_section_costs_no_more_statements_and_one_ping(self):
        from unittest import mock
        from sqlalchemy import event
        import routers.tasks as tasks_router
        counts, pings = [], []
        for n in (3, 40):
            sid, ids = self._section(n)
            seen = []

            def spy(conn, cursor, statement, params, context, many):
                seen.append(statement)
            db = database.SessionLocal()
            event.listen(database.engine, "before_cursor_execute", spy)
            try:
                with mock.patch.object(tasks_router, "fire_task_event", side_effect=lambda *a: pings.append(a)):
                    delete_section(sid, user=USER, db=db)
            finally:
                event.remove(database.engine, "before_cursor_execute", spy)
                db.close()
            counts.append(len(seen))
            self.assertEqual(self.db.query(models.TaskActivity).filter(
                models.TaskActivity.entity_id.in_(ids), models.TaskActivity.type == "field_changed").count(), n)
            self.assertEqual(self.db.query(models.WorkflowEvent).filter(
                models.WorkflowEvent.subject_id.in_(ids)).count(), n)
        self.assertLessEqual(counts[1], counts[0] + 1, counts)
        self.assertEqual(pings, [("", "bulk"), ("", "bulk")])

    def test_a_negative_page_is_read_as_the_first(self):
        from routers.tasks import get_task_inbound_log, get_task_notify_log, global_activity
        t = self._task()
        for _ in range(3):
            self.db.add(models.TaskActivity(id=gen_id(), entity_kind="task", entity_id=t.id, type="created", at=now_iso()))
            self.db.add(models.TaskEmailLog(id=gen_id(), task_id=t.id, idempotency_key=gen_id(), created_at=now_iso()))
            self.db.add(models.TaskInboundEmail(id=gen_id(), task_id=t.id, internet_message_id=gen_id(), processed_at=now_iso()))
        self.db.commit()
        # Postgres refuses a negative LIMIT or OFFSET outright (a 500); SQLite reads it as no limit.
        self.assertEqual(len(global_activity(limit=-5, db=self.db)), 1)
        boss = {"email": "boss@greensglobal.com", "level": 5}
        for read in (get_task_notify_log, get_task_inbound_log):
            self.assertEqual(len(read(task_id=t.id, status="", limit=-5, offset=-5, user=boss, db=self.db)["rows"]), 1)


if __name__ == "__main__":
    unittest.main()
