"""Settings > Hiring & Onboarding > Offboarding Handover (12/05/2026, the
integration pass): the backstop for a leaver's work is a setting, and the
address that used to be written in the code is only its default.

Runs against its own throwaway SQLite database:
    python -m pytest test_hr_handover.py -q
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
import models  # noqa: E402
from routers import hr_handover, task_projects  # noqa: E402

ADMIN = {"email": "admin.hho@greensglobal.com", "role": "owner", "level": 5}
STAFF = {"email": "staff.hho@greensglobal.com", "role": "employee", "level": 1}
PICK = "ops.lead.hho@greensglobal.com"


class OffboardHandover(unittest.TestCase):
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
        for m in (models.NexusEmployee, models.NexusSetting):
            self.db.query(m).delete()
        self.db.commit()
        self.n = 0

    def tearDown(self):
        self.db.close()

    def person(self, email, **kw):
        self.n += 1
        self.db.add(models.NexusEmployee(**{"id": f"hho-{self.n}", "work_email": email, "first_name": "Ops", "last_name": "Lead",
                                            "status": "active", "identity_type": "internal", **kw}))
        self.db.commit()

    def put(self, email, user=ADMIN):
        return hr_handover.put_handover(hr_handover.HandoverIn(email=email), user=user, db=self.db)

    def test_nothing_saved_reads_as_the_default(self):
        got = hr_handover.get_handover(user=ADMIN, db=self.db)
        self.assertEqual((got["email"], got["effective"], got["isDefault"], got["canEdit"]),
                         ("", task_projects.HANDOVER_FALLBACK_EMAIL, True, True))

    def test_a_person_picked_becomes_the_backstop_and_clearing_goes_back(self):
        self.person(PICK)
        got = self.put(PICK.upper())
        self.assertEqual((got["email"], got["effective"], got["effectiveName"], got["isDefault"]),
                         (PICK, PICK, "Ops Lead", False))
        self.assertEqual(task_projects.handover_fallback(self.db), PICK)
        got = self.put("")
        self.assertEqual((got["email"], got["effective"]), ("", task_projects.HANDOVER_FALLBACK_EMAIL))

    def test_only_someone_working_here_can_be_picked(self):
        self.person("left.hho@greensglobal.com", status="offboarded")
        self.person("guest.hho@partner.com", identity_type="external")
        for email in ("nobody.hho@greensglobal.com", "left.hho@greensglobal.com", "guest.hho@partner.com"):
            with self.assertRaises(HTTPException) as cm:
                self.put(email)
            self.assertEqual(cm.exception.status_code, 400, email)
        self.assertEqual(task_projects.handover_fallback(self.db), task_projects.HANDOVER_FALLBACK_EMAIL)

    def test_staff_do_not_change_it(self):
        self.person(PICK)
        with self.assertRaises(HTTPException) as cm:
            self.put(PICK, user=STAFF)
        self.assertEqual(cm.exception.status_code, 403)
        self.assertFalse(hr_handover.get_handover(user=STAFF, db=self.db)["canEdit"])


if __name__ == "__main__":
    unittest.main()
