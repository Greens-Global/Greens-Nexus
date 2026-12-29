"""Where each shift is worked, on every shift the schedule reads return
(Sagar, 12/30/2026: the iPhone app shows the place and opens Maps on it).

jobsites.ShiftPlaces puts jobsiteName / jobsiteAddress / jobsiteLat /
jobsiteLng on each shift of GET /timeclock/my-schedule (mine, the team
grid, the open shifts) and GET /timeclock/schedule: the jobsite it names,
else its team's own work site, '' when nothing is known. The places are
read once per call, however many shifts there are.

Run with: python -m pytest test_shift_places.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

from fastapi.testclient import TestClient   # noqa: E402
from sqlalchemy import event                # noqa: E402

import auth        # noqa: E402
import database    # noqa: E402
import jobsites    # noqa: E402
import main        # noqa: E402
import models      # noqa: E402

AMY, BOB = "places.amy@greensglobal.com", "places.bob@greensglobal.com"
ADMIN = "places.admin@greensglobal.com"
DAY = (datetime.now(timezone.utc).date() + timedelta(days=3)).isoformat()
YARD = {"jobsiteName": "Harbor Yard", "jobsiteAddress": "9 Dock Rd, San Diego",
        "jobsiteLat": "32.7157", "jobsiteLng": "-117.1611"}
ROOF = {"jobsiteName": "Roof Job", "jobsiteAddress": "1 Main St, Temecula",
        "jobsiteLat": "33.4936", "jobsiteLng": "-117.1484"}
BLANK = {"jobsiteName": "", "jobsiteAddress": "", "jobsiteLat": "", "jobsiteLng": ""}


def _place(d):
    return {k: d[k] for k in BLANK}


class ShiftPlacesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        auth.invalidate_role_cache()
        self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusRole, models.ScheduledShift, models.Shift, models.ShiftGroup,
                  models.ShiftGroupMember, models.HrWorkSite, models.ConstructionProject, models.NexusSetting):
            self.db.query(m).delete()
        for em, first in ((AMY, "Amy"), (BOB, "Bob"), (ADMIN, "Ada")):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", first_name=first, last_name="Lee", work_email=em,
                                             status="active", deleted_at=""))
        self.db.add(models.NexusRole(email=ADMIN, role="administrator", assigned_by="test"))
        self.db.add(models.HrWorkSite(id="yard", name="Harbor Yard", address="9 Dock Rd, San Diego",
                                      latitude="32.7157", longitude="-117.1611"))
        self.db.add(models.ConstructionProject(id="roof", name="Roof Job", address="1 Main St, Temecula",
                                               latitude=33.4936, longitude=-117.1484, status="active", deleted_at=""))
        self.db.add(models.ShiftGroup(id="crew", name="Yard Crew", work_site_id="yard"))
        self.db.add(models.ShiftGroup(id="nosite", name="Office", work_site_id=""))
        for em in (AMY, BOB):
            self.db.add(models.ShiftGroupMember(id=f"m-{em}", group_id="crew", employee_email=em))
        rows = [("amy-yard", AMY, "crew", ""), ("amy-roof", AMY, "crew", "project-roof"),
                ("amy-office", AMY, "nosite", ""), ("amy-gone", AMY, "crew", "project-deleted"),
                ("bob-yard", BOB, "crew", ""), ("open-roof", "", "crew", "project-roof")]
        for sid, em, gid, js in rows:
            self.db.add(models.ScheduledShift(id=sid, employee_email=em, work_date=DAY, start_hhmm="07:00",
                                              end_hhmm="15:30", published=1, group_id=gid, jobsite=js,
                                              open_slots=0 if em else 1))
        # Open shifts are off by default; on here so the pool is read.
        self.db.add(models.NexusSetting(key="shift_requests_config", value='{"openShifts": true}'))
        self.db.commit()
        auth.invalidate_role_cache()

    def tearDown(self):
        self.db.rollback()
        self.db.close()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def test_the_resolver(self):
        places = jobsites.ShiftPlaces(self.db)
        self.assertEqual(places.of("", "crew"), YARD)                 # the team's own site
        self.assertEqual(places.of("project-roof", "crew"), ROOF)     # the jobsite wins
        self.assertEqual(places.of("site-yard", "nosite"), YARD)
        self.assertEqual(places.of("", "nosite"), BLANK)              # a team with no site
        self.assertEqual(places.of("project-deleted", "crew"), BLANK)  # never a guess
        self.assertEqual(places.location("project-roof"), "Roof Job, 1 Main St, Temecula")
        self.assertEqual(places.location("", "nosite"), "")

    def test_the_resolver_reads_the_places_once(self):
        places = jobsites.ShiftPlaces(self.db)
        seen = []
        listen = lambda *a: seen.append(a[2])   # noqa: E731 - the statement
        event.listen(database.engine, "before_cursor_execute", listen)
        try:
            for _ in range(20):
                places.of("", "crew")
                places.of("project-roof", "crew")
        finally:
            event.remove(database.engine, "before_cursor_execute", listen)
        self.assertEqual(len(seen), 3, seen)   # teams, projects, sites

    def test_my_schedule_carries_the_place_on_every_shift(self):
        self._as(AMY)
        r = self.client.get(f"/timeclock/my-schedule?start={DAY}&end={DAY}")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        mine = {s["id"]: s for s in body["scheduled"]}
        self.assertEqual(_place(mine["amy-yard"]), YARD)
        self.assertEqual(_place(mine["amy-roof"]), ROOF)
        self.assertEqual(_place(mine["amy-office"]), BLANK)
        self.assertEqual(_place(mine["amy-gone"]), BLANK)
        self.assertEqual(mine["amy-roof"]["jobsite"], "project-roof")   # the raw key is still there
        team, = body["teams"]
        bob, = [m for m in team["members"] if m["email"] == BOB]
        self.assertEqual(_place(bob["scheduled"][0]), YARD)
        opened, = body["openShifts"]
        self.assertEqual((opened["id"], _place(opened)), ("open-roof", ROOF))

    def test_the_planner_carries_the_same_fields(self):
        self._as(ADMIN)
        r = self.client.get(f"/timeclock/schedule?start={DAY}&end={DAY}")
        self.assertEqual(r.status_code, 200, r.text)
        rows = {s["id"]: s for s in r.json()["scheduled"]}
        self.assertEqual(_place(rows["bob-yard"]), YARD)
        self.assertEqual(_place(rows["amy-roof"]), ROOF)
        self.assertTrue(rows["amy-roof"]["jobsiteLocated"])   # what the grid already had stays


if __name__ == "__main__":
    unittest.main()
