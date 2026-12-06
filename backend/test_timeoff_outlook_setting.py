"""Time Off in Outlook - the Settings switch (Neil, 12/05/2026).

  - off for every company until someone turns it on;
  - a company's own switch layers over the default for every company;
  - administrators and Full HR change it, nobody else;
  - the answer says whether Nexus can write to Outlook yet.

    python -m pytest test_timeoff_outlook_setting.py
"""
import os
import tempfile
import unittest

# A throwaway sqlite of its own (CLAUDE.md: one file per process).
_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

from fastapi.testclient import TestClient  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import timeoff_calendar  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

ADMIN = "to.admin@greensglobal.com"
MGR = "to.mgr@greensglobal.com"
EMP = "to.emp@greensglobal.com"
CO, CO2 = "co-to", "co-to2"
URL = "/timeclock/timeoff/outlook-settings"


class OutlookSettingTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = database.SessionLocal()
        try:
            for m in (models.NexusEmployee, models.NexusRole, models.HrEntity):
                db.query(m).execution_options(include_deleted=True).delete(synchronize_session=False)
            db.query(models.NexusSetting).filter(models.NexusSetting.key.like("timeoff.outlook%")).delete(synchronize_session=False)
            db.add(models.HrEntity(id=CO, name="TO Co"))
            db.add(models.HrEntity(id=CO2, name="TO Two"))
            for em, first in ((ADMIN, "Ada"), (MGR, "Maya"), (EMP, "Eli")):
                db.add(models.NexusEmployee(id=f"e-{em}", first_name=first, last_name="Test", work_email=em,
                                            company=CO, status="active", deleted_at=""))
            db.add(models.NexusRole(email=ADMIN, role="owner"))
            db.add(models.NexusRole(email=MGR, role="manager"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip

    def _get(self, who, company=""):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client.get(URL + (f"?company={company}" if company else ""))

    def _put(self, who, body, company=""):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client.put(URL + (f"?company={company}" if company else ""), json=body)

    def _on(self, company):
        db = database.SessionLocal()
        try:
            return timeoff_calendar.setting(db, company)["on"]
        finally:
            db.close()

    def test_off_until_someone_turns_it_on(self):
        r = self._get(ADMIN)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIs(r.json()["on"], False)
        self.assertIs(self._get(ADMIN, CO).json()["on"], False)
        self.assertIn("ready", r.json()["outlook"])   # says whether Outlook can be written to

    def test_a_company_turns_it_on_for_itself_only(self):
        r = self._put(ADMIN, {"on": True}, CO)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIs(r.json()["on"], True)
        self.assertIs(r.json()["hasOverride"], True)
        self.assertTrue(self._on(CO))
        self.assertFalse(self._on(CO2))
        self.assertFalse(self._on(""))

    def test_use_the_default_drops_the_companys_own_switch(self):
        self._put(ADMIN, {"on": True}, CO)
        r = self._put(ADMIN, {"on": False, "reset": True}, CO)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIs(r.json()["hasOverride"], False)
        self.assertFalse(self._on(CO))

    def test_the_default_for_every_company_and_one_that_says_no(self):
        self._put(ADMIN, {"on": True})
        self.assertTrue(self._on(CO))
        self.assertTrue(self._on(CO2))
        self._put(ADMIN, {"on": False}, CO2)
        self.assertTrue(self._on(CO))
        self.assertFalse(self._on(CO2))

    def test_a_manager_and_an_employee_cannot_change_it(self):
        for who in (MGR, EMP):
            r = self._put(who, {"on": True}, CO)
            self.assertEqual(r.status_code, 403, f"{who}: {r.text}")
        self.assertFalse(self._on(CO))

    def test_the_job_and_its_settings_link_are_registered(self):
        from workflows import automations
        job = next(j for j in automations.jobs() if j["key"] == timeoff_calendar.JOB)
        self.assertEqual(job["settingLink"], {"view": "admin-console", "sub": "leave:timeoff-outlook"})


if __name__ == "__main__":
    unittest.main()
