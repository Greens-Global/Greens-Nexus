"""Employee Handbook in Workday > My Documents (Neil, 12/02/2026):
"Only California, only employees."

Runs against its own throwaway SQLite database:
    python -m pytest test_employee_handbook.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import egnyte_wiring as wiring  # noqa: E402
import employee_handbook as eh  # noqa: E402
import models  # noqa: E402
from routers import hr_handbook, myhr  # noqa: E402
from services import egnyte as svc  # noqa: E402

LINK = "https://files.example.com/fl/handbook-folder"
FOLDER = "/Shared/Human Resources/Employee Handbook"
ADMIN = {"email": "admin.ehb@greensglobal.com", "role": "owner", "level": 5}
STAFF = {"email": "ca.ehb@greensglobal.com", "role": "employee", "level": 1}


class EmployeeHandbook(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.HrEntity, models.NexusSetting):
            self.db.query(m).delete()
        # A California company, a company with no address, and the India company.
        self.db.add(models.HrEntity(id="ent-ca", name="Greens", country="US", registered_address="1 Main St, San Clemente, CA 92672"))
        self.db.add(models.HrEntity(id="ent-us", name="Elsewhere", country="US", registered_address=""))
        self.db.add(models.HrEntity(id="ent-in", name="Greens India", country="IN", registered_address="Kolkata, West Bengal, India"))
        self.db.commit()
        eh.save(self.db, LINK, ADMIN["email"])
        self.n = 0

    def tearDown(self):
        self.db.close()

    def person(self, **kw):
        self.n += 1
        row = models.NexusEmployee(**{"id": f"ehb-{self.n}", "work_email": f"p{self.n}.ehb@greensglobal.com", "first_name": "P",
                                      "last_name": str(self.n), "status": "active", "company": "ent-ca",
                                      "employment_type": "full_time", "identity_type": "internal", **kw})
        self.db.add(row)
        self.db.commit()
        return row

    def test_a_california_employee_gets_the_link(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA")), LINK)

    def test_a_state_written_in_full_counts(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="california")), LINK)

    def test_part_time_and_interns_are_employees(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA", employment_type="part_time")), LINK)
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA", employment_type="intern")), LINK)

    def test_a_contractor_never_gets_it_wherever_they_are(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA", employment_type="contractor")), "")
        self.assertEqual(eh.link_for(self.db, self.person(country="IN", company="ent-in", employment_type="contractor")), "")

    def test_an_employee_in_another_state_does_not_even_at_a_california_company(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="TX")), "")

    def test_an_employee_in_another_country_does_not(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="IN", company="ent-in", state="West Bengal")), "")
        # No country of their own, a state that is not a US one: never California by the company's address.
        self.assertEqual(eh.link_for(self.db, self.person(country="", state="West Bengal")), "")

    def test_no_state_picked_follows_where_the_person_works(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="")), LINK)       # the company is in California
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="", company="ent-us")), "")   # unknown = not shown

    def test_no_state_picked_reads_the_street_address(self):
        # Pranshu, 12/10/2026: a record with no State, only "P.O. Box 100, Springfield, CA 90000".
        self.assertEqual(eh.link_for(self.db, self.person(country="", state="", company="ent-us",
                                                          street_address="P.O. Box 100, Springfield, CA 90000")), LINK)
        # The address outranks the company's: a Texas address at the California company is not shown.
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="", street_address="500 Congress Ave, Austin, TX 78701")), "")
        # Where they work (here the Office field) still outranks an address, and a State picked decides.
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="", company="ent-us", location="Austin, TX",
                                                          street_address="P.O. Box 100, Springfield, CA 90000")), "")
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="TX", street_address="P.O. Box 100, Springfield, CA 90000")), "")

    def test_a_guest_or_external_is_not_an_employee(self):
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA", identity_type="guest")), "")
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA", identity_type="external")), "")

    def test_no_link_saved_shows_nothing(self):
        eh.save(self.db, "", ADMIN["email"])
        self.assertEqual(eh.link_for(self.db, self.person(country="US", state="CA")), "")

    def test_only_an_https_link_is_kept(self):
        for bad in ("javascript:alert(1)", "http://files.example.com/x", "files.example.com/x", "https://a b.com"):
            with self.assertRaises(eh.HandbookError):
                eh.save(self.db, bad, ADMIN["email"])
        self.assertEqual(eh.url(self.db), LINK)

    def test_my_profile_carries_it_and_settings_is_for_hr(self):
        self.person(country="US", state="CA", work_email=STAFF["email"])
        self.assertEqual(myhr.my_profile(user=STAFF, db=self.db)["handbookUrl"], LINK)
        self.assertEqual(hr_handbook.get_handbook(user=ADMIN, db=self.db), {"url": LINK, "canEdit": True})
        out = hr_handbook.put_handbook(hr_handbook.HandbookIn(url=LINK + "2"), user=ADMIN, db=self.db)
        self.assertEqual(out["url"], LINK + "2")
        with self.assertRaises(HTTPException) as bad:
            hr_handbook.put_handbook(hr_handbook.HandbookIn(url="ftp://x"), user=ADMIN, db=self.db)
        self.assertEqual(bad.exception.status_code, 400)
        with self.assertRaises(HTTPException) as no:
            hr_handbook.put_handbook(hr_handbook.HandbookIn(url=LINK), user=STAFF, db=self.db)
        self.assertEqual(no.exception.status_code, 403)

    # ── The folder form: its files are listed and opened inside Nexus ─────────

    def use_folder(self, value=FOLDER):
        with mock.patch.object(svc, "configured", return_value=True), mock.patch.object(svc, "list_folder", return_value={}):
            return eh.save(self.db, value, ADMIN["email"])

    def test_a_folder_path_is_kept_once_nexus_can_open_it(self):
        self.assertEqual(self.use_folder("/Shared/Human Resources//Employee Handbook/"), FOLDER)
        p = self.person(country="US", state="CA", work_email=STAFF["email"])
        self.assertEqual((eh.folder_for(self.db, p), eh.link_for(self.db, p)), (FOLDER, ""))
        prof = myhr.my_profile(user=STAFF, db=self.db)
        self.assertEqual((prof["handbookFolder"], prof["handbookUrl"]), (True, ""))

    def test_the_folders_address_from_the_egnyte_web_app_is_read_as_its_path(self):
        pasted = "https://greens.egnyte.com/app/index.do#storage/files/1/Shared/Human%20Resources/Employee%20Handbook"
        self.assertEqual(self.use_folder(pasted), FOLDER)

    def test_a_folder_nexus_cannot_open_is_refused(self):
        with mock.patch.object(svc, "configured", return_value=False):
            with self.assertRaises(eh.HandbookError):
                eh.save(self.db, FOLDER, ADMIN["email"])
        with mock.patch.object(svc, "configured", return_value=True), \
                mock.patch.object(svc, "list_folder", side_effect=svc.EgnyteError("no such folder", 404)):
            with self.assertRaises(eh.HandbookError):
                eh.save(self.db, FOLDER, ADMIN["email"])
        with self.assertRaises(eh.HandbookError):
            self.use_folder("/Shared/Human Resources/../Finance")
        self.assertEqual(eh.url(self.db), LINK)

    def test_the_files_are_listed_for_a_california_employee_only(self):
        self.use_folder()
        groups = {"rootFiles": [{"name": "Employee Handbook.pdf", "path": FOLDER + "/Employee Handbook.pdf", "size": 2048}],
                  "folders": [{"name": "Forms", "files": [{"name": "Acknowledgment.pdf", "path": FOLDER + "/Forms/Acknowledgment.pdf"}]}]}
        self.person(country="US", state="CA", work_email=STAFF["email"])
        texan = self.person(country="US", state="TX")
        contractor = self.person(country="US", state="CA", employment_type="contractor")
        with mock.patch.object(wiring, "list_person_document_groups", return_value=groups) as listed:
            out = myhr.my_handbook(user=STAFF, db=self.db)
            self.assertEqual([f["name"] for f in out["files"]], ["Employee Handbook.pdf", "Acknowledgment.pdf"])
            self.assertTrue(out["available"])
            listed.assert_called_once_with(FOLDER)
            self.assertEqual(eh.files_for(self.db, texan), [])
            self.assertEqual(eh.files_for(self.db, contractor), [])
            listed.assert_called_once()                      # nobody else's visit reaches Egnyte
        with mock.patch.object(wiring, "list_person_document_groups", return_value=None):
            self.assertEqual(myhr.my_handbook(user=STAFF, db=self.db), {"available": False, "files": []})

    def test_only_a_file_inside_the_folder_opens_and_only_for_them(self):
        self.use_folder()
        inside = FOLDER + "/Employee Handbook.pdf"
        ca = self.person(country="US", state="CA", work_email=STAFF["email"])
        texan = self.person(country="US", state="TX", work_email="tx.ehb@greensglobal.com")
        self.assertTrue(eh.may_read(self.db, ca, inside))
        for outside in ("/Shared/Human Resources/Employees/Bo Chen/Offer.pdf", FOLDER + "/../Employees/Bo Chen/Offer.pdf",
                        FOLDER, FOLDER + " Old/Handbook.pdf"):
            self.assertFalse(eh.may_read(self.db, ca, outside), outside)
        self.assertFalse(eh.may_read(self.db, texan, inside))
        with mock.patch.object(svc, "configured", return_value=True), \
                mock.patch.object(svc, "read_file", return_value=b"%PDF-1.4") as read, \
                mock.patch.object(wiring, "resolve_person_folder", return_value={"folder": ""}):
            got = myhr.my_egnyte_document_file(path=inside, inline=True, user=STAFF, db=self.db)
            self.assertEqual((got.body, got.media_type), (b"%PDF-1.4", "application/pdf"))
            with self.assertRaises(HTTPException) as no:
                myhr.my_egnyte_document_file(path=inside, inline=True, user={"email": "tx.ehb@greensglobal.com"}, db=self.db)
            self.assertEqual(no.exception.status_code, 403)
            read.assert_called_once()


if __name__ == "__main__":
    unittest.main()
