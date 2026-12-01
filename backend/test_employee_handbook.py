"""Employee Handbook in Workday > My Documents (Neil, 12/02/2026):
"Only California, only employees."

Runs against its own throwaway SQLite database:
    python -m pytest test_employee_handbook.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import employee_handbook as eh  # noqa: E402
import models  # noqa: E402
from routers import hr_handbook, myhr  # noqa: E402

LINK = "https://files.example.com/fl/handbook-folder"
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


if __name__ == "__main__":
    unittest.main()
