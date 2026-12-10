"""Certifications on a person's record (hr_certifications.py, Neil 12/10/2026):
a named certificate document, the one filed last under a name replaces the
older ones, and its expiry bell names it and rings the person and their
manager as well as HR.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_hr_certifications.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import hr_certifications as hc  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import reminders  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

HR = "hr.cert.test@greensglobal.com"            # hr:editor
BOSS = "boss.cert.test@greensglobal.com"
MARCUS = "marcus.cert.test@greensglobal.com"
CO = "co-certs"
UTC_TODAY = datetime.now(timezone.utc).date()
IN_14 = (UTC_TODAY + timedelta(days=14)).isoformat()


def _d(id, title="", file_name="card.pdf", created="2026-01-01T00:00:00", employee_id="e1", kind="certificate"):
    return SimpleNamespace(id=id, title=title, file_name=file_name, created_at=created,
                           employee_id=employee_id, kind=kind)


class RuleTests(unittest.TestCase):
    def test_the_one_filed_last_under_a_name_replaces_the_older(self):
        docs = [
            _d("old", "Forklift Operator", created="2025-01-01T00:00:00"),
            _d("new", "  forklift   operator ", created="2026-01-01T00:00:00"),   # case and spaces do not matter
            _d("cpr", "CPR / First Aid", created="2026-02-01T00:00:00"),           # another name: not replaced
            _d("other-person", "Forklift Operator", created="2024-01-01T00:00:00", employee_id="e2"),
            _d("contract", "", kind="contract", created="2027-01-01T00:00:00"),
        ]
        self.assertEqual(hc.replaced_ids(docs), {"old"})

    def test_an_unnamed_one_reads_by_its_file(self):
        self.assertEqual(hc.name_of(_d("x", "", "OSHA 30.pdf")), "OSHA 30.pdf")
        self.assertEqual(hc.replaced_ids([_d("a", "", "scan.pdf"), _d("b", "", "other.pdf", created="2026-05-01")]), set())

    def test_the_words_never_say_certification_twice(self):
        w = hc.reminder_words(_d("x", "CPR Certification"), "Marcus Reyes", 14, "12/24/2026")
        self.assertEqual(w["others"], "Marcus Reyes's CPR Certification expires in 14 days (12/24/2026).")
        w = hc.reminder_words(_d("x", "Forklift Operator"), "Marcus Reyes", 0, "12/10/2026")
        self.assertEqual(w["title"], "Certification Expires Today")
        self.assertEqual(w["own"], "Your Forklift Operator certification expires today. Send HR the renewed card through Ask HR.")

    def test_dates_and_names_are_cleaned(self):
        self.assertEqual(hc.clean_title("  Forklift    Operator "), "Forklift Operator")
        self.assertEqual(len(hc.clean_title("x" * 500)), hc.TITLE_MAX)
        self.assertEqual(hc.clean_date(""), "")
        self.assertEqual(hc.clean_date("2026-12-28"), "2026-12-28")
        self.assertIsNone(hc.clean_date("12/28/2026"))


class _Base(unittest.TestCase):
    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self.db = database.SessionLocal()
        db = self.db
        for m in (models.NexusNotification, models.HrDocument, models.NexusGroupMember, models.NexusGroup,
                  models.HrEntity, models.NexusSetting):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Cert Co", country="US"))
        db.add(models.NexusEmployee(id="e-marcus", work_email=MARCUS, first_name="Marcus", last_name="Reyes",
                                    company=CO, status="active", manager_email=BOSS))
        db.add(models.NexusEmployee(id="e-left", work_email="left.cert.test@greensglobal.com", first_name="Lee",
                                    last_name="Left", company=CO, status="offboarded", manager_email=BOSS))
        db.add(models.NexusGroup(id="g-hr", name="People", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-hr", email=HR))
        db.commit()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        os.environ["NEXUS_DEV_EMAIL"] = HR
        self.client = TestClient(main.app)

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _doc(self, id, emp="e-marcus", kind="certificate", title="", expires="", created="2026-01-01T00:00:00",
             name="card.pdf"):
        self.db.add(models.HrDocument(id=id, employee_id=emp, kind=kind, title=title, file_name=name,
                                      storage_path=f"{emp}/{id}", expires_on=expires, created_at=created))
        self.db.commit()


class RouteTests(_Base):
    def test_the_list_marks_what_was_replaced(self):
        self._doc("old", title="Forklift Operator", created="2025-01-01T00:00:00")
        self._doc("new", title="Forklift Operator", created="2026-01-01T00:00:00")
        rows = {r["id"]: r for r in self.client.get("/hr/employees/e-marcus/documents").json()}
        self.assertTrue(rows["old"]["replaced"])
        self.assertFalse(rows["new"]["replaced"])
        self.assertEqual(rows["new"]["title"], "Forklift Operator")

    def test_a_certification_needs_a_name_and_a_real_date(self):
        files = {"file": ("card.pdf", b"%PDF-1.4", "application/pdf")}
        r = self.client.post("/hr/employees/e-marcus/documents", files=files, data={"kind": "certificate"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("Name the certification", r.text)
        r = self.client.post("/hr/employees/e-marcus/documents", files=files,
                             data={"kind": "certificate", "title": "CPR", "expires_on": "12/28/2026"})
        self.assertEqual(r.status_code, 400)

    def test_hr_names_and_redates_a_certification_and_nothing_else(self):
        self._doc("c1", name="scan_0042.pdf")
        r = self.client.patch("/hr/documents/c1", json={"title": "  OSHA   10 ", "expires_on": "2027-03-01"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["title"], r.json()["expiresOn"]), ("OSHA 10", "2027-03-01"))
        self.assertEqual(self.client.patch("/hr/documents/c1", json={"expires_on": ""}).json()["expiresOn"], "")
        self.assertEqual(self.client.patch("/hr/documents/c1", json={"title": "  "}).status_code, 400)
        self.assertEqual(self.client.patch("/hr/documents/c1", json={"expires_on": "soon"}).status_code, 400)
        self._doc("k1", kind="contract")
        self.assertEqual(self.client.patch("/hr/documents/k1", json={"title": "x"}).status_code, 400)
        self.assertEqual(self.client.patch("/hr/documents/nope", json={"title": "x"}).status_code, 404)


class BellTests(_Base):
    def _bells(self):
        return {n.recipient: n for n in self.db.query(models.NexusNotification).filter_by(type="hr_doc_expiry").all()}

    def test_a_certification_rings_the_person_their_manager_and_hr_once_each(self):
        self._doc("c1", title="Forklift Operator", expires=IN_14)
        reminders.run_daily_scan()
        bells = self._bells()
        self.assertEqual(set(bells), {MARCUS, BOSS, HR})
        self.assertIn("Your Forklift Operator certification expires in 14 days", bells[MARCUS].body)
        self.assertIn("ask-hr:new", bells[MARCUS].action)
        self.assertIn("Marcus Reyes's Forklift Operator certification expires in 14 days", bells[BOSS].body)
        self.assertEqual(bells[HR].title, "Certification Expiring")
        reminders.run_daily_scan()                     # the same day again: nothing new
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(type="hr_doc_expiry").count(), 3)

    def test_a_manager_on_the_hr_team_hears_once(self):
        self.db.query(models.NexusEmployee).filter_by(id="e-marcus").update({"manager_email": HR})
        self.db.commit()
        self._doc("c1", title="CPR", expires=IN_14)
        reminders.run_daily_scan()
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(type="hr_doc_expiry").count(), 2)

    def test_a_replaced_one_or_someone_who_left_never_rings(self):
        self._doc("old", title="CPR", expires=IN_14, created="2025-01-01T00:00:00")
        self._doc("new", title="CPR", expires="", created="2026-01-01T00:00:00")
        self._doc("gone", emp="e-left", title="CPR", expires=IN_14)
        reminders.run_daily_scan()
        self.assertEqual(self._bells(), {})

    def test_any_other_document_still_rings_hr_alone_by_its_file(self):
        self._doc("id1", kind="id", expires=IN_14, name="license.jpg")
        reminders.run_daily_scan()
        bells = self._bells()
        self.assertEqual(set(bells), {HR})
        self.assertIn('document "license.jpg" expires in 14 days', bells[HR].body)


if __name__ == "__main__":
    unittest.main()
