"""Time Sheet exports (12/02/2026, routers/time_export.py).

    python -m unittest test_time_export
"""
import asyncio
import csv
import io
import os
import tempfile
import unittest

os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(tempfile.mkdtemp(), "t.db").replace(os.sep, "/")
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import time_export as te  # noqa: E402
from routers import timeclock as tc  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)
HR = {"email": "hr@greensglobal.com", "level": 5, "role": "owner"}
ANN, LEFT, GONE = "ann@greensglobal.com", "left@greensglobal.com", "gone@history.invalid"


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.NexusEmployee, models.PayrollRate, models.PayrollRateHistory, models.AuditLog):
            self.db.execute(m.__table__.delete())
        for em, st, gone in ((ANN, "active", ""), (LEFT, "offboarded", ""), (GONE, "offboarded", "2026-01-01")):
            self.db.add(models.NexusEmployee(id=em, first_name=em.split("@")[0].title(), last_name="X", work_email=em,
                                             status=st, deleted_at=gone))
        self.db.add(models.PayrollRate(employee_email=ANN, pay_type="hourly", hourly_rate=24))
        self.db.add(models.PayrollRateHistory(id="h0", employee_email=ANN, effective_date="", hourly_rate=20))
        self.db.add(models.PayrollRateHistory(id="h1", employee_email=ANN, effective_date="2026-11-20", hourly_rate=24))
        self.shift(ANN, "2026-11-16")
        self.shift(ANN, "2026-11-20", note="=1+1")
        self.shift(LEFT, "2019-07-01")
        self.shift(GONE, "2018-07-01")
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def punch(self, em, kind, at, d, **kw):
        self.db.add(models.TimePunch(id=f"{em}{kind}{at}", employee_email=em, kind=kind, at=at, local_date=d,
                                     **{"tz_offset_min": 480, "voided": 0, **kw}))

    def shift(self, em, d, note=""):
        geo = dict(lat="33.7", lng="-117.8", geo_status="in_fence", work_site_name="Yard", distance_m=12, accuracy_m=9)
        self.punch(em, "in", d + "T17:00:00", d, note=note, **geo)
        self.punch(em, "break_start", d + "T20:00:00", d)
        self.punch(em, "break_end", d + "T20:30:00", d)
        self.punch(em, "out", d + "T23:00:00", d, **geo)

    def get(self, user=HR, **kw):
        self.db.commit()
        r = te.export_time(**{"who": "one", "email": "", "start": "", "end": "", "layout": "shifts", "user": user,
                              "_su": {}, "db": self.db, **kw})

        async def read():
            return b"".join([c async for c in r.body_iterator])
        self.name = r.headers["content-disposition"]
        return list(csv.DictReader(io.StringIO(asyncio.run(read()).decode("utf-8-sig"))))

    def test_one_person_one_period(self):
        rows = self.get(email=ANN, start="2026-11-15", end="2026-11-28")
        self.assertEqual({r["Email"] for r in rows}, {ANN})
        a, b = rows
        self.assertEqual((a["Date"], a["Clock In"], a["Clock Out"], a["Hours on the Clock"], a["Break Minutes"]),
                         ("11/16/2026", "9:00 AM", "3:00 PM", "5.50", "30"))
        self.assertEqual((a["In Latitude"], a["In Longitude"], a["Out Latitude"], a["In Site"], a["In Location"]),
                         ("33.7", "-117.8", "33.7", "Yard", "At Site"))
        self.assertEqual((a["Pay Rate"], b["Pay Rate"], a["Rate Per"]), ("20.00", "24.00", "Hour"))
        self.assertEqual(b["Note"], "'=1+1")
        self.assertIn("Ann X - Shifts - 11-15-2026 to 11-28-2026.csv", self.name)

    def test_who(self):
        self.assertEqual({r["Email"] for r in self.get(who="active")}, {ANN})
        everyone = self.get(who="all")
        self.assertEqual({r["Email"]: r["Status"] for r in everyone}, {ANN: "Active", LEFT: "Inactive", GONE: "Removed"})
        self.assertEqual([r["Pay Rate"] for r in everyone if r["Email"] == LEFT], [""])   # never a 0
        self.assertEqual(len(self.get(email=LEFT)), 1)

    def test_every_punch_keeps_breaks_and_deleted_ones(self):
        self.punch(ANN, "in", "2026-11-17T17:00:00", "2026-11-17", voided=1)
        rows = self.get(email=ANN, layout="punches")
        self.assertEqual(len(rows), 9)
        self.assertEqual([r["Deleted"] for r in rows if r["Date"] == "11/17/2026"], ["Yes"])
        self.assertEqual(rows[1]["Punch"], "Break Start")
        self.assertNotIn("11/17/2026", {r["Date"] for r in self.get(email=ANN)})

    def test_open_and_overnight_shifts(self):
        self.punch(LEFT, "in", "2026-11-28T06:00:00", "2026-11-27")
        self.punch(LEFT, "out", "2026-11-28T10:00:00", "2026-11-28")
        self.punch(LEFT, "in", "2026-11-28T17:00:00", "2026-11-28")
        rows = self.get(email=LEFT, start="2026-11-27", end="2026-11-27")
        self.assertEqual([(r["Date"], r["Clock-Out Date"], r["Hours on the Clock"]) for r in rows],
                         [("11/27/2026", "11/28/2026", "4.00")])
        rows = self.get(email=LEFT, start="2026-11-28", end="2026-11-28")
        self.assertIn(("Missing Clock-Out", ""), {(r["Needs a Fix"], r["Hours on the Clock"]) for r in rows})

    def test_an_unconfirmed_automatic_clock_out_has_no_hours(self):
        self.punch(LEFT, "in", "2026-11-24T17:00:00", "2026-11-24")
        self.punch(LEFT, "out", "2026-11-25T07:59:00", "2026-11-24", source="auto_eod")
        r = self.get(email=LEFT, start="2026-11-24", end="2026-11-24")[0]
        self.assertEqual((r["Hours on the Clock"], r["Needs a Fix"][:9]), ("", "Automatic"))

    def test_reach_and_bad_asks(self):
        mgr = {"email": "boss@greensglobal.com", "level": 3, "role": "manager"}
        for kw in ({"email": ANN, "user": mgr}, {"email": ""}, {"who": "x"}, {"layout": "x", "email": ANN},
                   {"email": ANN, "start": "11/15/2026"}, {"email": ANN, "start": "2026-11-28", "end": "2026-11-01"}):
            with self.assertRaises(HTTPException):
                self.get(**kw)
        self.assertEqual(self.get(who="all", user=mgr), [])
        route = next(r for r in main.app.routes if getattr(r, "path", "") == "/timeclock/export-time.csv")
        calls = [d.call for d in route.dependant.dependencies]
        self.assertIn(tc.require_team_read_pay, calls)
        self.assertIn(te.require_stepup, calls)

    def test_each_export_is_logged_without_a_figure(self):
        self.get(email=ANN)
        a = self.db.query(models.AuditLog).filter(models.AuditLog.action == "Exported time").one()
        self.assertIn('"rows": 2', a.details)
        self.assertNotIn("24", a.details.replace("2026", ""))


if __name__ == "__main__":
    unittest.main()
