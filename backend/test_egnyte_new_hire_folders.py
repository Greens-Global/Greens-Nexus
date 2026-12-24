"""A new hire's Egnyte folder (Pranshu, 12/09/2026).

    "It will check the company name > employee > Employee name > and in
    employee name folder you should create 6 folders."

Hired (offer signed, or Mark Hired By Hand) -> once the hire is saved, Nexus
makes <Company>/Human Resources/<Employees or Contractors>/<Name> with
1. Employment Documents ... 6. Internal & Confidential, and everything it
files goes into one of those six - never a seventh folder beside them.

Runs against a fake Egnyte that keeps a real folder tree, so every test reads
what would be in Egnyte afterwards. The journey tests drive the real offer,
Nexus Sign and hiring-packet routes (test_hr_offer's fixture).

    python -m pytest test_egnyte_new_hire_folders.py
"""
import re
import time
import types
import unittest
import uuid
from unittest import mock

from test_hr_offer import CAND, HR, OfferCase  # noqa: F401  (sets DATABASE_URL first)

import database  # noqa: E402
import egnyte_wiring as ew  # noqa: E402
import exit_statement  # noqa: E402
import hr_letters  # noqa: E402
import hr_life_events as hle  # noqa: E402
import hr_packet_docs as hpd  # noqa: E402
import models  # noqa: E402
import timesheet_review as tsr  # noqa: E402
from routers import esign  # noqa: E402
from services import egnyte as svc  # noqa: E402

ENT = "/Shared/#Entities"
SIX = ["1. Employment Documents", "2. Paystubs & Compensation", "3. Timesheets & Attendance",
       "4. Performance Reviews", "5. Training & Certificates", "6. Internal & Confidential"]


class FakeEgnyte:
    """Folders and files by path. list_folder answers 404 for a folder that is
    not there, like Egnyte; create_folder and upload_file make the parents."""

    def __init__(self):
        self.folders, self.files, self.busy = {"/"}, {}, False

    def add(self, path):
        p = svc.norm(path)
        while p not in self.folders:
            self.folders.add(p)
            p = p.rsplit("/", 1)[0] or "/"

    def kids(self, path):
        p = svc.norm(path)
        return sorted(f.rsplit("/", 1)[1] for f in self.folders
                      if f != "/" and (f.rsplit("/", 1)[0] or "/") == p)

    def list_folder(self, path="", token=None, count=None, **_k):
        if self.busy:
            raise svc.EgnyteError("busy", status=429)
        p = svc.norm(path)
        if p not in self.folders:
            raise svc.EgnyteError("not found", status=404)
        files = [{"name": f.rsplit("/", 1)[1], "path": f} for f in self.files if f.rsplit("/", 1)[0] == p]
        return {"folders": [{"name": n, "path": f"{p.rstrip('/')}/{n}"} for n in self.kids(p)], "files": files}

    def create_folder(self, path, token=None):
        if self.busy:
            raise svc.EgnyteError("busy", status=429)
        p = svc.norm(path)
        existed = p in self.folders
        self.add(p)
        return {"path": p, "created": not existed, "existed": existed}

    def upload_file(self, path, content, token=None):
        p = svc.norm(path)
        self.add(p.rsplit("/", 1)[0])
        self.files[p] = content
        return {"path": p}


class FolderCase(OfferCase):
    """The offer fixture with Egnyte connected (the fake), and helpers that
    add companies and people."""

    def setUp(self):
        super().setUp()
        self.eg = FakeEgnyte()
        for name, fake in (("configured", lambda: True), ("list_folder", self.eg.list_folder),
                           ("create_folder", self.eg.create_folder), ("upload_file", self.eg.upload_file)):
            p = mock.patch.object(svc, name, fake)
            p.start()
            self.addCleanup(p.stop)

    def company(self, name, legal="", country="US"):
        cid = "co-" + uuid.uuid4().hex[:8]
        db = database.SessionLocal()
        db.add(models.HrEntity(id=cid, name=name, legal_name=legal, country=country))
        db.commit()
        db.close()
        return cid

    def person(self, first, last, company, kind="full_time"):
        db = database.SessionLocal()
        emp = models.NexusEmployee(id="e-" + uuid.uuid4().hex[:8], first_name=first, last_name=last,
                                   company=company, employment_type=kind, status="onboarding",
                                   work_email="", personal_email="")
        db.add(emp)
        db.commit()
        db.refresh(emp)
        db.expunge(emp)
        db.close()
        return emp

    def make(self, emp, **kw):
        db = database.SessionLocal()
        try:
            with svc.patient(5):
                return ew.provision_person_folder(emp, db, **kw)
        finally:
            db.close()


class NewFolderTests(FolderCase):
    def test_an_employee_gets_the_six_under_their_company_employees(self):
        co = self.company("Greens Global")
        self.eg.add(f"{ENT}/Greens Global, Inc/Human Resources/Employees")
        self.eg.add(f"{ENT}/Greens Global, Inc/Human Resources/Contractors")
        got = self.make(self.person("Pranshu", "Pandey", co), new_hire=True)
        self.assertEqual(got, f"{ENT}/Greens Global, Inc/Human Resources/Employees/Pranshu Pandey")
        self.assertEqual(self.eg.kids(got), SIX)

    def test_every_kind_of_employee_goes_under_employees_and_a_contractor_under_contractors(self):
        co = self.company("Oversite Management Inc.")
        hr = f"{ENT}/Oversite Management Inc/Human Resources"
        self.eg.add(f"{hr}/Employees")
        self.eg.add(f"{hr}/Contractors")
        for kind, first in (("full_time", "Fay"), ("part_time", "Pat"), ("intern", "Ian")):
            got = self.make(self.person(first, "Lee", co, kind), new_hire=True)
            self.assertEqual(got, f"{hr}/Employees/{first} Lee")
            self.assertEqual(self.eg.kids(got), SIX)
        got = self.make(self.person("Cole", "Lee", co, "contractor"), new_hire=True)
        self.assertEqual(got, f"{hr}/Contractors/Cole Lee")
        self.assertEqual(self.eg.kids(got), SIX)

    def test_greens_global_is_never_greens_global_india(self):
        # Egnyte lists "Greens Global India, LLC" first: the old match took it.
        co = self.company("Greens Global")
        for c in ("Greens Global India, LLC", "Greens Global, Inc"):
            self.eg.add(f"{ENT}/{c}/Human Resources/Employees")
        got = self.make(self.person("Ana", "Ruiz", co), new_hire=True)
        self.assertTrue(got.startswith(f"{ENT}/Greens Global, Inc/"), got)
        self.assertEqual(self.eg.kids(f"{ENT}/Greens Global India, LLC/Human Resources/Employees"), [])

    def test_an_india_company_with_punctuation_and_a_bracket(self):
        co = self.company("GGCon Pvt. Ltd (India)", legal="GGCon", country="IN")
        self.eg.add(f"{ENT}/GGCon Pvt. Ltd (India)/Human Resources/Contractors")
        got = self.make(self.person("Ravi", "Kumar", co, "contractor"), new_hire=True)
        self.assertEqual(got, f"{ENT}/GGCon Pvt. Ltd (India)/Human Resources/Contractors/Ravi Kumar")
        self.assertEqual(self.eg.kids(got), SIX)

    def test_a_company_filed_under_its_legal_name(self):
        co = self.company("Aarav Construction", legal="MCD Service, Inc.")
        self.eg.add(f"{ENT}/MCD Service Inc/Human Resources/Employees")
        got = self.make(self.person("Bo", "Chen", co), new_hire=True)
        self.assertEqual(got, f"{ENT}/MCD Service Inc/Human Resources/Employees/Bo Chen")

    def test_a_company_with_no_contractors_folder_gets_one(self):
        co = self.company("Greens Storage")
        self.eg.add(f"{ENT}/Greens Storage/Human Resources/Employees")
        got = self.make(self.person("Dev", "Shah", co, "contractor"), new_hire=True)
        self.assertEqual(got, f"{ENT}/Greens Storage/Human Resources/Contractors/Dev Shah")
        self.assertEqual(self.eg.kids(f"{ENT}/Greens Storage/Human Resources"), ["Contractors", "Employees"])

    def test_a_singular_employee_folder_is_the_employees_folder(self):
        co = self.company("SC Medi Center")
        self.eg.add(f"{ENT}/SC Medi Center/Human Resources/Employee")
        got = self.make(self.person("Eve", "Moss", co), new_hire=True)
        self.assertEqual(got, f"{ENT}/SC Medi Center/Human Resources/Employee/Eve Moss")
        self.assertEqual(self.eg.kids(f"{ENT}/SC Medi Center/Human Resources"), ["Employee"])

    def test_no_company_folder_makes_nothing(self):
        co = self.company("Brand New Co")
        self.eg.add(f"{ENT}/Someone Else/Human Resources/Employees")
        before = set(self.eg.folders)
        with self.assertRaises(ValueError) as e:
            self.make(self.person("Al", "Ng", co), new_hire=True)
        self.assertIn("Brand New Co", str(e.exception))
        self.assertEqual(self.eg.folders, before)

    def test_no_human_resources_folder_makes_nothing(self):
        co = self.company("Greens Storage")
        self.eg.add(f"{ENT}/Greens Storage/Accounting")
        before = set(self.eg.folders)
        with self.assertRaises(ValueError):
            self.make(self.person("Al", "Ng", co), new_hire=True)
        self.assertEqual(self.eg.folders, before)

    def test_two_company_folders_that_fit_equally_make_nothing(self):
        co = self.company("Acme")
        self.eg.add(f"{ENT}/Acme West/Human Resources/Employees")
        self.eg.add(f"{ENT}/Acme East/Human Resources/Employees")
        before = set(self.eg.folders)
        with self.assertRaises(ValueError) as e:
            self.make(self.person("Al", "Ng", co), new_hire=True)
        self.assertIn("More than one company folder", str(e.exception))
        self.assertEqual(self.eg.folders, before)

    def test_a_busy_egnyte_is_trouble_not_a_missing_folder(self):
        co = self.company("Greens Storage")
        self.eg.add(f"{ENT}/Greens Storage/Human Resources/Employees")
        self.eg.busy = True
        with self.assertRaises(svc.EgnyteError):
            self.make(self.person("Al", "Ng", co), new_hire=True)
        self.eg.busy = False
        self.assertEqual(self.eg.kids(f"{ENT}/Greens Storage/Human Resources/Employees"), [])


class ExistingFolderTests(FolderCase):
    def setUp(self):
        super().setUp()
        self.co = self.company("Greens Storage")
        self.emps = f"{ENT}/Greens Storage/Human Resources/Employees"
        self.eg.add(self.emps)

    def test_a_folder_hr_already_keeps_gets_nothing_added_by_filing(self):
        mine = f"{self.emps}/Vicky Rao"
        for sub in ("1. Employment Documents", "3. Timesheet & Attendance", "6. Internal & Confidential"):
            self.eg.add(f"{mine}/{sub}")
        before = set(self.eg.folders)
        self.assertEqual(self.make(self.person("Vicky", "Rao", self.co)), mine)
        self.assertEqual(self.eg.folders, before)

    def test_hr_create_folder_adds_only_the_missing_ones(self):
        mine = f"{self.emps}/Vicky Rao"
        for sub in ("1. Employment Documents", "3. Timesheet & Attendance", "Internal & Confidential"):
            self.eg.add(f"{mine}/{sub}")
        self.make(self.person("Vicky", "Rao", self.co), subfolders=True)
        self.assertEqual(self.eg.kids(mine), ["1. Employment Documents", "2. Paystubs & Compensation",
                                              "3. Timesheet & Attendance", "4. Performance Reviews",
                                              "5. Training & Certificates", "Internal & Confidential"])

    def test_a_new_hire_never_takes_a_longer_names_folder(self):
        self.eg.add(f"{self.emps}/Amy Bolanos/1. Employment Documents")
        amy = self.person("Amy", "Bo", self.co)
        got = self.make(amy, new_hire=True)
        self.assertEqual(got, f"{self.emps}/Amy Bo")
        self.assertEqual(self.eg.kids(f"{self.emps}/Amy Bolanos"), ["1. Employment Documents"])
        db = database.SessionLocal()                     # from then on everything finds their own
        self.assertEqual(ew.resolve_person_folder("people.person-folder", amy, db)["folder"], got)
        db.close()

    def test_a_rehire_keeps_their_folder_with_its_note(self):
        self.eg.add(f"{self.emps}/Aarav Mehta - 1982")
        got = self.make(self.person("Aarav", "Mehta", self.co), new_hire=True)
        self.assertEqual(got, f"{self.emps}/Aarav Mehta - 1982")
        self.assertEqual(self.eg.kids(got), [])

    def test_a_new_hire_is_not_filed_in_their_application_folder(self):
        self.eg.add(f"{ENT}/Greens Storage/Human Resources/Applications/Zoe Park")
        got = self.make(self.person("Zoe", "Park", self.co), new_hire=True)
        self.assertEqual(got, f"{self.emps}/Zoe Park")


class SubfolderTests(FolderCase):
    def setUp(self):
        super().setUp()
        self.me = f"{ENT}/X/Human Resources/Employees/Kim Lo"
        self.eg.add(self.me)

    def test_the_standard_spelling_is_made_when_none_is_there(self):
        self.assertEqual(ew.person_subfolder(self.me, "Employment Documents"), f"{self.me}/1. Employment Documents")
        self.assertEqual(self.eg.kids(self.me), ["1. Employment Documents"])

    def test_one_already_there_is_used_whatever_its_number_case_or_plural(self):
        self.eg.add(f"{self.me}/employment document")
        self.eg.add(f"{self.me}/6 - Internal & Confidential")
        self.assertEqual(ew.person_subfolder(self.me, "Employment Documents"), f"{self.me}/employment document")
        self.assertEqual(ew.person_subfolder(self.me, "Internal & Confidential"),
                         f"{self.me}/6 - Internal & Confidential")
        self.assertEqual(len(self.eg.kids(self.me)), 2)

    def test_a_numbered_one_wins_over_a_plain_twin(self):
        self.eg.add(f"{self.me}/Paystubs & Compensation")
        self.eg.add(f"{self.me}/2. Paystubs & Compensation")
        self.assertEqual(ew.person_subfolder(self.me, "Paystubs & Compensation"),
                         f"{self.me}/2. Paystubs & Compensation")

    def test_every_filer_names_one_of_the_six(self):
        six = {ew._plural_blind(s) for s in SIX}
        raw, _src = ew.effective("timesheet.signed-subfolder")
        names = [*hle.DEFAULT_SUBFOLDERS.values(), hr_letters.EGNYTE_SUBFOLDER,
                 *hpd.FEDERAL_SUBFOLDERS.values(), raw.split(",")[0]]
        self.assertEqual([n for n in names if ew._plural_blind(n) not in six], [])
        self.assertEqual([ew._plural_blind(s) for s in ew.person_subfolders()], [ew._plural_blind(s) for s in SIX])

    def test_employees_never_see_internal_and_confidential(self):
        self.assertEqual([s for s in SIX if ew.is_excluded_child(s)], ["6. Internal & Confidential"])


class OtherFilerTests(FolderCase):
    def setUp(self):
        super().setUp()
        self.me = f"{ENT}/Greens Storage/Human Resources/Employees/Lu Wei"
        for s in SIX:
            self.eg.add(f"{self.me}/{s}")
        self.emp = self.person("Lu", "Wei", self.company("Greens Storage"))

    def test_an_exit_statement_goes_in_internal_and_confidential(self):
        db = database.SessionLocal()
        row = types.SimpleNamespace(id="x1", egnyte_path="")
        ok, path = exit_statement.file_to_egnyte(db, row, self.emp, b"%PDF", "Final Pay.pdf")
        db.close()
        self.assertTrue(ok, path)
        self.assertEqual(path, f"{self.me}/6. Internal & Confidential/Final Pay.pdf")
        self.assertEqual(self.eg.kids(self.me), SIX)                 # no "Confidential" beside it

    def test_a_signed_time_sheet_goes_in_timesheets_and_attendance(self):
        db = database.SessionLocal()
        req = types.SimpleNamespace(id="r1", employee_id=self.emp.id)
        self.assertEqual(tsr.egnyte_folder(db, req), f"{self.me}/3. Timesheets & Attendance")
        db.close()
        self.assertEqual(self.eg.kids(self.me), SIX)


class JourneyCase(FolderCase):
    """The fixture's company with its Human Resources folders in Egnyte."""

    def setUp(self):
        super().setUp()
        # The fixture's company is "Greens Test" (legal name "Greens Test, LLC").
        self.hr = f"{ENT}/Greens Test, LLC/Human Resources"
        self.me = f"{self.hr}/Employees/Jen Doe"
        self.eg.add(f"{self.hr}/Employees")
        self.eg.add(f"{self.hr}/Contractors")
        self.eg.add(f"{ENT}/Greens Test India, LLC/Human Resources/Employees")

    def _wait_for_six(self, path):
        for _ in range(100):
            if svc.norm(path) in self.eg.folders and self.eg.kids(path) == SIX:
                return
            time.sleep(0.1)
        self.fail(f"{path} was not made with the six: "
                  f"{self.eg.kids(path) if svc.norm(path) in self.eg.folders else 'no folder'}")

    def _file(self, eid):
        db = database.SessionLocal()
        ev = db.query(models.HrLifeEvent).filter_by(id=eid).one()
        req = db.query(models.HrSignRequest).filter_by(id=ev.sign_request_id).first()
        if req is not None and not req.final_pdf_path:
            req.final_pdf_path = f"sealed/{req.id}.pdf"                # storage is off in the fixture
            db.commit()
        # Storage is off in the fixture: the sealed copy is read from a stand-in.
        with mock.patch.object(esign, "_storage_fetch", lambda bucket, path: types.SimpleNamespace(
                is_success=True, content=b"%PDF-1.4 " + path.encode())):
            hle.run_filing(db, ev)
        db.refresh(ev)
        out = (ev.filing_status, ev.filing_path, ev.filing_error)
        db.close()
        return out

    def no_company_folder(self):
        self.eg.folders = {"/"}
        self.eg.add(f"{ENT}/Someone Else/Human Resources/Employees")


class JourneyTests(JourneyCase):
    """Offer -> signed -> hired -> the folder -> the signed offer and the
    hiring packet filed in it, through the real routes."""

    @mock.patch("hr_packet_docs.FEDERAL_ALWAYS", ())   # signing the W-4 and I-9 is test_federal_forms_packets.py's
    def test_hired_by_signing_the_offer_gets_the_folder_and_both_signatures_land_in_it(self):
        offer = self._offer().json()
        self._send_and_sign(offer["id"])
        self._wait_for_six(self.me)                                  # made right after the hire, by itself
        status, path, err = self._file(offer["id"])
        self.assertEqual(status, "filed", err)
        self.assertTrue(path.startswith(f"{self.me}/1. Employment Documents/"), path)
        self.assertIn("Offer Letter", path)

        packet = self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one()
        _to, _subject, html, _who = self._wait_for_mail()
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", html).group(1)
        r = self.client.post(f"/hr/intake/public/{token}", json={"values": {
            "first_name": "Jen", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
            "answers": {"pan_number": "ABCDE1234F"}}})
        self.assertEqual(r.status_code, 200, r.text)
        ev = self._ev(packet.id)
        self._sign(self._party(ev.sign_request_id, CAND))
        self._sign(self._party(ev.sign_request_id, HR))
        self.assertEqual(self._ev(packet.id).status, "completed")
        status, path, err = self._file(packet.id)
        self.assertEqual(status, "filed", err)
        self.assertTrue(path.startswith(f"{self.me}/1. Employment Documents/"), path)
        self.assertIn("Hiring Packet", path)
        # Exactly the six - no "Hiring Documents", no "Confidential" - both
        # signed copies in Employment Documents, the look-alike company untouched.
        self.assertEqual(self.eg.kids(self.me), SIX)
        self.assertEqual(len([f for f in self.eg.files if f.startswith(f"{self.me}/1. Employment Documents/")]), 2)
        self.assertEqual(self.eg.kids(f"{ENT}/Greens Test India, LLC/Human Resources/Employees"), [])

    def test_filing_alone_makes_the_folder_when_the_hire_could_not(self):
        with mock.patch.object(ew, "folder_after_hire", lambda db, emp, **_k: None):
            offer = self._offer().json()
            self._send_and_sign(offer["id"])
        self.assertNotIn(svc.norm(self.me), self.eg.folders)
        status, path, err = self._file(offer["id"])
        self.assertEqual(status, "filed", err)
        self.assertEqual(self.eg.kids(self.me), SIX)

    def test_hired_by_hand_gets_the_folder_too(self):
        self.db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "offer"})
        self.db.commit()
        r = self.client.patch("/hr/candidates/cand-1", json={"stage": "hired", "stage_note": "Signed in person", "worker_type": "employee"})
        self.assertEqual(r.status_code, 200, r.text)
        self._wait_for_six(self.me)

    def test_with_egnyte_off_a_hire_queues_nothing(self):
        asked = []
        with mock.patch.object(svc, "configured", lambda: False), \
                mock.patch.object(ew, "provision_new_hire", lambda eid: asked.append(eid)):
            offer = self._offer().json()
            self._send_and_sign(offer["id"])
            time.sleep(0.5)
        self.assertEqual(self.db.query(models.HrCandidate).filter_by(id="cand-1").one().stage, "hired")
        self.assertEqual(asked, [])
        self.assertNotIn(svc.norm(self.me), self.eg.folders)


class HrToldTests(JourneyCase):
    """Pranshu, 12/09/2026: "if it fails, there should be a notification to HR
    that the filing has failed for that employee and they need to file the
    documents manually"."""

    def _hire_by_hand(self):
        self.db.query(models.HrCandidate).filter_by(id="cand-1").update({"stage": "offer"})
        self.db.commit()
        r = self.client.patch("/hr/candidates/cand-1", json={"stage": "hired", "stage_note": "Signed in person", "worker_type": "employee"})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        return self.db.query(models.HrCandidate).filter_by(id="cand-1").one().employee_id

    def _bells(self, title, wait=10.0):
        for _ in range(int(wait / 0.1)):
            db = database.SessionLocal()
            rows = [(n.recipient, n.body, n.action) for n in db.query(models.NexusNotification).all()
                    if n.title.startswith(title)]
            db.close()
            if rows:
                return rows
            time.sleep(0.1)
        return []

    def test_hr_is_told_at_once_when_there_is_nowhere_to_make_it(self):
        self.no_company_folder()
        before = set(self.eg.folders)
        eid = self._hire_by_hand()
        (to, body, action), = self._bells("Egnyte Folder Not Made - Jen Doe")
        self.assertEqual(to, HR)                      # the company's HR contact
        self.assertIn("create the company's folder", body)
        self.assertIn("file their hiring documents there by hand", body)
        self.assertIn(f"hr-documents-{eid}", action)  # opens their Documents tab
        self.assertEqual(self.eg.folders, before)     # nothing made anywhere

    def test_a_busy_egnyte_is_tried_again_then_hr_is_told(self):
        tries = []

        def busy(path="", token=None, count=None, **_k):
            tries.append(path)
            raise svc.EgnyteError("busy", status=429)
        with mock.patch.object(ew, "NEW_HIRE_RETRY_SEC", (0.05, 0.05, 0.05)),                 mock.patch.object(svc, "list_folder", busy):
            self._hire_by_hand()
            rows = self._bells("Egnyte Folder Not Made - Jen Doe")
        self.assertEqual([r[0] for r in rows], [HR])
        self.assertIn("Egnyte did not answer", rows[0][1])
        self.assertGreaterEqual(len(tries), 4)        # the first try and three more

    def test_busy_once_then_made_tells_nobody(self):
        state = {"n": 0}
        real = self.eg.list_folder

        def once(path="", token=None, count=None, **k):
            state["n"] += 1
            if state["n"] == 1:
                raise svc.EgnyteError("busy", status=429)
            return real(path, token, count, **k)
        with mock.patch.object(ew, "NEW_HIRE_RETRY_SEC", (0.05, 0.05, 0.05)),                 mock.patch.object(svc, "list_folder", once):
            self._hire_by_hand()
            self._wait_for_six(self.me)
        self.assertEqual(self._bells("Egnyte Folder Not Made", wait=0.5), [])

    def test_a_signed_offer_leaves_it_to_filing_which_tells_hr(self):
        self.no_company_folder()                      # neither the hire nor filing can make it
        offer = self._offer().json()
        self._send_and_sign(offer["id"])
        self.assertEqual(self._bells("Egnyte Folder Not Made", wait=1.0), [])   # no second bell for one problem
        db = database.SessionLocal()
        db.query(models.HrLifeEvent).filter_by(id=offer["id"]).update(
            {"filing_attempts": len(hle.FILING_BACKOFF_MIN) - 1})
        db.commit()
        db.close()
        status, _path, err = self._file(offer["id"])
        self.assertEqual(status, "failed")
        self.assertIn("create the company's folder", err)
        rows = self._bells("Not Filed in Egnyte - Jen Doe")
        self.assertIn(HR, [r[0] for r in rows])
        self.assertTrue(all("File Manually" in r[1] for r in rows))
        self.assertTrue(all("hr-documents-" in r[2] for r in rows))


if __name__ == "__main__":
    unittest.main()
