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
from routers import task_config as C  # noqa: E402
from routers import task_projects as P  # noqa: E402
from routers import tasks as T  # noqa: E402
from routers.task_util import gen_id, now_iso, project_role_for, visible_project_ids  # noqa: E402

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
                  models.TaskActivity, models.NexusEmployee, models.TaskCustomField, models.TaskCustomStatus,
                  models.TaskTemplate, models.TaskIntakeForm, models.TaskMemberRequest, models.TaskAutomationRule,
                  models.TaskComment):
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

    def statements(self, fn):
        seen = []
        hook = lambda *a: seen.append(a[2])   # noqa: E731
        event.listen(database.engine, "before_cursor_execute", hook)
        try:
            fn()
        finally:
            event.remove(database.engine, "before_cursor_execute", hook)
        return seen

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

    def test_a_template_follows_its_projects_privacy_unless_somebody_chose(self):
        """Neil, 01/01/2027: one saved from a private project is Only Me."""
        private = self.project(name="Quiet", access_level="restricted")["id"]
        level = lambda **kw: P.create_project_template(P.ProjectTemplateBody(**kw), user=OWNER, db=self.db)["accessLevel"]   # noqa: E731
        self.assertEqual(level(project_id=private), "restricted")
        self.assertEqual(level(project_id=private, access_level="org"), "org")
        self.assertEqual(level(project_id=self.p["id"]), "org")
        self.assertEqual(level(name="Empty"), "org")
        self.assertEqual(len(P.list_project_templates(user=OUTSIDER, db=self.db)), 3)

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


MANAGER = {"email": "boss" + D, "level": 3}


class SharePanelTests(Base):
    """The Tasks review, 01/01/2027: two people sharing one project."""
    def setUp(self):
        super().setUp()
        self.p = self.project(access_level="restricted")
        self.pid = self.p["id"]

    def role(self, who):
        self.db.expire_all()
        return project_role_for(self.db, who["email"], self.db.get(models.TaskProject, self.pid))

    def put(self, who, role, user=OWNER):
        return P.set_project_member(self.pid, who["email"], P.MemberRoleBody(role=role), user=user, db=self.db)

    def test_two_people_adding_at_once_both_land(self):
        self.put(ANA, "viewer")
        out = self.put(OUTSIDER, "editor", user=MANAGER)
        self.assertEqual(out["memberRoles"], {ANA["email"]: "viewer", OUTSIDER["email"]: "editor"})
        self.assertEqual((self.role(ANA), self.role(OUTSIDER)), ("viewer", "editor"))
        self.put(ANA, "commenter")
        self.assertEqual(self.role(ANA), "commenter")

    def test_an_older_tab_sending_its_whole_map_leaves_the_others_roles_alone(self):
        P.update_project(self.pid, P.ProjectBody(member_roles={ANA["email"]: "viewer"}), user=OWNER, db=self.db)
        # Opened before Ana was added, so she is not in what it sends.
        P.update_project(self.pid, P.ProjectBody(member_roles={OUTSIDER["email"]: "editor"}), user=MANAGER, db=self.db)
        self.assertEqual((self.role(ANA), self.role(OUTSIDER)), ("viewer", "editor"))
        # Its way of taking somebody off still takes them off.
        P.update_project(self.pid, P.ProjectBody(member_roles={OUTSIDER["email"]: "editor"}, member_emails=[OUTSIDER["email"]]),
                         user=MANAGER, db=self.db)
        self.assertIsNone(self.role(ANA))

    def test_a_person_taken_off_really_loses_access(self):
        self.db.get(models.TaskProject, self.pid).member_emails = ["Ana" + D]   # as an old sync wrote it
        self.db.commit()
        self.put(ANA, "editor")
        self.assertEqual(self.role(ANA), "editor")
        out = P.remove_project_member(self.pid, ANA["email"], user=OWNER, db=self.db)
        self.assertEqual((out["memberIds"], out["memberRoles"]), ([], {}))
        self.assertIsNone(self.role(ANA))
        self.assertNotIn(self.pid, visible_project_ids(self.db, ANA))
        self.put(OUTSIDER, "viewer", user=MANAGER)          # somebody else's next save
        self.assertIsNone(self.role(ANA))

    def test_only_the_owner_or_a_manager_shares(self):
        self.put(ANA, "editor")
        self.refused(403, P.set_project_member, self.pid, OUTSIDER["email"], P.MemberRoleBody(role="viewer"), user=ANA)
        self.refused(403, P.remove_project_member, self.pid, OWNER["email"], user=ANA)
        self.refused(422, P.set_project_member, self.pid, ANA["email"], P.MemberRoleBody(role="boss"), user=OWNER)

    def test_two_people_filling_in_two_fields_both_land(self):
        for f in ("site", "code"):
            self.db.add(models.TaskCustomField(id=f, name=f, type="text", applies_to='["project"]'))
        self.db.commit()
        for sent in ({"site": "Irvine"}, {"code": "12"}):
            P.update_project(self.pid, P.ProjectBody(custom_field_values=sent), user=OWNER, db=self.db)
        out = P.update_project(self.pid, P.ProjectBody(custom_field_values={"code": ""}), user=OWNER, db=self.db)
        self.assertEqual(out["customFieldValues"], {"site": "Irvine"})


class GuestListTests(Base):
    """What else of the company's a guest's Tasks screens were handed."""
    def setUp(self):
        super().setUp()
        self.mine, self.other = self.project(name="Mine"), self.project(name="Other")
        P.update_project(self.mine["id"], P.ProjectBody(member_roles={GUEST["email"]: "editor"}), user=OWNER, db=self.db)

    def team(self, name, **kw):
        t = models.TaskTeam(id=gen_id(), name=name, approval_status="approved", created_at=now_iso(),
                            **{"member_emails": [ANA["email"]], "project_ids": [], **kw})
        self.db.add(t)
        self.db.commit()
        return t.id

    def test_teams(self):
        self.team("Hidden", project_ids=[self.other["id"]])
        self.team("On Mine", project_ids=[self.mine["id"], self.other["id"]])
        self.team("With Me", member_emails=[GUEST["email"], ANA["email"]])
        named = self.team("Named")
        self.task(project_id=self.mine["id"], team_id=named)
        got = {t["name"]: (t["projectIds"], t["memberIds"]) for t in P.list_teams(user=GUEST, db=self.db)}
        self.assertEqual(got, {"On Mine": ([self.mine["id"]], [ANA["email"]]),
                               "With Me": ([], [GUEST["email"], ANA["email"]]), "Named": ([], [])})
        self.assertEqual(len(P.list_teams(user=OUTSIDER, db=self.db)), 4)   # everyone inside, as before

    def test_a_subtask_of_their_projects_task_still_names_its_team(self):
        named = self.team("Named")
        top = self.task(project_id=self.mine["id"])
        self.task(parent_task_id=self.task(parent_task_id=top), team_id=named)
        self.assertEqual([t["id"] for t in P.list_teams(user=GUEST, db=self.db)], [named])

    def test_custom_fields(self):
        for fid, pids in (("everywhere", []), ("mine", [self.mine["id"], self.other["id"]]), ("other", [self.other["id"]])):
            self.db.add(models.TaskCustomField(id=fid, name=fid, type="text", project_ids=pids))
        self.db.commit()
        got = {f["id"]: f["projectIds"] for f in C.list_custom_fields(user=GUEST, db=self.db)}
        self.assertEqual(got, {"everywhere": [], "mine": [self.mine["id"]]})
        # A task they only follow, in a project they are not on, keeps its columns.
        self.task(project_id=self.other["id"], follower_emails=[GUEST["email"]])
        got = {f["id"]: f["projectIds"] for f in C.list_custom_fields(user=GUEST, db=self.db)}
        self.assertEqual(got["other"], [self.other["id"]])
        self.assertEqual(len(C.list_custom_fields(user=OUTSIDER, db=self.db)), 3)

    def test_rules_forms_requests_and_templates(self):
        C.create_rule(C.RuleBody(name="R", trigger={"type": "created"}, actions=[{"type": "set_priority", "value": "low"}]),
                      user=MANAGER, db=self.db)
        for pid in (self.mine["id"], self.other["id"], ""):
            C.create_intake_form(C.IntakeFormBody(title=f"form {pid}", target_project_id=pid), user=MANAGER, db=self.db)
        tid = self.team("Crew")
        P.raise_member_request(P.MemberRequestBody(team_id=tid, user_email=ANA["email"]), user=OUTSIDER, db=self.db)
        P.raise_member_request(P.MemberRequestBody(team_id=tid, user_email=GUEST["email"]), user=GUEST, db=self.db)
        tpl = C.create_template(C.TemplateBody(name="Inside"), user=MANAGER, db=self.db)
        reads = (C.list_rules, C.list_intake_forms, P.list_member_requests, C.list_templates)
        self.assertEqual([len(f(user=OUTSIDER, db=self.db)) for f in reads], [1, 3, 2, 1])
        self.assertEqual([len(f(user=GUEST, db=self.db)) for f in reads], [0, 1, 1, 0])
        self.refused(404, C.use_template, tpl["id"], C.UseTemplateBody(), BackgroundTasks(), user=GUEST)


class SameNamedFieldTests(Base):
    """A copy of a project keeps its values when another project has a field
    (or a status) of the same name with options of its own."""
    def field(self, fid, project, options, name="Phase", **kw):
        self.db.add(models.TaskCustomField(id=fid, name=name, type=kw.pop("type", "select"), options=options,
                                           project_ids=[project["id"]], **kw))
        self.db.commit()

    def copied(self, out):
        self.db.expire_all()
        return self.db.query(models.Task).filter(models.Task.project_id == out["id"]).one()

    def dup(self, p, **kw):
        return P.duplicate_project(p["id"], P.DuplicateProjectBody(name="Copy", **kw), user=OWNER, db=self.db)

    def test_the_copy_takes_its_own_projects_field(self):
        a, b = self.project(name="A"), self.project(name="B")
        self.field("0-b", b, ["x", "y"])
        self.field("9-a", a, ["Design", "Build"])
        self.task(project_id=a["id"], custom_field_values={"9-a": "Design"})
        out = self.dup(a)
        self.assertEqual(self.copied(out).custom_field_values, {"9-a": "Design"})
        self.assertEqual(self.db.get(models.TaskCustomField, "0-b").project_ids, [b["id"]])
        self.assertEqual(self.db.get(models.TaskCustomField, "9-a").project_ids, [a["id"], out["id"]])

    def test_a_template_whose_field_is_gone_matches_by_options_or_makes_its_own(self):
        a, b = self.project(name="A"), self.project(name="B")
        self.field("9-a", a, [{"id": "o1", "label": "Design"}, {"id": "o2", "label": "Build"}])
        self.task(project_id=a["id"], custom_field_values={"9-a": "o2"})
        tpl = P.create_project_template(P.ProjectTemplateBody(project_id=a["id"]), user=OWNER, db=self.db)
        self.db.delete(self.db.get(models.TaskCustomField, "9-a"))
        self.field("0-b", b, ["x", "y"])
        use = lambda n: P.use_project_template(tpl["id"], P.UseTemplateBody(name=n), user=OWNER, db=self.db)   # noqa: E731
        t = self.copied(use("First"))
        (made, value), = t.custom_field_values.items()
        self.assertEqual((made != "0-b", value), (True, "o2"))
        self.assertEqual(list(self.copied(use("Second")).custom_field_values), [made])   # one column, not two
        # One with the same options under other ids holds the value too.
        self.db.delete(self.db.get(models.TaskCustomField, made))
        self.field("1-c", b, [{"id": "n1", "label": "build"}, {"id": "n2", "label": "Design"}])
        self.assertEqual(self.copied(use("Third")).custom_field_values, {"1-c": "n1"})

    def test_a_status_is_the_projects_own_too(self):
        a, b = self.project(name="A"), self.project(name="B")
        for sid, p in (("0-b", b), ("9-a", a)):
            self.db.add(models.TaskCustomStatus(id=sid, label="Waiting", project_ids=[p["id"]], position=0))
        self.task(project_id=a["id"], status="9-a")
        self.assertEqual(self.copied(self.dup(a, reset_status=False)).status, "9-a")


class BigProjectTests(Base):
    """A big copy, and a big purge, in a bounded number of statements."""
    def big(self, n):
        p = self.project(name=f"Big {n}")
        self.db.add(models.TaskCustomField(id=f"cost-{n}", name="Cost", type="number", project_ids=[p["id"]]))
        for i in range(n):
            self.db.add(models.Task(id=f"{n}-{i:03d}", code=f"OLD-{n}-{i}", title="x", project_id=p["id"], access_level="org",
                                    custom_field_values={f"cost-{n}": i}, assignee_emails=[ANA["email"], LEFT],
                                    follower_emails=[], created_at=now_iso()))
        self.db.commit()
        return p

    def copy(self, p):
        out = {}
        seen = self.statements(lambda: out.update(P.duplicate_project(p["id"], P.DuplicateProjectBody(name="Copy"), user=OWNER, db=self.db)))
        at = next(i for i, s in enumerate(seen) if "nexus_counters" in s)
        return out, len(seen), len(seen) - at

    def test_a_copy_holds_the_task_code_counter_for_a_moment(self):
        (_, few, few_held), (out, many, many_held) = self.copy(self.big(5)), self.copy(self.big(120))
        self.assertEqual((few, few_held), (many, many_held))
        self.assertLess(many_held, 15)
        rows = self.db.query(models.Task).filter(models.Task.project_id == out["id"]).all()
        codes = {t.id: t.code for t in rows}
        self.assertEqual(len(set(codes.values())), 120)
        self.assertTrue(all(c.startswith("TASK-") for c in codes.values()))
        self.assertEqual({t.custom_field_values["cost-120"] for t in rows}, set(range(120)))
        said = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "people_not_added",
                                                         models.TaskActivity.entity_id.in_(list(codes))).all()
        self.assertEqual({a.entity_id: a.entity_code for a in said}, codes)

    def purge(self, n):
        p = self.big(n)
        kid = self.task(parent_task_id=f"{n}-000", title="Kid")
        self.task(parent_task_id=kid, title="Grandkid")
        self.db.add(models.TaskComment(id=gen_id(), task_id=kid, body="x", author_email=ANA["email"], created_at=now_iso()))
        self.db.commit()
        P.delete_project(p["id"], user=OWNER, db=self.db)
        return len(self.statements(lambda: P.purge_from_recycle_bin("project", p["id"], user=OWNER, db=self.db)))

    def test_a_projects_tasks_are_purged_together(self):
        few = self.purge(5)
        many = self.purge(120)
        self.assertEqual(few, many)
        self.assertLess(many, 40)
        for m in (models.Task, models.TaskComment):
            self.assertEqual(self.db.query(m).execution_options(include_deleted=True).count(), 0)
        purged = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "purged").count()
        self.assertEqual(purged, 125)   # one line a task, its subtasks under it


class SmallerTests(Base):
    def test_fill_in_teams_passes_over_a_personal_team(self):
        p = self.project()
        t = self.task(project_id=p["id"])
        P.create_team(P.TeamBody(name="My crew", project_ids=[p["id"]]), user=OWNER, db=self.db)
        self.assertEqual(P.backfill_task_teams(apply=True, user=MANAGER, db=self.db)["filled"], 0)
        real = P.create_team(P.TeamBody(name="Crew", project_ids=[p["id"]]), user=MANAGER, db=self.db)
        self.assertEqual(P.backfill_task_teams(apply=True, user=MANAGER, db=self.db)["filled"], 1)
        self.assertEqual(self.row(t).team_id, real["id"])

    def test_an_id_already_in_use_is_a_conflict_not_a_crash(self):
        rule = {"trigger": {"type": "created"}, "actions": [{"type": "set_priority", "value": "low"}]}
        pid, tid = self.project()["id"], P.create_team(P.TeamBody(name="T"), user=MANAGER, db=self.db)["id"]
        for fn, body in ((P.create_project, P.ProjectBody(id="same", name="x")),
                         (P.create_portfolio, P.PortfolioBody(id="same", name="x")),
                         (P.create_team, P.TeamBody(id="same", name="x")),
                         (P.create_project_template, P.ProjectTemplateBody(id="same", name="x")),
                         (P.raise_member_request, P.MemberRequestBody(id="same", team_id=tid, user_email=ANA["email"])),
                         (C.create_saved_view, C.SavedViewBody(id="same", name="x")),
                         (C.create_rule, C.RuleBody(id="same", name="x", **rule)),
                         (C.create_template, C.TemplateBody(id="same", name="x")),
                         (C.create_intake_form, C.IntakeFormBody(id="same", title="x", target_project_id=pid)),
                         (C.create_custom_field, C.CustomFieldBody(id="same", name="x"))):
            with self.subTest(fn.__name__):
                self.assertEqual(fn(body, user=MANAGER, db=self.db)["id"], "same")
                self.refused(409, fn, body, user=MANAGER)
        P.delete_project("same", user=MANAGER, db=self.db)      # in the Recycle Bin it still has its id
        self.refused(409, P.create_project, P.ProjectBody(id="same", name="x"), user=MANAGER)


if __name__ == "__main__":
    unittest.main()
