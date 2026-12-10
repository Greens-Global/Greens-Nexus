"""Retry filing a signed Time Sheet into Egnyte (Oct 20 2026): timesheet_filing.py.

  - a failed filing is retried after the backoff, not before, and stops once filed;
  - a filing that keeps failing stops after len(RETRY_AFTER_MIN) retries and
    tells the company's HR contact once;
  - nothing is retried while Egnyte is not connected, nor when it never failed;
  - (Oct 20) it is filed in <person>/Timesheets & Attendance (an existing
    Timesheets folder keeps being used) as
    'YYYY-MM-DD - <Name> Time Sheet - MM-DD-YYYY to MM-DD-YYYY (signed) - <id8>.pdf'.

On test_timesheet_review's real Nexus Sign fixture (its own throwaway database).

    python -m unittest test_timesheet_filing
"""
import unittest
from datetime import datetime, timedelta, timezone

from test_timesheet_review import ReviewCase, HR, _tmp_db  # noqa: F401  (sets DATABASE_URL first)

import egnyte_wiring  # noqa: E402
import models  # noqa: E402
import timesheet_review as tsr  # noqa: E402
import timesheet_filing as tf  # noqa: E402
from routers import esign  # noqa: E402
from services import egnyte as svc  # noqa: E402

_REAL_PUSH = esign._egnyte_push      # FilingRetryTests stubs it per test
HR_ROOT = "/Shared/#Entities/Greens Test Co/Human Resources"
ERIN = f"{HR_ROOT}/Employees/Erin Test"


def _later(minutes):
    return datetime.now(timezone.utc) + timedelta(minutes=minutes)


class FilingRetryTests(ReviewCase):
    def setUp(self):
        super().setUp()
        self.db.query(models.HrSignEvent).delete()
        self.db.query(models.NexusNotification).delete()
        self.db.commit()
        self._cfg = svc.configured
        svc.configured = lambda: True
        self.pushes = []
        self.ok = False
        esign._egnyte_push = self._push
        # The re-file pass is off here; its own tests put it back.
        self._refile = tf.refile_stuck
        tf.refile_stuck = lambda db, now: ""
        self.addCleanup(setattr, tf, "refile_stuck", self._refile)

    def tearDown(self):
        svc.configured = self._cfg
        super().tearDown()

    def _push(self, db, req, blob):
        self.pushes.append(len(blob))
        return (True, "filed in Egnyte /Shared/HR/Erin Test/Timesheets/x.pdf") if self.ok \
            else (False, "Egnyte copy failed (ReadTimeout)")

    def _signed(self):
        r = self._to_signing()
        rid = r.sign_request_id
        self._sign(self._parties(rid)["employee"])
        self.assertEqual(self._r().status, "completed")
        return rid

    def _events(self, rid):
        self.db.expire_all()
        return [(e.type, e.detail) for e in self.db.query(models.HrSignEvent)
                .filter(models.HrSignEvent.request_id == rid,
                        models.HrSignEvent.type.in_(("archived", "archive_failed", tf.GAVE_UP)))
                .order_by(models.HrSignEvent.seq)]

    def test_retried_after_the_backoff_then_filed(self):
        rid = self._signed()
        self.assertEqual(self._events(rid), [("archive_failed", "Egnyte copy failed (ReadTimeout)")])
        self.assertEqual(tf.process_due(_later(0), self.db), {"filed": 0, "failed": 0, "gave_up": 0})
        self.ok = True
        self.assertEqual(tf.process_due(_later(6), self.db)["filed"], 1)
        self.assertGreater(self.pushes[-1], 1000)              # the sealed PDF itself
        self.assertEqual(self._events(rid)[-1][0], "archived")
        self.assertTrue(self._events(rid)[-1][1].startswith("Retry 1: filed in Egnyte"))
        n = len(self.pushes)
        tf.process_due(_later(500), self.db)                   # filed: never again
        self.assertEqual(len(self.pushes), n)

    def test_gives_up_after_the_last_retry_and_tells_hr_once(self):
        rid = self._signed()
        for minutes in (2, 40, 130):
            self.assertEqual(tf.process_due(_later(minutes), self.db)["failed"], 1)
        self.assertEqual(tf.process_due(_later(400), self.db)["gave_up"], 1)
        self.assertEqual(tf.process_due(_later(900), self.db), {"filed": 0, "failed": 0, "gave_up": 0})
        self.assertEqual([t for t, _d in self._events(rid)],
                         ["archive_failed"] * 4 + [tf.GAVE_UP])
        self.db.expire_all()
        (bell,) = self.db.query(models.NexusNotification).filter_by(recipient=HR).filter(
            models.NexusNotification.ref_id == f"ts_filing:{rid}").all()
        self.assertEqual(bell.title, "Time Sheet Not Filed in Egnyte")
        self.assertIn("keeps trying", bell.body)

    def test_refile_retries_a_given_up_time_sheet_paced(self):
        """Charmi, 11/06/2026: signed Time Sheets that ran out of retries are
        filed again - one per pass, the same envelope again only six hours
        after its last try, nothing once filed. It never ends (12/01/2026),
        and HR's bell closes when it lands."""
        rid = self._signed()
        for minutes in (6, 40, 130, 400):
            tf.process_due(_later(minutes), self.db)
        self.assertEqual(self._events(rid)[-1][0], tf.GAVE_UP)
        tf.refile_stuck = self._refile
        self.addCleanup(setattr, tf, "_production", tf._production)
        tf._production = lambda: True
        n = len(self.pushes)
        # Event times are the real clock: the give-up was "now".
        self.assertEqual(tf.refile_stuck(self.db, _later(30)), "")       # within the hour after give-up
        self.assertEqual(tf.refile_stuck(self.db, _later(90)), "failed")  # hourly (12/02/2026)
        self.assertEqual(self._events(rid)[-1], ("archive_failed", "Refile: Egnyte copy failed (ReadTimeout)"))
        self.assertEqual(tf.refile_stuck(self.db, _later(50)), "")       # paced: event times are the real clock
        self.ok = True
        self.assertEqual(tsr.egnyte_filing(self.db, self._r()), "trying")
        tf.process_due(_later(400), self.db)
        self.assertEqual(tsr.egnyte_filing(self.db, self._r()), "filed")
        self.assertEqual(self.db.query(models.NexusNotification).filter(
            models.NexusNotification.ref_id == f"ts_filing:{rid}",
            models.NexusNotification.actioned == False).count(), 0)  # noqa: E712
        self.assertEqual(len(self.pushes), n + 2)
        self.assertEqual(self._events(rid)[-1][0], "archived")
        self.assertTrue(self._events(rid)[-1][1].startswith("Refile: filed in Egnyte"))
        self.assertEqual(tf.refile_stuck(self.db, _later(900)), "")      # filed: left alone
        self.assertEqual(len(self.pushes), n + 2)

    def test_only_production_keeps_trying(self):
        from unittest import mock
        for site, want in (("greens-nexus-api", True), ("greens-nexus-api-dev", False), ("", False)):
            with mock.patch.dict("os.environ", {"WEBSITE_SITE_NAME": site}):
                self.assertEqual(tf._production(), want, site)

    def test_refile_leaves_one_inside_its_normal_retries(self):
        rid = self._signed()
        tf.refile_stuck = self._refile
        self.assertEqual(tf.refile_stuck(self.db, _later(600)), "")
        self.assertEqual(len(self._events(rid)), 1)

    def test_nothing_while_egnyte_is_not_connected(self):
        rid = self._signed()
        svc.configured = lambda: False
        n = len(self.pushes)
        self.assertEqual(tf.process_due(_later(60), self.db), {"filed": 0, "failed": 0, "gave_up": 0})
        self.assertEqual(len(self.pushes), n)
        self.assertEqual(len(self._events(rid)), 1)

    def test_a_filing_that_never_failed_is_left_alone(self):
        self.ok = True
        rid = self._signed()
        n = len(self.pushes)
        tf.process_due(_later(60), self.db)
        self.assertEqual(len(self.pushes), n)
        self.assertEqual(self._events(rid)[0][0], "archived")


class FolderAndNameTests(ReviewCase):
    """Neil, Oct 20: <Company>/Human Resources/Employees/<Name>/Timesheets &
    Attendance, named for the day the employee signed and the period."""

    def setUp(self):
        super().setUp()
        self.tree = {"/": ["Shared"], "/Shared": ["#Entities"], "/Shared/#Entities": ["Greens Test Co"],
                     "/Shared/#Entities/Greens Test Co": ["Human Resources"],
                     HR_ROOT: ["Contractors", "Employees"], f"{HR_ROOT}/Employees": ["Erin Test"],
                     ERIN: ["Confidential", "Contractor Documents"]}
        self.uploads = []
        self._real = [(svc, "configured", svc.configured), (svc, "create_folder", svc.create_folder),
                      (svc, "upload_file", svc.upload_file),
                      (egnyte_wiring, "_list_children", egnyte_wiring._list_children)]
        svc.configured = lambda: True
        svc.create_folder = lambda path, token=None: {}
        svc.upload_file = lambda path, content, token=None: self.uploads.append(path) or {}
        egnyte_wiring._list_children = lambda parent: self.tree.get(svc.norm(parent or "/"))

    def tearDown(self):
        for obj, name, real in self._real:
            setattr(obj, name, real)
        super().tearDown()

    def _req(self):
        r = self._to_signing()
        req = self.db.get(models.HrSignRequest, r.sign_request_id)
        req.completed_at = "2026-10-20T05:30:00+00:00"
        return req

    def _name(self, req, day="2026-10-20"):
        span = f"{tsr.us_date(self.start)} to {tsr.us_date(self.end)}".replace("/", "-")
        return f"{day} - Erin Test Time Sheet - {span} (signed) - {req.id[:8]}.pdf"

    def test_a_new_person_folder_gets_timesheets_and_attendance(self):
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{ERIN}/Timesheets & Attendance")

    def test_an_existing_timesheets_folder_keeps_being_used(self):
        self.tree[ERIN].append("Timesheets")
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{ERIN}/Timesheets")

    def test_timesheets_and_attendance_wins_when_both_exist(self):
        self.tree[ERIN] += ["Timesheets", "timesheets & attendance"]
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{ERIN}/timesheets & attendance")

    def test_a_numbered_folder_is_the_folder(self):
        # 11/04/2026: Amy Bolanos's "3. Timesheets & Attendance" got a plain twin.
        self.tree[ERIN].append("3. Timesheets & Attendance")
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{ERIN}/3. Timesheets & Attendance")

    def test_the_numbered_folder_wins_over_the_plain_one_made_beside_it(self):
        self.tree[ERIN] += ["Timesheets & Attendance", "3. Timesheets & Attendance"]
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{ERIN}/3. Timesheets & Attendance")

    def _legal(self):
        """Charmi, 12/01/2026: the company's folder carries its legal name."""
        ent = self.db.query(models.HrEntity).filter(models.HrEntity.name == "Greens Test Co").first()
        ent.legal_name = "Mcx Service, Inc."
        self.db.commit()
        hr = "/Shared/#Entities/Mcx Service Inc/Human Resources"
        self.tree = {"/": ["Shared"], "/Shared": ["#Entities"], "/Shared/#Entities": ["Mcx Service Inc"],
                     "/Shared/#Entities/Mcx Service Inc": ["Human Resources"],
                     hr: ["Employees", "Applications"], f"{hr}/Employees": ["Erin Test"],
                     f"{hr}/Applications": []}
        return hr

    def test_the_company_folder_under_its_legal_name(self):
        hr = self._legal()
        self.assertEqual(tsr.egnyte_folder(self.db, self._req()), f"{hr}/Employees/Erin Test/Timesheets & Attendance")

    def test_a_missing_person_folder_is_made_there_not_found_elsewhere(self):
        hr = self._legal()
        self.tree[f"{hr}/Employees"] = []
        self.tree[f"{hr}/Applications"] = ["Erin Test"]
        with svc.patient(1):
            got = tsr.egnyte_folder(self.db, self._req())
        self.assertEqual(got, f"{hr}/Employees/Erin Test/Timesheets & Attendance")

    def test_a_busy_listing_is_not_a_missing_folder(self):
        def busy(path, **k):
            raise svc.EgnyteError("busy", status=429)
        real_list, svc.list_folder = svc.list_folder, busy
        egnyte_wiring._list_children = self._real[3][2]
        try:
            self.assertIsNone(egnyte_wiring._list_children("/Shared"))
            with svc.patient(1), self.assertRaises(svc.EgnyteError):
                egnyte_wiring._list_children("/Shared")
        finally:
            svc.list_folder = real_list

    def test_filing_adds_no_folder_to_one_hr_already_keeps(self):
        """Charmi, 12/01/2026: no "Confidential" beside "6. Internal & Confidential"."""
        made = []
        svc.create_folder = lambda path, token=None: made.append(path) or {}
        self.tree[ERIN] = ["3. Timesheets & Attendance", "6. Internal & Confidential"]
        req = self._req()
        self.assertEqual(tsr.egnyte_folder(self.db, req), f"{ERIN}/3. Timesheets & Attendance")
        self.assertEqual(made, [])
        emp = self.db.query(models.NexusEmployee).filter(models.NexusEmployee.last_name == "Test").first()
        egnyte_wiring.provision_person_folder(emp, self.db, subfolders=True)     # HR's own Create Folder
        # ...adds the missing ones of the six (12/09/2026), never a twin of the two there.
        self.assertEqual(sorted(p.rsplit("/", 1)[1] for p in made),
                         ["1. Employment Documents", "2. Paystubs & Compensation", "4. Performance Reviews",
                          "5. Training & Certificates"])

    def test_the_file_name(self):
        req = self._req()
        name = tsr.egnyte_filename(self.db, req)
        self.assertEqual(name, self._name(req))
        self.assertNotIn("/", name)

    def test_the_signing_day_is_the_employees_own(self):
        for p in self.db.query(models.TimePunch).all():
            p.tz_offset_min = 420                  # Pacific: 05:30 UTC is still the 19th
        req = self._req()
        self.assertEqual(tsr.egnyte_filename(self.db, req), self._name(req, "2026-10-19"))

    def test_filed_there_under_that_name_with_the_path_encoded(self):
        req = self._req()
        ok, note = _REAL_PUSH(self.db, req, b"%PDF-1.4")
        target = f"{ERIN}/Timesheets & Attendance/{self._name(req)}"
        self.assertEqual((ok, self.uploads), (True, [target]))
        self.assertEqual(note, f"filed in Egnyte {target}")
        self.assertIn("/%23Entities/", svc._url_path(target))
        self.assertIn("/Timesheets%20%26%20Attendance/", svc._url_path(target))

    def test_other_envelopes_keep_the_generic_name(self):
        req = self._req()
        req.link_kind, req.egnyte_folder = "", "/Shared/Signed"
        _REAL_PUSH(self.db, req, b"%PDF-1.4")
        (path,) = self.uploads
        self.assertTrue(path.startswith("/Shared/Signed/Time Sheet - Erin Test - "), path)
        self.assertTrue(path.endswith(f" - {req.id[:8]} (signed).pdf"), path)

    def test_my_documents_shows_the_folder_to_the_employee(self):
        self.assertFalse(egnyte_wiring.is_excluded_child("Timesheets & Attendance"))
        self.assertTrue(egnyte_wiring.is_excluded_child("Confidential"))


if __name__ == "__main__":
    unittest.main()


class BusyEgnyteTests(unittest.TestCase):
    """11/06/2026: a busy Egnyte (429) is not a missing HR folder."""

    def _run(self, probe):
        from types import SimpleNamespace
        saved = (egnyte_wiring.resolve_person_folder, egnyte_wiring._person_context, egnyte_wiring.group_for_person,
                 egnyte_wiring.effective, egnyte_wiring._match_path, svc.list_folder, svc.create_folder)
        made = []
        egnyte_wiring.resolve_person_folder = lambda *a, **k: {"folder": ""}
        egnyte_wiring._person_context = lambda emp, db: {"person": "Vicki Hale", "bucket": "Employees", "entity": "Oversite"}
        egnyte_wiring.group_for_person = lambda emp, db: None
        egnyte_wiring.effective = lambda key: ("/Shared/#Entities/{entity}/Human Resources/{bucket}/{person}", "default")
        egnyte_wiring._match_path = lambda path: None          # the listing failed
        svc.list_folder = probe
        svc.create_folder = lambda path: made.append(path)
        try:
            return egnyte_wiring.provision_person_folder(SimpleNamespace(), None), made
        finally:
            (egnyte_wiring.resolve_person_folder, egnyte_wiring._person_context, egnyte_wiring.group_for_person,
             egnyte_wiring.effective, egnyte_wiring._match_path, svc.list_folder, svc.create_folder) = saved

    def test_the_folder_is_there_after_all(self):
        folder, made = self._run(lambda path, **k: {"folders": []})
        self.assertEqual(folder, "/Shared/#Entities/Oversite/Human Resources/Employees/Vicki Hale")
        self.assertEqual(made[0], folder)

    def test_busy_is_egnyte_trouble_not_a_missing_folder(self):
        def busy(path, **k):
            raise svc.EgnyteError("busy", status=429)
        with self.assertRaises(svc.EgnyteError):
            self._run(busy)

    def test_a_404_is_still_a_missing_folder(self):
        def gone(path, **k):
            raise svc.EgnyteError("nope", status=404)
        with self.assertRaises(ValueError):
            self._run(gone)
