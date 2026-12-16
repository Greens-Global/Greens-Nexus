"""Tasks module company walls (Oct 21 2026).

The task lists and per-task routes already stopped at the company wall; the
rest of the module did not. A manager clears every role check, so behind a
wall a company-A manager could still bulk-edit company-B tasks by id, list,
edit and delete company-B projects, teams and portfolios, read company-B
automation rules, templates, custom fields, statuses and intake forms (and
have their rules fire on company-B tasks), and find company-B names in
search and the Activity Log.

Each test arms the walls for real (the NexusSetting switch) with a level-3
manager in company A - not a Global Admin - and checks the wall holds, and
that with the walls OFF nothing changes. Throwaway SQLite, no network.

    python -m pytest test_task_company_walls.py
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException

import cache
import database
import models
import task_automation
from routers import task_config as C
from routers import task_projects as P
from routers import tasks as T
from routers.task_util import gen_id, now_iso, require_task_role


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(f"{__name__} deletes rows and is pointed at {actual!r}, not its own temp "
                           f"database. Run it on its own: python -m pytest {__name__}.py")


_assert_isolated()

COA, COB = "co-a", "co-b"
AMGR = {"email": "amgr@greensglobal.com", "level": 3}    # company A manager (not a Global Admin)
AEMP = {"email": "aemp@greensglobal.com", "level": 1}
BEMP = {"email": "bemp@greensglobal.com", "level": 1}
GA = {"email": "ga@greensglobal.com", "level": 5}        # Super Administrator (level 5): passes the walls

_CLEAR = (models.Task, models.TaskProject, models.TaskPortfolio, models.TaskTeam, models.TaskMemberRequest,
          models.TaskAutomationRule, models.TaskAutomationRun, models.TaskTemplate, models.TaskCustomField,
          models.TaskCustomStatus, models.TaskIntakeForm, models.TaskActivity, models.TaskNotification,
          models.NexusNotification, models.NexusEmployee, models.NexusSetting, models.TaskProjectBookmark,
          models.TaskChecklistItem, models.NexusAccessScope)


class WallsBase(unittest.TestCase):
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
        self.db = database.SessionLocal()
        for m in _CLEAR:
            self.db.query(m).execution_options(include_deleted=True).delete()
        for email, co in ((AMGR["email"], COA), (AEMP["email"], COA), (BEMP["email"], COB),
                          ("bmgr@greensglobal.com", COB), (GA["email"], COA)):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=email, first_name=email.split("@")[0],
                                             status="active", company=co))
        self.db.commit()
        cache.settings_config.invalidate()

    def tearDown(self):
        self.db.close()
        cache.settings_config.invalidate()

    def arm(self, on=True):
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == "company_walls").delete()
        if on:
            self.db.add(models.NexusSetting(key="company_walls", value="on"))
        self.db.commit()
        cache.settings_config.invalidate()

    # -- seed helpers --------------------------------------------------------
    def task(self, company, **kw):
        kw.setdefault("title", f"{company} task")
        kw.setdefault("status", "not_started")
        t = models.Task(id=gen_id(), code=f"T-{gen_id()[:6]}", company_id=company,
                        created_at=now_iso(), modified_at=now_iso(), **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def project(self, company, name=None, **kw):
        kw.setdefault("access_level", "org")
        p = models.TaskProject(id=gen_id(), name=name or f"{company} project", company_id=company,
                               created_at=now_iso(), **kw)
        self.db.add(p)
        self.db.commit()
        return p

    def code(self, call):
        with self.assertRaises(HTTPException) as e:
            call()
        return e.exception.status_code


class TaskWallTests(WallsBase):
    def test_a_comment_on_a_binned_task_still_answers_to_the_wall(self):
        # The task was looked up without the Trash (12/16/2026), so a binned
        # task read as "no task" and the wall was never asked.
        b = self.task(COB, created_by=BEMP["email"])
        kept, mine = (models.TaskComment(id=gen_id(), task_id=b.id, author_email=BEMP["email"],
                                         body="Vendor quote is in.", created_at=now_iso()) for _ in range(2))
        self.db.add_all([kept, mine])
        b.comment_ids = [kept.id, mine.id]
        self.db.commit()
        T.delete_task(b.id, BackgroundTasks(), user=BEMP, db=self.db)
        self.arm()
        self.assertEqual(self.code(lambda: T.delete_comment(kept.id, user=AMGR, db=self.db)), 404)
        self.db.rollback()
        self.assertEqual(self.db.query(models.TaskComment).count(), 2)
        # Its author still may, and the task's own list no longer names it.
        T.delete_comment(mine.id, user=BEMP, db=self.db)
        row = (self.db.query(models.Task).execution_options(include_deleted=True)
               .filter(models.Task.id == b.id).first())
        self.assertEqual(row.comment_ids, [kept.id])
        self.assertTrue(row.deleted_at)                      # still in the Trash

    def test_bulk_refuses_any_id_over_the_wall_and_changes_nothing(self):
        a, b = self.task(COA), self.task(COB)
        self.arm()
        self.assertEqual(self.code(lambda: T.bulk_update(
            T.BulkUpdate(ids=[a.id, b.id], patch={"priority": "urgent"}), user=AMGR, db=self.db)), 404)
        self.db.expire_all()
        self.assertEqual({t.priority for t in self.db.query(models.Task).all()}, {"medium"})
        # Their own company's task alone goes through.
        out = T.bulk_update(T.BulkUpdate(ids=[a.id], patch={"priority": "urgent"}), user=AMGR, db=self.db)
        self.assertEqual(out[0]["priority"], "urgent")

    def test_bulk_with_walls_off_is_unchanged(self):
        a, b = self.task(COA), self.task(COB)
        out = T.bulk_update(T.BulkUpdate(ids=[a.id, b.id], patch={"priority": "low"}), user=AMGR, db=self.db)
        self.assertEqual({r["priority"] for r in out}, {"low"})

    def test_require_task_role_walls_a_manager(self):
        b = self.task(COB)
        self.arm()
        self.assertEqual(self.code(lambda: require_task_role(self.db, AMGR, b, "editor")), 404)
        require_task_role(self.db, GA, b, "editor")          # a Global Admin is not walled
        self.arm(False)
        require_task_role(self.db, AMGR, b, "editor")        # walls off: as before

    def test_single_patch_and_delete_over_the_wall_are_404(self):
        b = self.task(COB)
        self.arm()
        self.assertEqual(self.code(lambda: T.update_task(b.id, T.TaskUpdate(priority="low"), BackgroundTasks(),
                                                         user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: T.delete_task(b.id, BackgroundTasks(), user=AMGR, db=self.db)), 404)

    def test_a_subtask_cannot_be_hung_under_another_companys_task(self):
        b = self.task(COB)
        self.arm()
        self.assertEqual(self.code(lambda: T.create_task(T.TaskCreate(title="sneaky", parent_task_id=b.id),
                                                         BackgroundTasks(), user=AMGR, db=self.db)), 404)

    def test_a_task_cannot_be_created_in_another_companys_project(self):
        pb = self.project(COB)
        self.arm()
        self.assertEqual(self.code(lambda: T.create_task(T.TaskCreate(title="x", project_id=pb.id),
                                                         BackgroundTasks(), user=AMGR, db=self.db)), 404)


class ProjectWallTests(WallsBase):
    def test_projects_list_and_by_id(self):
        pa, pb = self.project(COA), self.project(COB)
        self.arm()
        self.assertEqual({p["id"] for p in P.list_projects(user=AMGR, db=self.db)}, {pa.id})
        self.assertEqual(self.code(lambda: P.update_project(pb.id, P.ProjectBody(name="x"), user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.delete_project(pb.id, user=AMGR, db=self.db)), 404)
        self.assertEqual({p["id"] for p in P.list_projects(user=GA, db=self.db)}, {pa.id, pb.id})

    def test_a_project_owned_by_company_b_with_no_stamp_is_walled_by_its_owner(self):
        legacy = models.TaskProject(id=gen_id(), name="legacy", owner_email=BEMP["email"], access_level="org")
        self.db.add(legacy)
        self.db.commit()
        self.arm()
        self.assertEqual(P.list_projects(user=AMGR, db=self.db), [])

    def _stamp(self, out, model=models.TaskProject):
        self.db.expire_all()
        return self.db.get(model, out["id"]).company_id

    def test_walls_off_new_rows_are_not_stamped(self):
        # '' = derived from the owner / creator, exactly as before the walls.
        self.assertEqual(self._stamp(P.create_project(P.ProjectBody(name="New"), user=AMGR, db=self.db)), "")
        self.assertEqual(self._stamp(P.create_portfolio(P.PortfolioBody(name="Pf"), user=AMGR, db=self.db),
                                     models.TaskPortfolio), "")
        self.assertEqual(self._stamp(P.create_team(P.TeamBody(name="Tm"), user=AMGR, db=self.db),
                                     models.TaskTeam), "")

    def test_walls_on_stamps_the_owner_else_the_creator(self):
        self.arm()
        self.assertEqual(self._stamp(P.create_project(P.ProjectBody(name="New"), user=AMGR, db=self.db)), COA)
        self.assertEqual(self._stamp(P.create_team(P.TeamBody(name="Tm"), user=AMGR, db=self.db),
                                     models.TaskTeam), COA)
        # A Global Admin naming a company-B owner stamps B; naming nobody, blank.
        self.assertEqual(self._stamp(P.create_project(P.ProjectBody(name="For B", owner_email=BEMP["email"]),
                                                      user=GA, db=self.db)), COB)
        self.assertEqual(self._stamp(P.create_portfolio(P.PortfolioBody(name="Pf"), user=GA, db=self.db),
                                     models.TaskPortfolio), "")
        # A walled manager naming an owner over the wall gets their own company.
        self.assertEqual(self._stamp(P.create_project(P.ProjectBody(name="X", owner_email=BEMP["email"]),
                                                      user=AMGR, db=self.db)), COA)

    def test_walls_off_lists_everything(self):
        self.project(COA)
        self.project(COB)
        self.assertEqual(len(P.list_projects(user=AMGR, db=self.db)), 2)

    def test_teams(self):
        pa, pb = self.project(COA), self.project(COB)
        ta = models.TaskTeam(id=gen_id(), name="A team", project_ids=[pa.id], created_by=AEMP["email"])
        tb = models.TaskTeam(id=gen_id(), name="B team", project_ids=[pb.id], created_by=BEMP["email"])
        legacy = models.TaskTeam(id=gen_id(), name="Legacy B", project_ids=[pb.id])   # no creator: its project's
        self.db.add_all([ta, tb, legacy])
        self.db.commit()
        self.arm()
        self.assertEqual({t["id"] for t in P.list_teams(user=AMGR, db=self.db)}, {ta.id})
        self.assertEqual(self.code(lambda: P.update_team(tb.id, P.TeamBody(name="x"), user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.delete_team(tb.id, user=AMGR, db=self.db)), 404)
        # A manager cannot put their team on another company's project either.
        self.assertEqual(self.code(lambda: P.update_team(ta.id, P.TeamBody(project_ids=[pa.id, pb.id]),
                                                         user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.create_team(P.TeamBody(name="t", project_ids=[pb.id]),
                                                         user=AMGR, db=self.db)), 404)

    def test_a_team_spanning_two_companies_is_seen_by_both_and_changed_by_its_own(self):
        pa, pb = self.project(COA), self.project(COB)
        span = models.TaskTeam(id=gen_id(), name="Shared IT", project_ids=[pa.id, pb.id])   # legacy: no creator
        self.db.add(span)
        self.db.commit()
        self.arm()
        bmgr = {"email": "bmgr@greensglobal.com", "level": 3}
        self.assertEqual([t["id"] for t in P.list_teams(user=AMGR, db=self.db)], [span.id])
        self.assertEqual([t["id"] for t in P.list_teams(user=bmgr, db=self.db)], [span.id])   # visible to B too
        # Its own company is A (its first project's), so only A changes it.
        P.update_team(span.id, P.TeamBody(name="IT"), user=AMGR, db=self.db)
        self.assertEqual(self.code(lambda: P.update_team(span.id, P.TeamBody(name="B's now"),
                                                         user=bmgr, db=self.db)), 404)

    def test_walls_off_teams_are_unchanged(self):
        pb = self.project(COB)
        self.db.add(models.TaskTeam(id=gen_id(), name="B team", project_ids=[pb.id], created_by=BEMP["email"]))
        self.db.commit()
        self.assertEqual(len(P.list_teams(user=AMGR, db=self.db)), 1)

    def test_portfolios(self):
        pa, pb = self.project(COA), self.project(COB)
        fa = models.TaskPortfolio(id=gen_id(), name="A pf", company_id=COA, project_ids=[pa.id, pb.id])
        fb = models.TaskPortfolio(id=gen_id(), name="B pf", company_id=COB, project_ids=[])
        self.db.add_all([fa, fb])
        self.db.commit()
        self.arm()
        listed = P.list_portfolios(user=AMGR, db=self.db)
        self.assertEqual([p["id"] for p in listed], [fa.id])
        self.assertEqual(listed[0]["projectIds"], [pa.id])     # B's project inside A's portfolio is hidden
        self.assertEqual(self.code(lambda: P.update_portfolio(fb.id, P.PortfolioBody(name="x"),
                                                              user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.delete_portfolio(fb.id, user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.move_projects_between_portfolios(
            P.MoveProjectsBody(project_ids=[pa.id, pb.id], portfolio_id=fa.id), user=AMGR, db=self.db)), 404)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskProject, pb.id).portfolio_id or "", "")   # nothing moved

    def test_saving_a_portfolio_keeps_projects_the_caller_cannot_see(self):
        pa1, pb, pa2 = self.project(COA, name="A1"), self.project(COB, name="B"), self.project(COA, name="A2")
        for proj in (pa1, pb, pa2):
            proj.portfolio_id = "pf"
        self.db.add(models.TaskPortfolio(id="pf", name="Mixed", company_id=COA, project_ids=[pa1.id, pb.id, pa2.id]))
        self.db.commit()
        self.arm()
        shown = P.list_portfolios(user=AMGR, db=self.db)[0]["projectIds"]
        self.assertEqual(shown, [pa1.id, pa2.id])
        # The Edit form sends back what it was shown: a rename, then a reorder.
        P.update_portfolio("pf", P.PortfolioBody(name="Renamed", project_ids=shown), user=AMGR, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskPortfolio, "pf").project_ids, [pa1.id, pb.id, pa2.id])
        self.assertEqual(self.db.get(models.TaskProject, pb.id).portfolio_id, "pf")
        P.update_portfolio("pf", P.PortfolioBody(project_ids=[pa2.id, pa1.id]), user=AMGR, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskPortfolio, "pf").project_ids, [pa2.id, pb.id, pa1.id])
        # Removing one of their own leaves B's alone.
        P.update_portfolio("pf", P.PortfolioBody(project_ids=[pa2.id]), user=AMGR, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskPortfolio, "pf").project_ids, [pa2.id, pb.id])
        self.assertEqual(self.db.get(models.TaskProject, pa1.id).portfolio_id, "")
        self.assertEqual(self.db.get(models.TaskProject, pb.id).portfolio_id, "pf")

    def test_walls_off_portfolio_save_is_unchanged(self):
        pa, pb = self.project(COA), self.project(COB)
        self.db.add(models.TaskPortfolio(id="pf", name="Mixed", project_ids=[pa.id, pb.id]))
        self.db.commit()
        P.update_portfolio("pf", P.PortfolioBody(project_ids=[pa.id]), user=AMGR, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskPortfolio, "pf").project_ids, [pa.id])

    def test_bookmarks_with_walls_off_and_on(self):
        pa, pb = self.project(COA), self.project(COB)
        for proj in (pa, pb):
            self.db.add(models.TaskProjectBookmark(id=gen_id(), owner_email=AMGR["email"], project_id=proj.id,
                                                   position=0, created_at=now_iso()))
        self.db.commit()
        self.assertEqual(len(P.list_bookmarks(user=AMGR, db=self.db)), 2)
        self.arm()
        self.assertEqual([b["projectId"] for b in P.list_bookmarks(user=AMGR, db=self.db)], [pa.id])

    def test_member_requests(self):
        ta = models.TaskTeam(id=gen_id(), name="A", created_by=AEMP["email"])
        tb = models.TaskTeam(id=gen_id(), name="B", created_by=BEMP["email"])
        self.db.add_all([ta, tb])
        self.db.add(models.TaskMemberRequest(id="r-a", department_id=ta.id, user_email="x@y.com"))
        self.db.add(models.TaskMemberRequest(id="r-b", department_id=tb.id, user_email="x@y.com"))
        self.db.commit()
        self.arm()
        self.assertEqual({m["id"] for m in P.list_member_requests(user=AMGR, db=self.db)}, {"r-a"})
        self.assertEqual(self.code(lambda: P.raise_member_request(
            P.MemberRequestBody(team_id=tb.id, user_email="x@y.com"), user=AMGR, db=self.db)), 404)
        self.arm(False)
        self.assertEqual(len(P.list_member_requests(user=AMGR, db=self.db)), 2)


class ConfigWallTests(WallsBase):
    def _rule(self, company, name):
        r = models.TaskAutomationRule(id=gen_id(), name=name, company_id=company, enabled=True,
                                      trigger={"type": "created"}, conditions=[],
                                      actions=[{"type": "add_tag", "value": name}], created_at=now_iso())
        self.db.add(r)
        self.db.commit()
        return r

    def test_rules_list_create_edit(self):
        shared, ra, rb = self._rule("", "shared"), self._rule(COA, "a"), self._rule(COB, "b")
        self.arm()
        self.assertEqual({r["id"] for r in C.list_rules(user=AMGR, db=self.db)}, {shared.id, ra.id})
        made = C.create_rule(C.RuleBody(name="new", trigger={"type": "created"},
                                        actions=[{"type": "add_tag", "value": "x"}]), user=AMGR, db=self.db)
        self.assertEqual(self.db.get(models.TaskAutomationRule, made["id"]).company_id, COA)
        self.assertEqual(self.code(lambda: C.update_rule(rb.id, C.RuleBody(enabled=False), user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: C.update_rule(shared.id, C.RuleBody(enabled=False),
                                                         user=AMGR, db=self.db)), 403)
        self.assertEqual(self.code(lambda: C.delete_rule(rb.id, user=AMGR, db=self.db)), 404)
        C.update_rule(shared.id, C.RuleBody(enabled=False), user=GA, db=self.db)    # a Global Admin may

    def test_a_project_scoped_rule_takes_that_projects_company(self):
        # A manager in two companies: home A, plus an entity grant on B.
        self.db.add(models.NexusAccessScope(id=gen_id(), email=AMGR["email"], scope_type="entity", scope_id=COB,
                                            module_id="tasks"))
        pb = self.project(COB)
        self.db.commit()
        self.arm()
        made = C.create_rule(C.RuleBody(name="B only", trigger={"type": "created"},
                                        conditions=[{"field": "project", "op": "is", "value": pb.id}],
                                        actions=[{"type": "add_tag", "value": "x"}]), user=AMGR, db=self.db)
        self.assertEqual(self.db.get(models.TaskAutomationRule, made["id"]).company_id, COB)
        plain = C.create_rule(C.RuleBody(name="home", trigger={"type": "created"},
                                         actions=[{"type": "add_tag", "value": "x"}]), user=AMGR, db=self.db)
        self.assertEqual(self.db.get(models.TaskAutomationRule, plain["id"]).company_id, COA)
        # A project over the wall cannot be named at all.
        pc = self.project("co-c")
        self.assertEqual(self.code(lambda: C.create_custom_field(C.CustomFieldBody(name="f", project_ids=[pc.id]),
                                                                 user=AMGR, db=self.db)), 404)

    def test_a_walled_manager_makes_a_shared_field_required_in_their_own_projects_only(self):
        pa, pb = self.project(COA), self.project(COB)
        self.db.add(models.TaskCustomField(id="loc", name="Location", type="text", company_id="",
                                           required_project_ids=[pb.id]))
        self.db.commit()
        self.arm()
        out = C.update_custom_field("loc", C.CustomFieldBody(required_project_ids=[pb.id, pa.id]), user=AMGR, db=self.db)
        self.assertEqual(sorted(out["requiredProjectIds"]), sorted([pa.id, pb.id]))   # B's entry kept
        self.assertEqual(self.code(lambda: C.update_custom_field("loc", C.CustomFieldBody(required_project_ids=[pa.id]),
                                                                 user=AMGR, db=self.db)), 404)   # can't drop B's
        self.assertEqual(self.code(lambda: C.update_custom_field("loc", C.CustomFieldBody(name="Renamed"),
                                                                 user=AMGR, db=self.db)), 403)

    def test_the_whole_edit_form_with_only_projects_changed_is_not_a_definition_edit(self):
        # Manage > Fields sends every field back (ManageView FieldModal), so
        # what is UNCHANGED is not an edit - only a real change is refused.
        pa, pb = self.project(COA), self.project(COB)
        self.db.add(models.TaskCustomField(id="loc", name="Location", type="select", company_id="",
                                           options=["North", "South"], project_ids=[pb.id],
                                           applies_to='["task"]'))
        self.db.commit()
        self.arm()
        form = dict(name="Location", description="", type="select",
                    options=[{"id": "North", "label": "North"}, {"id": "South", "label": "South"}],
                    required=False, required_project_ids=[], applies_to=["task"])
        out = C.update_custom_field("loc", C.CustomFieldBody(**form, project_ids=[pb.id, pa.id]),
                                    user=AMGR, db=self.db)
        self.assertEqual(out["projectIds"], [pb.id, pa.id])
        self.assertEqual(out["name"], "Location")
        renamed = {**form, "name": "Site"}
        self.assertEqual(self.code(lambda: C.update_custom_field(
            "loc", C.CustomFieldBody(**renamed, project_ids=[pb.id, pa.id]), user=AMGR, db=self.db)), 403)

    def test_walls_off_shared_rules_fire_everywhere_and_fields_bind_everyone(self):
        # Every row made before (and while the walls are off) is shared: a rule
        # fires on every task and a required field binds every task - unchanged.
        self._rule("", "shared")
        for co in (COA, COB, ""):
            t = self.task(co)
            task_automation.run_for_change(self.db, t, event="created", before=task_automation.snapshot(t))
            self.assertEqual(t.tags, ["shared"])
        p = self.project(COB)
        self.db.add(models.TaskCustomField(id="req", name="Shared", type="text", required=True, company_id=""))
        self.db.commit()
        self.assertEqual(self.code(lambda: T.create_task(T.TaskCreate(title="x", project_id=p.id), BackgroundTasks(),
                                                         user=AMGR, db=self.db)), 422)

    def test_rules_made_with_walls_off_are_shared(self):
        made = C.create_rule(C.RuleBody(name="new", trigger={"type": "created"},
                                        actions=[{"type": "add_tag", "value": "x"}]), user=AMGR, db=self.db)
        self.assertEqual(self.db.get(models.TaskAutomationRule, made["id"]).company_id, "")

    def test_a_company_rule_fires_only_on_that_companys_tasks(self):
        # Rows carry a company only when made behind the wall; armed here.
        self.arm()
        self._rule("", "shared")
        self._rule(COB, "b-only")
        t = self.task(COA)
        before = task_automation.snapshot(t)
        task_automation.run_for_change(self.db, t, event="created", before=before)
        self.assertEqual(t.tags, ["shared"])     # the shared rule fired, company B's did not
        tb = self.task(COB)
        task_automation.run_for_change(self.db, tb, event="created", before=task_automation.snapshot(tb))
        self.assertEqual(sorted(tb.tags), ["b-only", "shared"])

    def test_sections_are_listed_only_for_projects_the_caller_can_see(self):
        # GET /tasks/meta/sections took no caller at all (12/16/2026): every
        # project's section names went to anyone signed in.
        open_a = self.project(COA, access_level="org")
        shut_a = self.project(COA, access_level="restricted", owner_email=AMGR["email"])
        open_b = self.project(COB, access_level="org")
        self.db.query(models.TaskSection).delete()
        self.db.add_all([
            models.TaskSection(id="sec-open", project_id=open_a.id, name="Ready"),
            models.TaskSection(id="sec-shut", project_id=shut_a.id, name="Payroll Review"),
            models.TaskSection(id="sec-b", project_id=open_b.id, name="B Only"),
            models.TaskSection(id="sec-none", project_id="", name="No Project"),
        ])
        self.db.commit()
        seen = lambda user: {x["id"] for x in T.list_sections(user=user, db=self.db)}   # noqa: E731
        # Walls off: a project's sections follow the project list.
        self.assertEqual(seen(AEMP), {"sec-open", "sec-b", "sec-none"})
        self.assertEqual(seen(AMGR), {"sec-open", "sec-shut", "sec-b", "sec-none"})
        self.arm()
        self.assertEqual(seen(AEMP), {"sec-open", "sec-none"})
        self.assertEqual(seen(AMGR), {"sec-open", "sec-shut", "sec-none"})
        self.assertEqual(seen(BEMP), {"sec-b", "sec-none"})
        self.assertEqual(seen(GA), {"sec-open", "sec-shut", "sec-b", "sec-none"})
        # Exactly the projects GET /task-projects hands the same person.
        from routers.task_projects import list_projects
        for user in (AEMP, AMGR, BEMP, GA):
            mine = {p["id"] for p in list_projects(user=user, db=self.db)}
            self.assertEqual(seen(user) - {"sec-none"},
                             {sid for sid, pid in (("sec-open", open_a.id), ("sec-shut", shut_a.id),
                                                   ("sec-b", open_b.id)) if pid in mine})

    def test_templates_fields_statuses_forms(self):
        self.db.add_all([
            models.TaskTemplate(id="tpl-a", name="A", company_id=COA, patch={}),
            models.TaskTemplate(id="tpl-b", name="B", company_id=COB, patch={}),
            models.TaskTemplate(id="tpl-s", name="S", company_id="", patch={}),
            models.TaskCustomField(id="f-a", name="A", type="text", company_id=COA),
            models.TaskCustomField(id="f-b", name="B", type="text", company_id=COB),
            models.TaskCustomStatus(id="s-b", label="B", company_id=COB),
            models.TaskCustomStatus(id="s-s", label="S", company_id=""),
            models.TaskIntakeForm(id="i-b", title="B", company_id=COB),
            models.TaskIntakeForm(id="i-s", title="S", company_id=""),
        ])
        self.db.commit()
        self.arm()
        self.assertEqual({t["id"] for t in C.list_templates(user=AMGR, db=self.db)}, {"tpl-a", "tpl-s"})
        self.assertEqual({f["id"] for f in C.list_custom_fields(user=AMGR, db=self.db)}, {"f-a"})
        self.assertEqual({s["id"] for s in T.list_custom_statuses(user=AMGR, db=self.db)}, {"s-s"})
        self.assertEqual({f["id"] for f in C.list_intake_forms(user=AMGR, db=self.db)}, {"i-s"})
        self.assertEqual(self.code(lambda: C.update_custom_field("f-b", C.CustomFieldBody(name="x"),
                                                                 user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: T.update_custom_status("s-b", T.CustomStatusBody(label="x"),
                                                                  user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: C.delete_intake_form("i-b", user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: C.use_template("tpl-b", C.UseTemplateBody(), BackgroundTasks(),
                                                          user=AMGR, db=self.db)), 404)
        made = C.create_intake_form(C.IntakeFormBody(title="mine"), user=AMGR, db=self.db)
        self.assertEqual(self.db.get(models.TaskIntakeForm, made["id"]).company_id, COA)

    def test_a_company_required_field_binds_only_that_companys_tasks(self):
        self.arm()
        p = self.project(COA)
        self.db.add(models.TaskCustomField(id="req-b", name="B Only", type="text", required=True, company_id=COB))
        self.db.add(models.TaskCustomField(id="req-s", name="Shared", type="text", required=True, company_id=""))
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            T.create_task(T.TaskCreate(title="x", project_id=p.id), BackgroundTasks(), user=AMGR, db=self.db)
        self.assertIn("Shared", e.exception.detail)
        self.assertNotIn("B Only", e.exception.detail)
        T.create_task(T.TaskCreate(title="x", project_id=p.id, custom_field_values={"req-s": "v"}),
                      BackgroundTasks(), user=AMGR, db=self.db)


class CustomStatusDeleteTests(WallsBase):
    def test_deleting_a_status_moves_its_tasks_to_not_started(self):
        self.db.add(models.TaskCustomStatus(id="waiting", label="Waiting"))
        self.db.commit()
        live = self.task(COA, status="waiting")
        binned = self.task(COA, status="waiting", deleted_at=now_iso())
        other = self.task(COA, status="in_progress")
        with mock.patch.object(T, "fire_task_event") as ping:
            T.delete_custom_status("waiting", user=AMGR, db=self.db)
        ping.assert_called_once_with("", "bulk")          # one ping for the batch
        self.assertEqual(self.db.query(models.TaskActivity)
                         .filter(models.TaskActivity.type == "status_changed").count(), 2)
        self.db.expire_all()
        q = self.db.query(models.Task).execution_options(include_deleted=True)
        self.assertEqual(q.filter(models.Task.id == live.id).first().status, "not_started")
        self.assertEqual(q.filter(models.Task.id == binned.id).first().status, "not_started")
        self.assertEqual(q.filter(models.Task.id == other.id).first().status, "in_progress")
        self.assertIsNone(self.db.get(models.TaskCustomStatus, "waiting"))


class UseTemplateAssigneeTests(WallsBase):
    def _use(self, people, followers=()):
        self.db.add(models.TaskTemplate(id="tpl", name="T", patch={},
                                        subtasks=[{"title": "s", "assigneeIds": list(people),
                                                   "followerIds": list(followers)}]))
        self.db.commit()
        out = C.use_template("tpl", C.UseTemplateBody(), BackgroundTasks(), user=AMGR, db=self.db)
        return out, self.db.get(models.Task, out["subtaskIds"][0])

    def test_someone_outside_the_directory_or_departed_is_left_off_not_refused(self):
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="gone@greensglobal.com", first_name="Gone",
                                         status="offboarded"))
        self.db.commit()
        out, sub = self._use(["stranger@outside.com", AEMP["email"]], followers=["gone@greensglobal.com"])
        self.assertEqual(sub.assignee_emails, [AEMP["email"]])
        self.assertEqual(sub.follower_emails, [])
        self.assertEqual({(d["email"], d["reason"]) for d in out["droppedPeople"]},
                         {("stranger@outside.com", "is not in the Nexus directory"),
                          ("gone@greensglobal.com", "has left")})
        note = self.db.query(models.TaskActivity).filter(models.TaskActivity.type == "people_not_added").one()
        self.assertEqual(note.entity_id, sub.id)

    def test_another_company_is_fine_with_walls_off(self):
        _, sub = self._use([BEMP["email"]])
        self.assertEqual(sub.assignee_emails, [BEMP["email"]])

    def test_another_company_is_left_off_behind_the_wall(self):
        self.arm()
        out, sub = self._use([BEMP["email"]])
        self.assertEqual(sub.assignee_emails, [])
        self.assertEqual(out["droppedPeople"][0]["reason"], "is in another company")

    def test_an_inactive_person_is_kept_as_the_people_picker_offers_them(self):
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="leave@greensglobal.com", first_name="L",
                                         status="inactive"))
        self.db.commit()
        _, sub = self._use(["leave@greensglobal.com"])
        self.assertEqual(sub.assignee_emails, ["leave@greensglobal.com"])

    def test_a_directory_person_is_fine(self):
        self.db.add(models.TaskTemplate(id="tpl", name="T", patch={},
                                        subtasks=[{"title": "s", "assigneeIds": [AEMP["email"]]}]))
        self.db.commit()
        out = C.use_template("tpl", C.UseTemplateBody(), BackgroundTasks(), user=AMGR, db=self.db)
        sub = self.db.get(models.Task, out["subtaskIds"][0])
        self.assertEqual(sub.assignee_emails, [AEMP["email"]])


class RecycleBinWallTests(WallsBase):
    def test_the_bin_and_its_restore_are_walled(self):
        pa = self.project(COA, deleted_at=now_iso(), deleted_by=AMGR["email"])
        pb = self.project(COB, deleted_at=now_iso(), deleted_by="bmgr@greensglobal.com")
        self.arm()
        self.assertEqual({r["id"] for r in P.list_recycle_bin(user=AMGR, db=self.db)}, {pa.id})
        self.assertEqual(self.code(lambda: P.restore_from_recycle_bin("project", pb.id, user=AMGR, db=self.db)), 404)
        self.assertEqual(self.code(lambda: P.purge_from_recycle_bin("project", pb.id, user=AMGR, db=self.db)), 404)
        self.arm(False)
        self.assertEqual(len(P.list_recycle_bin(user=AMGR, db=self.db)), 2)


class TemplateRestoreTests(WallsBase):
    def test_whoever_saved_a_shared_template_can_restore_it_behind_the_wall(self):
        self.db.add(models.TaskTemplate(id="tpl", name="Mine", company_id="", patch={}, created_by=AEMP["email"],
                                        deleted_at=now_iso(), deleted_by=AEMP["email"]))
        self.db.commit()
        self.arm()
        self.assertEqual(self.code(lambda: P.restore_from_recycle_bin("task_template", "tpl", user=AMGR,
                                                                      db=self.db)), 403)   # not theirs, shared
        P.restore_from_recycle_bin("task_template", "tpl", user=AEMP, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskTemplate, "tpl").deleted_at, "")


class SearchWallTests(WallsBase):
    def test_search_walls_every_group(self):
        self.project(COA, name="Roof A")
        self.project(COB, name="Roof B")
        self.db.add(models.TaskPortfolio(id=gen_id(), name="Roof pf B", company_id=COB))
        self.db.add(models.TaskTeam(id=gen_id(), name="Roof team B", created_by=BEMP["email"]))
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="roofer.b@greensglobal.com", first_name="Roofer",
                                         status="active", company=COB))
        # An external belongs to a partner org (external_company), not to one of
        # our companies: the wall does not hide them.
        self.db.add(models.NexusEmployee(id=gen_id(), work_email="roofguy@partner.com", first_name="Roofguy",
                                         status="active", company="", identity_type="external",
                                         external_company="Partner Roofing"))
        self.db.commit()
        self.arm()
        out = T.search_everything(q="roof", user=AMGR, db=self.db)
        self.assertEqual([p["name"] for p in out["projects"]], ["Roof A"])
        self.assertEqual(out["portfolios"], [])
        self.assertEqual(out["teams"], [])
        self.assertEqual([p["email"] for p in out["people"]], ["roofguy@partner.com"])
        T.person_profile("roofguy@partner.com", user=AMGR, db=self.db)   # not a 404
        self.assertEqual(self.code(lambda: T.person_profile("roofer.b@greensglobal.com", user=AMGR, db=self.db)), 404)
        self.arm(False)
        out = T.search_everything(q="roof", user=AMGR, db=self.db)
        self.assertEqual(len(out["projects"]), 2)
        self.assertEqual(len(out["people"]), 2)


if __name__ == "__main__":
    unittest.main()
