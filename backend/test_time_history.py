"""SwipeClock history (12/01/2026, routers/time_history.py).

    python -m unittest test_time_history
"""
import os
import tempfile
import unittest
from unittest import mock

os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(tempfile.mkdtemp(), "t.db").replace(os.sep, "/")
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import time_history as th  # noqa: E402
from routers import timeclock as tc  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)
ME = {"email": "super@greensglobal.com", "level": 5, "role": "owner"}
KEY = "pat.past"
PAST = KEY + th.DOMAIN
ANN = "ann@greensglobal.com"


def day(d, *pairs, note="", mins=None):
    return th.DayIn(date=d, pairs=list(pairs), note=note,
                    hours_min=mins if mins is not None else sum(b - a for a, b, _ in pairs))


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.TimeEntryBatch, models.NexusEmployee, models.TimeApproval,
                  models.TimesheetReview, models.NexusNotification, models.AuditLog, models.WorkflowEvent):
            self.db.execute(m.__table__.delete())
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def load(self, *days, dry=False, **p):
        body = th.HistoryIn(dry_run=dry, days=list(days), person=th.PersonIn(
            **{"first_name": "Pat", "last_name": "Past", "key": KEY, "code": "SC-001", **p}))
        return th.load(body, user=ME, db=self.db)

    def person(self, email=PAST):
        self.db.expire_all()
        return (self.db.query(models.NexusEmployee).execution_options(include_deleted=True)
                .filter_by(work_email=email).first())

    def here(self, **kw):
        self.db.add(models.NexusEmployee(**{"id": "e1", "first_name": "Ann", "last_name": "Here", "status": "active",
                                            "work_email": ANN, "deleted_at": "", **kw}))
        self.db.commit()

    def punch(self, d, email=ANN):
        self.db.add(models.TimePunch(id="p" + d, employee_email=email, kind="in", at=d + "T16:00:00", local_date=d,
                                     tz_offset_min=480, voided=0))
        self.db.commit()

    def test_a_past_person_is_made_as_left_and_the_hours_are_exact(self):
        out = self.load(day("2019-07-01", (480, 720, "Sick"), (720, 1020, "")),
                        day("2019-12-02", (540, 1020, "")))
        self.assertTrue(out["created"])
        e = self.person()
        self.assertEqual((e.status, e.start_date, e.m365_id or "", e.manager_email, e.identity_type, e.deleted_at),
                         ("offboarded", "2019-07-01", "", "", "internal", ""))
        self.assertEqual((e.status_log[0]["to"], e.status_log[0]["effectiveDate"]), ("offboarded", "2019-12-02"))
        got = tc._day_summaries(tc._live_punches(self.db, PAST, "2019-01-01", "2019-12-31"), 0)
        self.assertEqual((got["2019-07-01"]["workedMin"], got["2019-12-02"]["workedMin"]), (540, 480))
        t = tc._compute_timecard(self.db, PAST, "2019-06-30", "2019-07-13")["totals"]
        self.assertEqual((t["sickMin"], t["workedMin"], t["missingPunches"]), (240, 540, 0))
        offs = {p.local_date: p.tz_offset_min for p in self.db.query(models.TimePunch).all()}
        self.assertEqual(offs, {"2019-07-01": 420, "2019-12-02": 480})

    def test_nothing_is_set_off(self):
        self.load(day("2019-07-01", (480, 720, "")))
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)
        self.assertEqual(self.db.query(models.WorkflowEvent).count(), 0)
        self.assertEqual([a.action for a in self.db.query(models.AuditLog).all()], ["Loaded SwipeClock history"])

    def test_a_dry_run_writes_nothing(self):
        self.assertTrue(self.load(day("2019-07-01", (480, 720, "")), dry=True)["created"])
        self.assertIsNone(self.person())
        self.assertEqual(self.db.query(models.TimePunch).count(), 0)

    def test_twice_is_once(self):
        for _ in range(2):
            out = self.load(day("2019-07-01", (480, 720, "")), day("2019-07-02", (480, 720, "")))
        self.assertEqual((out["days"], out["created"], self.db.query(models.TimePunch).count()), (0, False, 4))

    def test_only_before_nexus_and_never_october(self):
        self.here()
        self.punch("2025-01-02")
        out = self.load(day("2024-12-31", (480, 720, "")), day("2025-01-02", (480, 720, "")),
                        day("2026-10-05", (480, 720, "")), employee_id="e1")
        self.assertEqual([(s["date"], s["why"]) for s in out["skipped"]],
                         [("2025-01-02", "in_nexus"), ("2026-10-05", "after")])
        self.assertEqual((out["days"], self.person(ANN).status), (1, "active"))

    def test_a_signed_period_is_left_alone(self):
        self.here()
        self.db.add(models.TimeApproval(id="a", employee_email=ANN, period_start="2024-01-01",
                                        period_end="2024-01-14", kind="final", revoked=0))
        self.db.commit()
        out = self.load(day("2024-01-05", (480, 720, "")), day("2024-01-20", (480, 720, "")), employee_id="e1")
        self.assertEqual(([s["why"] for s in out["skipped"]], out["days"]), (["signed"], 1))

    def test_a_removed_person_comes_back_only_as_left(self):
        self.here(deleted_at="2026-11-02", m365_id="gid")
        with self.assertRaises(HTTPException):
            self.load(day("2024-01-05", (480, 720, "")), employee_id="e1")
        out = self.load(day("2024-01-05", (480, 720, "")), employee_id="e1", mark_left=True)
        e = self.person(ANN)
        self.assertEqual((out["restored"], e.deleted_at, e.status, e.m365_id), (True, "", "offboarded", ""))

    def test_wrong_hours_and_overlaps_are_refused(self):
        for bad in (day("2019-07-01", (480, 720, ""), mins=1), day("2019-07-01", (480, 720, ""), (700, 800, "")),
                    day("2019-07-01", (480, 720, "Lunch")), day("2019-07-01", (0, 1000, "")), day("07/01/2019")):
            with self.assertRaises(HTTPException):
                self.load(bad)
        with self.assertRaises(HTTPException):
            self.load(day("2019-07-01", (1200, 2000, "")), day("2019-07-02", (500, 600, "")))

    def test_a_past_person_is_on_the_list_only_while_employed(self):
        self.load(day("2019-07-01", (480, 720, "")), day("2019-12-02", (540, 1020, "")))
        for start, end, want in (("2015-01-04", "2015-01-17", False), ("2019-08-11", "2019-08-24", True),
                                 ("2020-01-05", "2020-01-18", False), ("2026-11-15", "2026-11-28", False)):
            rows = tc._team_rows(self.db, start, end, include_fixed=True)
            self.assertEqual(PAST in {r["email"] for r in rows}, want, start)

    def test_undo_takes_out_only_this_load(self):
        self.load(day("2019-07-01", (480, 720, "")))
        self.here()
        self.punch("2025-01-02")
        th.undo(th.UndoIn(email=PAST), user=ME, db=self.db)
        self.assertEqual(self.db.query(models.TimePunch).count(), 1)
        self.assertTrue(self.person().deleted_at)

    def test_super_administrators_only(self):
        for lvl in (4, 3):
            with self.assertRaises(HTTPException):
                th.require_owner(user={"level": lvl})
        paths = {r.path: [d.call for d in r.dependant.dependencies] for r in main.app.routes
                 if getattr(r, "path", "").startswith("/timeclock/history")}
        self.assertEqual(len(paths), 2)
        self.assertTrue(all(th.require_owner in d for d in paths.values()))

    def test_the_panel_hides_the_leaver_from_periods_before_them_only(self):
        with mock.patch.object(tc, "_left_before", lambda e, s: False):
            self.here(status="active", start_date="2025-01-01")
            rows = tc._team_rows(self.db, "2024-01-07", "2024-01-20", include_fixed=True)
            self.assertIn(ANN, {r["email"] for r in rows})      # current staff: as before


if __name__ == "__main__":
    unittest.main()
