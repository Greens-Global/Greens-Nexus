"""A private task is not published by filing it in a project (12/16/2026).

A private (restricted) task that sits in a project is shown to everyone who
sees that project. Opening a task up takes its owner, its creator, an editor
of its project or a manager (tasks._may_open_up) - but that bar was only
applied when the task's PARENT changed. A plain change of project (the
Project cell in a list), an extra project and bulk Move To asked for editor
on the destination alone, and everyone is an editor of an org-wide project:
so an assignee refused "make this visible to everyone" could publish the same
task by picking a project.

Throwaway SQLite, no network.  python -m pytest test_task_private_refile.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
from routers import tasks as T  # noqa: E402
from routers.task_util import gen_id, now_iso, task_visible_to  # noqa: E402


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(f"{__name__} deletes rows: run it on its own, python -m pytest {__name__}.py")


_assert_isolated()

OWNER = {"email": "owner@greensglobal.com", "level": 1}
HELPER = {"email": "helper@greensglobal.com", "level": 1}       # assigned the private task, nothing more
BYSTANDER = {"email": "bystander@greensglobal.com", "level": 1}
MANAGER = {"email": "manager@greensglobal.com", "level": 3}


class PrivateRefile(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except FileNotFoundError:
            pass

    def setUp(self):
        _assert_isolated()
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskProject, models.TaskActivity, models.TaskNotification,
                  models.NexusNotification, models.NexusEmployee, models.NexusSetting):
            self.db.query(m).execution_options(include_deleted=True).delete()
        for u in (OWNER, HELPER, BYSTANDER, MANAGER):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=u["email"], status="active",
                                             first_name=u["email"].split("@")[0]))
        now = now_iso()
        self.everyone = models.TaskProject(id="everyone", name="Company Wide", access_level="org",
                                           owner_email=MANAGER["email"], created_at=now, modified_at=now)
        self.second = models.TaskProject(id="second", name="Also Company Wide", access_level="org",
                                         owner_email=MANAGER["email"], created_at=now, modified_at=now)
        self.db.add_all([self.everyone, self.second])
        self.db.commit()
        cache.settings_config.invalidate()

    def tearDown(self):
        self.db.close()
        cache.settings_config.invalidate()

    def task(self, **kw):
        kw.setdefault("project_id", "")
        kw.setdefault("access_level", "restricted")
        kw.setdefault("owner_email", OWNER["email"])
        kw.setdefault("created_by", OWNER["email"])
        kw.setdefault("assignee_emails", [HELPER["email"]])
        kw.setdefault("assignee_email", HELPER["email"])
        t = models.Task(id=gen_id(), title=kw.pop("title", "Severance terms"), code=f"T-{gen_id()[:6]}",
                        status="not_started", attachment_ids=[], activity_ids=[], subtask_ids=[],
                        created_at=now_iso(), modified_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def patch(self, t, user, **fields):
        return T.update_task(t.id, T.TaskUpdate(**fields), BackgroundTasks(), user=user, db=self.db)

    def bulk(self, ids, user, **patch):
        return T.bulk_update(T.BulkUpdate(ids=ids, patch=patch), user=user, db=self.db)

    def refused(self, call):
        with self.assertRaises(HTTPException) as caught:
            call()
        self.assertEqual(caught.exception.status_code, 403)
        self.assertIn("private tasks", caught.exception.detail)

    def sees(self, user, t):
        self.db.expire_all()
        return task_visible_to(self.db, user, self.db.get(models.Task, t.id))

    # ── one task ──────────────────────────────────────────────────────────
    def test_an_assignee_cannot_publish_a_private_task_by_picking_a_project(self):
        t = self.task()
        self.assertFalse(self.sees(BYSTANDER, t))
        self.refused(lambda: self.patch(t, HELPER, project_id="everyone"))
        self.assertEqual(self.db.get(models.Task, t.id).project_id or "", "")
        self.assertFalse(self.sees(BYSTANDER, t))

    def test_nor_by_adding_it_to_a_second_project(self):
        t = self.task()
        self.refused(lambda: self.patch(t, HELPER, project_ids=["second"]))
        self.assertFalse(self.sees(BYSTANDER, t))

    def test_the_owner_and_a_manager_may(self):
        t = self.task()
        self.patch(t, OWNER, project_id="everyone")
        self.assertTrue(self.sees(BYSTANDER, t))
        u = self.task(title="Another")
        self.patch(u, MANAGER, project_id="everyone")
        self.assertEqual(self.db.get(models.Task, u.id).project_id, "everyone")

    def test_a_task_everyone_can_see_moves_as_before(self):
        t = self.task(access_level="org")
        self.patch(t, HELPER, project_id="everyone")
        self.assertEqual(self.db.get(models.Task, t.id).project_id, "everyone")

    def test_taking_a_private_task_out_of_a_project_shows_it_to_nobody_new(self):
        # Never refused by this rule (leaving a project keeps its own checks).
        t = self.task()
        T._require_open_up_for_refile(self.db, HELPER, t, [""])
        T._require_open_up_for_refile(self.db, HELPER, t, [])

    def test_an_edit_that_names_the_project_it_is_already_in_is_not_a_move(self):
        t = self.task(project_id="everyone")
        self.patch(t, HELPER, project_id="everyone", title="Severance terms, v2")
        self.assertEqual(self.db.get(models.Task, t.id).title, "Severance terms, v2")

    # ── many at once ──────────────────────────────────────────────────────
    def test_bulk_move_to_is_refused_the_same_way_and_moves_nothing(self):
        private = self.task()
        open_ = self.task(title="Open one", access_level="org")
        self.refused(lambda: self.bulk([open_.id, private.id], HELPER, project_id="everyone"))
        self.db.expire_all()
        self.assertEqual(self.db.get(models.Task, open_.id).project_id or "", "")     # all or nothing
        self.assertEqual(self.db.get(models.Task, private.id).project_id or "", "")

    def test_bulk_move_to_by_the_owner_goes_through(self):
        private = self.task()
        self.bulk([private.id], OWNER, project_id="everyone")
        self.assertEqual(self.db.get(models.Task, private.id).project_id, "everyone")


if __name__ == "__main__":
    unittest.main()
