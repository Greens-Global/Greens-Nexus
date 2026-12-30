"""Offboarding fixes from Charmi's call (12/14/2026).

  * The equipment steps (OFF-07 / OFF-13 / OFF-19) are on a leaver's
    checklist only when Item Management shows equipment with them, name the
    items on the step, and tick themselves once nothing is out; with nothing
    out, HR's No Equipment Confirmed (OFF-30) is there instead.
  * Open Nexus Sign Envelopes Re-Routed Or Voided (OFF-08) only for someone
    with an envelope still waiting on them, and it ticks once none is.
  * Becoming Left takes them off every Task Team (and, since
    12/22/2026, out of their job role and Access Groups).
  * A leaver Nexus never linked to Microsoft 365 is looked up by work email
    and blocked; no account at all is a plain note, not an error.

Graph is replaced by recorders - nothing leaves the machine.
Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_offboarding_holds.py -q
"""
import os
import tempfile
import unittest
from datetime import date, timedelta
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import hr_checklist_seed  # noqa: E402
import hr_checklists as hc  # noqa: E402
import main  # noqa: E402,F401 - wires the app (hooks, routers)
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

HR = "hr.holds.test@greensglobal.com"
LEAVER = "leaver.holds.test@greensglobal.com"
LAST_DAY = (date.today() + timedelta(days=10)).isoformat()


def _wipe(db):
    for m in (models.HrChecklistItem, models.HrChecklist, models.HrChecklistTemplate, models.NexusSetting,
              models.Item, models.ItemCheckout, models.HrSignRequest, models.HrSignParty, models.Task,
              models.TaskTeam, models.NexusGroupMember, models.NexusGroup, models.NexusNotification,
              models.ShiftGroupMember, models.ShiftAssignment, models.EgnyteUserToken, models.TaskPortfolio,
              models.TaskProject):
        db.query(m).delete(synchronize_session=False)
    db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
    db.commit()


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        _wipe(self.db)
        self.db.add(models.NexusEmployee(id="emp-l", first_name="Lee", last_name="Ver", work_email=LEAVER,
                                         status="active", employment_type="full_time", deleted_at=""))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def emp(self):
        return self.db.query(models.NexusEmployee).filter(models.NexusEmployee.id == "emp-l").first()

    def give_item(self, iid="it-1", name="Dell Latitude", serial="GG-00012"):
        self.db.add(models.Item(id=iid, name=name, serial_number=serial, assigned_to_email=LEAVER,
                                status="permanently_assigned", deleted_at=""))
        self.db.commit()

    def give_envelope(self, rid="env-1", title="Vendor Agreement"):
        self.db.add(models.HrSignRequest(id=rid, title=title, status="pending", created_by=LEAVER,
                                         created_at="2026-12-01T00:00:00"))
        self.db.commit()

    def start(self):
        cl = hc.start(self.db, self.emp(), "offboarding", anchor_date=LAST_DAY, exit_type="resignation", by=HR)
        self.db.commit()
        return cl

    def steps(self, cl):
        return {i.key: i for i in self.db.query(models.HrChecklistItem)
                .filter(models.HrChecklistItem.checklist_id == cl.id).all()}


class StartTests(Base):
    def test_nothing_held_means_no_equipment_or_envelope_steps_and_hr_confirms(self):
        keys = set(self.steps(self.start()))
        for k in ("OFF-07", "OFF-08", "OFF-13", "OFF-19"):
            self.assertNotIn(k, keys)
        self.assertIn("OFF-30", keys)               # HR still checks nothing is out
        self.assertIn("OFF-01", keys)               # every other step as before

    def test_equipment_and_envelopes_bring_their_steps_and_name_what_is_out(self):
        self.give_item()
        self.give_envelope()
        cl = self.start()
        s = self.steps(cl)
        for k in ("OFF-07", "OFF-08", "OFF-13", "OFF-19"):
            self.assertIn(k, s)
        self.assertNotIn("OFF-30", s)
        details = hc.step_details(self.db, cl, list(s.values()))
        self.assertEqual(details[s["OFF-13"].id], ["Dell Latitude (GG-00012)"])
        self.assertEqual(details[s["OFF-08"].id], ["Nexus Sign: Vendor Agreement"])
        text = hc.step_text(self.db, s["OFF-13"], self.emp())
        self.assertIn("Still open:\n- Dell Latitude (GG-00012)", text)

    def test_a_handed_over_checkout_counts_as_held(self):
        self.db.add(models.Item(id="it-co", name="Drill", serial_number="", status="checked_out", deleted_at=""))
        self.db.add(models.ItemCheckout(id="co-1", item_id="it-co", item_name="Drill", requested_by="Lee Ver", raised_by=HR,
                                            requested_by_email=LEAVER, status="allocated", created_at="2026-12-01"))
        self.db.commit()
        s = self.steps(self.start())
        self.assertIn("OFF-13", s)
        self.assertEqual(hc.detail_lines(self.db, s["OFF-13"].signal, self.emp()), ["Drill - checked out"])

    def test_an_envelope_about_them_is_not_theirs_to_hand_on(self):
        self.db.add(models.HrSignRequest(id="env-sep", title="Separation Package", status="pending",
                                         created_by=HR, employee_id="emp-l"))
        self.db.commit()
        self.assertNotIn("OFF-08", self.steps(self.start()))

    def test_an_envelope_they_still_have_to_sign_counts(self):
        self.db.add(models.HrSignRequest(id="env-2", title="Lease", status="pending", created_by=HR))
        self.db.add(models.HrSignParty(id="p-1", request_id="env-2", email=LEAVER, status="pending"))
        self.db.commit()
        self.assertIn("OFF-08", self.steps(self.start()))


class AfterTheStartTests(Base):
    def test_equipment_steps_tick_themselves_once_everything_is_back(self):
        self.give_item()
        self.give_envelope()
        cl = self.start()
        item = self.db.get(models.Item, "it-1")
        item.assigned_to_email = ""
        self.db.get(models.HrSignRequest, "env-1").status = "voided"
        self.db.commit()
        hc.sync(self.db, cl, self.emp())
        self.db.commit()
        s = self.steps(cl)
        for k in ("OFF-07", "OFF-08", "OFF-13", "OFF-19"):
            self.assertEqual((s[k].status, s[k].done_by), ("done", "Nexus"), k)

    def test_reconcile_adds_equipment_given_later_but_never_a_nothing_held_step(self):
        cl = self.start()                            # nothing held: OFF-30, no OFF-13
        self.give_item()
        hc.reconcile(self.db, cl, self.emp())
        self.db.commit()
        s = self.steps(cl)
        self.assertIn("OFF-13", s)
        self.assertEqual(s["OFF-30"].status, "open")  # an existing step is never dropped for a hold

    def test_reconcile_never_drops_an_equipment_step_when_the_items_come_back(self):
        self.give_item()
        cl = self.start()
        self.db.get(models.Item, "it-1").assigned_to_email = ""
        self.db.commit()
        hc.reconcile(self.db, cl, self.emp())
        self.db.commit()
        s = self.steps(cl)
        self.assertEqual(s["OFF-13"].status, "open")  # not N/A - the signal ticks it done
        self.assertNotIn("OFF-30", s)


class TemplateTests(Base):
    def test_a_template_save_keeps_holds_and_refuses_an_unknown_one(self):
        rows = hc.clean_template_items([{"title": "Badge Back", "owner": "it", "anchor": "X",
                                         "applies": {"holds": ["items"]}}])
        self.assertEqual(rows[0]["applies"], {"holds": ["items"]})
        with self.assertRaises(ValueError):
            hc.clean_template_items([{"title": "X", "applies": {"holds": ["cars"]}}])

    def test_backfill_gives_old_templates_the_holds_once_and_keeps_hr_signals(self):
        old = [dict(r, applies={}, signal="") for r in hr_checklist_seed.OFFBOARDING if r["key"] != "OFF-30"]
        for r in old:
            if r["key"] == "OFF-13":
                r["signal"] = "status_left"             # one HR picked by hand
        self.db.add(models.HrChecklistTemplate(id="tpl-old", kind="offboarding", entity_id="", items=old))
        self.db.commit()
        self.assertEqual(hc.backfill_holds(self.db), 1)
        rows = {r["key"]: r for r in self.db.get(models.HrChecklistTemplate, "tpl-old").items}
        self.assertEqual(rows["OFF-08"]["applies"], {"holds": ["envelopes"]})
        self.assertEqual(rows["OFF-08"]["signal"], "envelopes_clear")
        self.assertEqual(rows["OFF-13"]["signal"], "status_left|no_items")
        keys = [r["key"] for r in self.db.get(models.HrChecklistTemplate, "tpl-old").items]
        self.assertEqual(keys[keys.index("OFF-13") + 1], "OFF-30")
        self.assertEqual(hc.backfill_holds(self.db), 0)   # the mark: never again


class LeftTests(Base):
    def setUp(self):
        super().setUp()
        self.calls = []
        self._saved = (hr._graph_token, hr._graph_set_signin, hr._graph_revoke_sessions,
                       hr._graph_remove_all_licenses, hr._graph_find_user, hr._entra_writes_enabled, hr._graph_rename)
        # As on production (People review, 12/29/2026): the status change's Microsoft
        # 365 steps run only where this site may write there, and the rename with them.
        hr._entra_writes_enabled = lambda: True
        hr._graph_rename = lambda t, uid, name: None
        hr._graph_token = lambda: "tok"
        hr._graph_set_signin = lambda t, uid, en: self.calls.append(("signin", uid, en))
        hr._graph_revoke_sessions = lambda t, uid: self.calls.append(("revoke", uid))
        hr._graph_remove_all_licenses = lambda t, uid: "1 released"

    def tearDown(self):
        (hr._graph_token, hr._graph_set_signin, hr._graph_revoke_sessions,
         hr._graph_remove_all_licenses, hr._graph_find_user, hr._entra_writes_enabled, hr._graph_rename) = self._saved
        super().tearDown()

    def leave(self):
        row = self.emp()
        return hr.apply_status_change(self.db, row, hr.StatusChangeIn(
            status="offboarded", reason="Resigned", effectiveDate="2026-12-14",
            offboarding={"mailboxAction": "share", "freeUpLicense": True}), HR)

    def test_left_takes_them_off_every_task_team_and_access_group(self):
        self.db.add(models.TaskTeam(id="t1", name="IT Team", member_emails=[LEAVER, HR], approval_status="approved"))
        self.db.add(models.TaskTeam(id="t2", name="Mine", member_emails=[LEAVER.upper()], approval_status="personal"))
        self.db.add(models.TaskTeam(id="t3", name="Other", member_emails=[HR], approval_status="approved"))
        self.db.add(models.NexusGroup(id="g1", name="Admin"))
        self.db.add(models.NexusGroupMember(group_id="g1", email=LEAVER))
        self.db.commit()
        hr._graph_find_user = lambda t, em: ""
        out = self.leave()
        self.assertEqual(out["teamsLeft"], ["A personal team", "IT Team"])
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskTeam, "t1").member_emails, [HR])
        self.assertEqual(self.db.get(models.TaskTeam, "t2").member_emails, [])
        self.assertEqual(self.db.get(models.TaskTeam, "t3").member_emails, [HR])
        self.assertEqual(self.db.query(models.NexusGroupMember).count(), 0)
        log = self.emp().status_log[-1]
        self.assertEqual(log["teamsLeft"], ["A personal team", "IT Team"])

    def _leftovers(self):
        self.db.add_all([
            models.ShiftGroupMember(id="m1", group_id="sg", employee_email=LEAVER),
            models.ShiftGroupMember(id="m2", group_id="sg", employee_email=HR),
            models.ShiftAssignment(id="a1", employee_email=LEAVER, shift_id="s1"),
            models.EgnyteUserToken(id="e1", email=LEAVER, access_token_enc="x"),
            models.TaskPortfolio(id="f1", name="Dev", owner_email=LEAVER),
            models.TaskProject(id="p1", name="Site", owner_email=HR, member_emails=[LEAVER.upper(), HR],
                               member_roles={LEAVER: "editor", HR: "owner"}, follower_emails=[LEAVER]),
            models.TaskProject(id="p2", name="Other", owner_email=HR, member_emails=[HR], member_roles={HR: "owner"}),
            models.Task(id="k1", title="Open", owner_email=LEAVER, follower_emails=[LEAVER, HR], completed=False),
            models.Task(id="k2", title="Done", owner_email=LEAVER, follower_emails=[LEAVER], completed=True)])
        self.db.add(models.NexusEmployee(id="emp-h", first_name="Hed", last_name="R", work_email=HR,
                                         status="active", deleted_at=""))
        self.emp().manager_email = HR
        self.db.commit()

    def _assert_cleared(self):
        self.db.expire_all()
        db, m = self.db, models
        self.assertEqual([x.id for x in db.query(m.ShiftGroupMember).all()], ["m2"])
        self.assertEqual(db.query(m.EgnyteUserToken).count(), 0)
        self.assertEqual(db.get(m.TaskPortfolio, "f1").owner_email, HR)
        p = db.get(m.TaskProject, "p1")
        self.assertEqual((p.member_emails, p.member_roles, p.follower_emails), ([HR], {HR: "owner"}, []))
        k1, k2 = db.get(m.Task, "k1"), db.get(m.Task, "k2")
        self.assertEqual((k1.owner_email, k1.follower_emails), (HR, [HR]))
        self.assertEqual((k2.owner_email, k2.follower_emails), (LEAVER, [LEAVER]))   # finished = the record
        self.assertEqual(db.query(m.ShiftAssignment).count(), 1)                     # the last Time Sheet reads it

    def test_left_clears_projects_shift_teams_portfolios_follows_and_egnyte(self):
        self._leftovers()
        hr._graph_find_user = lambda t, em: ""
        out = self.leave()
        self._assert_cleared()
        self.assertEqual(out["cleared"], {"shiftTeams": 1, "projects": 1, "portfolios": 1, "tasksOwned": 1,
                                          "tasksFollowed": 1, "egnyte": 1})
        self.assertEqual(self.emp().status_log[0]["cleared"], out["cleared"])

    def _access(self):
        self.db.add_all([
            models.NexusGroup(id="r1", name="Site Lead", is_job_role=1, tier="manager", time_tracking_exempt=1),
            models.NexusGroup(id="g1", name="Operations"),
            models.NexusGroupMember(group_id="r1", email=LEAVER), models.NexusGroupMember(group_id="g1", email=LEAVER),
            models.NexusGroupMember(group_id="g1", email=HR)])
        self.db.merge(models.NexusRole(email=LEAVER, role="manager", tier_pinned=True))
        self.db.commit()

    def _assert_no_access(self):
        self.db.expire_all()
        self.assertEqual([m.email for m in self.db.query(models.NexusGroupMember).all()], [HR])
        self.assertEqual(self.db.get(models.NexusRole, LEAVER).role, "employee")

    def test_left_takes_them_out_of_their_job_role_and_access_groups(self):
        from routers import timeclock
        self._access()
        hr._graph_find_user = lambda t, em: ""
        out = self.leave()
        self._assert_no_access()
        self.assertEqual(out["access"], {"jobRoleId": "r1", "jobRole": "Site Lead", "groups": ["Operations"],
                                         "noTimeClock": "Site Lead", "tier": "manager"})
        self.assertEqual(self.emp().status_log[0]["access"], out["access"])
        # What still reads the role after they left.
        self.assertEqual(hc.role_for(self.db, self.emp()), "r1")
        self.assertTrue(timeclock.is_time_tracking_exempt(self.db, LEAVER))
        self.assertIn(LEAVER, timeclock.time_tracking_exempt_emails(self.db))
        # Back again: nothing comes back by itself.
        self.emp().status = "active"
        self.db.commit()
        hr.adopt_pending_role(self.db, self.emp(), HR)
        self.assertFalse(timeclock.is_time_tracking_exempt(self.db, LEAVER))
        self._assert_no_access()

    def test_an_address_still_in_use_keeps_its_access(self):
        self._access()
        self.db.add(models.NexusEmployee(id="emp-2", first_name="Lee", last_name="Ver", work_email=LEAVER,
                                         status="active", deleted_at=""))
        self.db.commit()
        hr._graph_find_user = lambda t, em: ""
        self.assertEqual(self.leave()["access"], {})
        self.assertEqual(self.db.query(models.NexusGroupMember).count(), 3)

    def test_the_script_takes_past_leavers_out_too_and_keeps_the_record(self):
        import leaver_cleanup
        self._access()
        e = self.emp()
        e.status, e.status_log = "offboarded", [{"to": "offboarded", "from": "active"}]
        self.db.commit()
        plan = leaver_cleanup.run(self.db)
        self.assertEqual(self.db.query(models.NexusGroupMember).count(), 3)      # dry run
        self.assertIn("the Site Lead job role and 1 access group(s)", plan[0][2])
        self.assertEqual(leaver_cleanup.run(self.db, apply=True), plan)
        self._assert_no_access()
        self.assertEqual(self.emp().status_log[0]["access"]["jobRole"], "Site Lead")

    def test_a_failed_clean_up_never_stops_the_offboarding(self):
        import leaver_cleanup
        self._leftovers()
        hr._graph_find_user = lambda t, em: ""
        with mock.patch.object(leaver_cleanup, "clear", side_effect=RuntimeError("no")):
            self.leave()
        self.db.expire_all()
        self.assertEqual(self.emp().status, "offboarded")

    def test_people_who_left_before_are_cleaned_by_the_script_dry_run_first(self):
        import leaver_cleanup
        self._leftovers()
        self.db.add(models.TaskTeam(id="t1", name="IT Team", member_emails=[LEAVER, HR], approval_status="approved"))
        self.db.commit()
        self.assertEqual(leaver_cleanup.run(self.db, apply=True), [])     # nobody has left yet
        self.emp().status = "offboarded"
        self.db.commit()
        plan = leaver_cleanup.run(self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskPortfolio, "f1").owner_email, LEAVER)   # dry run wrote nothing
        self.assertEqual(self.db.get(models.TaskTeam, "t1").member_emails, [LEAVER, HR])
        self.assertEqual(self.db.query(models.ShiftGroupMember).count(), 2)
        self.assertEqual(leaver_cleanup.run(self.db, apply=True), plan)
        self.assertEqual((plan[0][0], plan[0][1]), (LEAVER, HR))
        self._assert_cleared()
        self.assertEqual(self.db.get(models.TaskTeam, "t1").member_emails, [HR])
        self.assertEqual(leaver_cleanup.run(self.db), [])

    def test_an_unlinked_leaver_is_found_by_email_linked_and_blocked(self):
        hr._graph_find_user = lambda t, em: "entra-123" if em == LEAVER else ""
        out = self.leave()
        self.assertNotIn("error", out["m365"])
        self.assertIn(("signin", "entra-123", False), self.calls)
        self.assertIn(("revoke", "entra-123"), self.calls)
        self.db.expire_all()
        self.assertEqual(self.emp().m365_id, "entra-123")

    def test_no_microsoft_account_is_a_note_not_an_error(self):
        hr._graph_find_user = lambda t, em: ""
        out = self.leave()
        self.assertNotIn("error", out["m365"])
        self.assertIn("No Microsoft 365 account uses", out["m365"]["none"])
        self.assertEqual(self.calls, [])

    def test_a_failed_lookup_is_an_error_it_must_act_on(self):
        def boom(t, em):
            raise RuntimeError("Graph is down")
        hr._graph_find_user = boom
        out = self.leave()
        self.assertIn("block their sign-in in Entra", out["m365"]["error"])

    def test_an_account_already_linked_to_someone_else_is_never_taken(self):
        self.db.add(models.NexusEmployee(id="emp-o", first_name="O", last_name="T", work_email="o@greensglobal.com",
                                         status="active", m365_id="entra-123", deleted_at=""))
        self.db.commit()
        hr._graph_find_user = lambda t, em: "entra-123"
        out = self.leave()
        self.assertIn("another person's Microsoft 365 account", out["m365"]["error"])
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
