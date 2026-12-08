"""A task timer never outlives the shift (Neil, 12/07/2026 - Time on Tasks):
clocking out stops a running timer through Tasks' own stop, and starting a
timer says whether the person is clocked in.

    python -m unittest test_timer_stops_at_clock_out
"""
import os
import tempfile
import unittest
from datetime import datetime, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

EMP = "timer.emp@greensglobal.com"


class TimerStopsAtClockOut(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._prev = os.environ.get("NEXUS_DEV_EMAIL")
        os.environ["NEXUS_DEV_EMAIL"] = EMP
        auth.invalidate_role_cache()
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.TimeBod, models.NexusEmployee, models.TaskTimeEntry, models.Task):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id="te-1", work_email=EMP, first_name="T", last_name="E", status="active"))
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        for kind in ("bod", "eod"):
            self.db.add(models.TimeBod(id=f"{kind}-1", employee_email=EMP, kind=kind, local_date=today, message="ok"))
        self.db.add(models.TaskTimeEntry(id="tt-1", task_id="task-t1", person_email=EMP,
                                         started_at=datetime.now(timezone.utc).isoformat(), ended_at="",
                                         source="timer"))
        self.db.commit()

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev
        auth.SKIP_AUTH = self._skip
        self.db.close()

    def test_start_says_clocked_out_then_clock_out_stops_the_timer(self):
        from routers.tasks import _clocked_in
        self.assertIs(_clocked_in(self.db, EMP), False)
        self.assertEqual(self.client.post("/timeclock/punch", json={"kind": "in", "tz_offset_min": 0}).status_code, 200)
        self.assertIs(_clocked_in(self.db, EMP), True)
        self.assertEqual(self.client.post("/timeclock/punch", json={"kind": "out", "tz_offset_min": 0}).status_code, 200)
        self.db.expire_all()
        e = self.db.query(models.TaskTimeEntry).one()
        self.assertNotEqual(e.ended_at, "")
        self.assertEqual(e.note, "Stopped at clock-out")


if __name__ == "__main__":
    unittest.main()
