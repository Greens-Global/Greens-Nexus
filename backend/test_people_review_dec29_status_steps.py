"""People review (12/29/2026) - Change Status and the leaver steps, pinned.

- Dev and production share ONE Microsoft tenant: where this site may not
  write to Microsoft 365 (`_entra_writes_enabled`), a status change blocks no
  sign-in, ends no session, releases no license, starts no mailbox export and
  links no account - and its answer says so (`m365.skipped`), never as an
  error. Where it may, nothing changed.
- Who a People editor may act on (Neil, 12/29/2026): Change Status refuses
  someone above the caller's tier, an Administrator and the caller's own
  record, on a change and on a re-run of the Microsoft steps.
- Staged has one door on this route too.
- A leaver step that fails is said: `problems` is always in the answer, one
  plain sentence per step that did not happen, and a database error inside
  one no longer takes the offboarding with it.
- One guard for an address that still works here on another People record:
  nothing keyed on the email moves, and the answer says so (`stillHere`).

Graph and the leaver-step helpers are replaced by recorders - nothing leaves
the machine. Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_status_steps.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.exc import OperationalError  # noqa: E402

import auth  # noqa: E402
import bff_session  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import egnyte_wiring  # noqa: E402
import hr_life_events as hle  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import shift_offboard  # noqa: E402
from routers import credvault, hr, items, task_projects  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CO = "co-steps"
SUPER, ADMIN, EDITOR, BOSS, LEAVER, STAGED = (f"super{D}", f"admin{D}", f"eddie.editor{D}", f"boss{D}",
                                              f"lee.leaver{D}", "sam.staged@gmail.com")
REMOVE = {"mailboxAction": "remove", "freeUpLicense": True}


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    writes = True      # may this site write to Microsoft 365

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = database.SessionLocal()
        for m in (models.HrLifeEvent, models.ServerSession, models.NexusGroupMember, models.NexusGroup,
                  models.NexusRole, models.HrEntity, models.HrChecklist, models.HrChecklistItem,
                  models.HrMailboxExport, models.NexusPushSubscription, models.AuditLog):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Steps Co", hr_contact_email=SUPER))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=ADMIN, role="administrator"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-ed", email=EDITOR))
        for eid, em, gid, status in (("e-super", SUPER, "", "active"), ("e-admin", ADMIN, "m365-admin", "active"),
                                     ("e-ed", EDITOR, "", "active"), ("e-boss", BOSS, "", "active"),
                                     ("e-leaver", LEAVER, "m365-leaver", "active"),
                                     ("e-staged", STAGED, "", "staged")):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=CO, status=status, m365_id=gid, deleted_at="",
                                        manager_email=BOSS if em == LEAVER else "",
                                        identity_type="external" if em == STAGED else "internal"))
        db.add(models.ServerSession(id="s-leaver", user_email=LEAVER))
        db.add(models.NexusPushSubscription(id="ps-1", email=LEAVER, endpoint="https://push.test/1"))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        auth._ext_cache.clear()
        os.environ["NEXUS_DEV_EMAIL"] = SUPER
        self.calls = []
        self._patches = []
        rec = self.calls.append
        self.patch(hr, "_entra_writes_enabled", lambda: self.writes)
        self.patch(hr, "_graph_token", lambda: (rec(("token",)), "tok")[1])
        self.patch(hr, "_graph_set_signin", lambda t, uid, en: rec(("signin", uid, en)))
        self.patch(hr, "_graph_revoke_sessions", lambda t, uid: rec(("revoke", uid)))
        self.patch(hr, "_graph_remove_all_licenses", lambda t, uid: (rec(("licenses", uid)), "1 released")[1])
        self.patch(hr, "_graph_rename", lambda t, uid, name: rec(("rename", uid, name)))
        self.patch(hr, "_graph_find_user", lambda t, email: (rec(("find", email)), "m365-found")[1])
        self.patch(hr, "_run_mailbox_export", lambda *a, **k: rec(("export", a, k)))
        self.patch(egnyte_wiring, "place_folder_later", lambda eid: None)
        self.patch(items, "force_return_person",
                   lambda db, email, actor: (rec(("items", email)), {"checkouts": 0, "assignments": 1})[1])
        self.patch(task_projects, "handover_person", lambda db, frm, to, include_completed=False, actor="": (
            rec(("tasks", frm, to)), {"reassigned": 2, "projectsTransferred": 0, "toEmail": to})[1])
        self.patch(credvault, "handover_person", lambda db, frm, to, actor="": (
            rec(("vault", frm)), {k: 0 for k in ("credentials", "backups", "grants", "requests", "toChange", "outside")})[1])
        self.patch(shift_offboard, "remove_future_shifts",
                   lambda db, email, actor, **k: (rec(("shifts", email)), {"pendingDelete": 1, "deleted": 0})[1])

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        cache.module_grants.invalidate()

    def patch(self, obj, name, value):
        p = mock.patch.object(obj, name, value)
        p.start()
        self._patches.append(p)

    def _db(self):
        return database.SessionLocal()

    def _row(self, eid="e-leaver"):
        db = self._db()
        try:
            return db.query(models.NexusEmployee).filter(models.NexusEmployee.id == eid).first()
        finally:
            db.close()

    def _set(self, eid, **kw):
        db = self._db()
        db.query(models.NexusEmployee).filter_by(id=eid).update(kw)
        db.commit()
        db.close()

    def _count(self, model, **by):
        db = self._db()
        try:
            return db.query(model).filter_by(**by).count()
        finally:
            db.close()

    def _kinds(self):
        return sorted({c[0] for c in self.calls})

    def _status(self, status, eid="e-leaver", offboarding=None, **kw):
        return self.client.post(f"/hr/employees/{eid}/status",
                                json={"status": status, "reason": "x", "offboarding": offboarding, **kw})

    def _left(self, eid="e-leaver", offboarding=None):
        """The status change Offboard makes, as hr_life_events calls it."""
        db = self._db()
        try:
            row = db.query(models.NexusEmployee).filter_by(id=eid).one()
            body = hr.StatusChangeIn(status="offboarded", reason="Left", effectiveDate="2026-12-29",
                                     offboarding=offboarding if offboarding is not None else dict(REMOVE))
            return hr.apply_status_change(db, row, body, SUPER)
        finally:
            db.close()

    def _offboard(self):
        inputs = {"last_day": hle._today(), "exit_type": "resignation", "reason": "Moving away",
                  "send_package": False, "start_checklist": False,
                  "offboarding": {"mailboxAction": "remove", "handoverTo": "", "handoverIncludeCompleted": True}}
        return self.client.post("/hr/employees/e-leaver/offboard", json={"inputs": inputs})

    def _flags(self):
        db = self._db()
        try:
            ev = db.query(models.HrLifeEvent).filter_by(employee_id="e-leaver", kind="separation").one()
            return [(f.get("code"), f.get("message")) for f in (ev.flags or [])], ev.apply_note or ""
        finally:
            db.close()


MICROSOFT = {"token", "signin", "revoke", "licenses", "rename", "find", "export"}


class MicrosoftIsNotTouchedFromThisSite(Base):
    writes = False

    def _untouched(self):
        self.assertEqual(MICROSOFT & set(self._kinds()), set(), self.calls)

    def test_set_inactive_changes_nothing_in_microsoft_and_says_so(self):
        r = self._status("inactive", offboarding={"mailboxAction": "remove", "exportRequested": True,
                                                  "freeUpLicense": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["m365"], {"skipped": "Microsoft 365 is not changed from this site."})
        self.assertEqual(self._row().status, "inactive")                    # Nexus itself changed
        self._untouched()
        self.assertEqual(self._count(models.HrMailboxExport), 0)            # no export against the real mailbox

    def test_an_unlinked_person_is_not_looked_up_or_linked(self):
        self._set("e-leaver", m365_id="")
        r = self._status("inactive", offboarding={"mailboxAction": "remove"})
        self.assertEqual(r.json()["m365"], {"skipped": hr.M365_NOT_FROM_HERE})
        self._untouched()
        self.assertEqual(self._row().m365_id, "")

    def test_offboard_runs_the_nexus_steps_only_and_flags_no_microsoft_error(self):
        r = self._offboard()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._row().status, "offboarded")
        self._untouched()
        self.assertEqual(self._kinds(), ["items", "shifts", "tasks", "vault"])
        self.assertEqual(self._count(models.ServerSession, user_email=LEAVER), 0)
        m = r.json()["result"]["m365"]
        self.assertEqual((m.get("skipped"), m.get("error"), m.get("none")), (hr.M365_NOT_FROM_HERE, None, None))
        flags, note = self._flags()
        self.assertEqual(flags, [])                                         # skipped is not an error
        self.assertNotIn("M365", note)

    def test_coming_back_does_not_re_enable_the_real_sign_in(self):
        self._set("e-leaver", status="inactive")
        r = self._status("active")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["m365"], {"skipped": hr.M365_NOT_FROM_HERE})
        self.assertEqual(r.json()["problems"], [])
        self._untouched()

    def test_a_finished_export_never_releases_a_license_from_this_site(self):
        db = self._db()
        db.add(models.HrMailboxExport(id="job-1", employee_id="e-leaver", requested_by=SUPER, status="done"))
        db.commit()
        db.close()
        hr._after_export("job-1", "m365-leaver", True)
        self._untouched()


class MicrosoftIsChangedFromProduction(Base):
    def test_set_inactive_with_remove_blocks_ends_sessions_and_releases(self):
        r = self._status("inactive", offboarding=dict(REMOVE))
        self.assertEqual(r.status_code, 200, r.text)
        m = r.json()["m365"]
        self.assertEqual((m["signIn"], m["sessions"], m["licenses"]), ("blocked", "ended", "1 released"))
        self.assertNotIn("skipped", m)
        self.assertEqual(r.json()["problems"], [])
        self.assertEqual([c for c in self.calls if c[0] in ("signin", "revoke", "licenses")],
                         [("signin", "m365-leaver", False), ("revoke", "m365-leaver"), ("licenses", "m365-leaver")])

    def test_an_unlinked_leaver_is_still_found_by_email_and_blocked(self):
        self._set("e-leaver", m365_id="")
        r = self._status("inactive", offboarding={"mailboxAction": "remove"})
        self.assertEqual(r.json()["m365"]["signIn"], "blocked")
        self.assertIn(("find", LEAVER), self.calls)
        self.assertEqual(self._row().m365_id, "m365-found")

    def test_coming_back_re_enables_the_sign_in(self):
        self._set("e-leaver", status="inactive")
        r = self._status("active")
        self.assertEqual(r.json()["m365"], {"signIn": "re-enabled"})
        self.assertIn(("signin", "m365-leaver", True), self.calls)

    def test_an_export_asked_for_with_the_status_change_starts(self):
        r = self._status("inactive", offboarding={"mailboxAction": "remove", "exportRequested": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._count(models.HrMailboxExport, id=r.json()["m365"]["export"]), 1)
        self.assertIn("export", self._kinds())


class WhoMayChangeAStatus(Base):
    ABOVE = "Only a Super Administrator can change the status of someone above your tier or an Administrator."
    OWN = "You can't change the status of your own record - ask another administrator."

    def _refused(self, r, words):
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], words)
        self.assertEqual(self.calls, [])                                    # nothing ran

    def test_an_editor_never_changes_an_administrator_or_themselves(self):
        os.environ["NEXUS_DEV_EMAIL"] = EDITOR
        self._refused(self._status("inactive", eid="e-admin", offboarding=dict(REMOVE)), self.ABOVE)
        self._refused(self._status("inactive", eid="e-super"), self.ABOVE)
        self._refused(self._status("inactive", eid="e-ed"), self.OWN)
        for eid in ("e-admin", "e-super", "e-ed"):
            self.assertEqual(self._row(eid).status, "active", eid)
        # Someone at or below their own tier is theirs to change.
        self.assertEqual(self._status("inactive").status_code, 200)

    def test_a_re_run_of_the_microsoft_steps_is_refused_the_same(self):
        self._set("e-admin", status="inactive")
        os.environ["NEXUS_DEV_EMAIL"] = EDITOR
        self._refused(self._status("inactive", eid="e-admin", offboarding=dict(REMOVE)), self.ABOVE)

    def test_an_administrator_changes_staff_but_not_an_administrator(self):
        os.environ["NEXUS_DEV_EMAIL"] = ADMIN
        self._refused(self._status("inactive", eid="e-super"), self.ABOVE)
        self._refused(self._status("inactive", eid="e-admin"), self.OWN)
        self.assertEqual(self._status("inactive").status_code, 200)

    def test_a_super_administrator_changes_anyone_but_themselves(self):
        self._refused(self._status("inactive", eid="e-super"), self.OWN)
        self.assertEqual(self._status("inactive", eid="e-admin").status_code, 200)


class StagedHasOneDoor(Base):
    def test_change_status_neither_releases_nor_stages_an_account(self):
        r = self._status("active", eid="e-staged")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, hr.STAGED_LEAVES))
        r = self._status("inactive", eid="e-staged")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, hr.STAGED_LEAVES))
        self.assertEqual(self._row("e-staged").status, "staged")
        r = self._status("staged")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, hr.STAGED_ENTERS))
        self.assertEqual(self._row().status, "active")
        # The profile save says the same two sentences.
        r = self.client.patch("/hr/employees/e-staged", json={"status": "active"})
        self.assertEqual((r.status_code, r.json()["detail"]), (409, hr.STAGED_LEAVES))


class LeaverStepsThatFailAreSaid(Base):
    def _boom(self, *a, **k):
        raise RuntimeError("boom")

    def test_problems_is_always_in_the_answer(self):
        self.assertEqual(self._left()["problems"], [])
        self.assertEqual(self._status("inactive", eid="e-boss").json()["problems"], [])

    def test_a_database_error_in_the_shift_step_is_said_and_the_offboarding_goes_on(self):
        def broken(db, email, actor, **k):
            db.add(models.AuditLog(timestamp="t", user_email="shift-step", action="half done"))
            db.flush()
            try:
                db.execute(text("select * from no_such_table"))
            except OperationalError:
                seen.append("database error")
                raise
        seen = []
        self.patch(shift_offboard, "remove_future_shifts", broken)
        out = self._left()
        self.assertEqual(out["problems"], ["Their future shifts were not removed from the schedule - "
                                           "take them off in Shifts"])
        self.assertEqual(self._row().status, "offboarded")
        self.assertEqual(seen, ["database error"])
        self.assertEqual(self._count(models.AuditLog, user_email="shift-step"), 0)   # its savepoint was rolled back
        self.assertEqual({"items", "tasks", "vault"} - set(self._kinds()), set())    # the rest still ran

    def test_a_passwords_handover_that_fails_is_said(self):
        def broken(db, frm, to, actor=""):
            db.add(models.AuditLog(timestamp="t", user_email="vault-step", action="half done"))
            db.flush()
            raise RuntimeError("vault down")
        self.patch(credvault, "handover_person", broken)
        out = self._left()
        self.assertEqual(out["problems"], ["The shared logins they held were not handed over - move them in Passwords"])
        self.assertEqual(self._row().status, "offboarded")
        self.assertEqual(self._count(models.AuditLog, user_email="vault-step"), 0)

    def test_a_clean_up_that_fails_is_said(self):
        import leaver_cleanup
        self.patch(leaver_cleanup, "clear", self._boom)
        out = self._left()
        self.assertEqual(out["problems"], ["They were not taken off their projects, shift teams and followed tasks - "
                                           "take them off by hand"])
        self.assertEqual((out["status"], out["cleared"]), ("offboarded", {}))

    def test_the_microsoft_steps_that_did_not_happen_are_each_said(self):
        self.patch(hr, "_graph_revoke_sessions", self._boom)
        self.patch(hr, "_graph_rename", self._boom)
        self.patch(hr, "_graph_remove_all_licenses", lambda t, uid: (
            "1 released · 2 assigned via a group - remove them from the licensing group in M365"))
        out = self._left()
        self.assertEqual(out["problems"], [
            "Their Microsoft 365 sessions were not ended - press Revoke Sessions in Entra",
            'Their Microsoft 365 account was not renamed "Z #Inactive Lee T" - rename it in Entra',
            "Microsoft 365 licenses that come from a group could not be removed - "
            "take them out of the licensing group in Microsoft 365"])
        # The screen's own dict is as it was.
        self.assertEqual(out["m365"]["signIn"], "blocked")
        self.assertTrue(out["m365"]["sessions"].startswith("not ended (boom)"))
        self.assertTrue(out["m365"]["name"].startswith("not renamed (boom)"))

    def test_nexus_sessions_that_could_not_be_ended_are_said(self):
        self.patch(bff_session, "revoke_sessions", self._boom)
        out = self._left()
        self.assertEqual(out["problems"], ["Their open Nexus sessions could not be ended now - they end at the next "
                                           "sign-in check, within the hour"])
        self.assertEqual(out["status"], "offboarded")

    def test_a_sign_in_that_was_not_turned_back_on_is_said(self):
        self._set("e-leaver", status="inactive")
        self.patch(hr, "_graph_set_signin", self._boom)
        r = self._status("active")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["problems"], ["Their Microsoft 365 sign-in was not turned back on - enable it in Entra"])
        self.assertEqual(r.json()["m365"], {"signIn": "not re-enabled (boom)"})

    def test_offboard_flags_each_on_the_offboarding(self):
        self.patch(shift_offboard, "remove_future_shifts", self._boom)
        self.patch(hr, "_graph_revoke_sessions", self._boom)
        self.assertEqual(self._offboard().status_code, 200)
        flags, note = self._flags()
        self.assertEqual(flags, [
            ("leaver_step:1", "Their future shifts were not removed from the schedule - take them off in Shifts"),
            ("leaver_step:2", "Their Microsoft 365 sessions were not ended - press Revoke Sessions in Entra")])
        self.assertIn("Their future shifts were not removed", note)


class AnAddressThatStillWorksHere(Base):
    def setUp(self):
        super().setUp()
        db = self._db()
        db.add(models.NexusEmployee(id="e-twin", first_name="Lee", last_name="Again", work_email=LEAVER.upper(),
                                    company=CO, status="active", deleted_at=""))
        db.commit()
        db.close()

    def test_nothing_keyed_on_the_email_moves_and_the_answer_says_so(self):
        out = self._left()
        self.assertEqual(out["status"], "offboarded")                       # this record is Left all the same
        self.assertTrue(out["stillHere"])
        for kind in ("items", "shifts", "tasks", "vault"):
            self.assertNotIn(kind, self._kinds())
        self.assertEqual(self._count(models.ServerSession, user_email=LEAVER), 1)          # still signed in
        self.assertEqual(self._count(models.NexusPushSubscription, email=LEAVER), 1)       # still gets the bell
        self.assertEqual((out["items"], out["handover"], out["teamsLeft"], out["cleared"], out["access"]),
                         (None, None, [], {}, {}))
        self.assertNotIn("nexusSessions", out["m365"])
        self.assertEqual(out["problems"], [f"{LEAVER} still works on another record in People, so their items, "
                                           "shifts, tasks, logins, access and Nexus sessions were left as they are"])

    def test_an_account_is_never_found_by_the_shared_address(self):
        self._set("e-leaver", m365_id="")
        out = self._left()
        self.assertNotIn("find", self._kinds())
        self.assertEqual(self._row().m365_id, "")
        self.assertEqual(out["m365"], {"skipped": f"{LEAVER} still works on another record in People - "
                                                  "Microsoft 365 was not changed."})

    def test_without_another_record_every_step_runs(self):
        self._set("e-twin", status="offboarded")
        out = self._left()
        self.assertFalse(out["stillHere"])
        self.assertEqual({"items", "shifts", "tasks", "vault"} - set(self._kinds()), set())
        self.assertEqual(self._count(models.ServerSession, user_email=LEAVER), 0)
        self.assertEqual(self._count(models.NexusPushSubscription, email=LEAVER), 0)
        self.assertEqual(out["problems"], [])


if __name__ == "__main__":
    unittest.main()
