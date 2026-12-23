"""A task timer never outlives the shift (Neil, 12/07/2026 - Time on Tasks):
clocking out stops a running timer through Tasks' own stop, and starting a
timer says whether the person is clocked in.

    python -m unittest test_timer_stops_at_clock_out
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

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
        for m in (models.TimePunch, models.TimeBod, models.NexusEmployee, models.TaskTimeEntry, models.Task,
                  models.AgentDevice):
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

    # ── every other clock-out (Tasks review, 12/22/2026) ─────────────────
    def _started(self, minutes_ago, email=EMP):
        e = self.db.query(models.TaskTimeEntry).filter_by(person_email=EMP).one()
        e.started_at = (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).isoformat()
        e.person_email = email
        self.db.commit()

    def _entry(self):
        self.db.expire_all()
        return self.db.query(models.TaskTimeEntry).one()

    def _in(self, email, minutes_ago):
        at = (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%S")
        self.db.add(models.TimePunch(id=f"in-{email}", employee_email=email, kind="in", at=at, local_date=at[:10],
                                     tz_offset_min=0, voided=0, source="web", created_by=email, created_at=at))
        self.db.commit()

    def test_a_shared_pc_handed_over_stops_the_last_persons_timer(self):
        from unittest import mock
        from types import SimpleNamespace
        prev = "gone.home@greensglobal.com"
        self._in(prev, 120)
        self._started(90, prev)
        dev = models.AgentDevice(id="pc-1", token_hash="t", employee_email=prev, active_email=prev, active_session_id="s")
        self.db.add(dev)
        self.db.commit()
        with mock.patch("routers.timeclock._resolve_pairing",
                        lambda db, nonce, email: (SimpleNamespace(used=0), db.get(models.AgentDevice, "pc-1"))):
            r = self.client.post("/timeclock/punch", json={"kind": "in", "tz_offset_min": 0, "pair_nonce": "n"})
        self.assertEqual(r.status_code, 200, r.text)
        out = self.db.query(models.TimePunch).filter_by(employee_email=prev, kind="out").one()
        e = self._entry()
        self.assertEqual((e.ended_at[:19], e.note), (out.at, "Stopped at clock-out"))
        self.assertIn(e.minutes, (90, 91))

    def test_it_stops_at_the_clock_outs_own_time(self):
        from routers.tasks import stop_timer_at_clock_out
        self._started(60)
        at = (datetime.now(timezone.utc) - timedelta(minutes=45)).strftime("%Y-%m-%dT%H:%M:%S")
        stop_timer_at_clock_out(self.db, EMP, at)
        e = self._entry()
        self.assertEqual(e.ended_at[:19], at)
        self.assertIn(e.minutes, (15, 16))

    def test_a_late_clock_out_leaves_the_next_shifts_timer_alone(self):
        from routers.tasks import stop_timer_at_clock_out
        self._in(EMP, 30)
        self._started(10)
        yesterday = (datetime.now(timezone.utc) - timedelta(hours=16)).strftime("%Y-%m-%dT%H:%M:%S")
        stop_timer_at_clock_out(self.db, EMP, yesterday)
        self.assertEqual(self._entry().ended_at, "")

    def test_a_timer_that_cannot_stop_never_costs_the_punch(self):
        from unittest import mock
        self.client.post("/timeclock/punch", json={"kind": "in", "tz_offset_min": 0})
        with mock.patch("routers.tasks._stop_entry", side_effect=RuntimeError("boom")):
            r = self.client.post("/timeclock/punch", json={"kind": "out", "tz_offset_min": 0})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.db.query(models.TimePunch).filter_by(employee_email=EMP, kind="out").count(), 1)


if __name__ == "__main__":
    unittest.main()
