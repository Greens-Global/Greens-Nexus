"""Projects, from the review of 12/22/2026: an outside guest and org-wide
projects, a project made private taking its tasks with it (Neil, 12/22/2026),
and what a new project or a copy of one keeps.

Its own throwaway SQLite. Run: python -m pytest test_task_projects_review.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException  # noqa: E402
from sqlalchemy import event  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers import task_projects as P  # noqa: E402
from routers import tasks as T  # noqa: E402
from routers.task_util import gen_id, now_iso, visible_project_ids  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
OWNER = {"email": "owner" + D, "level": 1}
ANA = {"email": "ana" + D, "level": 1}
OUTSIDER = {"email": "outsider" + D, "level": 1}
GUEST = {"email": "guest@vendor.example", "level": 1, "external": True}
LEFT = "left" + D


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskProject, models.TaskPortfolio, models.TaskProjectTemplate, models.TaskTeam,
                  models.TaskActivity, models.NexusEmployee):
            self.db.query(m).execution_options(include_deleted=True).delete()
        for u in (OWNER, ANA, OUTSIDER):
            self.db.add(models.NexusEmployee(id=gen_id(), first_name="X", last_name="Y", work_email=u["email"], status="active"))
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="X", last_name="Y", work_email=LEFT, status="offboarded"))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def project(self, **kw):
        kw.setdefault("access_level", "org")
        kw.setdefault("name", "Lobby")
        return P.create_project(P.ProjectBody(**kw), user=OWNER, db=self.db)

    def task(self, **kw):
        kw.setdefault("access_level", "org")
        kw.setdefault("title", "A task")
        kw.setdefault("created_by", OWNER["email"])
        kw.setdefault("modified_at", "2026-01-01T00:00:00+00:00")
        t = models.Task(id=gen_id(), created_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t.id

    def row(self, tid):
        self.db.expire_all()
        return (self.db.query(models.Task).execution_options(include_deleted=True)
                .filter(models.Task.id == tid).one())

    def titles(self, user):
        return {t["title"] for t in T.list_tasks(user=user, db=self.db)}

    def refused(self, status, fn, *a, **k):
        with self.assertRaises(HTTPException) as e:
            fn(*a, db=self.db, **k)
        self.assertEqual(e.exception.status_code, status)


class GuestTests(Base):
    def setUp(self):
        super().setUp()
        self.p = self.project()
        self.task(project_id=self.p["id"], title="Inside words", description="Private words")

    def _pids(self, user):
        return [(x["name"], x["projectIds"]) for x in P.list_portfolios(user=user, db=self.db)]

    def test_a_guest_cannot_read_or_change_a_project_they_are_not_on(self):
        pid = self.p["id"]
        self.refused(404, P.create_project_template, P.ProjectTemplateBody(project_id=pid), user=GUEST)
        self.refused(404, P.preview_project_template, pid, user=GUEST)
        self.refused(404, P.update_project, pid, P.ProjectBody(status="off_track"), user=GUEST)
        self.refused(404, T.create_task, T.TaskCreate(title="Mine", project_id=pid), BackgroundTasks(), user=GUEST)
        # Everyone inside still may.
        self.assertEqual(P.update_project(pid, P.ProjectBody(status="at_risk"), user=OUTSIDER, db=self.db)["status"], "at_risk")

    def test_portfolios_and_templates_show_a_guest_only_their_own(self):
        other = self.project(name="Other")
        pf = P.create_portfolio(P.PortfolioBody(name="Mixed", project_ids=[self.p["id"], other["id"]]), user=OWNER, db=self.db)
        hidden = P.create_portfolio(P.PortfolioBody(name="Hidden"), user=OWNER, db=self.db)
        P.create_project_template(P.ProjectTemplateBody(project_id=self.p["id"], name="Tpl"), user=OWNER, db=self.db)
        self.assertEqual(self._pids(GUEST), [])
        self.assertEqual(P.list_project_templates(user=GUEST, db=self.db), [])
        self.assertEqual(len(P.list_project_templates(user=OUTSIDER, db=self.db)), 1)
        self.refused(404, P.update_portfolio, hidden["id"], P.PortfolioBody(project_ids=[]), user=GUEST)
        self.refused(404, P.create_portfolio, P.PortfolioBody(name="Mine", project_ids=[other["id"]]), user=GUEST)

        P.update_project(self.p["id"], P.ProjectBody(member_roles={GUEST["email"]: "editor"}), user=OWNER, db=self.db)
        self.assertEqual(self._pids(GUEST), [("Mixed", [self.p["id"]])])
        # Saving the list they were shown leaves the project they were not shown in it.
        P.update_portfolio(pf["id"], P.PortfolioBody(project_ids=[self.p["id"]]), user=GUEST, db=self.db)
        self.assertEqual(self._pids(OWNER)[0], ("Mixed", [self.p["id"], other["id"]]))

    def test_a_guest_really_on_the_project_works_as_before(self):
        pid = self.p["id"]
        ways = {
            "invited": lambda: P.update_project(pid, P.ProjectBody(member_roles={GUEST["email"]: "editor"}), user=OWNER, db=self.db),
            "team": lambda: self.db.add(models.TaskTeam(id=gen_id(), name="Crew", member_emails=[GUEST["email"]],
                                                        project_ids=[pid], approval_status="approved", created_at=now_iso())),
            "assigned": lambda: self.task(project_id=pid, assignee_email=GUEST["email"], assignee_emails=[GUEST["email"]]),
        }
        for name, put_on in ways.items():
            with self.subTest(name):
                put_on()
                self.db.commit()
                self.assertEqual(P.update_project(pid, P.ProjectBody(status="on_track"), user=GUEST, db=self.db)["status"], "on_track")
                P.update_project(pid, P.ProjectBody(member_roles={}, member_emails=[]), user=OWNER, db=self.db)
                self.db.query(models.TaskTeam).delete()
                self.db.commit()

    def test_a_guest_on_one_task_can_still_add_a_subtask_to_it(self):
        tid = self.task(project_id=self.p["id"], follower_emails=[GUEST["email"]])
        made = T.create_task(T.TaskCreate(title="Step", parent_task_id=tid, project_id=self.p["id"]),
                             BackgroundTasks(), user=GUEST, db=self.db)
        self.assertEqual(made["parentTaskId"], tid)


class MadePrivateTests(Base):
    """Neil, 12/22/2026: "Should making a project private also make its tasks
    private?" - "yes"."""
    def setUp(self):
        super().setUp()
        self.p = self.project()
        pid = self.p["id"]
        self.top = self.task(project_id=pid, title="Top")
        self.kid = self.task(parent_task_id=self.top, title="Kid")
        self.grandkid = self.task(parent_task_id=self.kid, title="Grandkid", access_level=None)
        self.binned = self.task(project_id=pid, title="Binned", deleted_at=now_iso())
        self.by_hand = self.task(parent_task_id=self.top, title="By Hand", access_level="restricted")
        self.assigned = self.task(project_id=pid, title="Ana's", assignee_email=ANA["email"], assignee_emails=[ANA["email"]])
        self.other = self.project(name="Other")
        self.extra = self.task(project_id=self.other["id"], project_ids=[pid], title="Extra")

    def make_private(self):
        return P.update_project(self.p["id"], P.ProjectBody(access_level="restricted"), user=OWNER, db=self.db)

    def test_its_tasks_and_subtasks_go_private_with_it(self):
        self.assertIn("Kid", self.titles(OUTSIDER))
        since = now_iso()
        out = self.make_private()
        self.assertEqual(out["tasksMadePrivate"], 4)
        self.assertEqual(self.titles(OUTSIDER), {"Extra"})
        self.assertEqual(self.titles(OWNER), {"Top", "Kid", "Grandkid", "By Hand", "Ana's", "Extra"})
        self.assertIn("Ana's", self.titles(ANA))
        self.assertEqual(self.row(self.binned).access_level, "restricted")
        self.assertEqual(self.row(self.extra).access_level, "org")
        # An open tab drops them on its next poll.
        gone = set(T.list_tasks_delta(since=since, user=OUTSIDER, db=self.db)["deletedIds"])
        self.assertLessEqual({self.top, self.kid, self.grandkid, self.assigned}, gone)
        act = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "tasks_access").one()
        self.assertEqual(act.detail, "made this project private, and 4 tasks in it")

    def test_opening_one_task_again_brings_back_the_subtasks_that_followed_it(self):
        self.make_private()
        self.assertEqual([self.row(i).narrowed_by or "" for i in (self.top, self.kid, self.grandkid, self.by_hand)],
                         ["", self.top, self.kid, ""])
        T.update_task(self.top, T.TaskUpdate(access_level="org"), BackgroundTasks(), user=OWNER, db=self.db)
        self.assertEqual(self.titles(OUTSIDER), {"Extra", "Top", "Kid", "Grandkid"})

    def test_opening_the_project_again_changes_no_task(self):
        self.make_private()
        out = P.update_project(self.p["id"], P.ProjectBody(access_level="org"), user=OWNER, db=self.db)
        self.assertNotIn("tasksMadePrivate", out)
        self.assertEqual(self.row(self.top).access_level, "restricted")
        self.assertIn("Top", self.titles(OUTSIDER))        # seen through the project
        self.make_private()                                # nothing left to do
        self.assertEqual(self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "tasks_access").count(), 1)

    def test_a_task_opened_on_purpose_in_a_private_project_stays_open(self):
        self.make_private()
        T.update_task(self.assigned, T.TaskUpdate(access_level="org"), BackgroundTasks(), user=OWNER, db=self.db)
        P.update_project(self.p["id"], P.ProjectBody(name="Renamed", access_level="restricted"), user=OWNER, db=self.db)
        self.assertIn("Ana's", self.titles(OUTSIDER))

    def test_the_cost_does_not_grow_with_the_tasks(self):
        def statements(n):
            p = self.project(name=f"Size {n}")
            for _ in range(n):
                self.db.add(models.Task(id=gen_id(), title="x", project_id=p["id"], access_level="org", created_at=now_iso()))
            self.db.commit()
            seen = []
            hook = lambda *a: seen.append(a[2])   # noqa: E731
            event.listen(database.engine, "before_cursor_execute", hook)
            try:
                P.update_project(p["id"], P.ProjectBody(access_level="restricted"), user=OWNER, db=self.db)
            finally:
                event.remove(database.engine, "before_cursor_execute", hook)
            return len(seen)
        self.assertEqual(statements(3), statements(120))


class CopyTests(Base):
    def source(self, **kw):
        s = self.project(name="Source", access_level="restricted", start_on="2026-12-01", due_on="2026-12-31", **kw)
        self.task(project_id=s["id"], title="Done", status="completed", completed=True, completed_at="2026-12-05T10:00:00+00:00",
                  assignee_email=LEFT, assignee_emails=[LEFT, ANA["email"]], follower_emails=[LEFT, OWNER["email"]],
                  start_on="2026-12-02", due_on="2026-12-04")
        return s

    def copy(self, s, user=OWNER, **kw):
        return P.duplicate_project(s["id"], P.DuplicateProjectBody(name="Copy", **kw), user=user, db=self.db)

    def copied(self, out):
        return self.db.query(models.Task).filter(models.Task.project_id == out["id"]).one()

    def test_billed_to_is_kept_on_a_new_project(self):
        self.assertEqual(self.project(billed_to=" Acme ")["billedTo"], "Acme")

    def test_a_copy_keeps_billed_to_time_tracking_and_the_default_view(self):
        s = self.source(billed_to="Acme", time_tracking="on", default_view={"view": "board"})
        out = self.copy(s)
        self.assertEqual((out["billedTo"], out["timeTracking"], out["defaultView"]), ("Acme", "on", {"view": "board"}))

    def test_a_project_from_a_template_keeps_what_the_form_asked(self):
        tpl = P.create_project_template(P.ProjectTemplateBody(project_id=self.source(billed_to="Acme")["id"]), user=OWNER, db=self.db)
        out = P.use_project_template(tpl["id"], P.UseTemplateBody(name="New", billed_to="Beta", time_tracking="off",
                                                                 default_view={"view": "list"}), user=OWNER, db=self.db)
        self.assertEqual((out["billedTo"], out["timeTracking"], out["defaultView"]), ("Beta", "off", {"view": "list"}))
        self.assertIsNone(P.use_project_template(tpl["id"], P.UseTemplateBody(name="Bare"), user=OWNER, db=self.db)["billedTo"])

    def test_a_blank_start_date_keeps_the_originals(self):
        s = self.source()
        out = self.copy(s, start_on="", include_completed=True)
        self.assertEqual((out["startOn"], out["dueOn"]), ("2026-12-01", "2026-12-31"))
        self.assertEqual(self.copied(out).due_on, "2026-12-04")
        self.assertEqual(self.copy(s, start_on="2027-01-01")["startOn"], "2027-01-01")
        self.assertIsNone(self.copy(s, start_on="", include_dates=False)["startOn"])

    def test_a_finished_task_copied_as_finished_is_finished(self):
        out = self.copy(self.source(), include_completed=True, reset_status=False)
        t = self.copied(out)
        self.assertEqual((t.status, t.completed, t.completed_at), ("completed", True, "2026-12-05T10:00:00+00:00"))
        t2 = self.copied(self.copy(self.source(), include_completed=True))
        self.assertEqual((t2.status, t2.completed, t2.completed_at), ("not_started", False, ""))

    def test_a_copy_gives_no_work_to_someone_who_left(self):
        t = self.copied(self.copy(self.source(), include_completed=True))
        self.assertEqual((t.assignee_emails, t.assignee_email), ([ANA["email"]], ANA["email"]))
        self.assertEqual(t.follower_emails, [OWNER["email"]])
        said = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "people_not_added").one()
        self.assertEqual((said.entity_id, said.detail), (t.id, f"did not add {LEFT} (has left)"))

    def test_whoever_makes_a_copy_can_see_it(self):
        s = self.source()
        P.update_project(s["id"], P.ProjectBody(member_roles={ANA["email"]: "editor"}), user=OWNER, db=self.db)
        out = self.copy(s, user=ANA, include_members=False)
        self.assertEqual(out["ownerId"], OWNER["email"])
        self.assertIn(out["id"], visible_project_ids(self.db, ANA["email"]))
        self.assertIn(out["id"], [x["id"] for x in P.list_projects(user=ANA, db=self.db)])


if __name__ == "__main__":
    unittest.main()
