"""
Schedule Punch Out (private, Pranshu 12/01/2026, scheduled_punch_out.py).

Three people only. A scheduled End of Day is held - no Teams post, no manager
bell, the sweep leaves it alone - until its time, when ONE punch out lands at
exactly that time and the post goes out. A manual punch out is refused while
one is held; Cancel deletes it.

Uses a throwaway sqlite file. No network: delivery is mocked.

    python -m unittest test_scheduled_punch_out
"""
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import scheduled_punch_out as spo  # noqa: E402
import teams_post  # noqa: E402
from routers import timeclock  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

ME = "pranshu.pandey@greensglobal.com"
OTHER = "amy@greensglobal.com"


def _at(delta: timedelta) -> str:
    return (datetime.now(timezone.utc) + delta).strftime("%Y-%m-%dT%H:%M:%S")


class ScheduledPunchOutTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimeBod, models.TimePunch, models.NexusEmployee, models.NexusNotification):
            self.db.query(m).delete()
        for email in (ME, OTHER):
            self.db.add(models.TimePunch(id=str(uuid.uuid4()), employee_email=email, kind="in",
                                         at=_at(-timedelta(hours=1)), local_date=_at(timedelta())[:10],
                                         tz_offset_min=0, source="web", created_by=email,
                                         created_at=_at(-timedelta(hours=1))))
        self.db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name="Pranshu", last_name="Pandey",
                                         work_email=ME, manager_email="boss@greensglobal.com"))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _schedule(self, email=ME, when=None, **user):
        body = timeclock.BodIn(kind="eod", message="Done for today", html="<b>End of Day</b>",
                               channel_id="19:chat@thread.v2", id=str(uuid.uuid4()),
                               schedule_out_at=when or _at(timedelta(hours=2)),
                               lat="22.5726", lng="88.3639", accuracy_m=20)
        with mock.patch("routers.timeclock._client_meta", return_value=("203.0.113.7", "Chrome/131")),                 mock.patch("teams_post.deliver_row") as deliver:
            r = timeclock.record_bod(body, user={"email": email, **user}, db=self.db)
        return r, deliver

    def _outs(self, email=ME):
        return self.db.query(models.TimePunch).filter_by(employee_email=email, kind="out").all()

    def test_only_its_three_people(self):
        self.assertIsNone(spo.status_for(self.db, {"email": OTHER}))
        self.assertIsNone(spo.status_for(self.db, {"email": ME, "acting_as": True}))
        self.assertEqual(spo.status_for(self.db, {"email": ME}), {"at": ""})
        with self.assertRaises(HTTPException) as e:
            self._schedule(OTHER)
        self.assertEqual(e.exception.status_code, 404)

    def test_never_anyone_else_admins_included(self):
        # Pranshu, 12/01/2026: these three and NOBODY else, whatever their tier,
        # grant or Act As. Widening this list needs Pranshu's say-so first.
        self.assertEqual(spo.PEOPLE, frozenset({"pranshu.pandey@greensglobal.com",
                                                "visesh.lodha@greensglobal.com",
                                                "sagar.shoundik@greensglobal.com"}))
        super_admin = {"email": OTHER, "role": "owner", "level": 5, "is_global_admin": True,
                       "modules": {"timeclock": "full", "people": "full"}}
        lookalikes = [{"email": e} for e in ("", "pranshu.pandey@greensglobal.com.evil.com",
                                             "x.pranshu.pandey@greensglobal.com", "pranshu.pandey@gmail.com",
                                             "pranshu.pandey")]
        acting = [{"email": p, "acting_as": True, "real_email": "neil@greensglobal.com"} for p in spo.PEOPLE]
        for user in [super_admin, {"email": OTHER, "role": "administrator", "level": 4}, *lookalikes, *acting]:
            self.assertFalse(spo.may_use(user), user)
            self.assertIsNone(spo.status_for(self.db, user), user)
            with self.assertRaises(HTTPException) as e:          # schedule
                spo.check(self.db, user, _at(timedelta(hours=2)), "eod")
            self.assertEqual(e.exception.status_code, 404, user)
            with self.assertRaises(HTTPException) as e:          # cancel
                timeclock.cancel_scheduled_out(user=user, db=self.db)
            self.assertEqual(e.exception.status_code, 404, user)
        for p in spo.PEOPLE:                                     # each of the three; capitals do not matter
            self.assertTrue(spo.may_use({"email": p.upper()}))

    def test_held_until_its_time(self):
        r, deliver = self._schedule()
        deliver.assert_not_called()
        row = self.db.get(models.TimeBod, r["id"])
        self.assertEqual(row.scheduled_out, r["scheduledOut"])
        self.assertEqual(row.created_at, row.scheduled_out)
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)   # no manager bell yet
        row.created_at = _at(-timedelta(minutes=10))                         # old enough for the sweep
        self.db.commit()
        with mock.patch("teams_post.deliver_row") as swept:
            teams_post._sweep_once()
        swept.assert_not_called()
        self.assertEqual(spo.status_for(self.db, {"email": ME}), {"at": row.scheduled_out})

    def test_a_manual_punch_out_is_refused_while_held(self):
        self._schedule()
        with self.assertRaises(HTTPException) as e:
            timeclock.punch(timeclock.PunchIn(kind="out"), request=None, user={"email": ME}, db=self.db)
        self.assertEqual(e.exception.detail["code"], "punch_out_scheduled")

    def test_released_once_at_its_time(self):
        r, _ = self._schedule()
        when = _at(-timedelta(minutes=1))
        self.db.query(models.TimeBod).filter_by(id=r["id"]).update({"scheduled_out": when, "created_at": when})
        self.db.commit()
        with mock.patch("teams_post.deliver_row") as deliver:
            self.assertEqual(spo._run_once(), 1)
            self.assertEqual(spo._run_once(), 0)
        self.assertEqual(deliver.call_count, 1)
        self.db.expire_all()
        outs = self._outs()
        # Reads like a clock-out made by hand in the browser (Neil, 12/01/2026, via Pranshu):
        # source web, no note, where / which browser it was scheduled from, at the scheduled time.
        self.assertEqual([(p.at, p.source, p.note, p.lat, p.lng, p.accuracy_m, p.ip, p.user_agent) for p in outs],
                         [(when, "web", "", "22.5726", "88.3639", 20, "203.0.113.7", "Chrome/131")])
        self.assertNotEqual(outs[0].geo_status, "")
        held = self.db.get(models.TimeBod, r["id"])
        self.assertEqual((held.scheduled_out, held.scheduled_meta), ("", ""))     # nothing left saying it was held
        self.assertEqual(self.db.query(models.NexusNotification).count(), 1)   # the manager's End of Day

    def test_the_release_stops_a_running_task_timer_at_its_time(self):
        r, _ = self._schedule()
        when = _at(-timedelta(minutes=1))
        self.db.query(models.TaskTimeEntry).delete()
        self.db.add(models.TaskTimeEntry(id="tt", task_id="t", person_email=ME, source="timer", ended_at="",
                                         started_at=(datetime.now(timezone.utc) - timedelta(minutes=31)).isoformat()))
        self.db.query(models.TimeBod).filter_by(id=r["id"]).update({"scheduled_out": when, "created_at": when})
        self.db.commit()
        with mock.patch("teams_post.deliver_row"):
            self.assertEqual(spo._run_once(), 1)
        self.db.expire_all()
        e = self.db.get(models.TaskTimeEntry, "tt")
        self.assertEqual((e.ended_at[:19], e.note), (when, "Stopped at clock-out"))
        self.assertIn(e.minutes, (30, 31))

    def test_the_release_is_audited_as_a_hand_made_web_punch(self):
        # Sagar, 12/22/2026: the Audit Log and Activity must not show the
        # released punch as a background job - it reads like the person's own
        # clock-out at POST /timeclock/punch, never actor "system".
        r, _ = self._schedule()
        when = _at(-timedelta(minutes=1))
        self.db.query(models.TimeBod).filter_by(id=r["id"]).update({"scheduled_out": when, "created_at": when})
        self.db.commit()
        with mock.patch("teams_post.deliver_row"):
            self.assertEqual(spo._run_once(), 1)
        self.db.expire_all()
        out = self._outs()[0]
        rows = (self.db.query(models.AuditChange)
                .filter_by(table_name="time_punches", record_id=out.id).all())
        self.assertTrue(rows, "the released punch was not captured")
        for row in rows:
            self.assertEqual(row.actor, ME)
            self.assertEqual(row.acting_as, "")
            self.assertEqual(row.source, "POST /timeclock/punch")
            self.assertNotIn("scheduled", (row.source or "").lower())
            self.assertNotEqual(row.actor, "system")

    def test_cancel(self):
        r, _ = self._schedule()
        timeclock.cancel_scheduled_out(user={"email": ME}, db=self.db)
        self.assertIsNone(self.db.get(models.TimeBod, r["id"]))
        with self.assertRaises(HTTPException) as e:
            timeclock.cancel_scheduled_out(user={"email": ME}, db=self.db)
        self.assertEqual(e.exception.status_code, 404)

    def test_bad_times_and_no_shift(self):
        for when in (_at(-timedelta(minutes=5)), _at(timedelta(hours=25))):
            with self.assertRaises(HTTPException) as e:
                self._schedule(when=when)
            self.assertEqual(e.exception.status_code, 400)
        self.db.query(models.TimePunch).delete()
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            self._schedule()
        self.assertEqual(e.exception.status_code, 409)

    def test_one_at_a_time(self):
        self._schedule()
        with self.assertRaises(HTTPException) as e:
            self._schedule()
        self.assertEqual(e.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
