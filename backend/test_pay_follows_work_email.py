"""A work email changed after pay was saved takes the Time Sheet rate with it
(12/04/2026: a person's rate stayed under their old address and their Time
Sheets read $0). The rate and its dated history move; a rate already under
the new address is never overwritten.

    python -m unittest test_pay_follows_work_email -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@example.com"
HR = "hana.hr" + D
OLD, NEW = "amy.typo" + D, "amy.right" + D


class PayFollowsWorkEmail(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        os.environ["NEXUS_DEV_EMAIL"] = HR
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusGroup, models.NexusGroupMember, models.PayrollRate,
                  models.PayrollRateHistory):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.NexusEmployee(id="hr", first_name="Hana", last_name="T", work_email=HR, status="active",
                                    deleted_at=""))
        db.add(models.NexusEmployee(id="amy", first_name="Amy", last_name="T", work_email=OLD, status="active",
                                    deleted_at="", compensation={"base": "20", "payBasis": "hourly",
                                                                 "effectiveDate": "2026-10-01"}))
        db.add(models.PayrollRate(employee_email=OLD, pay_type="hourly", hourly_rate=20.0))
        db.add(models.PayrollRateHistory(id="h1", employee_email=OLD, effective_date="2026-10-01",
                                         pay_type="hourly", hourly_rate=20.0))
        db.add(models.NexusGroup(id="g-hr", name="People HR", allowed_modules="hr:full"))
        db.add(models.NexusGroupMember(group_id="g-hr", email=HR))
        db.commit()
        db.close()
        cache.module_grants.invalidate()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip

    def _rates(self):
        db = database.SessionLocal()
        try:
            return ({r.employee_email: r.hourly_rate for r in db.query(models.PayrollRate).all()},
                    sorted(h.employee_email for h in db.query(models.PayrollRateHistory).all()))
        finally:
            db.close()

    def test_rate_and_history_move_to_the_new_email(self):
        r = self.client.patch("/hr/employees/amy", json={"work_email": NEW})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rates(), ({NEW: 20.0}, [NEW]))

    def test_a_rate_already_under_the_new_email_is_kept(self):
        db = database.SessionLocal()
        db.add(models.PayrollRate(employee_email=NEW, pay_type="hourly", hourly_rate=25.0))
        db.commit()
        db.close()
        r = self.client.patch("/hr/employees/amy", json={"work_email": NEW})
        self.assertEqual(r.status_code, 200, r.text)
        rates, _ = self._rates()
        self.assertEqual(rates, {OLD: 20.0, NEW: 25.0})


if __name__ == "__main__":
    unittest.main()
