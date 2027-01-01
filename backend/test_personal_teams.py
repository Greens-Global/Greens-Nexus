"""Personal teams: created from the Teams screen, approved from Manage.

The feature is an access-control one, so these are mostly about what a team
does NOT let you do. The property that has to hold: an unapproved team cannot
widen anybody's access by existing. It hands out individual project grants -
exactly what its creator could already have granted by hand - and only approval
turns it into a team that confers access of its own.

The interesting failure is the quiet one: if approval left the individual
grants behind, removing somebody from the team would stop removing their
access, and nothing on screen would say so.

Run with: python -m unittest test_personal_teams -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException

import database
import models
from routers.task_util import gen_id, now_iso, project_role_for, visible_project_ids
from routers.task_projects import (
    DecideBody, MemberRequestBody, ProjectBody, TeamApprovalBody, TeamBody, create_team,
    decide_member_request, decide_team_approval, delete_team, list_teams, raise_member_request,
    request_team_approval, restore_from_recycle_bin, update_project, update_team,
)


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp_db.name)):
        raise RuntimeError(
            f"{__name__} deletes rows and is pointed at {actual!r}, not its own "
            f"temp database. Another test module imported `database` first. "
            f"Run it on its own: python -m unittest {__name__}"
        )


_assert_isolated()

MAKER = {"email": "dean@greensglobal.com", "level": 1}
MATE = {"email": "miranda@greensglobal.com", "level": 1}
OUTSIDER = {"email": "charmi@greensglobal.com", "level": 1}
BOSS = {"email": "neil@greensglobal.com", "level": 3}


class PersonalTeamTests(unittest.TestCase):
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
        for m in (models.TaskTeam, models.TaskProject, models.TaskNotification):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.db.commit()
        # A RESTRICTED project: an org-visible one is visible to everybody
        # anyway, which would hide whether the team granted anything.
        # MAKER owns it - a personal team may only carry projects its
        # creator owns, so this is the ordinary case.
        self.proj = models.TaskProject(id=gen_id(), name="Roof replacement",
                                       access_level="restricted", member_emails=[],
                                       owner_email=MAKER["email"],
                                       created_at=now_iso(), modified_at=now_iso())
        self.db.add(self.proj)
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _make(self, user=MAKER, personal=True, members=None, projects=None):
        return create_team(TeamBody(
            name="Roof crew", personal=personal,
            member_emails=members if members is not None else [MAKER["email"], MATE["email"]],
            project_ids=projects if projects is not None else [self.proj.id],
        ), user=user, db=self.db)

    def _decide(self, tid, decision, asked_by=MAKER):
        """Asked for first: only a team that is waiting can be answered (01/01/2027)."""
        request_team_approval(tid, user=asked_by, db=self.db)
        return decide_team_approval(tid, TeamApprovalBody(decision=decision), user=BOSS, db=self.db)

    def _team(self, tid):
        return self.db.query(models.TaskTeam).filter(models.TaskTeam.id == tid).first()

    def _roster(self):
        self.db.refresh(self.proj)
        return {e.lower() for e in (self.proj.member_emails or [])}

    # -- creation ----------------------------------------------------------
    def test_a_team_made_outside_manage_is_personal(self):
        self.assertEqual(self._make()["approvalStatus"], "personal")

    def test_a_non_manager_cannot_mint_a_workspace_team(self):
        # Otherwise approval gates nothing: make a team, add yourself and a
        # project, read the project.
        self.assertEqual(self._make(personal=False)["approvalStatus"], "personal")

    def test_a_manager_creating_from_manage_gets_a_real_team(self):
        self.assertEqual(self._make(user=BOSS, personal=False)["approvalStatus"], "approved")

    # -- visibility --------------------------------------------------------
    def test_a_personal_team_is_visible_only_to_its_creator(self):
        self._make()
        self.assertEqual(len(list_teams(user=MAKER, db=self.db)), 1)
        self.assertEqual(list_teams(user=MATE, db=self.db), [])      # even a MEMBER
        self.assertEqual(list_teams(user=OUTSIDER, db=self.db), [])

    def test_a_manager_can_see_one_waiting_to_be_approved(self):
        self._make()
        self.assertEqual(len(list_teams(user=BOSS, db=self.db)), 1)

    def test_an_approved_team_is_visible_to_everyone(self):
        t = self._make()
        self._decide(t["id"], "approved")
        self.assertEqual(len(list_teams(user=OUTSIDER, db=self.db)), 1)

    # -- access: individual while personal ---------------------------------
    def test_a_personal_team_grants_INDIVIDUAL_project_access(self):
        self._make()
        self.assertEqual(self._roster(), {MAKER["email"], MATE["email"]})
        self.assertEqual(project_role_for(self.db, MATE["email"], self.proj), "editor")

    def test_a_personal_team_confers_no_TEAM_access(self):
        # The safety property. Somebody who is in the team's member list but
        # NOT granted individually must get nothing from the team itself.
        t = self._make(members=[MAKER["email"]])
        team = self._team(t["id"])
        team.member_emails = [MAKER["email"], OUTSIDER["email"]]   # straight to the row
        self.db.commit()
        self.assertIsNone(project_role_for(self.db, OUTSIDER["email"], self.proj))
        self.assertNotIn(self.proj.id, visible_project_ids(self.db, OUTSIDER["email"]))

    def test_removing_a_member_withdraws_their_individual_grant(self):
        t = self._make()
        update_team(t["id"], TeamBody(member_emails=[MAKER["email"]]), user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {MAKER["email"]})

    def test_removing_the_project_withdraws_the_grants_it_carried(self):
        t = self._make()
        update_team(t["id"], TeamBody(project_ids=[]), user=MAKER, db=self.db)
        self.assertEqual(self._roster(), set())

    def test_binning_a_personal_team_takes_its_grants_with_it(self):
        t = self._make()
        delete_team(t["id"], user=MAKER, db=self.db)
        self.assertEqual(self._roster(), set())

    # -- approval swaps individual for team access -------------------------
    def test_approval_withdraws_the_individual_grants(self):
        t = self._make()
        self.assertEqual(self._roster(), {MAKER["email"], MATE["email"]})
        self._decide(t["id"], "approved")
        # Gone from the project roster...
        self.assertEqual(self._roster(), set())
        # ...but access is unchanged, because it now comes from the team.
        self.assertEqual(project_role_for(self.db, MATE["email"], self.proj), "editor")

    def test_after_approval_leaving_the_team_actually_removes_access(self):
        # The bug that would hide behind leftover grants.
        t = self._make()
        self._decide(t["id"], "approved")
        update_team(t["id"], TeamBody(member_emails=[MAKER["email"]]), user=BOSS, db=self.db)
        self.assertIsNone(project_role_for(self.db, MATE["email"], self.proj))

    def test_rejection_leaves_it_personal_and_its_grants_standing(self):
        t = self._make()
        self._decide(t["id"], "rejected")
        self.assertEqual(self._team(t["id"]).approval_status, "personal")
        self.assertEqual(self._roster(), {MAKER["email"], MATE["email"]})

    # -- the request -------------------------------------------------------
    def test_asking_for_approval_marks_it_pending_and_tells_the_admins(self):
        t = self._make()
        self.assertEqual(request_team_approval(t["id"], user=MAKER, db=self.db)["approvalStatus"], "pending")
        kinds = {n.kind for n in self.db.query(models.TaskNotification).all()}
        self.assertIn("team_approval_requested", kinds)

    def test_somebody_elses_team_cannot_be_submitted_for_approval(self):
        t = self._make()
        with self.assertRaises(HTTPException) as e:
            request_team_approval(t["id"], user=OUTSIDER, db=self.db)
        self.assertEqual(e.exception.status_code, 403)

    def test_an_already_approved_team_cannot_be_resubmitted(self):
        t = self._make(user=BOSS, personal=False)
        with self.assertRaises(HTTPException) as e:
            request_team_approval(t["id"], user=BOSS, db=self.db)
        self.assertEqual(e.exception.status_code, 409)

    def test_a_patch_cannot_approve_a_team(self):
        t = self._make()
        update_team(t["id"], TeamBody(approval_status="approved"), user=MAKER, db=self.db)
        self.assertEqual(self._team(t["id"]).approval_status, "personal")

    # -- who may PATCH a team (Sep 30 review) --------------------------------
    def _own_project(self, owner):
        p = models.TaskProject(id=gen_id(), name="Lobby refit", access_level="restricted",
                               owner_email=owner["email"], member_emails=[],
                               created_at=now_iso(), modified_at=now_iso())
        self.db.add(p)
        self.db.commit()
        return p

    def _approved(self):
        return self._make(user=BOSS, personal=False, members=[MATE["email"]], projects=[])

    def _forbidden(self, team_id, body, user):
        with self.assertRaises(HTTPException) as e:
            update_team(team_id, body, user=user, db=self.db)
        self.assertEqual(e.exception.status_code, 403)

    def test_somebody_elses_personal_team_cannot_be_edited(self):
        t = self._make()
        self._forbidden(t["id"], TeamBody(member_emails=[OUTSIDER["email"]]), OUTSIDER)
        self.assertNotIn(OUTSIDER["email"], self._team(t["id"]).member_emails)

    def test_an_employee_cannot_add_themselves_to_an_approved_team(self):
        t = self._approved()
        self._forbidden(t["id"], TeamBody(member_emails=[MATE["email"], OUTSIDER["email"]]), OUTSIDER)
        # Not even its creator, once a manager has approved it.
        self._forbidden(t["id"], TeamBody(name="Mine now"), MAKER)

    def test_an_employee_cannot_raise_an_approved_teams_role(self):
        t = self._approved()
        self._forbidden(t["id"], TeamBody(access_role="owner"), OUTSIDER)
        self.assertEqual(self._team(t["id"]).access_role or "editor", "editor")

    def test_an_approved_team_cannot_be_pointed_at_a_project_you_do_not_own(self):
        t = self._approved()
        self._forbidden(t["id"], TeamBody(project_ids=[self.proj.id]), OUTSIDER)
        self.assertEqual(self._team(t["id"]).project_ids, [])

    def test_a_project_owner_can_share_their_project_with_a_team(self):
        # The project Share panel: attach (resending the current role) and detach.
        t = self._approved()
        mine = self._own_project(OUTSIDER)
        update_team(t["id"], TeamBody(project_ids=[mine.id], access_role="editor"),
                    user=OUTSIDER, db=self.db)
        self.assertEqual(self._team(t["id"]).project_ids, [mine.id])
        update_team(t["id"], TeamBody(project_ids=[]), user=OUTSIDER, db=self.db)
        self.assertEqual(self._team(t["id"]).project_ids, [])

    def test_a_project_owner_cannot_detach_somebody_elses_project(self):
        t = self._make(user=BOSS, personal=False, members=[MATE["email"]], projects=[self.proj.id])
        self._forbidden(t["id"], TeamBody(project_ids=[]), OUTSIDER)
        self.assertEqual(self._team(t["id"]).project_ids, [self.proj.id])

    def test_a_creator_cannot_add_a_project_they_do_not_own(self):
        theirs = self._own_project(OUTSIDER)
        t = self._make(projects=[])
        self._forbidden(t["id"], TeamBody(project_ids=[theirs.id]), MAKER)
        self.db.refresh(theirs)
        self.assertEqual(theirs.member_emails, [])

    # -- the create path must hold the same line (Sep 30 review, item 1) -----
    def test_a_team_cannot_be_created_on_a_project_you_do_not_own(self):
        # The whole exploit in one call: name a restricted project you are not
        # on, list yourself, and read it.
        theirs = self._own_project(OUTSIDER)
        for body in (dict(projects=[theirs.id]), dict(projects=[self.proj.id, theirs.id])):
            with self.assertRaises(HTTPException) as e:
                self._make(members=[MAKER["email"]], **body)
            self.assertEqual(e.exception.status_code, 403)
        self.db.refresh(theirs)
        self.assertEqual(theirs.member_emails, [])
        self.assertNotIn(theirs.id, visible_project_ids(self.db, MAKER))
        self.assertEqual(self.db.query(models.TaskTeam).count(), 0)   # nothing half-made

    def test_the_legacy_single_project_field_is_checked_too(self):
        theirs = self._own_project(OUTSIDER)
        with self.assertRaises(HTTPException) as e:
            create_team(TeamBody(name="Sneak", project_id=theirs.id, member_emails=[MAKER["email"]]),
                        user=MAKER, db=self.db)
        self.assertEqual(e.exception.status_code, 403)

    def test_a_team_naming_a_project_that_does_not_exist_is_refused(self):
        with self.assertRaises(HTTPException) as e:
            self._make(projects=["no-such-project"])
        self.assertEqual(e.exception.status_code, 404)

    def test_a_manager_can_create_a_team_on_any_project(self):
        theirs = self._own_project(OUTSIDER)
        t = self._make(user=BOSS, personal=False, projects=[theirs.id])
        self.assertEqual(t["projectIds"], [theirs.id])

    # -- who may delete a team ----------------------------------------------
    def test_somebody_elses_team_cannot_be_deleted(self):
        mine, shared = self._make(), self._approved()
        for tid in (mine["id"], shared["id"]):
            with self.assertRaises(HTTPException) as e:
                delete_team(tid, user=OUTSIDER, db=self.db)
            self.assertEqual(e.exception.status_code, 403)
            self.assertIsNotNone(self._team(tid))
        self.assertEqual(self._roster(), {MAKER["email"], MATE["email"]})   # grants untouched

    def test_a_creator_cannot_delete_their_team_once_it_is_approved(self):
        t = self._make()
        self._decide(t["id"], "approved")
        with self.assertRaises(HTTPException) as e:
            delete_team(t["id"], user=MAKER, db=self.db)
        self.assertEqual(e.exception.status_code, 403)
        delete_team(t["id"], user=BOSS, db=self.db)
        self.assertIsNone(self._team(t["id"]))

    def test_a_manager_can_edit_any_team(self):
        t = self._make()
        update_team(t["id"], TeamBody(name="Renamed", project_ids=[]), user=BOSS, db=self.db)
        self.assertEqual(self._team(t["id"]).name, "Renamed")

    # -- a team never hands out more than its change did (12/22/2026) ---------
    def _share(self, member_roles, **kw):
        update_project(self.proj.id, ProjectBody(member_roles=member_roles, **kw), user=BOSS, db=self.db)

    def _hand_to_outsider(self):
        self._share({}, owner_email=OUTSIDER["email"], member_emails=[OUTSIDER["email"]])

    def test_renaming_a_team_gives_nobody_access_back(self):
        t = self._make()
        self._hand_to_outsider()
        update_team(t["id"], TeamBody(name="Roof crew 2"), user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {OUTSIDER["email"]})
        self.assertNotIn(self.proj.id, visible_project_ids(self.db, MAKER["email"]))

    def test_a_creator_who_lost_the_project_lets_nobody_new_into_it(self):
        t = self._make()
        self._hand_to_outsider()
        new = "new.person@greensglobal.com"
        update_team(t["id"], TeamBody(member_emails=[MAKER["email"], MATE["email"], new]), user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {OUTSIDER["email"]})
        # Nor by binning the team and taking it back out.
        delete_team(t["id"], user=MAKER, db=self.db)
        restore_from_recycle_bin("team", t["id"], user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {OUTSIDER["email"]})
        # Its new owner, or a manager, still can.
        update_team(t["id"], TeamBody(member_emails=[MAKER["email"], new, "x@greensglobal.com"]), user=BOSS, db=self.db)
        self.assertEqual(self._roster(), {OUTSIDER["email"], "x@greensglobal.com"})

    def test_somebody_removed_on_the_share_panel_stays_removed(self):
        t = self._make()
        self._share({}, member_emails=[MAKER["email"]])
        update_team(t["id"], TeamBody(member_emails=[MAKER["email"], MATE["email"], OUTSIDER["email"]]), user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {MAKER["email"], OUTSIDER["email"]})

    def test_a_member_in_their_own_right_outlives_the_team(self):
        for end in ("binned", "approved", "trimmed"):
            with self.subTest(end):
                self._share({}, member_emails=[OUTSIDER["email"]])
                t = self._make(members=[MAKER["email"], MATE["email"], OUTSIDER["email"]])
                if end == "binned":
                    delete_team(t["id"], user=MAKER, db=self.db)
                elif end == "approved":
                    self._decide(t["id"], "approved")
                else:
                    update_team(t["id"], TeamBody(member_emails=[]), user=MAKER, db=self.db)
                self.assertEqual(self._roster(), {OUTSIDER["email"]})

    def test_an_older_team_that_recorded_everyone_keeps_the_invited(self):
        self._share({MATE["email"]: "editor"})
        t = self._make()
        self._team(t["id"]).granted_emails = {self.proj.id: [MAKER["email"], MATE["email"]]}
        self.db.commit()
        delete_team(t["id"], user=MAKER, db=self.db)
        self.assertEqual(self._roster(), {MATE["email"]})

    def test_two_personal_teams_with_one_person_let_go_only_together(self):
        a, b = self._make(), self._make()
        delete_team(a["id"], user=MAKER, db=self.db)
        self.assertIn(MATE["email"], self._roster())
        delete_team(b["id"], user=MAKER, db=self.db)
        self.assertEqual(self._roster(), set())

    def test_an_approved_member_request_reaches_a_personal_teams_projects(self):
        t = self._make()
        m = raise_member_request(MemberRequestBody(team_id=t["id"], user_email=OUTSIDER["email"]), user=MATE, db=self.db)
        decide_member_request(m["id"], DecideBody(status="approved"), user={**BOSS, "level": 4}, db=self.db)
        self.assertIn(OUTSIDER["email"], self._roster())

    # -- teams that already existed ----------------------------------------
    def test_a_team_predating_this_reads_as_approved(self):
        old = models.TaskTeam(id=gen_id(), name="Accounting", member_emails=[MATE["email"]],
                              project_ids=[self.proj.id], approval_status=None,
                              created_at=now_iso())
        self.db.add(old)
        self.db.commit()
        # Blank must mean approved, or deploying this would have cut off access
        # across the workspace at once.
        self.assertEqual(project_role_for(self.db, MATE["email"], self.proj), "editor")
        self.assertEqual(len(list_teams(user=OUTSIDER, db=self.db)), 1)

    # -- answered once (the Tasks review, 01/01/2027) ------------------------
    def test_a_late_send_back_does_not_undo_an_approval(self):
        t = self._make()
        self._decide(t["id"], "approved")
        for decision in ("rejected", "approved"):
            with self.assertRaises(HTTPException) as e:
                decide_team_approval(t["id"], TeamApprovalBody(decision=decision), user=BOSS, db=self.db)
            self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(self._team(t["id"]).approval_status, "approved")
        self.assertEqual(project_role_for(self.db, MATE["email"], self.proj), "editor")

    # -- two people changing one team ----------------------------------------
    def test_a_change_from_an_older_screen_keeps_what_was_added_since(self):
        t = self._make(user=BOSS, personal=False, members=[MATE["email"]], projects=[])
        seen = {"base_project_ids": [], "base_member_emails": [MATE["email"]]}
        a, b = self._own_project(OUTSIDER), self._own_project(BOSS)
        update_team(t["id"], TeamBody(project_ids=[a.id], member_emails=[MATE["email"], "x@greensglobal.com"], **seen), user=BOSS, db=self.db)
        update_team(t["id"], TeamBody(project_ids=[b.id], member_emails=[], **seen), user=BOSS, db=self.db)
        row = self._team(t["id"])
        self.assertEqual((row.project_ids, row.member_emails), ([a.id, b.id], ["x@greensglobal.com"]))
        # The owner of one project takes only that one off.
        update_team(t["id"], TeamBody(project_ids=[], base_project_ids=[a.id]), user=OUTSIDER, db=self.db)
        self.assertEqual(self._team(t["id"]).project_ids, [b.id])
        # An older tab says nothing of where it started: its list is the list.
        update_team(t["id"], TeamBody(project_ids=[a.id]), user=BOSS, db=self.db)
        self.assertEqual(self._team(t["id"]).project_ids, [a.id])


if __name__ == "__main__":
    unittest.main()
