"""Split Into Two Types (Charmi, 12/01/2026): one leave block becomes Sick and
Vacation; and time that starts the minute other time ends keeps its hours.

    python -m unittest test_split_leave
"""
import os
import tempfile
import unittest

os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(tempfile.mkdtemp(), "t.db").replace(os.sep, "/")
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import main  # noqa: E402,F401
import models  # noqa: E402
from routers import timeclock as tc  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)
EMP = "split.person@greensglobal.com"
HR = {"email": "split.hr@greensglobal.com", "level": 5, "role": "owner", "name": "HR"}
DAY = "2026-11-25"


class SplitTests(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.TimePunch).delete()
        self.db.query(models.PunchRequest).delete()
        self.db.query(models.NexusEmployee).delete()
        self.db.query(models.PayrollRate).delete()
        self.db.add(models.NexusEmployee(id="e1", first_name="Split", last_name="Person", work_email=EMP,
                                         company="", status="active", deleted_at=""))
        self.db.add(models.PayrollRate(employee_email=EMP, hourly_rate=20, overtime_rule="ca", pay_type="hourly"))
        self.db.add(models.TimePunch(id="in", employee_email=EMP, kind="in", at=f"{DAY}T17:00:00", local_date=DAY,
                                     tz_offset_min=480, category="Vacation", voided=0, created_at="a"))
        self.db.add(models.TimePunch(id="out", employee_email=EMP, kind="out", at="2026-11-26T01:00:00",
                                     local_date=DAY, tz_offset_min=480, voided=0, created_at="a"))
        self.db.commit()
        self._vis, tc._visible_emails = tc._visible_emails, lambda db, user: None

    def tearDown(self):
        tc._visible_emails = self._vis
        self.db.close()

    def split(self, **kw):
        body = tc.SplitLeaveIn(**{"first": "Sick", "first_min": 120, "second": "Vacation", **kw})
        return tc.split_leave("in", body, user=HR, db=self.db)

    def card(self):
        t = tc._compute_timecard(self.db, EMP, "2026-11-22", "2026-12-05")["totals"]
        return t["sickMin"], t["vacationMin"], t["workedMin"], t["missingPunches"]

    def test_two_hours_sick_and_the_rest_vacation(self):
        self.split()
        self.assertEqual(self.card(), (120, 360, 480, 0))

    def test_rounding_keeps_the_hours(self):
        self.split()
        for step in (0, 1, 5, 15):
            got = tc._day_summaries(tc._live_punches(self.db, EMP, DAY, DAY), step)[DAY]
            self.assertEqual((got["workedMin"], "missing_out" in got["flags"]), (480, False), step)

    def test_refused(self):
        for kw in ({"first_min": 480}, {"first_min": 0}, {"second": "Sick"}, {"first": "Regular"}):
            with self.assertRaises(HTTPException):
                self.split(**kw)
        self.assertEqual(self.card(), (0, 480, 480, 0))

    def test_worked_time_is_not_split(self):
        self.db.get(models.TimePunch, "in").category = ""
        self.db.commit()
        with self.assertRaises(HTTPException):
            self.split()

    def test_a_person_outside_the_team_is_refused(self):
        tc._visible_emails = lambda db, user: set()
        with self.assertRaises(HTTPException) as cm:
            self.split()
        self.assertEqual(cm.exception.status_code, 403)

    def test_by_hand_the_next_block_starts_where_the_last_one_ended(self):
        self.db.get(models.TimePunch, "out").at = f"{DAY}T19:00:00"
        self.db.get(models.TimePunch, "in").category = "Sick"
        self.db.commit()
        for kind, at, cat in (("in", f"{DAY}T19:00:00", "Vacation"), ("out", "2026-11-26T01:00:00", "")):
            tc.manager_add_punch(tc.ManagerPunchIn(employee_email=EMP, kind=kind, at=at, tz_offset_min=480,
                                                   category=cat), user=HR, db=self.db)
        self.assertEqual(self.card(), (120, 360, 480, 0))


if __name__ == "__main__":
    unittest.main()
