"""The Dashboard's greeting on a special day - occasions.py, GET /me/occasion.

Run with: python -m pytest test_occasions.py   (one file per process - CLAUDE.md)
"""
import os
import tempfile
import unittest
from datetime import date
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "amy@greensglobal.com"

from fastapi import FastAPI                              # noqa: E402
from fastapi.testclient import TestClient               # noqa: E402

import database                                          # noqa: E402
import models                                            # noqa: E402
import occasions                                         # noqa: E402
from auth import get_current_user                        # noqa: E402
from routers import my_work                              # noqa: E402

AMY = {"email": "amy@greensglobal.com", "level": 1}      # US, born 03/15, started 06/05/2024
RAJ = {"email": "raj@greensglobal.com", "level": 1}      # no country of his own: his company's, India


class Occasions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        db.add_all([
            models.HrEntity(id="us", name="US Co", country="US"),
            models.HrEntity(id="in", name="India Co", country="IN"),
            models.NexusEmployee(id="e1", first_name="Amy", work_email="Amy@greensglobal.com", status="active",
                                 country="US", company="us", personal={"dob": "1990-03-15"}, start_date="2024-06-05"),
            models.NexusEmployee(id="e2", first_name="Raj", work_email="raj@greensglobal.com", status="active",
                                 company="in", personal={}),
            models.HrCompanyHoliday(id="h1", company_id="in", date="2027-10-29", name="Diwali"),
            models.HrCompanyHoliday(id="h2", company_id="in", date="2027-03-23", actual_date="2027-03-22", name="Holi"),
            models.HrCompanyHoliday(id="h3", company_id="us", date="2027-05-31", name="Memorial Day", country_code="US"),
            models.HrCompanyHoliday(id="h4", company_id="us", date="2027-08-02", name="Company Holiday"),
        ])
        db.commit()
        db.close()

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)

    def words(self, user, *ymd):
        return occasions.today(self.db, user, date(*ymd))["words"]

    def test_christmas_and_new_year_are_everyones(self):
        for who in (AMY, RAJ, {"email": "guest@example.com"}):
            self.assertEqual(self.words(who, 2026, 12, 24), "Merry Christmas Eve")
            self.assertEqual(self.words(who, 2026, 12, 25), "Merry Christmas")
            self.assertEqual(self.words(who, 2026, 12, 31), "Happy New Year's Eve")
            self.assertEqual(self.words(who, 2027, 1, 1), "Happy New Year")
            self.assertEqual(self.words(who, 2027, 1, 4), "Happy New Year")    # Monday, the first day back
            self.assertEqual(self.words(who, 2027, 1, 5), "")
        self.assertTrue(occasions.today(self.db, AMY, date(2027, 1, 1))["confetti"])
        self.assertFalse(occasions.today(self.db, AMY, date(2027, 1, 4))["confetti"])

    def test_each_country_its_own_days(self):
        self.assertEqual(self.words(AMY, 2027, 7, 4), "Happy Fourth of July")
        self.assertEqual(self.words(AMY, 2027, 11, 25), "Happy Thanksgiving")
        self.assertEqual(self.words(AMY, 2027, 9, 6), "Happy Labor Day")
        self.assertEqual(self.words(RAJ, 2027, 7, 4), "")
        self.assertEqual(self.words(RAJ, 2027, 8, 15), "Happy Independence Day")
        self.assertEqual(self.words(AMY, 2027, 8, 15), "")

    def test_the_company_calendar_on_the_real_date(self):
        self.assertEqual(self.words(RAJ, 2027, 10, 29), "Happy Diwali")
        self.assertEqual(self.words(AMY, 2027, 10, 29), "")
        self.assertEqual(self.words(RAJ, 2027, 3, 22), "Happy Holi")
        self.assertEqual(self.words(RAJ, 2027, 3, 23), "")                     # the observed day

    def test_a_solemn_or_unknown_day_is_ordinary(self):
        self.assertEqual(self.words(AMY, 2027, 5, 31), "")
        self.assertEqual(self.words(AMY, 2027, 8, 2), "")                      # "Holiday" is not Holi

    def leave(self, kind, start, end, **kw):
        row = models.TimeOffRequest(id=f"{kind}-{start}", employee_email=AMY["email"], type=kind, start_date=start,
                                    end_date=end, status="approved", **kw)
        self.db.add(row)
        self.db.commit()
        self.addCleanup(lambda: (self.db.delete(row), self.db.commit()))

    def test_a_birthday_is_only_for_the_person(self):
        got = occasions.today(self.db, AMY, date(2027, 3, 15))
        self.assertEqual((got["kind"], got["words"], got["confetti"]), ("birthday", "Happy birthday", True))
        self.assertNotIn("1990", str(got))
        self.assertEqual(self.words({**AMY, "acting_as": True}, 2027, 3, 15), "")
        self.assertEqual(self.words(RAJ, 2027, 3, 15), "")

    def test_a_weekend_birthday_is_kept_for_monday(self):
        self.assertEqual(self.words(AMY, 2026, 3, 15), "Happy birthday")       # a Sunday
        got = occasions.today(self.db, AMY, date(2026, 3, 16))
        self.assertEqual((got["words"], got["since"]), ("Happy belated birthday", 1))
        self.assertEqual(self.words(AMY, 2026, 3, 17), "")

    def test_anniversaries(self):
        person = lambda start: mock.Mock(personal={}, start_date=start)  # noqa: E731
        self.assertEqual(self.words(AMY, 2025, 6, 5), "One year today")
        self.assertEqual(self.words(AMY, 2027, 6, 7), "Three years this weekend")   # 06/05/2027 is a Saturday
        self.assertEqual(self.words(AMY, 2024, 6, 5), "Welcome aboard")
        self.assertEqual(occasions.personal(person("2001-09-07"), date(2026, 9, 7))["words"], "25 years today")
        self.assertIsNone(occasions.personal(person("2015-01-01"), date(2027, 1, 1)))   # "some time in 2015"
        self.assertIsNone(occasions.personal(person(""), date(2027, 1, 1)))

    def test_february_29_and_bad_dates(self):
        self.assertEqual(occasions.comes_round("1992-02-29", date(2027, 2, 28)), 35)
        self.assertEqual(occasions.comes_round("1992-02-29", date(2028, 2, 29)), 36)
        self.assertEqual(occasions.comes_round("1992-02-29", date(2028, 2, 28)), 0)
        for bad in ("", None, "03/14/1990", "2027-03-14"):
            self.assertEqual(occasions.comes_round(bad, date(2027, 3, 14)), 0)

    def test_small_days_come_after_holidays(self):
        self.assertEqual(occasions.today(self.db, AMY, date(2028, 3, 14))["kind"], "wink")
        self.assertEqual(self.words(RAJ, 2028, 3, 14), "")

    def test_vacation(self):
        self.leave("vacation", "2027-04-12", "2027-04-16")                     # Monday to Friday
        off = lambda *d: occasions.today(self.db, AMY, date(*d))["off"]  # noqa: E731
        self.assertIsNone(off(2027, 4, 8))
        self.assertEqual(off(2027, 4, 9), {"state": "soon", "day": "Monday"})
        self.assertEqual(off(2027, 4, 11), {"state": "soon", "day": "tomorrow"})
        self.assertEqual(off(2027, 4, 14)["state"], "now")
        self.assertEqual(off(2027, 4, 19)["state"], "back")
        self.assertIsNone(off(2027, 4, 20))
        self.assertIsNone(occasions.today(self.db, {**AMY, "acting_as": True}, date(2027, 4, 14))["off"])

    def test_other_leave_is_quiet_and_never_named(self):
        self.leave("Bereavement", "2027-04-05", "2027-04-09")
        got = occasions.today(self.db, AMY, date(2027, 4, 12))
        self.assertEqual((got["quiet"], got["off"]), (True, None))
        self.assertNotIn("ereavement", str(got))
        self.assertFalse(occasions.today(self.db, AMY, date(2027, 4, 26))["quiet"])

    def test_part_of_a_day_is_neither(self):
        self.leave("Medical Appointment", "2027-04-12", "2027-04-12", start_time="09:00", end_time="11:00")
        self.assertFalse(occasions.today(self.db, AMY, date(2027, 4, 13))["quiet"])

    def test_tasks_finished_on_their_own_day(self):
        def task(i, at, **kw):
            self.db.add(models.Task(id=f"t{i}", title="x", completed=True, completed_at=at, **kw))
        task(1, "2027-04-14T07:30:00.123456+00:00", assignee_email="Amy@greensglobal.com")   # 12:30 AM Pacific
        task(2, "2027-04-15T06:30:00+00:00", assignee_emails=["bo@x.com", AMY["email"]])     # 11:30 PM Pacific
        task(3, "2027-04-15T07:30:00+00:00", assignee_email=AMY["email"])                    # tomorrow
        task(4, "2027-04-14T18:00:00+00:00", assignee_email="bo@x.com")
        self.db.commit()
        self.assertEqual(occasions.today(self.db, AMY, date(2027, 4, 14), 420)["done"], 2)

    def test_the_route_reads_the_callers_day(self):
        app = FastAPI()
        app.include_router(my_work.router)
        app.dependency_overrides[get_current_user] = lambda: AMY
        with mock.patch.object(my_work, "local_today", return_value="2026-12-24") as day:
            r = TestClient(app).get("/me/occasion?tz_offset_min=480")
        day.assert_called_once_with(480)
        self.assertEqual((r.status_code, r.json()["words"]), (200, "Merry Christmas Eve"))


if __name__ == "__main__":
    unittest.main()
