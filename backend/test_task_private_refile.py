"""A private task is not published by filing it in a project (12/16/2026).

A private (restricted) task that sits in a project is shown to everyone who
sees that project. Opening a task up takes its owner, its creator, an editor
of its project or a manager (tasks._may_open_up) - but that bar was only
applied when the task's PARENT changed. A plain change of project (the
Project cell in a list), an extra project and bulk Move To asked for editor
on the destination alone, and everyone is an editor of an org-wide project:
so an assignee refused "make this visible to everyone" could publish the same
task by picking a project.

The subtasks go with their task (12/22/2026): left behind, they stayed with
the old project's people and went to the Recycle Bin when it was deleted.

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
        self.db.query(models.TaskSection).delete()
        for pid in ("p1", "p2"):
            self.db.add(models.TaskProject(id=pid, name=pid, access_level="restricted", owner_email=OWNER["email"],
                                           created_at=now, modified_at=now))
            self.db.add(models.TaskSection(id=f"s-{pid}", project_id=pid, name="Doing", position=0, created_at=now))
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

    # ── the subtasks go too (12/22/2026) ──────────────────────────────────
    def child(self, parent, **kw):
        kw.setdefault("access_level", "org")
        kw.setdefault("project_id", parent.project_id)
        c = self.task(title=kw.pop("title", "Child"), parent_task_id=parent.id, **kw)
        parent.subtask_ids = [*(parent.subtask_ids or []), c.id]
        self.db.commit()
        return c

    def row(self, t):
        self.db.expire_all()
        return self.db.query(models.Task).execution_options(include_deleted=True).filter_by(id=t.id).one()

    def tree(self):
        main = self.task(title="Main", access_level="org", project_id="p1")
        kid = self.child(main, section_id="s-p1", team_id="team-1", project_ids=["second"])
        grand = self.child(kid, title="Grand")
        blank = self.child(main, title="Blank", project_id="")
        binned = self.child(main, title="Binned", deleted_at=now_iso())
        return main, kid, grand, blank, binned

    def check_moved(self, kid, grand, blank, binned):
        k = self.row(kid)
        self.assertEqual((k.project_id, k.section_id, k.team_id, k.project_ids), ("p2", "", "", ["second"]))
        self.assertEqual(self.row(grand).project_id, "p2")
        self.assertEqual(self.row(blank).project_id, "")      # still reached through its parent
        self.assertEqual(self.row(binned).project_id, "p2")
        moved = [a for a in self.db.query(models.TaskActivity).filter_by(entity_id=kid.id).all()
                 if (a.field_change or {}).get("field") == "projectId"]
        self.assertEqual([(a.field_change["from"], a.field_change["to"]) for a in moved], [("p1", "p2")])

    def test_one_task_takes_its_subtree(self):
        main, *rest = self.tree()
        self.patch(main, OWNER, project_id="p2")
        self.check_moved(*rest)

    def test_bulk_move_to_takes_each_subtree(self):
        main, *rest = self.tree()
        self.bulk([main.id], OWNER, project_id="p2")
        self.check_moved(*rest)

    def test_a_subtask_in_the_same_batch_as_its_parent_moves_once(self):
        main, *rest = self.tree()
        self.bulk([main.id, rest[0].id], OWNER, project_id="p2")
        self.check_moved(*rest)

    def test_deleting_the_old_project_leaves_the_moved_subtasks_alone(self):
        from routers import task_projects as P
        main, kid, grand, *_ = self.tree()
        self.patch(main, OWNER, project_id="p2")
        P.delete_project("p1", user=OWNER, db=self.db)
        for t in (main, kid, grand):
            self.assertFalse(self.row(t).deleted_at)

    def test_a_private_subtask_the_mover_may_not_open_up_refuses_the_move(self):
        main = self.task(title="Main", access_level="org")
        kid = self.child(main, access_level="restricted", owner_email=MANAGER["email"], created_by=MANAGER["email"])
        self.refused(lambda: self.patch(main, HELPER, project_id="everyone"))
        self.refused(lambda: self.bulk([main.id], HELPER, project_id="everyone"))
        self.assertEqual(self.row(main).project_id, "")
        self.assertFalse(self.sees(BYSTANDER, kid))
        self.patch(main, MANAGER, project_id="everyone")
        self.assertEqual(self.row(main).project_id, "everyone")

    def test_moving_and_making_private_in_one_edit_does_both(self):
        main, kid, *_ = self.tree()
        self.patch(main, OWNER, project_id="p2", access_level="restricted")
        k = self.row(kid)
        self.assertEqual((k.project_id, k.access_level, k.narrowed_by), ("p2", "restricted", main.id))

    def test_bulk_move_to_leaves_a_task_already_there_as_it_is(self):
        here = self.task(title="Here", access_level="org", project_id="p2", section_id="s-p2", team_id="team-2")
        there = self.task(title="There", access_level="org", project_id="p1", section_id="s-p1", team_id="team-1")
        kid = self.child(here, project_id="", team_id="team-2")   # in p2 through its parent
        self.bulk([here.id, there.id, kid.id], OWNER, project_id="p2")
        self.assertEqual((self.row(here).section_id, self.row(here).team_id), ("s-p2", "team-2"))
        self.assertEqual((self.row(there).project_id, self.row(there).section_id, self.row(there).team_id),
                         ("p2", "", ""))
        self.assertEqual(self.row(kid).team_id, "team-2")

    def test_a_section_sent_with_the_project_is_kept(self):
        t = self.task(access_level="org", project_id="p1", section_id="s-p1")
        self.bulk([t.id], OWNER, project_id="p2", section_id="s-p2")
        self.assertEqual(self.row(t).section_id, "s-p2")
        with self.assertRaises(HTTPException) as caught:     # never another project's
            self.bulk([t.id], OWNER, project_id="p1", section_id="s-p2")
        self.assertEqual(caught.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
