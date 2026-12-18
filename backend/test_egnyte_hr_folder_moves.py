"""Where a person's Egnyte folder sits (call with Charmi, Neil and Ankush,
12/18/2026):

- A contractor's folder is <Company>/Human Resources/Contractors/<Name>, an
  employee's Employees/<Name> - Mark Hired By Hand now asks which.
- Employee <-> Contractor on their profile moves the folder across.
- "If the offboarding is complete, it needs to move into inactive": once they
  are Left the folder goes into their bucket's #Inactive, and comes back out
  when they return (status set back, or hired again).
- A folder HR keeps anywhere else is never moved; a move that would land on a
  folder already there is not made and HR is told.

Runs against test_egnyte_new_hire_folders' fake Egnyte, through the real
routes (Mark Hired By Hand, the profile save, the status change) and the
one function Offboard leaves through (apply_status_change).

    python -m pytest test_egnyte_hr_folder_moves.py
"""
import time
import unittest
from unittest import mock

from test_egnyte_new_hire_folders import ENT, SIX, FakeEgnyte, JourneyCase  # noqa: F401  (sets DATABASE_URL first)

import database  # noqa: E402
import egnyte_wiring as ew  # noqa: E402
import models  # noqa: E402
from routers import hr as hr_router  # noqa: E402
from services import egnyte as svc  # noqa: E402

from test_hr_packet_review import HR  # noqa: E402


class MovingEgnyte(FakeEgnyte):
    """The fake with Egnyte's move: the folder, everything in it and its files."""

    def move_item(self, path, destination, token=None):
        src, dest = svc.norm(path), svc.norm(destination)
        if src not in self.folders:
            raise svc.EgnyteError("not found", status=404)
        if dest in self.folders:
            raise svc.EgnyteError("already there", status=409)
        moved = {f for f in self.folders if f == src or f.startswith(src + "/")}
        self.folders = (self.folders - moved) | {dest + f[len(src):] for f in moved}
        self.files = {(dest + p[len(src):] if p.startswith(src + "/") else p): c for p, c in self.files.items()}
        self.add(dest.rsplit("/", 1)[0])
        return {"path": dest, "from": src}


class FolderMoveCase(JourneyCase):
    def setUp(self):
        super().setUp()
        moving = MovingEgnyte()
        moving.folders, moving.files = self.eg.folders, self.eg.files
        self.eg = moving
        for name in ("list_folder", "create_folder", "upload_file", "move_item"):
            p = mock.patch.object(svc, name, getattr(self.eg, name))
            p.start()
            self.addCleanup(p.stop)
        # A busy Egnyte is tried again after minutes; here, at once.
        p = mock.patch.object(ew, "NEW_HIRE_RETRY_SEC", (0.05,))
        p.start()
        self.addCleanup(p.stop)
        self.emps = f"{self.hr}/Employees"
        self.cons = f"{self.hr}/Contractors"

    # ── helpers ──
    def _wait(self, path, gone=None, secs=10.0):
        for _ in range(int(secs / 0.05)):
            if svc.norm(path) in self.eg.folders and (gone is None or svc.norm(gone) not in self.eg.folders):
                return
            time.sleep(0.05)
        self.fail(f"{path} is not there (or {gone} still is): {sorted(self.eg.folders)}")

    def _settle(self, secs=0.6):
        time.sleep(secs)                   # a thread that should do nothing has had its chance

    def _six(self, path):
        for _ in range(100):
            if svc.norm(path) in self.eg.folders and self.eg.kids(path) == SIX:
                return
            time.sleep(0.05)
        self.assertEqual(self.eg.kids(path), SIX)

    def _hire_by_hand(self, worker_type="employee"):
        self.db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "offer"})
        self.db.commit()
        r = self.client.patch("/hr/candidates/cand-1", json={"stage": "hired", "stage_note": "Signed in person",
                                                              "worker_type": worker_type})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        return self.db.query(models.HrCandidate).filter_by(id="cand-1").one().employee_id

    def _emp(self, eid):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter_by(id=eid).one()

    def _status(self, eid, status, last_day="2026-12-31"):
        """The one function Offboard (hr_life_events.apply_separation_now) and
        the status route both leave through."""
        db = database.SessionLocal()
        try:
            row = db.query(models.NexusEmployee).filter_by(id=eid).one()
            hr_router.apply_status_change(db, row, hr_router.StatusChangeIn(status=status, effectiveDate=last_day),
                                          HR)
        finally:
            db.close()

    def _bells(self, title, wait=10.0):
        for _ in range(int(wait / 0.1)):
            db = database.SessionLocal()
            rows = [(n.recipient, n.body) for n in db.query(models.NexusNotification).all() if n.title.startswith(title)]
            db.close()
            if rows:
                return rows
            time.sleep(0.1)
        return []


class HiredByHandTests(FolderMoveCase):
    def test_a_contractor_hired_by_hand_goes_under_contractors(self):
        eid = self._hire_by_hand("contractor")
        self.assertEqual(self._emp(eid).employment_type, "contractor")
        self._six(f"{self.cons}/Jen Doe")
        self.assertEqual(self.eg.kids(self.emps), [])

    def test_an_employee_hired_by_hand_goes_under_employees(self):
        eid = self._hire_by_hand("employee")
        self.assertEqual(self._emp(eid).employment_type, "full_time")
        self._six(f"{self.emps}/Jen Doe")
        self.assertEqual(self.eg.kids(self.cons), [])

    def test_hired_by_hand_must_say_employee_or_contractor(self):
        self.db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "offer"})
        self.db.commit()
        for sent in ({}, {"worker_type": ""}, {"worker_type": "vendor"}):
            r = self.client.patch("/hr/candidates/cand-1", json={"stage": "hired", "stage_note": "Signed in person", **sent})
            self.assertEqual(r.status_code, 400, r.text)
            self.assertIn("Employee or a Contractor", r.json()["detail"])
        self.db.expire_all()
        cand = self.db.query(models.HrCandidate).filter_by(id="cand-1").one()
        self.assertEqual((cand.stage, cand.employee_id or ""), ("offer", ""))


class LeavingTests(FolderMoveCase):
    def _hired_with_a_file(self, worker_type="employee"):
        eid = self._hire_by_hand(worker_type)
        home = f"{self.cons if worker_type == 'contractor' else self.emps}/Jen Doe"
        self._six(home)
        self.eg.files[svc.norm(f"{home}/1. Employment Documents/Offer Letter.pdf")] = b"%PDF"
        return eid, home

    def test_left_moves_their_folder_into_employees_inactive_with_everything_in_it(self):
        eid, home = self._hired_with_a_file()
        self._status(eid, "offboarded")
        gone = f"{self.emps}/#Inactive/Jen Doe"
        self._wait(gone, gone=home)
        self.assertEqual(self.eg.kids(gone), SIX)
        self.assertIn(svc.norm(f"{gone}/1. Employment Documents/Offer Letter.pdf"), self.eg.files)
        self.assertEqual(self.eg.kids(self.emps), ["#Inactive"])

    def test_a_contractor_who_left_goes_into_contractors_inactive(self):
        eid, home = self._hired_with_a_file("contractor")
        self._status(eid, "offboarded")
        self._wait(f"{self.cons}/#Inactive/Jen Doe", gone=home)
        self.assertEqual(self.eg.kids(self.emps), [])

    def test_an_inactive_folder_already_there_is_used_whatever_its_spelling(self):
        eid, home = self._hired_with_a_file()
        self.eg.add(f"{self.emps}/Inactive")
        self._status(eid, "offboarded")
        self._wait(f"{self.emps}/Inactive/Jen Doe", gone=home)
        self.assertEqual(self.eg.kids(self.emps), ["Inactive"])       # no second "#Inactive" beside it

    def test_after_they_left_filing_still_finds_their_folder_in_inactive(self):
        eid, home = self._hired_with_a_file()
        self._status(eid, "offboarded")
        gone = f"{self.emps}/#Inactive/Jen Doe"
        self._wait(gone, gone=home)
        db = database.SessionLocal()
        try:
            emp = db.query(models.NexusEmployee).filter_by(id=eid).one()
            with svc.patient(5):                      # filing (a last Time Sheet, the separation papers)
                self.assertEqual(ew.resolve_person_folder("people.person-folder", emp, db)["folder"], svc.norm(gone))
                self.assertEqual(ew.provision_person_folder(emp, db), svc.norm(gone))
        finally:
            db.close()
        self.assertNotIn(svc.norm(home), self.eg.folders)              # no new folder made under Employees

    def test_back_from_left_their_folder_comes_back_out(self):
        eid, home = self._hired_with_a_file()
        self._status(eid, "offboarded")
        self._wait(f"{self.emps}/#Inactive/Jen Doe", gone=home)
        r = self.client.post(f"/hr/employees/{eid}/status", json={"status": "active", "reason": "Came back"})
        self.assertEqual(r.status_code, 200, r.text)
        self._wait(home, gone=f"{self.emps}/#Inactive/Jen Doe")
        self.assertEqual(self.eg.kids(home), SIX)

    def test_hired_again_as_a_contractor_their_folder_leaves_inactive_for_contractors(self):
        eid, home = self._hired_with_a_file()
        self._status(eid, "offboarded")
        self._wait(f"{self.emps}/#Inactive/Jen Doe", gone=home)
        self.db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "offer", "employee_id": None})
        self.db.commit()
        again = self._hire_by_hand("contractor")
        self.assertEqual(again, eid)                                  # the same record (a rehire)
        self.assertEqual(self._emp(eid).employment_type, "contractor")
        self._wait(f"{self.cons}/Jen Doe", gone=f"{self.emps}/#Inactive/Jen Doe")
        self.assertIn(svc.norm(f"{self.cons}/Jen Doe/1. Employment Documents/Offer Letter.pdf"), self.eg.files)

    def test_inactive_status_is_not_left(self):
        # Inactive (a pause) is not Left: the folder stays where it is.
        eid, home = self._hired_with_a_file()
        r = self.client.post(f"/hr/employees/{eid}/status", json={"status": "inactive", "reason": "Leave of absence"})
        self.assertEqual(r.status_code, 200, r.text)
        self._settle()
        self.assertIn(svc.norm(home), self.eg.folders)


class TypeChangeTests(FolderMoveCase):
    def test_employee_to_contractor_and_back_moves_the_folder(self):
        eid = self._hire_by_hand("employee")
        self._six(f"{self.emps}/Jen Doe")
        r = self.client.patch(f"/hr/employees/{eid}", json={"employment_type": "contractor"})
        self.assertEqual(r.status_code, 200, r.text)
        self._wait(f"{self.cons}/Jen Doe", gone=f"{self.emps}/Jen Doe")
        r = self.client.patch(f"/hr/employees/{eid}", json={"employment_type": "part_time"})
        self.assertEqual(r.status_code, 200, r.text)
        self._wait(f"{self.emps}/Jen Doe", gone=f"{self.cons}/Jen Doe")

    def test_full_time_to_part_time_moves_nothing(self):
        eid = self._hire_by_hand("employee")
        self._six(f"{self.emps}/Jen Doe")
        with mock.patch.object(ew, "place_folder_later") as later:
            r = self.client.patch(f"/hr/employees/{eid}", json={"employment_type": "part_time"})
        self.assertEqual(r.status_code, 200, r.text)
        later.assert_not_called()
        self.assertIn(svc.norm(f"{self.emps}/Jen Doe"), self.eg.folders)


class LeftAloneTests(FolderMoveCase):
    EMAIL = "jen.doe@greens.test"

    def setUp(self):
        super().setUp()
        self.addCleanup(self._unpin)
        self._unpin()

    def _unpin(self):
        db = database.SessionLocal()
        db.query(models.EgnyteWiring).filter_by(scope_id=self.EMAIL).delete()
        db.query(models.NexusEmployee).filter_by(id="e-jen").delete()
        db.commit()
        db.close()
        import cache
        cache.egnyte_wirings.invalidate()

    def _person(self):
        db = database.SessionLocal()
        db.add(models.NexusEmployee(id="e-jen", first_name="Jen", last_name="Doe", company="co-review",
                                    employment_type="full_time", status="active", work_email=self.EMAIL,
                                    personal_email=""))
        db.commit()
        db.close()
        return "e-jen"

    def _pin(self, path):
        db = database.SessionLocal()
        db.add(models.EgnyteWiring(id="w-jen", slot="people.person-folder", scope_id=self.EMAIL, path=path))
        db.commit()
        db.close()
        import cache
        cache.egnyte_wirings.invalidate()

    def _pinned(self):
        db = database.SessionLocal()
        row = db.query(models.EgnyteWiring).filter_by(slot="people.person-folder", scope_id=self.EMAIL).first()
        db.close()
        return row.path if row else None

    def test_a_pinned_folder_in_employees_moves_and_its_pin_follows(self):
        eid = self._person()
        self.eg.add(f"{self.emps}/Jen Doe - 1982")
        self._pin(f"{self.emps}/Jen Doe - 1982")
        self._status(eid, "offboarded")
        want = svc.norm(f"{self.emps}/#Inactive/Jen Doe - 1982")
        self._wait(want, gone=f"{self.emps}/Jen Doe - 1982")
        for _ in range(100):
            if self._pinned() == want:
                break
            time.sleep(0.05)
        self.assertEqual(self._pinned(), want)

    def test_a_folder_hr_keeps_somewhere_else_is_never_moved(self):
        eid = self._person()
        elsewhere = f"{self.hr}/Disciplinaries/Jen Doe"
        self.eg.add(elsewhere)
        self._pin(elsewhere)
        self._status(eid, "offboarded")
        self._settle()
        self.assertIn(svc.norm(elsewhere), self.eg.folders)
        self.assertNotIn(svc.norm(f"{self.emps}/#Inactive"), self.eg.folders)
        self.assertEqual(self._pinned(), elsewhere)

    def test_a_folder_of_that_name_already_in_inactive_is_not_overwritten_and_hr_is_told(self):
        eid = self._person()
        self.eg.add(f"{self.emps}/Jen Doe/1. Employment Documents")
        self.eg.add(f"{self.emps}/#Inactive/Jen Doe/old")
        self._status(eid, "offboarded")
        (to, body), = self._bells("Egnyte Folder Not Moved - Jen Doe")
        self.assertEqual(to, HR)
        self.assertIn("is already there", body)
        self.assertEqual(self.eg.kids(f"{self.emps}/Jen Doe"), ["1. Employment Documents"])   # both untouched
        self.assertEqual(self.eg.kids(f"{self.emps}/#Inactive/Jen Doe"), ["old"])

    def test_someone_else_with_a_longer_name_is_never_moved(self):
        eid = self._person()
        self.eg.add(f"{self.emps}/Jen Doering")          # not Jen Doe's folder
        self._status(eid, "offboarded")
        self._settle()
        self.assertIn(svc.norm(f"{self.emps}/Jen Doering"), self.eg.folders)
        self.assertNotIn(svc.norm(f"{self.emps}/#Inactive"), self.eg.folders)

    def test_with_egnyte_off_nothing_is_tried(self):
        eid = self._person()
        with mock.patch.object(svc, "configured", lambda: False), \
                mock.patch.object(ew, "_place_now") as now:
            self._status(eid, "offboarded")
        now.assert_not_called()


if __name__ == "__main__":
    unittest.main()
