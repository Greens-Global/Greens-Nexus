"""People review - Neil's decisions of 12/29/2026, pinned.

- Account Type is an Administrator's to change, a Super Administrator's when
  the person is an Administrator or a Super Administrator, nobody changes
  their own, and Internal is for a company address. A workflow cannot change
  it around that.
- Pay and a Microsoft account are not opened through Act As.
- The directory sync lists; it does not link or delete.
- A manager's copy of a person keeps the emergency contact and drops the
  rest of the personal record, the personal email, HR's notes and the
  reasons in the status history - and their save cannot blank what they no
  longer see.
- Remove From Nexus ends the person's sessions; Restore lets them back in at
  once.
- Provision moves pay and access with the address.
- The Microsoft sign-in, the directory read and the hr-docs storage failures
  answer 424 with their words.

Graph and storage are replaced by recorders - nothing leaves the machine.
Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_decisions.py -q
"""
import os
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402
import bff_session  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import m365_link  # noqa: E402
import m365_profile_sync  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402
from workflows.packs import hr as hr_pack  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, ADMIN, ADMIN2, EDITOR, PAYHR, MGR, ADA, BEN = (f"super{D}", f"admin{D}", f"admin2{D}", f"eddie.editor{D}",
                                                      f"pat.pay{D}", f"max.mgr{D}", f"ada{D}", f"ben{D}")
GUS = "gus@gmail.com"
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
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.NexusAccessScope, models.HrEntity, models.HrDocument, models.HrSelfRequest,
                  models.HrRemovedIdentity, models.HrProvisionStep, models.HrProvisionRun, models.ActAsSession,
                  models.ServerSession, models.PayrollRate, models.NexusSetting):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=A, name="Co A", country="US", hr_contact_email=PAYHR, domains="partnerco.com"))
        db.add(models.HrEntity(id=B, name="Co B", country="US"))
        people = (("e-super", SUPER, ""), ("e-admin", ADMIN, A), ("e-admin2", ADMIN2, A), ("e-ed", EDITOR, A),
                  ("e-pay", PAYHR, A), ("e-mgr", MGR, A), ("e-ada", ADA, A), ("e-ben", BEN, A))
        for i, (eid, em, co) in enumerate(people):
            db.add(models.NexusEmployee(
                id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T", work_email=em, company=co,
                employee_code=f"GG-{i:03d}", status="active", identity_type="internal", deleted_at="",
                manager_email=MGR if em in (ADA, BEN) else ""))
        db.add(models.NexusEmployee(id="e-gus", first_name="Gus", last_name="Guest", work_email=GUS, company=A,
                                    employee_code="GG-099", status="active", identity_type="guest", deleted_at=""))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=ADMIN, role="administrator"))
        db.add(models.NexusRole(email=ADMIN2, role="administrator"))
        db.add(models.NexusRole(email=MGR, role="manager"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroup(id="g-pay", name="People And Pay", allowed_modules="hr:editor,hr_comp:editor"))
        for gid, em in (("g-ed", EDITOR), ("g-ed", MGR), ("g-pay", PAYHR)):
            db.add(models.NexusGroupMember(group_id=gid, email=em))
        db.commit()
        db.close()
        self._clear()
        self._patches = []
        self.headers = {}
        self.as_(SUPER)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self._clear()

    def _clear(self):
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()
        auth._ext_cache.clear()
        act_as._session_cache.clear()

    def patch(self, obj, name, value):
        p = mock.patch.object(obj, name, value)
        p.start()
        self._patches.append(p)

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
            return db.query(models.NexusEmployee).execution_options(include_deleted=True).filter_by(id=eid).one()
        finally:
            db.close()

    def _storage_ok(self):
        ok = SimpleNamespace(is_success=True, status_code=200, text="", json=lambda: {"signedURL": "/sign/x"})
        self.patch(hr, "_storage_headers", lambda: {})
        self.patch(hr.httpx, "post", mock.Mock(return_value=ok))
        self.patch(hr.httpx, "request", mock.Mock(return_value=ok))


# 1 ── Account Type ────────────────────────────────────────────────────────────
class AccountType(Base):
    def _change(self, eid, to="guest", **more):
        return self.client.patch(f"/hr/employees/{eid}", json={"identity_type": to, **more})

    def test_only_an_administrator_changes_it(self):
        self.as_(EDITOR)                                    # a People editor on the Employee tier
        r = self._change("e-ben")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], "Only an Administrator changes Account Type.")
        self.assertEqual(self._emp("e-ben").identity_type, "internal")
        # Sent back unchanged with another field, the save goes through.
        r = self.client.patch("/hr/employees/e-ben", json={"identity_type": "internal", "job_title": "Lead"})
        self.assertEqual(r.status_code, 200, r.text)
        self.as_(ADMIN)
        r = self._change("e-ben")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-ben").identity_type, "guest")

    def test_an_administrators_is_a_super_administrators_and_nobody_changes_their_own(self):
        self.as_(ADMIN)
        r = self._change("e-admin2")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("Only a Super Administrator can change the Account Type of", r.json()["detail"])
        r = self._change("e-admin")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("your own record", r.json()["detail"])
        self.as_(SUPER)
        r = self._change("e-super")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("your own record", r.json()["detail"])
        r = self._change("e-admin2")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-admin2").identity_type, "guest")

    def test_internal_is_for_a_company_address(self):
        r = self._change("e-gus", "internal")               # gus@gmail.com
        self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(r.json()["detail"], "Internal is for a company address - this person's work email is "
                                             "outside the company's domains.")
        self.assertEqual(self._emp("e-gus").identity_type, "guest")
        self.assertEqual(self._change("e-gus", "external").status_code, 200)       # between the outside kinds: fine
        # The address corrected in the same save, to a domain a company carries in Settings.
        r = self._change("e-gus", "internal", work_email="gus@partnerco.com")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._emp("e-gus").identity_type, "internal")
        # No work email yet: allowed.
        self._set("e-gus", identity_type="guest", work_email="")
        self.assertEqual(self._change("e-gus", "internal").status_code, 200)

    def test_a_workflow_cannot_change_it(self):
        self.assertNotIn("identity_type", hr_pack.PERSON_FIELD_LABELS)             # never offered
        with self.assertRaises(ValueError):
            hr_pack._person_field({"field": "identity_type"})
        db = self._db()
        row = db.query(models.NexusEmployee).filter_by(id="e-ben").one()
        for user in ({}, {"email": EDITOR, "role": "employee", "level": 1}):       # run as Nexus; as its owner
            with self.assertRaises(HTTPException) as e:
                hr.apply_profile_update(db, row, {"identity_type": "guest"}, user, scope=None, source="Workflow: X")
            self.assertEqual((e.exception.status_code, e.exception.detail),
                             (403, "Only an Administrator changes Account Type."))
            db.rollback()
        db.close()
        self.assertEqual(self._emp("e-ben").identity_type, "internal")

    def test_add_person_still_adds_a_guest(self):
        self.as_(EDITOR)
        r = self.client.post("/hr/employees", json={"first_name": "Gil", "company": A, "identity_type": "guest"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["identityType"], "guest")


# 2 ── Act As ──────────────────────────────────────────────────────────────────
class ActAs(Base):
    def setUp(self):
        super().setUp()
        self._storage_ok()
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(m365_link, "lookup", lambda token, addr: [])
        self._add(models.HrDocument(id="d-stub", employee_id="e-ben", kind="paystub", file_name="stub.pdf",
                                    storage_path="e-ben/stub.pdf"),
                  models.HrDocument(id="d-final", employee_id="e-ben", kind="settlement", file_name="final.pdf",
                                    storage_path="e-ben/final.pdf"),
                  models.HrDocument(id="d-pay", employee_id="e-ben", kind="contract", file_name="packet.pdf",
                                    storage_path="paper/e-ben/packet.pdf"),
                  models.HrDocument(id="d-id", employee_id="e-ben", kind="id", file_name="id.pdf",
                                    storage_path="e-ben/id.pdf"),
                  models.HrDocument(id="d-id2", employee_id="e-ben", kind="id", file_name="id2.pdf",
                                    storage_path="e-ben/id2.pdf"))
        # The Super Administrator acting as Pat, who holds People and Pay & Benefits.
        now = datetime.now(timezone.utc)
        self._add(models.ActAsSession(id="act-1", real_email=SUPER, target_email=PAYHR,
                                      started_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                      expires_at=(now + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")))
        self.acting = {"X-Act-As-Session": "act-1"}

    def _refused(self, r, what):
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], f"{what} is not available while acting as someone.")

    def test_pay_is_not_opened_through_act_as(self):
        stub = {"file": ("stub.pdf", b"%PDF-1.4", "application/pdf")}
        self._refused(self.client.get("/hr/employees/e-ben/paystubs", headers=self.acting), "Pay")
        self._refused(self.client.post("/hr/employees/e-ben/paystubs", headers=self.acting, files=stub), "Pay")
        for did in ("d-stub", "d-final", "d-pay"):
            self._refused(self.client.get(f"/hr/documents/{did}/url", headers=self.acting), "Pay")
            self._refused(self.client.delete(f"/hr/documents/{did}", headers=self.acting), "Pay")
        db = self._db()
        self.assertEqual(db.query(models.HrDocument).count(), 5)                    # nothing was deleted
        db.close()
        # The other documents and profile routes still work through Act As.
        self.assertEqual(self.client.get("/hr/documents/d-id/url", headers=self.acting).status_code, 200)
        self.assertEqual(self.client.delete("/hr/documents/d-id2", headers=self.acting).status_code, 200)
        self.assertEqual(self.client.patch("/hr/employees/e-ben", headers=self.acting,
                                           json={"job_title": "Lead"}).status_code, 200)

    def test_the_same_person_signed_in_as_themselves_opens_pay(self):
        self.as_(PAYHR)
        self.assertEqual(self.client.get("/hr/employees/e-ben/paystubs").status_code, 200)
        for did in ("d-stub", "d-final", "d-pay"):
            self.assertEqual(self.client.get(f"/hr/documents/{did}/url").status_code, 200, did)
        self.assertEqual(self.client.delete("/hr/documents/d-stub").status_code, 200)

    def test_a_microsoft_account_is_not_made_or_linked_through_act_as(self):
        self._set("e-ben", m365_id="")
        self._refused(self.client.post("/hr/employees/e-ben/provision", headers=self.acting,
                                       json={"work_email": BEN}), "Provision")
        self._refused(self.client.post("/hr/employees/e-ben/link-m365", headers=self.acting, json={}),
                      "Linking a Microsoft account")
        self.assertEqual(hr.httpx.post.call_count, 0)                               # Microsoft was never asked
        db = self._db()
        self.assertEqual(db.query(models.HrProvisionRun).count(), 0)
        db.close()


# 3 ── the directory sync lists; it does not link or delete ───────────────────
def _acct(gid, addr, first="", last="", display=None, **kw):
    return {"id": gid, "mail": addr, "userPrincipalName": addr, "givenName": first, "surname": last,
            "displayName": display if display is not None else f"{first} {last}".strip(),
            "accountEnabled": True, "mobilePhone": "555-0100", "jobTitle": "From Microsoft", **kw}


class DirectorySync(Base):
    def setUp(self):
        super().setUp()
        self.patch(hr, "_graph_token", lambda: "tok")
        self._set("e-ada", m365_id="G-ADA", phone="")                  # linked: backfilled as before
        self._set("e-admin", status="offboarded")                      # someone who left, never linked
        self._add(models.NexusEmployee(id="e-twin1", first_name="Tia", last_name="Twin", work_email=f"twin{D}",
                                       company=A, status="active", deleted_at=""),
                  models.NexusEmployee(id="e-twin2", first_name="Tom", last_name="Twin", work_email=f"twin{D}",
                                       company=A, status="active", deleted_at=""),
                  models.NexusEmployee(id="e-two", first_name="Uma", last_name="Two", work_email=f"uma{D}",
                                       company=A, status="active", deleted_at=""),
                  models.NexusEmployee(id="e-guest", first_name="Gia", last_name="Guest", work_email=f"gia{D}",
                                       company=A, status="active", identity_type="guest", deleted_at=""),
                  # Rows an earlier sync brought in that are not people.
                  models.NexusEmployee(id="e-desk", first_name="Front", last_name="Desk", work_email=f"desk{D}",
                                       company=A, status="active", m365_id="G-DESK", deleted_at=""),
                  models.NexusEmployee(id="e-box", first_name="Accounts", last_name="", work_email=f"ap{D}",
                                       company=A, status="active", m365_id="G-BOX", deleted_at=""),
                  models.NexusEmployee(id="e-old", first_name="#Inactive", last_name="Old Import",
                                       work_email=f"old{D}", company=A, status="active", m365_id="G-OLD",
                                       deleted_at=""))
        self.directory = [
            _acct("G-ADA", ADA, "Ada", "T"),
            _acct("G-BEN", BEN, "Ben", "T"),                           # Ben: not linked, one record, one account
            _acct("G-ADMIN", ADMIN, "Admin", "T"),                     # left
            _acct("G-TWIN", f"twin{D}", "Tia", "Twin"),                # two live records share the address
            _acct("G-UMA1", f"uma{D}", "Uma", "Two"), _acct("G-UMA2", f"uma{D}", "Uma", "Other"),   # two accounts
            _acct("G-GIA", f"gia{D}", "Gia", "Guest"),                 # a guest record
            _acct("G-NEW", f"nia.new{D}", "Nia", "New"),               # nobody in People yet
            _acct("G-DESK", f"desk{D}", "Front", "Desk", display="Front Desk Valley"),
            _acct("G-BOX", f"ap{D}", display="Accounts Payable"),
            _acct("G-OLD", f"old{D}", "Olga", "Old"),
        ]
        self.patch(hr, "_graph_directory", lambda token: list(self.directory))

    def _pull(self):
        db = self._db()
        try:
            return hr._pull_from_m365(db, SUPER)
        finally:
            db.close()

    def test_it_names_who_can_be_linked_and_links_nobody(self):
        before = self._emp("e-ben")
        out = self._pull()
        self.assertEqual(out["linked"], 0)
        self.assertEqual(out["canLink"], [{"id": "e-ben", "name": "Ben T", "workEmail": BEN}])
        after = self._emp("e-ben")
        self.assertEqual(after.m365_id or "", "")
        # Nothing on the record moved: no phone or title from Microsoft, no new time.
        self.assertEqual((after.phone, after.job_title, after.updated_at),
                         (before.phone, before.job_title, before.updated_at))
        for eid in ("e-admin", "e-twin1", "e-twin2", "e-two", "e-guest"):
            self.assertEqual(self._emp(eid).m365_id or "", "", eid)

    def test_a_linked_record_is_still_backfilled_and_a_new_account_still_added(self):
        out = self._pull()
        self.assertEqual((out["created"], out["updated"]), (1, 1))
        self.assertEqual(self._emp("e-ada").phone, "555-0100")
        db = self._db()
        nia = db.query(models.NexusEmployee).filter_by(work_email=f"nia.new{D}").one()
        db.close()
        self.assertEqual((nia.m365_id, nia.first_name), ("G-NEW", "Nia"))

    def test_it_names_what_is_not_a_person_and_deletes_nothing(self):
        out = self._pull()
        self.assertEqual(out["removed"], [])
        self.assertEqual(out["notPeople"], [
            {"id": "e-old", "name": "#Inactive Old Import", "workEmail": f"old{D}",
             "why": 'its name is marked "#Inactive"'},
            {"id": "e-box", "name": "Accounts", "workEmail": f"ap{D}",
             "why": "no first or last name in Microsoft 365"},
            {"id": "e-desk", "name": "Front Desk", "workEmail": f"desk{D}", "why": "its name says front desk"},
        ])
        for eid, gid in (("e-desk", "G-DESK"), ("e-box", "G-BOX"), ("e-old", "G-OLD")):
            row = self._emp(eid)                                        # still there, still linked, not removed
            self.assertEqual((row.m365_id, row.deleted_at or ""), (gid, ""), eid)

    def test_the_route_and_a_second_run_say_the_same(self):
        first = self.client.post("/hr/employees/sync-m365")
        self.assertEqual(first.status_code, 200, first.text)
        again = self.client.post("/hr/employees/sync-m365").json()
        for key in ("canLink", "notPeople", "linked", "removed"):
            self.assertEqual(first.json()[key], again[key], key)
        self.assertEqual([p["id"] for p in again["canLink"]], ["e-ben"])
        self.assertEqual(again["created"], 0)                           # Nia was added once

    def test_the_reason_agrees_with_the_test_that_matched(self):
        cases = [_acct("1", "a@x", "Ann", "Lee"), _acct("2", "b@x", display="Site Mailbox"),
                 _acct("3", "c@x", "Conf", "Room", display="Conference Room 2"),
                 _acct("4", "d@x", "Lee", "Ver", display="Z #Inactive Lee Ver"),
                 _acct("5", "e@x", "Shared", "Inbox", display="Shared Inbox")]
        for g in cases:
            self.assertEqual(bool(hr._non_person_why(g)), hr._is_non_person(g), g["displayName"])
        self.assertEqual([hr._non_person_why(g) for g in cases],
                         ["", "no first or last name in Microsoft 365", "its name says conference room",
                          'its name is marked "#Inactive" in Microsoft 365', "its name says shared"])


# 4 ── a manager's view of their team ─────────────────────────────────────────
class TeamView(Base):
    EMERGENCY = {"name": "Ann Lee", "relationship": "Sister", "phone": "555-0199", "email": ""}

    def setUp(self):
        super().setUp()
        self._set("e-ada", personal_email="ada@home.test", notes="On a plan since March.",
                  personal={"dob": "1990-01-31", "gender": "female", "nationalId": "123-45-6789",
                            "currentAddress": "1 Home St", "permanentAddress": "2 Old Rd", "emergency": self.EMERGENCY},
                  status_log=[{"from": "active", "to": "inactive", "reason": "Medical leave", "effectiveDate": "2026-11-01",
                               "by": PAYHR, "at": "2026-11-01T00:00:00+00:00", "offboarding": {"notes": "private"}}])
        self.mgr = {"email": MGR, "role": "manager", "level": 3}

    def test_a_managers_copy_keeps_the_emergency_contact_and_drops_the_rest(self):
        self.as_(MGR)
        r = self.client.get("/hr/employees")
        self.assertEqual(r.status_code, 200, r.text)
        ada = next(p for p in r.json() if p["id"] == "e-ada")
        self.assertEqual(ada["personal"], {"emergency": self.EMERGENCY})
        self.assertEqual((ada["personalEmail"], ada["notes"]), ("", ""))
        self.assertEqual(ada["statusLog"], [{"from": "active", "to": "inactive", "effectiveDate": "2026-11-01",
                                             "by": PAYHR, "at": "2026-11-01T00:00:00+00:00"}])
        for secret in ("1990-01-31", "123-45-6789", "1 Home St", "2 Old Rd", "ada@home.test", "On a plan",
                       "Medical leave", "private"):
            self.assertNotIn(secret, r.text)
        ben = next(p for p in r.json() if p["id"] == "e-ben")
        self.assertEqual(ben["personal"], {})                           # nothing on file: no empty contact
        self.assertEqual((ada["workEmail"], ada["managerEmail"]), (ADA, MGR))      # the job and work contact stay

    def test_hr_still_reads_the_whole_record(self):
        ada = next(p for p in self.client.get("/hr/employees").json() if p["id"] == "e-ada")
        self.assertEqual(ada["personal"]["dob"], "1990-01-31")
        self.assertEqual((ada["personalEmail"], ada["notes"]), ("ada@home.test", "On a plan since March."))
        self.assertEqual(ada["statusLog"][0]["reason"], "Medical leave")

    def test_a_managers_save_cannot_blank_what_they_no_longer_see(self):
        db = self._db()
        row = db.query(models.NexusEmployee).filter_by(id="e-ada").one()
        scope = auth.hr_scope(self.mgr, db)
        self.assertTrue(auth.is_team_scope(scope))
        changes = hr.apply_profile_update(db, row, {"personal_email": "", "notes": "", "job_title": "Lead",
                                                    "personal": {"emergency": {"phone": "555-0111"}}},
                                          self.mgr, scope=scope)
        db.close()
        self.assertEqual(sorted(changes), ["job_title", "personal"])
        ada = self._emp("e-ada")
        self.assertEqual((ada.personal_email, ada.notes, ada.job_title),
                         ("ada@home.test", "On a plan since March.", "Lead"))
        self.assertEqual(ada.personal["dob"], "1990-01-31")             # merged: what was not sent is kept
        self.assertEqual(ada.personal["emergency"], {**self.EMERGENCY, "phone": "555-0111"})

    def test_a_managers_save_answers_with_the_managers_copy(self):
        db = self._db()
        out = hr.update_employee("e-ada", hr.EmployeeUpdate(job_title="Lead"), self.mgr, db)
        db.close()
        self.assertEqual(out["jobTitle"], "Lead")
        self.assertEqual(out["personal"], {"emergency": self.EMERGENCY})
        self.assertEqual((out["personalEmail"], out["notes"], out["compliance"]), ("", "", {}))
        self.assertNotIn("reason", out["statusLog"][0])


# 5 ── Remove From Nexus ends access ──────────────────────────────────────────
class RemoveEndsAccess(Base):
    def setUp(self):
        super().setUp()
        self._add(models.ServerSession(id="s-1", user_email=BEN), models.ServerSession(id="s-2", user_email=BEN),
                  models.ServerSession(id="s-3", user_email=ADA))

    def _sessions(self, email):
        db = self._db()
        try:
            return db.query(models.ServerSession).filter_by(user_email=email).count()
        finally:
            db.close()

    def _cached(self):
        auth._ext_cache[BEN] = ({"external": False, "left": False}, time.time())

    def test_removing_someone_logs_them_out_and_the_gate_asks_again(self):
        self._cached()
        r = self.client.delete("/hr/employees/e-ben")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["sessions"], "ended")
        self.assertEqual((self._sessions(BEN), self._sessions(ADA)), (0, 1))
        self.assertNotIn(BEN, auth._ext_cache)
        self.assertTrue(self._emp("e-ben").deleted_at)

    def test_a_failure_to_end_sessions_is_said_and_never_undoes_the_removal(self):
        def boom(db, email):
            raise RuntimeError("database is locked")
        self.patch(bff_session, "revoke_sessions", boom)
        self._cached()
        r = self.client.delete("/hr/employees/e-ben")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["sessions"].startswith("not ended (RuntimeError)"))
        self.assertTrue(self._emp("e-ben").deleted_at)
        self.assertNotIn(BEN, auth._ext_cache)

    def test_an_address_still_on_another_record_keeps_its_sessions(self):
        self._add(models.NexusEmployee(id="e-ben2", first_name="Ben", last_name="Again", work_email=BEN, company=A,
                                       employee_code="GG-050", status="active", deleted_at=""))
        r = self.client.delete("/hr/employees/e-ben")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["sessions"].startswith("kept"))
        self.assertEqual(self._sessions(BEN), 2)

    def test_restoring_someone_lets_them_back_in_at_once(self):
        self.assertEqual(self.client.delete("/hr/employees/e-ben").status_code, 200)
        auth._ext_cache[BEN] = ({"external": False, "left": True}, time.time())    # what the gate held while removed
        r = self.client.post("/hr/employees/e-ben/restore")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn(BEN, auth._ext_cache)
        self.assertEqual(self._emp("e-ben").deleted_at or "", "")


# 6 ── Provision moves access with the address ────────────────────────────────
class ProvisionMoves(Base):
    OLD, NEW = f"ben.old{D}", f"ben.storage{D}"

    def setUp(self):
        super().setUp()
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(m365_link, "lookup", lambda token, addr: [])
        self.patch(m365_profile_sync, "sync_photos", lambda *a, **k: 0)
        self.patch(hr, "_entra_writes_enabled", lambda: True)          # the live site: Provision works nowhere else
        made = SimpleNamespace(is_success=True, json=lambda: {"id": "NEW-1"}, text="")
        self.patch(hr.httpx, "post", mock.Mock(return_value=made))
        self._set("e-ben", work_email=self.OLD)
        self._set("e-ada", manager_email=self.OLD)
        self._add(models.NexusRole(email=self.OLD, role="supervisor"),
                  models.NexusGroupMember(group_id="g-ed", email=self.OLD),
                  models.PayrollRate(employee_email=self.OLD, pay_type="hourly", currency="USD", hourly_rate=30,
                                     full_day_hours=8, overtime_rule="federal"))

    def _at(self, model, col, email):
        db = self._db()
        try:
            return db.query(model).filter(col == email).count()
        finally:
            db.close()

    def _held(self, email):
        return (self._at(models.NexusRole, models.NexusRole.email, email),
                self._at(models.NexusGroupMember, models.NexusGroupMember.email, email),
                self._at(models.PayrollRate, models.PayrollRate.employee_email, email))

    def test_a_new_address_takes_pay_the_tier_the_groups_and_the_reports(self):
        self.assertEqual(auth.level_for(self.OLD, self._db()), auth._LEVELS["supervisor"])   # cached under the old one
        r = self.client.post("/hr/employees/e-ben/provision", json={"work_email": self.NEW})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((self._emp("e-ben").work_email, self._emp("e-ben").m365_id), (self.NEW, "NEW-1"))
        self.assertEqual((self._held(self.NEW), self._held(self.OLD)), ((1, 1, 1), (0, 0, 0)))
        self.assertEqual(self._emp("e-ada").manager_email, self.NEW)
        db = self._db()
        self.assertEqual(auth.level_for(self.NEW, db), auth._LEVELS["supervisor"])            # caches cleared
        self.assertEqual(auth.level_for(self.OLD, db), auth._LEVELS["employee"])
        db.close()

    def test_the_same_address_moves_nothing(self):
        r = self.client.post("/hr/employees/e-ben/provision", json={"work_email": self.OLD})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._held(self.OLD), (1, 1, 1))
        self.assertEqual(self._emp("e-ada").manager_email, self.OLD)

    def test_a_move_that_fails_never_loses_the_link(self):
        def boom(db, old, new, emp_id):
            raise RuntimeError("lock timeout")
        self.patch(hr, "move_access_to_email", boom)
        r = self.client.post("/hr/employees/e-ben/provision", json={"work_email": self.NEW})
        self.assertEqual(r.status_code, 200, r.text)
        step = next(s for s in r.json()["steps"] if s["step"] == "m365_user")
        self.assertEqual(step["status"], "ok")
        self.assertIn(f"their pay and access are still under {self.OLD}", step["detail"])
        self.assertTrue(r.json()["tempPassword"])
        self.assertEqual((self._emp("e-ben").work_email, self._emp("e-ben").m365_id), (self.NEW, "NEW-1"))
        self.assertEqual(self._held(self.OLD), (1, 1, 1))               # the savepoint took the pay move back too


# 7 ── the remaining Microsoft and hr-docs failures say why ───────────────────
class RemainingFailures(Base):
    def _is_424(self, r, words):
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn(words, r.json()["detail"])

    def test_the_microsoft_sign_in_for_nexus(self):
        for name in ("_AZ_TENANT", "_AZ_CLIENT", "_AZ_SECRET"):
            self.patch(hr, name, "x")
        self.patch(hr.httpx, "post", lambda *a, **k: SimpleNamespace(status_code=401))
        with self.assertRaises(HTTPException) as e:
            hr._graph_token()
        self.assertEqual(e.exception.status_code, 424)
        self.assertIn("Microsoft sign-in for Nexus failed (401)", e.exception.detail)
        # And through a route that lets it pass: the words reach the screen.
        self._is_424(self.client.get("/hr/provision/skus"), "Microsoft sign-in for Nexus failed (401)")
        self._is_424(self.client.post("/hr/employees/sync-m365"), "Microsoft sign-in for Nexus failed (401)")

    def test_the_directory_read(self):
        self.patch(hr, "_graph_token", lambda: "tok")
        self.patch(hr.httpx, "get", lambda *a, **k: SimpleNamespace(is_success=False, text="throttled"))
        self._is_424(self.client.post("/hr/employees/sync-m365"), "Graph error: throttled")

    def test_the_hr_docs_storage(self):
        self.patch(hr, "_storage_headers", lambda: {})
        self.patch(hr.httpx, "post", lambda *a, **k: SimpleNamespace(is_success=False, text="bucket full"))
        self._add(models.HrDocument(id="d-id", employee_id="e-ben", kind="id", file_name="id.pdf",
                                    storage_path="e-ben/id.pdf"),
                  models.HrSelfRequest(id="r-1", employee_email=BEN, employee_name="Ben", message="see file",
                                       attachment_path="requests/r-1/a.pdf", attachment_name="a.pdf"))
        pdf = {"file": ("a.pdf", b"%PDF-1.4", "application/pdf")}
        self._is_424(self.client.post("/hr/employees/e-ben/documents", files=pdf, data={"kind": "id"}),
                     "Storage upload failed: bucket full")
        self._is_424(self.client.get("/hr/documents/d-id/url"), "Could not sign URL: bucket full")
        self._is_424(self.client.post("/hr/employees/e-ben/paystubs", files=pdf), "Storage upload failed: bucket full")
        self._is_424(self.client.get("/hr/requests/r-1/attachment-url"), "Could not sign URL")
        self._is_424(self.client.post("/hr/requests/r-1/attach-to-employee", json={"kind": "id"}),
                     "Storage copy failed: bucket full")


if __name__ == "__main__":
    unittest.main()
