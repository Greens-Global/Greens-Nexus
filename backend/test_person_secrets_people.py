"""A person's National ID and bank account numbers on the People routes
(Neil, 12/29/2026) - routers/hr.py over person_secrets.py, pinned.

- Every People answer carries the last four only - HR's too.
- A save seals a new number and leaves the one on file alone when the screen
  sends back nothing, the mask or the last four it was shown.
- POST /hr/employees/{id}/reveal is the one way a whole number reaches a
  screen: the People edit grant for the National ID, Pay & Benefits and the
  fresh sign-in for a bank account number, never a manager's team view,
  never through Act As, one audit row a Show.

The numbers below are made up.

    python -m pytest test_person_secrets_people.py
"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import person_secrets as ps  # noqa: E402
from routers import hr, stepup  # noqa: E402

if not hasattr(hr, "reveal_number"):
    # These pin the routes' side of the decision; they run by themselves once
    # routers/hr.py carries the Show route.
    raise unittest.SkipTest("routers/hr.py does not carry POST /hr/employees/{eid}/reveal yet")

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, ADMIN, EDITOR, VIEWER, PAYHR, MGR, ADA, BEN, CY = (
    f"super{D}", f"admin{D}", f"eddie.editor{D}", f"vera.viewer{D}", f"pat.pay{D}", f"max.mgr{D}", f"ada{D}",
    f"ben{D}", f"cy{D}")
A, B = "co-a", "co-b"
SSN, AADHAAR = "123-45-6789", "2345 6789 0123"
ACCOUNT, ACCOUNT2, ACCOUNT3 = "000123456789", "50100200300400", "777700001111"
NEVER = (SSN, AADHAAR, ACCOUNT, ACCOUNT2, ACCOUNT3, "enc:")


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
                  models.HrEntity, models.NexusSetting, models.ActAsSession, models.StepUpSession,
                  models.NexusAccessScope):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=A, name="Co A", country="US"))
        db.add(models.HrEntity(id=B, name="Co B", country="US"))
        people = (("e-super", SUPER, ""), ("e-admin", ADMIN, A), ("e-ed", EDITOR, A), ("e-view", VIEWER, A),
                  ("e-pay", PAYHR, A), ("e-mgr", MGR, A), ("e-cy", CY, B))
        for i, (eid, em, co) in enumerate(people):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=co, employee_code=f"GG-{i:03d}", status="active",
                                        deleted_at="", personal={"nationalId": ps.seal(AADHAAR)} if em == CY else {}))
        # Ada: both numbers sealed, as the one-time pass leaves them.
        db.add(models.NexusEmployee(
            id="e-ada", first_name="Ada", last_name="T", work_email=ADA, company=A, employee_code="GG-100",
            status="active", deleted_at="", manager_email=MGR,
            personal={"dob": "1990-01-31", "nationalId": ps.seal(SSN), "emergency": {"name": "Al", "phone": "555-0199"}},
            compensation={"base": "5200", "currency": "USD"},
            bank=[{"id": "a1", "holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021",
                   "type": "checking", "number": ps.seal(ACCOUNT)},
                  {"id": "a2", "holder": "Ada T", "bankName": "HDFC", "routingOrIfsc": "HDFC0000001",
                   "type": "savings", "number": ps.seal(ACCOUNT2), "source": "direct_deposit"}]))
        # Ben: a row the pass has not reached - plain numbers, an account with no id.
        db.add(models.NexusEmployee(
            id="e-ben", first_name="Ben", last_name="T", work_email=BEN, company=A, employee_code="GG-101",
            status="active", deleted_at="", manager_email=MGR, personal={"nationalId": AADHAAR},
            bank=[{"holder": "Ben T", "bankName": "Chase", "routingOrIfsc": "021000021", "number": ACCOUNT3}]))
        db.add(models.NexusRole(email=SUPER, role="owner", display_name="Sue"))
        db.add(models.NexusRole(email=ADMIN, role="administrator", display_name="Ann"))
        db.add(models.NexusRole(email=MGR, role="manager", display_name="Max"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroup(id="g-view", name="People Viewers", allowed_modules="hr:viewer"))
        db.add(models.NexusGroup(id="g-pay", name="Payroll", allowed_modules="hr:editor,hr_comp:editor"))
        for gid, em in (("g-ed", EDITOR), ("g-ed", MGR), ("g-view", VIEWER), ("g-pay", PAYHR)):
            db.add(models.NexusGroupMember(group_id=gid, email=em))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()
        self.as_(SUPER)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def db(self):
        return database.SessionLocal()

    def stored(self, eid):
        db = self.db()
        try:
            e = db.query(models.NexusEmployee).filter_by(id=eid).one()
            return {"personal": e.personal, "bank": e.bank}
        finally:
            db.close()

    def audits(self, action=None):
        db = self.db()
        try:
            q = db.query(models.AuditLog)
            return (q.filter(models.AuditLog.action == action) if action else q).order_by(models.AuditLog.id).all()
        finally:
            db.close()

    def clean(self, text):
        for never in NEVER:
            self.assertNotIn(never, text)

    def show(self, eid, what, account="", **kw):
        return self.client.post(f"/hr/employees/{eid}/reveal", json={"what": what, "id": account}, **kw)


class WhatAScreenGets(Base):
    def test_hr_gets_the_last_four_only(self):
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        self.assertNotIn('"nationalId"', r.text)
        by = {p["workEmail"]: p for p in r.json()}
        self.assertEqual(by[ADA]["personal"], {"dob": "1990-01-31", "emergency": {"name": "Al", "phone": "555-0199"},
                                               "nationalIdLast4": "6789"})
        self.assertEqual(by[BEN]["personal"]["nationalIdLast4"], "0123")       # one not sealed yet is masked too
        self.assertEqual(by[EDITOR]["personal"], {"nationalIdLast4": ""})      # none on file

    def test_a_manager_gets_neither_the_number_nor_its_last_four(self):
        self.as_(MGR)
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        by = {p["workEmail"]: p for p in r.json()}
        self.assertEqual(by[ADA]["personal"], {"emergency": {"name": "Al", "phone": "555-0199"}})
        self.assertEqual(by[BEN]["personal"], {})

    def test_pay_and_benefits_gets_the_accounts_without_their_numbers(self):
        r = self.client.get("/hr/employees/e-ada/compensation")
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        self.assertEqual(r.json()["bank"], [
            {"id": "a1", "bankName": "Chase", "holder": "Ada T", "routingOrIfsc": "021000021", "type": "checking",
             "numberLast4": "6789"},
            {"id": "a2", "bankName": "HDFC", "holder": "Ada T", "routingOrIfsc": "HDFC0000001", "type": "savings",
             "source": "direct_deposit", "numberLast4": "0400"}])
        ben = self.client.get("/hr/employees/e-ben/compensation").json()["bank"]
        self.assertEqual((ben[0]["numberLast4"], bool(ben[0]["id"])), ("1111", True))
        self.clean(json.dumps(ben))


class Saving(Base):
    def test_a_new_person_s_number_is_sealed(self):
        r = self.client.post("/hr/employees", json={"first_name": "Nia", "company": A,
                                                    "personal": {"nationalId": f" {SSN} ", "dob": "1991-02-03"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        self.assertEqual(r.json()["personal"], {"dob": "1991-02-03", "nationalIdLast4": "6789"})
        kept = self.stored(r.json()["id"])["personal"]
        self.assertTrue(kept["nationalId"].startswith("enc:"))
        self.assertEqual(ps.unseal(kept["nationalId"]), SSN)

    def test_a_new_number_is_sealed_and_the_log_never_has_it(self):
        r = self.client.patch("/hr/employees/e-ada", json={"personal": {"nationalId": AADHAAR}})
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        self.assertEqual(r.json()["personal"]["nationalIdLast4"], "0123")
        kept = self.stored("e-ada")["personal"]
        self.assertTrue(kept["nationalId"].startswith("enc:"))
        self.assertEqual(ps.unseal(kept["nationalId"]), AADHAAR)
        self.assertEqual((kept["dob"], kept["emergency"]["name"]), ("1990-01-31", "Al"))    # the rest is merged
        rows = self.audits("Changed employee fields")
        self.assertEqual(len(rows), 1)
        self.clean(rows[0].details)
        self.assertIn("(hidden)", rows[0].details)
        for never in ("6789", "0123"):
            self.assertNotIn(never, rows[0].details)

    def test_what_the_screen_was_shown_changes_nothing(self):
        before = self.stored("e-ada")["personal"]
        for sent in ({"nationalId": "\u2022\u2022\u2022\u2022 6789"}, {"nationalId": "***-**-6789"},
                     {"nationalIdLast4": "6789"}, {"nationalId": None}, {"nationalId": SSN},
                     {"nationalIdLast4": "0000", "nationalIdLast": "0000"}):
            r = self.client.patch("/hr/employees/e-ada", json={"personal": sent})
            self.assertEqual(r.status_code, 200, (sent, r.text))
            self.assertEqual(self.stored("e-ada")["personal"], before, sent)
        self.assertEqual(self.audits("Changed employee fields"), [])           # nothing changed, nothing logged

    def test_another_field_saved_keeps_the_number(self):
        before = self.stored("e-ada")["personal"]["nationalId"]
        r = self.client.patch("/hr/employees/e-ada", json={"personal": {"maritalStatus": "married",
                                                                         "nationalIdLast4": "6789"}})
        self.assertEqual(r.status_code, 200, r.text)
        kept = self.stored("e-ada")["personal"]
        self.assertEqual((kept["nationalId"], kept["maritalStatus"]), (before, "married"))
        self.assertNotIn("nationalIdLast4", kept)
        self.clean(self.audits("Changed employee fields")[0].details)

    def test_blank_clears_it(self):
        r = self.client.patch("/hr/employees/e-ada", json={"personal": {"nationalId": ""}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.stored("e-ada")["personal"]["nationalId"], "")
        self.assertEqual(r.json()["personal"]["nationalIdLast4"], "")
        self.assertEqual(self.show("e-ada", "nationalId").status_code, 404)

    def test_a_plain_one_on_file_is_sealed_by_the_next_save_of_it(self):
        r = self.client.patch("/hr/employees/e-ben", json={"personal": {"nationalId": AADHAAR}})
        self.assertEqual(r.status_code, 200, r.text)
        kept = self.stored("e-ben")["personal"]["nationalId"]
        self.assertTrue(kept.startswith("enc:"))
        self.assertEqual(ps.unseal(kept), AADHAAR)

    def test_a_manager_never_sets_a_number_they_are_not_shown(self):
        self.as_(MGR)
        before = self.stored("e-ada")["personal"]["nationalId"]
        r = self.client.patch("/hr/employees/e-ada", json={"personal": {"nationalId": "999-99-9999",
                                                                         "emergency": {"name": "Alan"}}})
        if r.status_code == 200:                                               # where a manager may save at all
            kept = self.stored("e-ada")["personal"]
            self.assertEqual((kept["nationalId"], kept["emergency"]["name"]), (before, "Alan"))
        else:
            self.assertEqual(r.status_code, 403, r.text)
            self.assertEqual(self.stored("e-ada")["personal"]["nationalId"], before)

    def test_bank_accounts_keep_their_numbers_unless_a_new_one_is_typed(self):
        before = self.stored("e-ada")["bank"]
        shown = self.client.get("/hr/employees/e-ada/compensation").json()["bank"]
        shown[0]["holder"] = "Ada Lovelace"
        r = self.client.put("/hr/employees/e-ada/compensation", json={"bank": shown})
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        kept = self.stored("e-ada")["bank"]
        self.assertEqual([a["number"] for a in kept], [a["number"] for a in before])       # the sealed forms, as they were
        self.assertEqual((kept[0]["holder"], kept[1]["source"]), ("Ada Lovelace", "direct_deposit"))
        self.assertNotIn("numberLast4", json.dumps(kept))
        self.assertEqual([a["numberLast4"] for a in r.json()["bank"]], ["6789", "0400"])
        # A new number on one, a new account, and the second one left out.
        r = self.client.put("/hr/employees/e-ada/compensation", json={"bank": [
            {"id": "a1", "number": ACCOUNT3}, {"holder": "Ada T", "bankName": "Wells Fargo", "number": ACCOUNT2}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.clean(r.text)
        kept = self.stored("e-ada")["bank"]
        self.assertEqual([ps.unseal(a["number"]) for a in kept], [ACCOUNT3, ACCOUNT2])
        self.assertTrue(all(a["number"].startswith("enc:") for a in kept))
        self.assertEqual((kept[0]["id"], len(kept[1]["id"]), kept[1]["bankName"]), ("a1", 32, "Wells Fargo"))
        self.assertEqual([a["numberLast4"] for a in r.json()["bank"]], ["1111", "0400"])

    def test_a_new_account_with_no_number_is_refused_and_nothing_changes(self):
        before = self.stored("e-ada")
        r = self.client.put("/hr/employees/e-ada/compensation", json={
            "gstin": "29ABCDE1234F1Z5", "bank": [{"id": "a1"}, {"holder": "Ada T", "bankName": "Wells Fargo"}]})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(r.json()["detail"], "Enter the account number.")
        self.assertEqual(self.stored("e-ada"), before)
        db = self.db()
        self.assertNotIn("gstin", db.query(models.NexusEmployee).filter_by(id="e-ada").one().compensation or {})
        db.close()

    def test_an_account_from_before_the_pass_is_matched_by_the_id_it_was_shown_with(self):
        shown = self.client.get("/hr/employees/e-ben/compensation").json()["bank"]
        r = self.client.put("/hr/employees/e-ben/compensation", json={"bank": shown})
        self.assertEqual(r.status_code, 200, r.text)
        kept = self.stored("e-ben")["bank"]
        self.assertEqual((ps.unseal(kept[0]["number"]), len(kept[0]["id"])), (ACCOUNT3, 32))
        self.assertTrue(kept[0]["number"].startswith("enc:"))                  # sealed on the way


class Show(Base):
    def test_the_national_id_once_pressed_and_one_row_for_it(self):
        r = self.show("e-ada", "nationalId")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"value": SSN})
        self.assertEqual(r.headers["cache-control"], "no-store")
        rows = self.audits()
        self.assertEqual([(a.action, a.user_email, a.resource_type, a.resource_id, a.kind) for a in rows],
                         [("Showed a National ID", SUPER, "employee", "e-ada", "view")])
        self.assertEqual(json.loads(rows[0].details), {"employee": ADA})
        blob = " ".join(str(getattr(rows[0], c.name)) for c in models.AuditLog.__table__.columns)
        self.clean(blob)
        self.assertNotIn("6789", blob)
        self.assertEqual(self.show("e-ben", "nationalId").json(), {"value": AADHAAR})       # one not sealed yet

    def test_a_bank_account_number_one_account_a_press(self):
        r = self.show("e-ada", "bank", "a2")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"value": ACCOUNT2})
        self.assertEqual([a.action for a in self.audits()], ["Showed a bank account number"])
        self.clean(" ".join(a.details for a in self.audits()))
        legacy = self.client.get("/hr/employees/e-ben/compensation").json()["bank"][0]["id"]
        self.assertEqual(self.show("e-ben", "bank", legacy).json(), {"value": ACCOUNT3})

    def test_nothing_on_file_is_not_found_and_not_recorded(self):
        for eid, what, account in (("e-ed", "nationalId", ""), ("e-ada", "bank", "nobody"), ("e-ada", "bank", ""),
                                   ("e-ed", "bank", "a1"), ("nobody", "nationalId", "")):
            self.assertEqual(self.show(eid, what, account).status_code, 404, (eid, what))
        self.assertEqual(self.show("e-ada", "pan").status_code, 400)
        self.assertEqual(self.show("e-ada", "").status_code, 400)
        self.assertEqual(self.audits(), [])

    def test_who_may_see_the_national_id(self):
        for who, code in ((EDITOR, 200), (PAYHR, 200), (ADMIN, 200), (VIEWER, 403), (MGR, 403), (ADA, 403)):
            self.as_(who)
            r = self.show("e-ada", "nationalId")
            self.assertEqual(r.status_code, code, (who, r.text))
            if code != 200:
                self.clean(r.text)
        shows = [a for a in self.audits() if a.action == "Showed a National ID"]
        self.assertEqual([a.user_email for a in shows], [EDITOR, PAYHR, ADMIN])

    def test_who_may_see_a_bank_account_number(self):
        for who, code in ((PAYHR, 200), (EDITOR, 403), (ADMIN, 403), (VIEWER, 403), (MGR, 403), (ADA, 403)):
            self.as_(who)
            r = self.show("e-ada", "bank", "a1")
            self.assertEqual(r.status_code, code, (who, r.text))
            if code != 200:
                self.clean(r.text)
        shows = [a for a in self.audits() if a.action == "Showed a bank account number"]
        self.assertEqual([a.user_email for a in shows], [PAYHR])

    def test_someone_outside_the_caller_s_companies_is_not_found(self):
        db = self.db()                                            # this editor's People is Co A only
        db.add(models.NexusAccessScope(id="sc-1", email=EDITOR, module_id="hr", scope_type="entity", scope_id=A))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        self.as_(EDITOR)
        self.assertEqual(self.show("e-ada", "nationalId").status_code, 200)
        r = self.show("e-cy", "nationalId")
        self.assertEqual(r.status_code, 404, r.text)
        self.clean(r.text)
        self.as_(SUPER)
        self.assertEqual(self.show("e-cy", "nationalId").json(), {"value": AADHAAR})

    def test_never_through_act_as(self):
        now = datetime.now(timezone.utc)
        db = self.db()
        db.add(models.ActAsSession(id="act-1", real_email=SUPER, target_email=PAYHR,
                                   started_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                   expires_at=(now + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")))
        db.commit()
        db.close()
        for what, account in (("nationalId", ""), ("bank", "a1")):
            r = self.show("e-ada", what, account, headers={"X-Act-As-Session": "act-1"})
            self.assertEqual(r.status_code, 403, r.text)
            self.assertEqual(r.json()["detail"], "Showing a number is not available while acting as someone.")
        self.assertEqual([a for a in self.audits() if a.action.startswith("Showed")], [])

    def test_a_bank_account_number_asks_for_the_fresh_sign_in(self):
        real = stepup._sec.get
        with mock.patch.object(stepup, "SKIP_AUTH", False), \
                mock.patch.object(stepup._sec, "get",
                                  side_effect=lambda k, *a: True if k == "stepupEnforce" else real(k, *a)):
            r = self.show("e-ada", "bank", "a1")
            self.assertEqual(r.status_code, 403, r.text)
            self.assertEqual(r.json()["detail"]["code"], "stepup_required")
            self.assertEqual(self.show("e-ada", "nationalId").status_code, 200)      # the ID asks for the grant only
            now = datetime.now(timezone.utc)
            db = self.db()
            db.add(models.StepUpSession(id="su-1", email=SUPER, method="dev",
                                        granted_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                        expires_at=(now + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")))
            db.commit()
            db.close()
            self.assertEqual(self.show("e-ada", "bank", "a1").json(), {"value": ACCOUNT})


if __name__ == "__main__":
    unittest.main()
