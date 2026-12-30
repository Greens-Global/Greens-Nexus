"""People review (12/29/2026) - the profile save, Add Person and documents, pinned.

- A work email change carries the tier, the Access Groups, the access limits
  and every report's Manager / Backup Manager to the new address.
- A staged account enters and leaves staging through External Users only.
- Add Person makes the profile save's checks: Onboarding or Active only, and
  the same manager rules.
- A Manager / Backup Manager being set is an Active or Onboarding person in
  People, never the person themselves - for every caller.
- A pay-printing contract is deleted only by someone who may open it.
- A paystub, a settlement and a pay-printing contract ask for the fresh
  sign-in when opened.
- Earlier Requests reads a requester's company once, not once a row.
- An uploaded document stores the cleaned expiry date.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_save.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402
from routers import stepup  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, EDITOR, ADA, BEN, CARL, DEE, NEW = (f"super{D}", f"eddie.editor{D}", f"ada{D}", f"ben{D}", f"carl{D}",
                                           f"dee{D}", f"ben.new{D}")
A, B = "co-a", "co-b"


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.NexusAccessScope, models.HrEntity, models.HrSelfRequest, models.HrDocument,
                  models.StepUpSession, models.NexusSetting):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=A, name="Co A", country="US", hr_contact_email=ADA))
        db.add(models.HrEntity(id=B, name="Co B", country="US"))
        for eid, em, co, code in (("e-ada", ADA, A, "GG-001"), ("e-ben", BEN, A, "GG-002"),
                                  ("e-carl", CARL, B, "GG-003"), ("e-ed", EDITOR, A, "GG-004"),
                                  ("e-dee", DEE, A, "GG-005")):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=co, employee_code=code, status="active",
                                        country="US", deleted_at=""))
        db.add(models.NexusRole(email=SUPER, role="owner", display_name="Sue"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-ed", email=EDITOR))
        db.commit()
        db.close()
        self._clear()
        self.as_(SUPER)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def _clear(self):
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _db(self):
        return database.SessionLocal()

    def _add(self, *rows):
        db = self._db()
        for r in rows:
            db.add(r)
        db.commit()
        db.close()
        self._clear()

    def _set(self, eid, **kw):
        db = self._db()
        db.query(models.NexusEmployee).execution_options(include_deleted=True).filter_by(id=eid).update(kw)
        db.commit()
        db.close()

    def _emp(self, eid):
        db = self._db()
        try:
            return (db.query(models.NexusEmployee).execution_options(include_deleted=True)
                    .filter_by(id=eid).one())
        finally:
            db.close()

    def _walls_on(self):
        self._add(models.NexusSetting(key="company_walls", value="on"))


# 1 ── a work email change carries everything over ────────────────────────────
class WorkEmailChange(Base):
    def _ben_holds(self):
        self._add(models.NexusRole(email=BEN, role="manager", display_name="Ben", tier_pinned=True),
                  models.NexusGroup(id="g-ops", name="Ops", allowed_modules="operations:viewer"),
                  models.NexusGroupMember(group_id="g-ops", email=BEN),
                  models.NexusGroupMember(group_id="g-ed", email=BEN),
                  models.NexusAccessScope(id="s-1", email=BEN, module_id="hr", scope_type="entity", scope_id=A))
        self._set("e-dee", manager_email=BEN)
        self._set("e-ada", backup_manager_email=BEN)
        # Someone removed from Nexus comes back as they were - with a manager who still exists.
        self._set("e-carl", manager_email=BEN, deleted_at="2026-12-01T00:00:00+00:00")

    def _rows(self, model, email):
        db = self._db()
        try:
            return db.query(model).filter(model.email == email).all()
        finally:
            db.close()

    def test_the_tier_groups_limits_and_reports_follow_the_new_address(self):
        self._ben_holds()
        self.assertEqual(auth.level_for(BEN, self._db()), auth._LEVELS["manager"])   # cached under the old address
        r = self.client.patch("/hr/employees/e-ben", json={"work_email": NEW.upper()})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([x.role for x in self._rows(models.NexusRole, NEW)], ["manager"])
        self.assertEqual(self._rows(models.NexusRole, BEN), [])
        self.assertEqual(sorted(x.group_id for x in self._rows(models.NexusGroupMember, NEW)), ["g-ed", "g-ops"])
        self.assertEqual(self._rows(models.NexusGroupMember, BEN), [])
        self.assertEqual([x.id for x in self._rows(models.NexusAccessScope, NEW)], ["s-1"])
        self.assertEqual(self._emp("e-dee").manager_email, NEW)
        self.assertEqual(self._emp("e-ada").backup_manager_email, NEW)
        self.assertEqual(self._emp("e-carl").manager_email, NEW)          # the removed person too
        # The caches were cleared: the new address is a Manager at once, the old one nobody.
        db = self._db()
        self.assertEqual(auth.level_for(NEW, db), auth._LEVELS["manager"])
        self.assertEqual(auth.level_for(BEN, db), auth._LEVELS["employee"])
        self.assertGreaterEqual(auth._module_level(NEW, "hr", db), 1)
        db.close()

    def test_a_tier_already_under_the_new_address_keeps_the_higher_one(self):
        for there, held, kept in (("administrator", "manager", "administrator"),
                                  ("employee", "manager", "manager")):
            db = self._db()
            db.query(models.NexusRole).filter(models.NexusRole.email.in_((BEN, NEW))).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.email.in_((BEN, NEW))).delete(
                synchronize_session=False)
            db.commit()
            db.close()
            self._set("e-ben", work_email=BEN)
            self._add(models.NexusRole(email=BEN, role=held), models.NexusRole(email=NEW, role=there),
                      models.NexusGroupMember(group_id="g-ed", email=BEN),
                      models.NexusGroupMember(group_id="g-ed", email=NEW))        # both in one group
            r = self.client.patch("/hr/employees/e-ben", json={"work_email": NEW})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual([x.role for x in self._rows(models.NexusRole, NEW)], [kept], (there, held))
            self.assertEqual(self._rows(models.NexusRole, BEN), [])
            self.assertEqual(len(self._rows(models.NexusGroupMember, NEW)), 1)
            self.assertEqual(self._rows(models.NexusGroupMember, BEN), [])

    def test_an_address_someone_else_still_holds_keeps_its_access(self):
        # A rehire's second record under one address: changing the OTHER
        # record's email must not walk off with the access of the one who works here.
        self._ben_holds()
        self._add(models.NexusEmployee(id="e-ben2", first_name="Ben", last_name="Again", work_email=BEN, company=A,
                                       employee_code="GG-050", status="active", deleted_at=""))
        r = self.client.patch("/hr/employees/e-ben", json={"work_email": NEW})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([x.role for x in self._rows(models.NexusRole, BEN)], ["manager"])
        self.assertEqual(self._rows(models.NexusRole, NEW), [])
        self.assertEqual(self._emp("e-dee").manager_email, BEN)

    def test_a_first_work_email_moves_nothing(self):
        self._set("e-ben", work_email="")
        self._set("e-dee", manager_email="")
        r = self.client.patch("/hr/employees/e-ben", json={"work_email": NEW})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-dee").manager_email, "")


# 2 ── staged leaves staging through one door ─────────────────────────────────
class StagedOneDoor(Base):
    def test_the_profile_save_never_releases_a_staged_account(self):
        self._set("e-dee", status="staged", identity_type="guest")
        r = self.client.patch("/hr/employees/e-dee", json={"status": "active"})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("Release & Send Invite", r.json()["detail"])
        self.assertEqual(self._emp("e-dee").status, "staged")
        # Its other fields still save, the status sent back unchanged.
        r = self.client.patch("/hr/employees/e-dee", json={"status": "staged", "job_title": "Vendor"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-dee").job_title, "Vendor")

    def test_the_profile_save_never_stages_anyone(self):
        r = self.client.patch("/hr/employees/e-ben", json={"status": "staged"})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("External Users", r.json()["detail"])
        self.assertEqual(self._emp("e-ben").status, "active")
        r = self.client.patch("/hr/employees/e-ben", json={"status": "inactive"})   # any other change is as before
        self.assertEqual(r.status_code, 200, r.text)


# 3 + 4 ── Add Person and the manager fields ──────────────────────────────────
class ManagerFields(Base):
    def test_a_manager_is_a_current_person_and_never_themselves(self):
        self._set("e-carl", status="offboarded")
        self._set("e-dee", status="inactive")
        for value, why in ((f"nobody{D}", "not an active person in People"), (CARL, "not an active person in People"),
                           (DEE, "not an active person in People"), (BEN.upper(), "their own manager")):
            r = self.client.patch("/hr/employees/e-ben", json={"manager_email": value})   # a Super Administrator
            self.assertEqual(r.status_code, 400, (value, r.text))
            self.assertIn(why, r.json()["detail"])
        r = self.client.patch("/hr/employees/e-ben", json={"backup_manager_email": BEN})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("their own backup manager", r.json()["detail"])
        self.assertEqual(self._emp("e-ben").manager_email or "", "")

    def test_someone_onboarding_can_be_named_and_the_field_can_be_cleared(self):
        self._set("e-dee", status="onboarding")
        r = self.client.patch("/hr/employees/e-ben", json={"manager_email": DEE, "backup_manager_email": ADA})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.patch("/hr/employees/e-ben", json={"manager_email": "", "backup_manager_email": ""})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-ben").manager_email, "")

    def test_a_manager_who_left_is_not_checked_again_on_an_unrelated_save(self):
        self._set("e-carl", status="offboarded")
        self._set("e-ben", manager_email=CARL)
        r = self.client.patch("/hr/employees/e-ben", json={"manager_email": CARL, "job_title": "Lead"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-ben").job_title, "Lead")

    def test_a_rehired_manager_counts_by_the_record_that_works_here(self):
        self._set("e-dee", status="offboarded")
        self._add(models.NexusEmployee(id="e-dee2", first_name="Dee", last_name="Back", work_email=DEE, company=A,
                                       employee_code="GG-051", status="active", deleted_at=""))
        r = self.client.patch("/hr/employees/e-ben", json={"manager_email": DEE})
        self.assertEqual(r.status_code, 200, r.text)

    def test_add_person_makes_the_same_manager_checks(self):
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "manager_email": f"nobody{D}"})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("not an active person in People", r.json()["detail"])
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "work_email": f"nia{D}",
                                                    "backup_manager_email": f"NIA{D}"})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("their own backup manager", r.json()["detail"])
        self._walls_on()
        self.as_(EDITOR)                                    # People editor, walled to Co A
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "manager_email": CARL})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("outside your People access", r.json()["detail"])
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "manager_email": ADA})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["managerEmail"], ADA)

    def test_add_person_starts_someone_as_onboarding_or_active_only(self):
        for status in ("inactive", "offboarded", "staged"):
            r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "status": status})
            self.assertEqual(r.status_code, 400, (status, r.text))
            self.assertIn("Onboarding or Active", r.json()["detail"])
        for status in ("onboarding", "active"):
            r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A, "status": status})
            self.assertEqual(r.status_code, 200, (status, r.text))
            self.assertEqual(r.json()["status"], status)
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A})   # the form sends none
        self.assertEqual(r.json()["status"], "active")


# 5 + 6 + 13 ── documents ──────────────────────────────────────────────────────
class Documents(Base):
    def setUp(self):
        super().setUp()
        self._add(models.HrDocument(id="d-pay", employee_id="e-ben", kind="contract", file_name="packet.pdf",
                                    storage_path="paper/e-ben/packet.pdf"),      # a paper packet: locked to pay
                  models.HrDocument(id="d-plain", employee_id="e-ben", kind="contract", file_name="nda.pdf",
                                    storage_path="e-ben/nda.pdf"),
                  models.HrDocument(id="d-stub", employee_id="e-ben", kind="paystub", file_name="stub.pdf",
                                    storage_path="e-ben/stub.pdf"),
                  models.HrDocument(id="d-final", employee_id="e-ben", kind="settlement", file_name="final.pdf",
                                    storage_path="e-ben/final.pdf"),
                  models.HrDocument(id="d-id", employee_id="e-ben", kind="id", file_name="id.pdf",
                                    storage_path="e-ben/id.pdf"))
        ok = SimpleNamespace(is_success=True, status_code=200, text="", json=lambda: {"signedURL": "/sign/x"})
        self._patches = [mock.patch.object(hr, "_storage_headers", return_value={}),
                         mock.patch.object(hr.httpx, "post", return_value=ok),
                         mock.patch.object(hr.httpx, "request", return_value=ok)]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        super().tearDown()

    def _doc(self, did):
        db = self._db()
        try:
            return db.query(models.HrDocument).filter_by(id=did).first()
        finally:
            db.close()

    def test_a_pay_printing_contract_is_deleted_only_by_pay_and_benefits(self):
        self.as_(EDITOR)                                    # People editor, no Pay & Benefits
        r = self.client.delete("/hr/documents/d-pay")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("Pay & Benefits", r.json()["detail"])
        self.assertIsNotNone(self._doc("d-pay"))
        self.assertEqual(self.client.get("/hr/documents/d-pay/url").status_code, 403)   # the rule it now matches
        r = self.client.delete("/hr/documents/d-plain")     # a contract with no pay on it: as before
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNone(self._doc("d-plain"))
        self.as_(SUPER)
        r = self.client.delete("/hr/documents/d-pay")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNone(self._doc("d-pay"))

    def _enforced(self):
        real = stepup._sec.get
        return (mock.patch.object(stepup, "SKIP_AUTH", False),
                mock.patch.object(stepup._sec, "get",
                                  side_effect=lambda k, *a: True if k == "stepupEnforce" else real(k, *a)))

    def test_pay_documents_ask_for_the_fresh_sign_in(self):
        a, b = self._enforced()
        with a, b:
            for did in ("d-stub", "d-final", "d-pay"):
                r = self.client.get(f"/hr/documents/{did}/url")
                self.assertEqual(r.status_code, 403, (did, r.text))
                self.assertEqual(r.json()["detail"]["code"], "stepup_required", did)
            for did in ("d-id", "d-plain"):                 # nothing with pay on it: no prompt
                self.assertEqual(self.client.get(f"/hr/documents/{did}/url").status_code, 200, did)
            now = datetime.now(timezone.utc)
            self._add(models.StepUpSession(id="su-1", email=SUPER, method="dev",
                                           granted_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                           expires_at=(now + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")))
            for did in ("d-stub", "d-final", "d-pay"):
                r = self.client.get(f"/hr/documents/{did}/url")
                self.assertEqual(r.status_code, 200, (did, r.text))
                self.assertIn("/sign/x", r.json()["url"])

    def test_with_the_check_switched_off_they_open_as_before(self):
        for did in ("d-stub", "d-final", "d-pay", "d-id"):
            self.assertEqual(self.client.get(f"/hr/documents/{did}/url").status_code, 200, did)

    def test_a_manager_opening_a_direct_reports_paystub_is_asked_too(self):
        mgr = f"max.mgr{D}"
        self._add(models.NexusEmployee(id="e-mgr", first_name="Max", last_name="M", work_email=mgr, company=A,
                                       employee_code="GG-060", status="active", deleted_at=""),
                  models.NexusRole(email=mgr, role="manager"),
                  models.NexusGroupMember(group_id="g-ed", email=mgr))
        self._set("e-ben", manager_email=mgr)
        self.as_(mgr)
        self.assertEqual(self.client.get("/hr/documents/d-stub/url").status_code, 200)
        a, b = self._enforced()
        with a, b:
            r = self.client.get("/hr/documents/d-stub/url")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"]["code"], "stepup_required")

    def test_an_upload_stores_the_cleaned_expiry_date(self):
        r = self.client.post("/hr/employees/e-ben/documents",
                             files={"file": ("visa.pdf", b"%PDF-1.4", "application/pdf")},
                             data={"kind": "id", "expires_on": " 2027-03-01T00:00:00Z "})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["expiresOn"], "2027-03-01")
        self.assertEqual(self._doc(r.json()["id"]).expires_on, "2027-03-01")
        r = self.client.post("/hr/employees/e-ben/documents",
                             files={"file": ("visa.pdf", b"%PDF-1.4", "application/pdf")},
                             data={"kind": "id", "expires_on": "next spring"})
        self.assertEqual(r.status_code, 400, r.text)


# 12 ── Earlier Requests ──────────────────────────────────────────────────────
class EarlierRequests(Base):
    def test_a_requesters_company_is_read_once_not_once_a_row(self):
        now = datetime.now(timezone.utc).isoformat()
        self._add(*[models.HrSelfRequest(id=f"r-{i}", employee_email=BEN if i < 5 else DEE, employee_name="X",
                                         message=f"ask {i}", created_at=now) for i in range(8)])
        seen = []

        def note(conn, cursor, statement, *a):
            s = " ".join(statement.split()).lower()
            if s.startswith("select nexus_employees.company") and "lower(nexus_employees.work_email)" in s:
                seen.append(s)
        event.listen(database.engine, "before_cursor_execute", note)
        try:
            r = self.client.get("/hr/requests")
        finally:
            event.remove(database.engine, "before_cursor_execute", note)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(len(r.json()), 8)
        self.assertEqual(len(seen), 2)                      # Ben and Dee, not eight

    def test_the_memo_keeps_one_answer_a_company(self):
        db = self._db()
        memo, asked = {}, []
        rows = [models.HrSelfRequest(id=f"m-{i}", employee_email=em) for i, em in enumerate((BEN, BEN, CARL, DEE))]
        with mock.patch("hr_access.is_hr_for_company",
                        side_effect=lambda d, u, company: (asked.append(company), company == A)[1]):
            out = [hr._hr_reads_request(db, {"email": SUPER}, r, memo) for r in rows]
        db.close()
        self.assertEqual(out, [True, True, False, True])
        self.assertEqual(asked, [A, B])                     # Ben, Dee: Co A once; Carl: Co B


class PhonesSavedOneWay(Base):
    """One phone standard (Neil, 12/29/2026, phone_format.py) on the People saves."""

    def test_a_save_and_an_add_store_the_standard_form(self):
        r = self.client.patch("/hr/employees/e-ben", json={
            "phone": "7605550142", "office_phone": "949.555.0110 x12",
            "personal": {"emergency": {"name": "Bo", "phone": "760-555-0177"}}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-ben").phone, "+1 (760) 555-0142")
        self.assertEqual(self._emp("e-ben").office_phone, "949.555.0110 x12")      # not plainly a number
        self.assertEqual(self._emp("e-ben").personal["emergency"], {"name": "Bo", "phone": "+1 (760) 555-0177"})
        r = self.client.patch("/hr/employees/e-ben", json={"country": "IN", "phone": "9876543210"})
        self.assertEqual(r.json()["phone"], "+91 98765 43210")
        r = self.client.post("/hr/employees", json={"first_name": "New", "company": A, "phone": "(760) 555-0199"})
        self.assertEqual(r.json()["phone"], "+1 (760) 555-0199")
        self.assertEqual(self.client.patch("/hr/employees/e-ben", json={"phone": ""}).json()["phone"], "")

    def test_a_company_main_phone_too(self):
        r = self.client.patch(f"/hr/entities/{A}", json={"main_phone": "7605550100"})
        self.assertEqual(r.json()["mainPhone"], "+1 (760) 555-0100", r.text)


if __name__ == "__main__":
    unittest.main()
