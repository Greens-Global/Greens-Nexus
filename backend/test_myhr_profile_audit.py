"""My HR self-service profile edits are audited (11/11/2026).

An HR edit to a person's record writes one "Changed employee fields" Audit
Log row with old -> new per field (hr.apply_profile_update, Sep 22). The
employee's own save in My HR (phone, personal email, emergency contact)
wrote none, so a changed phone or emergency contact could not be traced.
It now writes the same row, marked as self-service, and only when
something actually changed.

    python -m pytest test_myhr_profile_audit.py
"""
import json
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

EMP = "erin.emp@greensglobal.com"


class MyHrProfileAuditTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        os.environ["NEXUS_DEV_EMAIL"] = EMP
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.NexusEmployee(id="e1", first_name="Erin", last_name="Emp", work_email=EMP,
                                    phone="555-0100", personal_email="erin@home.com", status="active",
                                    personal={"emergency": {"name": "Sam", "relationship": "Brother", "phone": "555-0199"}},
                                    deleted_at=""))
        db.commit()
        db.close()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _rows(self):
        db = database.SessionLocal()
        try:
            return db.query(models.AuditLog).filter(models.AuditLog.action == "Changed employee fields").all()
        finally:
            db.close()

    def test_a_self_service_change_writes_old_and_new(self):
        r = self.client.put("/myhr/profile", json={"phone": "555-0111", "emergency_phone": "555-0122"})
        self.assertEqual(r.status_code, 200, r.text)
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual((row.user_email, row.resource_type, row.resource_id), (EMP, "employee", "e1"))
        details = json.loads(row.details)
        self.assertEqual(details["changes"], {"phone": ["555-0100", "555-0111"],
                                              "emergency_phone": ["555-0199", "555-0122"]})
        self.assertEqual(details["source"], "My HR (self-service)")

    def test_their_other_numbers(self):
        # Neil, 12/24/2026: a second mobile, a direct line - and one only HR sees.
        mine = [{"kind": "Work Mobile", "number": " +1  (555) 010-0142 "}, {"kind": "Home", "number": "+91 98765 09876", "hrOnly": True},
                {"kind": "WhatsApp", "number": ""}, {"kind": "Pager", "number": "+1 555 010 0142"}]
        r = self.client.put("/myhr/profile", json={"other_phones": mine})
        self.assertEqual(r.status_code, 200, r.text)
        kept = [{"kind": "Work Mobile", "number": "+1 (555) 010-0142", "hrOnly": False},
                {"kind": "Home", "number": "+91 98765 09876", "hrOnly": True}]
        self.assertEqual(r.json()["otherPhones"], kept)          # blank and repeated ones left out
        self.assertEqual(r.json()["phone"], "555-0100")          # the sign-in number is untouched
        self.assertIn("Home +91 98765 09876 (HR Only)", self._rows()[0].details)
        self.assertEqual(self.client.put("/myhr/profile", json={"other_phones": [{"kind": "Home", "number": "call me"}]}).status_code, 400)
        self.assertEqual(self.client.get("/myhr/profile").json()["otherPhones"], kept)

    def test_my_hr_never_carries_the_national_id_and_a_save_keeps_it(self):
        # Neil, 12/29/2026 (person_secrets.py): the ID is kept sealed and stays HR-side - My HR is sent
        # neither the number, its sealed form nor its last four, and the person's own save leaves it be.
        import person_secrets
        for stored in (person_secrets.seal("123-45-6789"), "123-45-6789"):       # sealed, and one not sealed yet
            db = database.SessionLocal()
            e = db.get(models.NexusEmployee, "e1")
            e.personal = {**e.personal, "nationalId": stored, "nationalIdLast": "6789"}
            db.commit()
            db.close()
            r = self.client.get("/myhr/profile")
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(set(r.json()["personal"]), {"emergency"})
            for never in ("123-45-6789", "6789", "enc:", "nationalId"):
                self.assertNotIn(never, r.text)
            r = self.client.put("/myhr/profile", json={"emergency_name": "Sam Emp"})
            self.assertEqual(r.status_code, 200, r.text)
            for never in ("123-45-6789", "6789", "enc:", "nationalId"):
                self.assertNotIn(never, r.text)
            db = database.SessionLocal()
            kept = db.get(models.NexusEmployee, "e1").personal
            logged = " ".join(str(a.details) for a in db.query(models.AuditLog).all())
            db.close()
            self.assertEqual(kept["nationalId"], stored)                          # exactly as it was kept
            self.assertEqual(kept["emergency"]["name"], "Sam Emp")
            for never in ("123-45-6789", "enc:"):
                self.assertNotIn(never, logged)
            self.client.put("/myhr/profile", json={"emergency_name": "Sam"})

    def test_a_save_that_changes_nothing_writes_nothing(self):
        r = self.client.put("/myhr/profile", json={"phone": "555-0100", "emergency_name": "Sam"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._rows(), [])


if __name__ == "__main__":
    unittest.main()
