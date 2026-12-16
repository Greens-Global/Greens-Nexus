"""On time is judged by the person's own day (12/16/2026).

`completed_at` is a UTC timestamp and a due date is a plain local day. A task
finished at 6:00 PM in California on the day it was due carries the next
day's UTC date, so the deadline record and the Performance scorecard both
called it late. Both now read the day on the person's own clock.

    python -m pytest test_task_on_time_local_day.py
"""
import os
import tempfile
import unittest
from datetime import date
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import models  # noqa: E402
import perf_metrics as pm  # noqa: E402
import task_due  # noqa: E402

LA, INDIA = "America/Los_Angeles", "Asia/Kolkata"
WHO = "casey@greens.test"

# 6:00 PM Pacific on 10/08/2026 is 1:00 AM UTC on 10/09.
EVENING_LA = "2026-10-09T01:00:00+00:00"
# 1:30 AM in India on 10/09/2026 is 8:00 PM UTC on 10/08.
EARLY_INDIA = "2026-10-08T20:00:00+00:00"


def _t(**kw):
    base = dict(completed=True, completed_at="", due_on="", assignee_emails=[WHO], assignee_email=WHO,
                due_extension_count=0, due_history=[], due_agreement="", title="T", id="t", code="TASK-1")
    base.update(kw)
    return SimpleNamespace(**base)


class CompletedDay(unittest.TestCase):
    def test_the_stored_day_without_a_zone(self):
        self.assertEqual(task_due._completed_day(_t(completed_at=EVENING_LA)), "2026-10-09")

    def test_the_persons_day_with_one(self):
        self.assertEqual(task_due._completed_day(_t(completed_at=EVENING_LA), LA), "2026-10-08")
        self.assertEqual(task_due._completed_day(_t(completed_at=EARLY_INDIA), INDIA), "2026-10-09")

    def test_a_z_stamp_and_one_with_no_offset_are_read_as_utc(self):
        self.assertEqual(task_due._completed_day(_t(completed_at="2026-10-09T01:00:00Z"), LA), "2026-10-08")
        self.assertEqual(task_due._completed_day(_t(completed_at="2026-10-09T01:00:00"), LA), "2026-10-08")

    def test_a_bare_day_an_odd_stamp_or_an_odd_zone_keeps_the_stored_day(self):
        self.assertEqual(task_due._completed_day(_t(completed_at="2026-10-09"), LA), "2026-10-09")
        self.assertEqual(task_due._completed_day(_t(completed_at="2026-10-09 around noon"), LA), "2026-10-09")
        self.assertEqual(task_due._completed_day(_t(completed_at=EVENING_LA), "Not/AZone"), "2026-10-09")
        self.assertEqual(task_due._completed_day(_t(completed_at=""), LA), "")


class DeadlineRecord(unittest.TestCase):
    def test_finished_in_the_evening_of_the_due_date_is_on_time(self):
        tasks = [_t(completed_at=EVENING_LA, due_on="2026-10-08")]
        utc = task_due.person_record(tasks, WHO, today=date(2026, 10, 20))
        local = task_due.person_record(tasks, WHO, today=date(2026, 10, 20), tz=LA)
        self.assertEqual(utc["onTimePct"], 0)            # what it said before
        self.assertEqual(local["onTimePct"], 100)

    def test_finished_after_midnight_the_persons_time_is_late(self):
        tasks = [_t(completed_at=EARLY_INDIA, due_on="2026-10-08")]
        self.assertEqual(task_due.person_record(tasks, WHO, today=date(2026, 10, 20), tz=INDIA)["onTimePct"], 0)


class Scorecard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()

    def setUp(self):
        pm.clear_cache()
        self.db = database.SessionLocal()
        for m in (models.Task, models.NexusEmployee):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id="e1", work_email=WHO, first_name="Casey", last_name="R",
                                         status="active", time_zone=LA))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _add(self, tid, completed_at, due):
        self.db.add(models.Task(id=tid, title=tid, assignee_email=WHO, assignee_emails=[WHO], completed=True,
                                completed_at=completed_at, due_on=due, deleted_at="", type="task"))

    def test_the_scorecard_reads_the_persons_day(self):
        self._add("evening", EVENING_LA, "2026-10-08")                       # on time in California
        self._add("next-morning", "2026-10-09T17:00:00+00:00", "2026-10-08")  # 10:00 AM the day after: late
        self.db.commit()
        got = pm._tasks(self.db, [WHO], "2026-10-01", "2026-10-29", "2026-10-29")[WHO]
        self.assertEqual(got["tasks_on_time"]["detail"], "1 of 2 with a due date")

    def test_a_finish_on_the_last_evening_of_the_range_counts_in_it(self):
        # 6:00 PM Pacific on 10/31 is 11/01 in UTC: it belongs to October.
        self._add("oct", "2026-11-01T01:00:00+00:00", "2026-10-31")
        self.db.commit()
        october = pm._tasks(self.db, [WHO], "2026-10-01", "2026-10-31", "2026-11-05")[WHO]
        november = pm._tasks(self.db, [WHO], "2026-11-01", "2026-11-30", "2026-11-05")[WHO]
        self.assertEqual(october["tasks_done"]["value"], 1)
        self.assertFalse(november["tasks_done"]["available"])

    def test_someone_east_of_utc_keeps_a_finish_early_on_the_first_day(self):
        with mock.patch("item_due.zones_for", return_value={WHO: INDIA}):
            # 1:30 AM in India on 11/01 is still 10/31 in UTC: it belongs to November.
            self._add("nov", "2026-10-31T20:00:00+00:00", "2026-11-01")
            self.db.commit()
            november = pm._tasks(self.db, [WHO], "2026-11-01", "2026-11-30", "2026-11-05")[WHO]
        self.assertEqual(november["tasks_done"]["value"], 1)
        self.assertEqual(november["tasks_on_time"]["detail"], "1 of 1 with a due date")


if __name__ == "__main__":
    unittest.main()
