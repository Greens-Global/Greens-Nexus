"""Payroll finds people who left (Charmi, 12/02/2026): GET /timeclock/team/former
lists every inactive / offboarded person with punches - SwipeClock history
included - with the first and last day they punched, so the screen can open
the period of their last day. Active people and leavers with no punches are
not on it; voided punches do not count.

    python -m unittest test_payroll_people_who_left
"""
import unittest

from test_timesheet_review import _tmp_db  # noqa: F401  (sets DATABASE_URL first)

import database  # noqa: E402
import models  # noqa: E402
from routers import timeclock  # noqa: E402

BOSS = "owner.left@greensglobal.com"


class PeopleWhoLeft(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.NexusEmployee, models.PayrollRate):
            self.db.query(m).delete()
        people = (("gone.hourly@greensglobal.com", "Gail", "offboarded"),
                  ("gone.salary@greensglobal.com", "Sal", "inactive"),
                  ("gone.nopunch@greensglobal.com", "Nell", "offboarded"),
                  ("still.here@greensglobal.com", "Stu", "active"),
                  (BOSS, "Olive", "active"))
        for email, first, status in people:
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=email, first_name=first,
                                             last_name="Test", status=status))
        self.db.add(models.PayrollRate(employee_email="gone.salary@greensglobal.com", pay_type="fixed"))
        n = 0
        for email, day, voided in (("Gone.Hourly@greensglobal.com", "2019-03-04", 0),   # SwipeClock-era, other case
                                   ("gone.hourly@greensglobal.com", "2025-06-30", 0),
                                   ("gone.hourly@greensglobal.com", "2025-09-01", 1),   # voided: not the last day
                                   ("gone.salary@greensglobal.com", "2026-10-31", 0),
                                   ("still.here@greensglobal.com", "2026-11-30", 0)):
            n += 1
            self.db.add(models.TimePunch(id=f"pl-{n}", employee_email=email, kind="in", at=f"{day}T16:00:00",
                                         local_date=day, tz_offset_min=0, created_at=f"{day}T16:00:00",
                                         voided=voided))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_lists_leavers_with_their_first_and_last_day(self):
        rows = timeclock.team_former(user={"email": BOSS, "level": 5, "role": "owner"}, db=self.db)["rows"]
        got = {r["email"]: (r["firstDay"], r["lastDay"], r["payType"]) for r in rows}
        self.assertEqual(got, {
            "gone.hourly@greensglobal.com": ("2019-03-04", "2025-06-30", "hourly"),
            "gone.salary@greensglobal.com": ("2026-10-31", "2026-10-31", "fixed"),
        })
        self.assertEqual([r["name"] for r in rows], ["Gail Test", "Sal Test"])

    def test_a_manager_sees_only_their_own_people(self):
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == "gone.hourly@greensglobal.com") \
            .update({"manager_email": "mgr.left@greensglobal.com"})
        self.db.commit()
        rows = timeclock.team_former(user={"email": "mgr.left@greensglobal.com", "level": 3, "role": "manager"},
                                     db=self.db)["rows"]
        self.assertEqual([r["email"] for r in rows], ["gone.hourly@greensglobal.com"])


if __name__ == "__main__":
    unittest.main()
