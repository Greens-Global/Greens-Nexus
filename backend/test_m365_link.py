"""Provision only where it can work; an account that exists is linked (Neil, 12/28/2026).

Provision used to stand on everyone whose record was not LINKED to a
Microsoft 365 account - guests and people whose account was made in the
Microsoft admin center included - and three of its four production runs
ended in "already exists". Now the server says what Microsoft 365 holds at
the person's address: nothing (Provision creates it), one person's account
(Link joins the record to it, at a person's press, and says what the first
contact sync will move) or something that cannot be linked (with the reason).

Graph is replaced by recorders - nothing leaves the machine. Binds its own
throwaway SQLite. Run ONE file per process:
    python -m pytest test_m365_link.py -q
"""
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import m365_link  # noqa: E402
import m365_profile_sync  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensstorage.com"
CO = "co-link"
HR = "hr.link" + D
DENISE = "denise.link" + D


def _acct(**kw):
    g = {"id": "G-9", "mail": DENISE, "userPrincipalName": DENISE, "displayName": "Denise Link",
         "givenName": "Denise", "surname": "Link", "mobilePhone": "555-0100", "businessPhones": [],
         "officeLocation": None, "streetAddress": None, "city": None, "state": None, "postalCode": None,
         "country": None, "jobTitle": "Clerk", "department": None}
    g.update(kw)
    return g


class LinkBase(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        os.environ["NEXUS_DEV_EMAIL"] = HR
        db = database.SessionLocal()
        try:
            for m in (models.HrProvisionStep, models.HrProvisionRun, models.HrRemovedIdentity, models.AuditLog,
                      models.NexusRole, models.HrEntity):
                db.query(m).delete(synchronize_session=False)
            db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
            db.add(models.HrEntity(id=CO, name="Link Co", hr_contact_email=HR))
            db.add(models.NexusRole(email=HR, role="owner"))
            db.add(models.NexusEmployee(id="e-denise", first_name="Denise", last_name="Link", work_email=DENISE,
                                        company=CO, status="active", job_title="Analyst", identity_type="internal",
                                        deleted_at=""))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self.found = [_acct()]          # what Microsoft 365 holds at any address asked about
        self.asked = []
        self._saved = [(hr, "_graph_token", hr._graph_token), (m365_link, "lookup", m365_link.lookup),
                       (m365_profile_sync, "sync_photos", m365_profile_sync.sync_photos)]
        hr._graph_token = lambda: "tok"
        m365_link.lookup = lambda token, addr: (self.asked.append(addr), list(self.found))[1]
        m365_profile_sync.sync_photos = lambda *a, **k: 0

    def tearDown(self):
        for obj, name, real in self._saved:
            setattr(obj, name, real)
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _set(self, eid="e-denise", **kw):
        db = database.SessionLocal()
        try:
            row = db.query(models.NexusEmployee).filter(models.NexusEmployee.id == eid).first()
            for k, v in kw.items():
                setattr(row, k, v)
            db.commit()
        finally:
            db.close()

    def _row(self, eid="e-denise"):
        db = database.SessionLocal()
        try:
            return db.query(models.NexusEmployee).filter(models.NexusEmployee.id == eid).first()
        finally:
            db.close()

    def _add(self, **kw):
        db = database.SessionLocal()
        try:
            db.add(models.NexusEmployee(company=CO, status="active", deleted_at="", **kw))
            db.commit()
        finally:
            db.close()


class WhatMicrosoftHolds(LinkBase):
    def _state(self):
        r = self.client.get("/hr/employees/e-denise/m365-account")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_an_account_that_is_there_can_be_linked_and_says_what_would_move(self):
        got = self._state()
        self.assertEqual((got["state"], got["email"], got["reason"]), ("found", DENISE, ""))
        # First sync: Microsoft fills what Nexus lacks (the mobile), Nexus sends what it holds (the title).
        self.assertEqual(got["sync"], {"fromMicrosoft": ["phone"], "toMicrosoft": ["job_title"]})
        self.assertNotIn("account", got)             # the Graph record never goes to the browser
        row = self._row()                            # asking changes nothing
        self.assertEqual((row.m365_id or "", row.phone or "", row.job_title), ("", "", "Analyst"))

    def test_nothing_there_means_provision_can_create_it(self):
        self.found = []
        self.assertEqual(self._state()["state"], "none")

    def test_a_linked_record_a_guest_and_a_leaver_are_never_looked_up(self):
        for change, state in (({"m365_id": "G-1"}, "linked"), ({"identity_type": "guest"}, "not_staff"),
                              ({"identity_type": "external"}, "not_staff"), ({"status": "offboarded"}, "not_staff")):
            self._set(m365_id="", identity_type="internal", status="active")
            self._set(**change)
            self.asked.clear()
            self.assertEqual(self._state()["state"], state, change)
            self.assertEqual(self.asked, [], change)

    def test_what_cannot_be_linked_says_why(self):
        cases = {
            "shared mailbox": (lambda: setattr(self, "found", [_acct(givenName="", surname="")]), "shared mailbox"),
            "someone who left": (lambda: setattr(self, "found", [_acct(displayName="Z #Inactive Denise Link")]), "someone who left"),
            "two accounts": (lambda: setattr(self, "found", [_acct(), _acct(id="G-10")]), "More than one"),
            "another person holds it": (lambda: self._add(id="e-other", first_name="Dana", last_name="Other",
                                                          work_email="dana.other" + D, m365_id="g-9"),
                                        "already linked to another person in Nexus"),   # never by name (People review, 12/29/2026)
        }
        for name, (arrange, words) in cases.items():
            self.found = [_acct()]
            db = database.SessionLocal()
            db.query(models.NexusEmployee).filter(models.NexusEmployee.id == "e-other").delete()
            db.commit()
            db.close()
            arrange()
            got = self._state()
            self.assertEqual(got["state"], "blocked", name)
            self.assertIn(words, got["reason"], name)

    def test_two_people_on_one_address_are_not_guessed_between(self):
        self._add(id="e-twin", first_name="Denise", last_name="Twin", work_email=DENISE.upper())
        got = self._state()
        self.assertEqual(got["state"], "blocked")
        self.assertIn("Two people in Nexus", got["reason"])


class Linking(LinkBase):
    def test_link_joins_the_record_and_runs_the_first_sync(self):
        db = database.SessionLocal()
        db.add(models.HrRemovedIdentity(id="t1", work_email=DENISE, m365_id=""))   # removed once, added back by hand
        db.commit()
        db.close()
        r = self.client.post("/hr/employees/e-denise/link-m365")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["m365Id"], "G-9")
        self.assertEqual(body["m365Result"]["pulled"], ["phone"])           # Microsoft's mobile came in
        self.assertEqual(body["m365Result"]["waiting"], ["job_title"])      # this environment does not write to Microsoft
        self.assertFalse(body["m365Result"]["writesEnabled"])
        row = self._row()
        self.assertEqual((row.m365_id, row.phone, row.job_title), ("G-9", "555-0100", "Analyst"))
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.HrRemovedIdentity).count(), 0)
            log = db.query(models.AuditLog).filter(models.AuditLog.action == "Linked to Microsoft 365").one()
            self.assertEqual((log.user_email, log.resource_id), (HR, "e-denise"))
        finally:
            db.close()
        # Linked once: a second press is refused, not repeated.
        again = self.client.post("/hr/employees/e-denise/link-m365")
        self.assertEqual(again.status_code, 409)
        self.assertIn("already linked", again.json()["detail"])

    def test_a_first_sync_that_fails_leaves_the_link(self):
        with mock.patch.object(m365_profile_sync, "sync_one", side_effect=RuntimeError("Graph 500")):
            r = self.client.post("/hr/employees/e-denise/link-m365")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("Graph 500", r.json()["m365Result"]["error"])
        self.assertEqual(self._row().m365_id, "G-9")

    def test_link_is_refused_with_the_reason(self):
        self.found = []
        r = self.client.post("/hr/employees/e-denise/link-m365")
        self.assertEqual(r.status_code, 409)
        self.assertIn("No Microsoft 365 account uses", r.json()["detail"])
        self._set(identity_type="guest")
        r = self.client.post("/hr/employees/e-denise/link-m365")
        self.assertEqual(r.status_code, 409)
        self.assertIn("Only current staff", r.json()["detail"])
        self.assertEqual(self._row().m365_id or "", "")

    def test_a_record_with_no_work_email_takes_the_one_it_was_linked_on(self):
        self._set(work_email="")
        r = self.client.post("/hr/employees/e-denise/link-m365", json={"work_email": DENISE})
        self.assertEqual(r.status_code, 200, r.text)
        row = self._row()
        self.assertEqual((row.m365_id, row.work_email), ("G-9", DENISE))

    def test_nothing_links_by_itself(self):
        # The 15-minute contact pass finds an unlinked person's photo by their
        # work email and must leave the link alone (Pranshu, 12/28/2026).
        d = SimpleNamespace(id="e1", work_email=DENISE, m365_id="", status="active", department="", m365_sync={})
        with mock.patch.object(hr, "_entity_domain_map", return_value={}):
            m365_profile_sync.photo_accounts(None, [d], {"g-9": _acct()})
        self.assertEqual(d.m365_id, "")


class ProvisionOnlyCreates(LinkBase):
    def _runs(self):
        db = database.SessionLocal()
        try:
            return db.query(models.HrProvisionRun).count()
        finally:
            db.close()

    def test_an_address_microsoft_already_holds_is_never_created_over(self):
        r = self.client.post("/hr/employees/e-denise/provision", json={"work_email": DENISE})
        self.assertEqual(r.status_code, 409)
        self.assertIn("already has a Microsoft 365 account. Link it instead", r.json()["detail"])
        self.assertEqual(self._runs(), 0)             # no failed run left behind
        self.assertEqual(self._row().m365_id or "", "")

    def test_a_guest_and_a_leaver_are_refused_before_microsoft_is_asked(self):
        for change in ({"identity_type": "guest"}, {"status": "offboarded"}):
            self._set(identity_type="internal", status="active")
            self._set(**change)
            self.asked.clear()
            r = self.client.post("/hr/employees/e-denise/provision", json={"work_email": DENISE})
            self.assertEqual(r.status_code, 400, change)
            self.assertIn("current staff", r.json()["detail"])
            self.assertEqual((self.asked, self._runs()), ([], 0), change)

    def test_a_free_address_is_still_created(self):
        self.found = []
        made = SimpleNamespace(is_success=True, json=lambda: {"id": "NEW-1"}, text="")
        with mock.patch.object(hr.httpx, "post", return_value=made) as post, \
                mock.patch.object(hr, "_entra_writes_enabled", return_value=True):   # the live site
            r = self.client.post("/hr/employees/e-denise/provision", json={"work_email": DENISE})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.asked, [DENISE])
        self.assertTrue(post.call_args_list[0].args[0].endswith("/users"))
        self.assertEqual(self._row().m365_id, "NEW-1")
        self.assertEqual(self._runs(), 1)


if __name__ == "__main__":
    unittest.main()
