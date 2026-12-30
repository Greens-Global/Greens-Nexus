"""Who may offboard whom (Neil, 12/29/2026; People review).

people_guard holds the two refusals People shares:
  * refuse_acting - pay, a person's own record and a Microsoft account are
    not opened through Act As;
  * refuse_above - a People editor never acts on someone above their own
    tier, on an Administrator or a Super Administrator, or on themselves; a
    Super Administrator acts on anyone but themselves.

Offboard asks it before anything is scheduled or applied - at Review, on
Offboard, on Change Last Day and on Cancel Offboarding - and Export Mailbox
ticked on the form asks the standalone export's own rule. Always a 403,
never a 401.

Graph is replaced by recorders - nothing leaves the machine. Binds its own
throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_leaving_guard.py -q
"""
import os
import tempfile
import unittest
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import hr_life_events as hle  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import people_guard  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CO = "co-leaving-guard"
HR = "hr.guard" + D
SUPER = "super.guard" + D
ADMIN = "admin.guard" + D
MANAGER = "manager.guard" + D
STAFF = "staff.guard" + D
FUTURE = (date.today() + timedelta(days=30)).isoformat()
ROLES = {SUPER: "owner", ADMIN: "administrator", MANAGER: "manager"}


def _reset(hr_role="owner"):
    db = database.SessionLocal()
    try:
        for m in (models.HrLifeEvent, models.ServerSession, models.NexusGroupMember, models.NexusGroup,
                  models.NexusRole, models.HrEntity, models.HrChecklist, models.HrChecklistItem,
                  models.ExitStatement, models.HrMailboxExport, models.NexusNotification):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Guard Co", hr_contact_email=HR))
        db.add(models.NexusRole(email=HR, role=hr_role))
        for em, role in ROLES.items():
            db.add(models.NexusRole(email=em, role=role))
        for em in (HR, SUPER, ADMIN, MANAGER, STAFF):
            db.add(models.NexusEmployee(id="e-" + em.split(".")[0], first_name=em.split(".")[0].title(),
                                        last_name="Guard", work_email=em, personal_email="home@example.com",
                                        company=CO, status="active", deleted_at=""))
        db.commit()
    finally:
        db.close()
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()


class TheTwoRefusals(unittest.TestCase):
    def setUp(self):
        _reset()
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)

    def person(self, email):
        return self.db.query(models.NexusEmployee).filter_by(work_email=email).one()

    def refused(self, user, email, doing="offboard"):
        try:
            people_guard.refuse_above(self.db, user, self.person(email), doing)
        except HTTPException as e:
            return e.status_code, e.detail
        return None

    def test_act_as_is_refused_with_a_403_and_the_sentence_starts_with_what(self):
        self.assertIsNone(people_guard.refuse_acting({"email": HR, "level": 5}, "Pay"))
        with self.assertRaises(HTTPException) as ctx:
            people_guard.refuse_acting({"email": STAFF, "level": 1, "acting_as": True, "real_email": HR}, "Pay")
        self.assertEqual(ctx.exception.status_code, 403)          # never a 401 (lib/session401.js)
        self.assertEqual(ctx.exception.detail, "Pay is not available while acting as someone.")

    def test_a_super_administrator_acts_on_anyone_but_themselves(self):
        me = {"email": SUPER, "level": 5}
        for em in (ADMIN, MANAGER, STAFF, HR):
            self.assertIsNone(self.refused(me, em), em)
        code, words = self.refused(me, SUPER)
        self.assertEqual(code, 403)
        self.assertEqual(words, "You can't offboard your own record - ask another administrator.")

    def test_everyone_else_never_acts_above_their_tier_or_on_an_administrator(self):
        admin = {"email": ADMIN, "level": 4}
        self.assertIsNone(self.refused(admin, MANAGER))
        self.assertIsNone(self.refused(admin, STAFF))
        for em in (SUPER, HR):                                   # both Super Administrators here
            self.assertEqual(self.refused(admin, em)[0], 403, em)
        # Another Administrator is refused too, though not above them.
        self.db.add(models.NexusRole(email=STAFF, role="administrator"))
        self.db.commit()
        auth.invalidate_role_cache()
        code, words = self.refused(admin, STAFF)
        self.assertEqual((code, words), (403, "Only a Super Administrator can offboard someone above your tier "
                                              "or an Administrator."))
        # A People editor at Employee tier: nobody above them.
        editor = {"email": "editor" + D, "level": 1}
        self.assertEqual(self.refused(editor, MANAGER)[0], 403)
        self.assertIsNone(self.refused({"email": "editor" + D, "level": 3}, MANAGER))   # their own tier is fine

    def test_never_themselves_and_under_act_as_neither_of_the_two(self):
        self.assertEqual(self.refused({"email": MANAGER.upper(), "level": 3}, MANAGER)[0], 403)
        acting = {"email": STAFF, "level": 1, "acting_as": True, "real_email": SUPER, "real_level": 5}
        self.assertIn("your own record", self.refused(acting, STAFF)[1])
        self.assertIn("your own record", self.refused(acting, SUPER)[1])

    def test_the_words_carry_what_was_being_done(self):
        _code, words = self.refused({"email": ADMIN, "level": 4}, SUPER, "change the last day of")
        self.assertEqual(words, "Only a Super Administrator can change the last day of someone above your tier "
                                "or an Administrator.")


class OffboardAsksTheRule(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        os.environ["NEXUS_DEV_EMAIL"] = HR
        _reset()
        self._saved = [(hr, n, getattr(hr, n)) for n in ("_graph_token", "_graph_find_user", "_assert_may_export")]
        hr._graph_token = lambda: "tok"
        hr._graph_find_user = lambda t, em: ""      # never reach Graph from a test

    def tearDown(self):
        for obj, name, real in self._saved:
            setattr(obj, name, real)
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def _as(self, role):
        db = database.SessionLocal()
        db.query(models.NexusRole).filter_by(email=HR).update({"role": role})
        db.commit()
        db.close()
        auth.invalidate_role_cache()

    def _inputs(self, last_day, **off):
        return {"inputs": {"last_day": last_day, "exit_type": "resignation", "reason": "Moving away",
                           "send_package": False, "start_checklist": False,
                           "offboarding": {"mailboxAction": "remove", **off}}}

    def _offboard(self, who, last_day=FUTURE, **off):
        return self.client.post(f"/hr/employees/e-{who}/offboard", json=self._inputs(last_day, **off))

    def _status(self, who):
        db = database.SessionLocal()
        try:
            return db.query(models.NexusEmployee).filter_by(id=f"e-{who}").one().status
        finally:
            db.close()

    def _events(self):
        db = database.SessionLocal()
        try:
            return db.query(models.HrLifeEvent).count()
        finally:
            db.close()

    def test_an_administrator_cannot_offboard_an_administrator_or_above(self):
        self._as("administrator")
        for who in ("admin", "super"):
            r = self._offboard(who, hle._today())
            self.assertEqual(r.status_code, 403, r.text)
            self.assertIn("Only a Super Administrator can offboard", r.json()["detail"])
            self.assertEqual(self._status(who), "active")
        self.assertEqual(self._events(), 0)                      # nothing was scheduled either
        # Said at Review already, before the hold - and when the sheet opens.
        r = self.client.post("/hr/employees/e-admin/offboard/preview", json=self._inputs(FUTURE))
        self.assertEqual(r.status_code, 403, r.text)
        ctx = self.client.get("/hr/employees/e-admin/offboard/context").json()
        self.assertIn("Only a Super Administrator can offboard", ctx["refusal"])
        self.assertEqual(self.client.get("/hr/employees/e-staff/offboard/context").json()["refusal"], "")
        # Someone below them goes through as before.
        self.assertEqual(self.client.post("/hr/employees/e-staff/offboard/preview",
                                          json=self._inputs(FUTURE)).status_code, 200)
        r = self._offboard("staff", hle._today())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._status("staff"), "offboarded")

    def test_nobody_offboards_themselves(self):
        r = self._offboard("hr", hle._today())                   # a Super Administrator here
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("your own record", r.json()["detail"])
        self.assertEqual(self._status("hr"), "active")

    def test_export_mailbox_on_the_form_asks_the_exports_own_rule(self):
        asked = []
        hr._assert_may_export = lambda db, user, row: asked.append(row.work_email)
        self.assertEqual(self._offboard("manager").status_code, 200)
        self.assertEqual(asked, [])                              # not ticked: not asked
        self.assertEqual(self._offboard("staff", exportRequested=True).status_code, 200)
        self.assertEqual(asked, [STAFF])

        def no(db, user, row):
            raise HTTPException(403, "Only a Super Administrator exports the mailbox of someone above your tier "
                                     "or of an Administrator.")
        hr._assert_may_export = no
        r = self._offboard("admin", hle._today(), exportRequested=True)
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self._status("admin"), "active")

    def test_change_last_day_and_cancel_ask_it_too(self):
        r = self._offboard("admin")                              # scheduled by a Super Administrator
        self.assertEqual(r.status_code, 200, r.text)
        eid = r.json()["id"]
        self._as("administrator")
        r = self.client.post("/hr/employees/e-admin/offboard/last-day", json={"last_day": hle._today()})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("change the last day of", r.json()["detail"])
        self.assertEqual(self._status("admin"), "active")
        r = self.client.post(f"/hr/life-events/{eid}/cancel-offboarding")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("cancel the offboarding of", r.json()["detail"])
        self._as("owner")
        r = self.client.post(f"/hr/life-events/{eid}/cancel-offboarding")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["applyStatus"], "canceled")

    def test_the_leaver_cannot_cancel_their_own_offboarding(self):
        os.environ["NEXUS_DEV_EMAIL"] = SUPER                    # another Super Administrator schedules it
        r = self._offboard("hr")
        self.assertEqual(r.status_code, 200, r.text)
        os.environ["NEXUS_DEV_EMAIL"] = HR
        r = self.client.post(f"/hr/life-events/{r.json()['id']}/cancel-offboarding")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("your own record", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
