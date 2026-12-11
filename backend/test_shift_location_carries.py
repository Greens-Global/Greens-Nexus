"""A shift's location (its jobsite) travels with it (12/11/2026).

Pasted shifts used to land with no location, and Copy Week then kept those
location-less shifts, so only the people whose shifts were not pasted got a
location on the new week. Every path that makes a shift from another shift,
or changes one, must keep where it is worked:

  - Copy Week (and Replace fixing shifts that are already there)
  - Move, Duplicate (Ctrl+drag), cut and paste (both go through Move)
  - assigning an open shift, and approving a request for an open shift
  - an edit that does not touch the location (recolor, new times)
  - Share

Throwaway sqlite. Run with: python -m pytest test_shift_location_carries.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

from fastapi.testclient import TestClient   # noqa: E402

import auth                   # noqa: E402
import cache                  # noqa: E402
import database               # noqa: E402
import main                   # noqa: E402
import models                 # noqa: E402
from routers import shift_requests   # noqa: E402

BOSS = "sl.boss@greensglobal.com"   # administrator
ANN = "sl.ann@greensglobal.com"
BOB = "sl.bob@greensglobal.com"
CAL = "sl.cal@greensglobal.com"
ENT, GROUP = "ent-sl", "grp-sl"
TEM, ELS = "project-tem", "project-els"
MON, TUE, NEXT_MON = "2027-01-04", "2027-01-05", "2027-01-11"


class ShiftLocationCarriesTests(unittest.TestCase):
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
        os.environ["NEXUS_DEV_EMAIL"] = BOSS
        self.db = database.SessionLocal()
        for m in (models.NexusRole, models.NexusEmployee, models.ShiftGroup, models.ShiftGroupMember, models.HrEntity,
                  models.ScheduledShift, models.ShiftRequest, models.ConstructionProject, models.NexusSetting):
            self.db.query(m).delete()
        for em, first in ((BOSS, "Boss"), (ANN, "Ann"), (BOB, "Bob"), (CAL, "Cal")):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", first_name=first, last_name="X", work_email=em,
                                             status="active", deleted_at="", company=ENT))
        self.db.add(models.NexusRole(email=BOSS, role="administrator", assigned_by="test"))
        self.db.add(models.HrEntity(id=ENT, name="Greens", manager_email=BOSS, manager_emails=[BOSS]))
        self.db.add(models.ShiftGroup(id=GROUP, name="Construction Team", created_by=BOSS))
        for i, em in enumerate((ANN, BOB, CAL)):
            self.db.add(models.ShiftGroupMember(id=f"m{i}", group_id=GROUP, employee_email=em))
        for pid, name in (("tem", "Temecula Reno"), ("els", "Elsinore Yard")):
            self.db.add(models.ConstructionProject(id=pid, name=name, address="1 Main St, Temecula, CA", status="active",
                                                   deleted_at="", manager_emails=[BOSS], worker_emails=[],
                                                   executive_emails=[], company_id=ENT))
        self.db.commit()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def tearDown(self):
        self.db.rollback()
        self.db.close()
        auth.SKIP_AUTH = self._skip
        auth.invalidate_role_cache()

    def _add(self, sid, email, day, jobsite, start="06:30", end="17:00", published=1, open_slots=0):
        self.db.add(models.ScheduledShift(id=sid, employee_email=email, work_date=day, start_hhmm=start, end_hhmm=end,
                                          break_min=30, note="Bring the harness", group_id=GROUP, jobsite=jobsite,
                                          published=published, open_slots=open_slots, created_by=BOSS))
        self.db.commit()

    def _rows(self, day):
        self.db.expire_all()
        return {(r.employee_email, r.start_hhmm): r for r in self.db.query(models.ScheduledShift)
                .filter(models.ScheduledShift.work_date == day, models.ScheduledShift.pending_delete == 0).all()}

    def _copy(self, **over):
        body = {"source_start": MON, "source_end": "2027-01-10", "target_start": NEXT_MON, "weeks": 1, **over}
        r = self.client.post("/timeclock/schedule/copy", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_a_shift_saved_with_a_location_keeps_it(self):
        """What a paste now sends (the planner adds `jobsite` to the copied payload)."""
        r = self.client.post("/timeclock/schedule", json={"employee_email": ANN, "work_date": MON, "start_hhmm": "06:30",
                                                          "end_hhmm": "17:00", "break_min": 30, "note": "Bring the harness",
                                                          "group_id": GROUP, "jobsite": TEM})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rows(MON)[(ANN, "06:30")].jobsite, TEM)

    def test_copy_week_carries_every_persons_location(self):
        self._add("a", ANN, MON, TEM)
        self._add("b", BOB, MON, ELS)
        self._add("c", CAL, MON, "", start="07:00", end="15:30")   # the team's own site stays the team's own site
        self.assertEqual(self._copy()["created"], 3)
        got = self._rows(NEXT_MON)
        self.assertEqual({k[0]: r.jobsite for k, r in got.items()}, {ANN: TEM, BOB: ELS, CAL: ""})
        a = got[(ANN, "06:30")]
        self.assertEqual((a.end_hhmm, a.break_min, a.note, a.group_id), ("17:00", 30, "Bring the harness", GROUP))

    def test_copy_week_keeps_a_shift_already_there_unless_replace(self):
        """The 12/11 report: a pasted shift with no location was already on the day, so
        Copy Week kept it. Replace swaps it for a copy that has the location."""
        self._add("a", ANN, MON, TEM)
        self._add("pasted", ANN, NEXT_MON, "", published=0)
        r = self._copy()
        self.assertEqual((r["created"], r["skipped"]), (0, 1))
        self.assertEqual(self._rows(NEXT_MON)[(ANN, "06:30")].jobsite, "")
        r = self._copy(overwrite=True)
        self.assertEqual((r["created"], r["replaced"]), (1, 1))
        self.assertEqual([x.jobsite for x in self._rows(NEXT_MON).values()], [TEM])

    def test_move_and_duplicate_keep_the_location(self):
        """Drag, Ctrl+drag and cut-and-paste all go through Move."""
        self._add("a", ANN, MON, TEM)
        r = self.client.post("/timeclock/schedule/a/move", json={"employee_email": BOB, "work_date": TUE, "duplicate": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rows(TUE)[(BOB, "06:30")].jobsite, TEM)
        r = self.client.post("/timeclock/schedule/a/move", json={"employee_email": CAL, "work_date": TUE})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rows(TUE)[(CAL, "06:30")].jobsite, TEM)

    def test_assigning_an_open_shift_keeps_the_location(self):
        self._add("open", "", MON, ELS, open_slots=2)
        r = self.client.post("/timeclock/schedule/open/assign", json={"employee_email": ANN})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rows(MON)[(ANN, "06:30")].jobsite, ELS)

    def test_approving_a_request_for_an_open_shift_keeps_the_location(self):
        self._add("open", "", MON, ELS, open_slots=1)
        req = models.ShiftRequest(id="rq1", kind="open", status="pending_manager", requester_email=BOB, shift_id="open",
                                  shift_date=MON, shift_start="06:30", shift_end="17:00")
        self.db.add(req)
        self.db.commit()
        shift_requests._apply(self.db, req, BOSS, force=True)
        self.db.commit()
        self.assertEqual(self._rows(MON)[(BOB, "06:30")].jobsite, ELS)

    def test_an_edit_that_leaves_the_location_out_keeps_it(self):
        """Recolor and a new end time send no jobsite: the location stays."""
        self._add("a", ANN, MON, TEM, published=0)
        r = self.client.patch("/timeclock/schedule/a", json={"employee_email": ANN, "work_date": MON, "start_hhmm": "07:00",
                                                             "end_hhmm": "16:00", "color": "#2563eb"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["jobsite"], TEM)

    def test_sharing_keeps_the_location(self):
        self._add("a", ANN, MON, TEM, published=0)
        r = self.client.post("/timeclock/schedule/publish", json={"start_date": MON, "end_date": MON, "notify": "none",
                                                                 "confirm_major": True})
        self.assertEqual(r.status_code, 200, r.text)
        row = self._rows(MON)[(ANN, "06:30")]
        self.assertEqual((row.published, row.jobsite), (1, TEM))


if __name__ == "__main__":
    unittest.main()
